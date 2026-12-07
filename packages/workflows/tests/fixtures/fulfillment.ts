import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import { Activity, StaticWorkflow, Task } from '../../src/dsl/index.ts'

/** The carrier API; the worker supplies it. */
export class Carriers extends Context.Service<
  Carriers,
  { readonly book: (order: string, sku: string) => Effect.Effect<string> }
>()('fulfillment/Carriers') {}

const Line = Schema.Struct({
  sku: Schema.String,
  quantity: Schema.NumberFromString,
})
const Lines = Schema.Array(Line)
const Order = Schema.Struct({
  id: Schema.String,
  gift: Schema.Boolean,
  lines: Lines,
})
const Risk = Schema.Literals(['low', 'high'])
const Reserved = Schema.Struct({ sku: Schema.String, bin: Schema.String })
const Parcel = Schema.Struct({
  order: Schema.String,
  sku: Schema.String,
  bin: Schema.String,
})
const Label = Schema.Struct({ sku: Schema.String, tracking: Schema.String })
const Summary = Schema.Struct({
  order: Schema.String,
  units: Schema.Number,
  risk: Risk,
  tracking: Schema.Array(Schema.String),
  note: Schema.String,
})

export const Screen = Task.make('fulfillment.screen', {
  pool: 'risk',
  input: Schema.String,
  output: Risk,
})

export const ScreenImplementation = Screen.implement((order) =>
  Effect.succeed(order.startsWith('x') ? 'high' : 'low'),
)

export const Reserve = Task.make('fulfillment.reserve', {
  pool: 'warehouse',
  input: Line,
  output: Reserved,
})

export const ReserveImplementation = Reserve.implement(({ sku, quantity }) =>
  Effect.succeed({ sku, bin: `bin-${quantity}` }),
)

/** One parcel. Its activity runs on the `shipping` pool and needs Carriers. */
export const Ship = StaticWorkflow.make(
  'fulfillment.ship',
  {
    pool: 'shipping',
    input: Parcel,
    output: Label,
    activities: {
      label: Activity.make({
        input: Parcel,
        output: Label,
        retry: { attempts: 3 },
        timeout: '30s',
      }),
    },
  },
  function* (w) {
    return yield* w.label({ input: w.input })
  },
)

export const ShipImplementation = Ship.implement({
  label: ({ order, sku }) =>
    Effect.gen(function* () {
      const carriers = yield* Carriers
      const tracking = yield* carriers.book(order, sku)
      return { sku, tracking }
    }),
})

export const Fulfillment = StaticWorkflow.make(
  'fulfillment',
  {
    pool: 'fulfillment',
    input: Order,
    output: Summary,
    activities: {
      units: Activity.make({ input: Lines, output: Schema.Number }),
      gift: Activity.make({ input: Schema.String, output: Schema.String }),
      plain: Activity.make({ input: Schema.Number, output: Schema.String }),
    },
    uses: { screen: Screen, reserve: Reserve, ship: Ship },
  },
  function* (w) {
    // Both members run; neither can read the other.
    const checks = yield* w.parallel('checks', {
      members: (p) => ({
        units: p.units({ input: Effect.map(w.input, (order) => order.lines) }),
        risk: p.screen({ input: Effect.map(w.input, (order) => order.id) }),
      }),
    })

    // One Reserve run per line, two at a time.
    const reserved = yield* w.reserve.map({
      item: Line,
      items: Effect.map(w.input, (order) => order.lines),
      input: (line) => Effect.succeed(line),
      concurrency: 2,
    })

    // One Ship child workflow per reserved line.
    const shipped = yield* w.ship.map({
      item: Reserved,
      items: Effect.map(reserved, ({ items }) =>
        items.map(({ output }) => output),
      ),
      input: ({ sku, bin }) =>
        Effect.map(w.input, (order) => ({ order: order.id, sku, bin })),
    })

    const note = yield* w.branch('wrap', {
      select: Effect.map(w.input, (order) => (order.gift ? 'gift' : 'plain')),
      cases: (p) => ({
        gift: p.gift({ input: Effect.map(w.input, (order) => order.id) }),
        plain: p.plain({ input: Effect.map(checks, ({ units }) => units) }),
      }),
    })

    return Effect.gen(function* () {
      const order = yield* w.input
      const { units, risk } = yield* checks
      const { items } = yield* shipped
      return {
        order: order.id,
        units,
        risk,
        tracking: items.map(({ output }) => output.tracking),
        note: yield* note,
      }
    })
  },
)

export const FulfillmentImplementation = Fulfillment.implement({
  units: (lines) =>
    Effect.succeed(lines.reduce((sum, line) => sum + line.quantity, 0)),
  gift: (order) => Effect.succeed(`gift receipt for ${order}`),
  plain: (units) => Effect.succeed(`${units} units`),
})

/** Every implementation fulfillment needs, for a worker to be given. */
export const FulfillmentImplementations = [
  FulfillmentImplementation,
  ShipImplementation,
  ScreenImplementation,
  ReserveImplementation,
] as const
