import { expect, expectTypeOf, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {
  ImplementationServices,
  MapOutput,
  Ref,
} from '../../src/dsl/index.ts'
import type { AttemptInfo } from '../../src/program.ts'
import type { PoolServices } from '../../src/worker/serve.ts'
import { Activity, StaticWorkflow, Task } from '../../src/dsl/index.ts'
import { serve } from '../dsl-support.ts'
import {
  Carriers,
  Fulfillment,
  FulfillmentImplementations,
  type ShipImplementation,
} from '../fixtures/fulfillment.ts'

type Doubled = { readonly value: number }

const Double = Task.make('double', {
  pool: 'test',
  input: Schema.NumberFromString,
  output: Schema.Struct({ value: Schema.Number }),
})

const Label = StaticWorkflow.make(
  'label',
  {
    pool: 'test',
    input: Schema.Number,
    output: Schema.String,
    activities: {
      text: Activity.make({ input: Schema.Number, output: Schema.String }),
    },
  },
  function* (w) {
    return yield* w.text({ input: w.input })
  },
)

const LabelImplementation = Label.implement({
  text: (value) => Effect.succeed(String(value)),
})

const numbers = {
  pool: 'test',
  input: Schema.Array(Schema.NumberFromString),
  output: Schema.Number,
}

it('types activity handlers and references from the schemas alone', () => {
  const Activities = StaticWorkflow.make(
    'activities',
    {
      ...numbers,
      activities: {
        total: Activity.make({
          input: Schema.Array(Schema.NumberFromString),
          output: Schema.Struct({ value: Schema.Number }),
        }),
        output: Activity.make({ input: Schema.Number, output: Schema.Number }),
        direct: Activity.make({ input: Schema.String, output: Schema.String }),
        derived: Activity.make({ input: Schema.String, output: Schema.String }),
        only: Activity.make({ input: Schema.Number, output: Schema.Number }),
      },
    },
    function* (w) {
      const total = yield* w.total({ input: w.input })
      expectTypeOf(total).toEqualTypeOf<Ref<Doubled>>()

      yield* w.output({ input: Effect.map(total, ({ value }) => value) })
      // @ts-expect-error A list reference cannot feed a string input.
      yield* w.direct({ input: w.input })
      yield* w.derived({
        // @ts-expect-error A computed input must produce the activity's input.
        input: Effect.map(total, ({ value }) => value),
      })
      yield* w.branch('cases', {
        select: Effect.succeed('only' as const),
        cases: (p) => ({
          only: p.only({
            // @ts-expect-error A case input is checked like a step input.
            input: w.input,
          }),
        }),
      })

      return Effect.map(total, ({ value }) => value)
    },
  )

  // The handlers are the implementation's, typed by the activities.
  Activities.implement({
    total: (values, attempt) => {
      expectTypeOf(values).toEqualTypeOf<readonly number[]>()
      expectTypeOf(attempt).toEqualTypeOf<AttemptInfo>()
      return Effect.succeed({ value: values.length })
    },
    // @ts-expect-error The handler must produce the output schema's type.
    output: (value) => Effect.succeed(String(value)),
    direct: (value) => Effect.succeed(value),
    derived: (value) => Effect.succeed(value),
    only: (value) => Effect.succeed(value),
  })

  // Never built: an activity's `input` is its schema, so a reference there
  // is no schema at all. The value it receives is the call's `input`.
  void ((reference: Ref<readonly number[]>) =>
    Activity.make({
      // @ts-expect-error The value an activity receives is the call's input.
      input: reference,
      output: Schema.Number,
    }))
})

it('keys a parallel output by member and checks every member', () => {
  const parallel = {
    ...numbers,
    activities: {
      first: Activity.make({
        input: Schema.Array(Schema.Number),
        output: Schema.Number,
      }),
      positive: Activity.make({ input: Schema.Number, output: Schema.Boolean }),
    },
    uses: { double: Double, label: Label },
  }

  StaticWorkflow.make('parallel', parallel, function* (w) {
    const first = yield* w.first({ input: w.input })
    const all = yield* w.parallel('all', {
      members: (p) => ({
        double: p.double({ input: first }),
        label: p.label({ input: first }),
        positive: p.positive({ input: first }),
      }),
    })
    expectTypeOf(all).toEqualTypeOf<
      Ref<{
        readonly double: Doubled
        readonly label: string
        readonly positive: boolean
      }>
    >()

    yield* w.parallel('mismatched', {
      members: (p) => ({
        label: p.label({
          // @ts-expect-error A member input is checked like a step input.
          input: Effect.map(first, (value) => `${value}`),
        }),
      }),
    })
    yield* w.parallel('selected', {
      // @ts-expect-error Every member runs, so there is nothing to select.
      select: Effect.succeed('double' as const),
      members: (p) => ({ double: p.double({ input: first }) }),
    })

    return Effect.map(all, (members) => {
      // @ts-expect-error Only declared members are in the output.
      void members.missing
      return members.double.value
    })
  })

  // Never built: each fails while the workflow is assembled.
  void (() =>
    StaticWorkflow.make('detached', parallel, function* (w) {
      yield* w.parallel('object', {
        // @ts-expect-error Members are declared by a callback.
        members: { double: Double },
      })
      yield* w.parallel('values', {
        // @ts-expect-error A member is built with the callback's builder.
        members: () => ({ double: Double }),
      })
      yield* w.parallel('sibling', {
        members: (p) => {
          const double = p.double({ input: Effect.succeed(1) })
          // @ts-expect-error A member has no reference: siblings cannot read it.
          const label = p.label({ input: double })
          return { double, label }
        },
      })
      return Effect.succeed(1)
    }))
})

it('types map items, item inputs and outputs from the item schema', () => {
  const maps = { ...numbers, uses: { double: Double, label: Label } }

  StaticWorkflow.make('maps', maps, function* (w) {
    const doubled = yield* w.double.map({
      item: Schema.NumberFromString,
      items: w.input,
      input: (item, index) => {
        expectTypeOf(item).toEqualTypeOf<number>()
        expectTypeOf(index).toEqualTypeOf<number>()
        return Effect.map(w.input, (values) => {
          expectTypeOf(values).toEqualTypeOf<readonly number[]>()
          return item
        })
      },
    })
    expectTypeOf(doubled).toEqualTypeOf<Ref<MapOutput<number, Doubled>>>()

    const labelled = yield* w.label.map({
      item: Schema.Struct({ value: Schema.Number }),
      items: Effect.map(doubled, ({ items }) =>
        items.map(({ output }) => output),
      ),
      input: ({ value }) => Effect.succeed(value),
    })
    expectTypeOf(labelled).toEqualTypeOf<Ref<MapOutput<Doubled, string>>>()

    yield* w.double.map({
      name: 'items',
      item: Schema.Number,
      // @ts-expect-error The items must be of the item schema's type.
      items: Effect.succeed(['a']),
      input: (item) => Effect.succeed(item),
    })
    yield* w.double.map({
      name: 'single',
      item: Schema.Number,
      // @ts-expect-error The items are a list, not one item.
      items: Effect.map(w.input, (values) => values.length),
      input: (item) => Effect.succeed(item),
    })
    yield* w.double.map({
      name: 'mismatched',
      item: Schema.String,
      items: Effect.succeed(['a']),
      // @ts-expect-error Each item's input must be the task's input.
      input: (item) => Effect.succeed(item),
    })
    yield* w.label.map({
      name: 'child',
      item: Schema.Number,
      items: w.input,
      // @ts-expect-error A child workflow's input is checked the same way.
      input: (item) => Effect.succeed(`${item}`),
    })
    yield* w.label.map({
      name: 'policy',
      item: Schema.Number,
      items: w.input,
      input: (item) => Effect.succeed(item),
      // @ts-expect-error A child workflow has no retry policy; a task has.
      retry: { attempts: 2 },
    })

    return Effect.map(doubled, ({ items }) => items.length)
  })

  // Never built: a step without one of its schemas is refused as it is declared.
  void (() =>
    StaticWorkflow.make('schemaless', maps, function* (w) {
      // @ts-expect-error A map declares the schema of its items.
      yield* w.double.map({
        items: w.input,
        input: (_item, index) => Effect.succeed(index),
      })
      return Effect.succeed(1)
    }))
})

class Audit extends Context.Service<
  Audit,
  { readonly record: (entry: string) => Effect.Effect<string> }
>()('types/Audit') {}

class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string) => Effect.Effect<string> }
>()('types/Mailer') {}

const text = Activity.make({ input: Schema.String, output: Schema.String })

const record = (entry: string) =>
  Effect.gen(function* () {
    const audit = yield* Audit
    return yield* audit.record(entry)
  })

const send = (to: string) =>
  Effect.gen(function* () {
    const mailer = yield* Mailer
    return yield* mailer.send(to)
  })

it('rejects inputs, items and item inputs that need a service or can fail', () => {
  // A handler runs on a worker and may use its services; what feeds it is
  // computed in the coordinator, from a run and nothing else.
  StaticWorkflow.make(
    'computed',
    { ...numbers, activities: { source: text }, uses: { double: Double } },
    function* (w) {
      yield* w.source({
        // @ts-expect-error An input cannot require a service.
        input: Effect.flatMap(Mailer, (mailer) => mailer.send('a')),
      })
      yield* w.double.map({
        name: 'items',
        item: Schema.Number,
        // @ts-expect-error The items cannot fail.
        items: Effect.fail(new Error('none')),
        input: (item) => Effect.succeed(item),
      })
      yield* w.double.map({
        name: 'each',
        item: Schema.Number,
        items: w.input,
        // @ts-expect-error An item input cannot require a service.
        input: (item) => Effect.as(Audit, item),
      })

      return Effect.succeed(1)
    },
  )
})

it('carries the services of every activity to the worker', () => {
  const strings = { pool: 'test', input: Schema.String, output: Schema.String }
  const Notify = StaticWorkflow.make(
    'notify',
    {
      ...strings,
      activities: { mail: text, record: text },
      uses: { skip: Label },
    },
    function* (w) {
      const sent = yield* w.parallel('all', {
        members: (p) => ({ mail: p.mail({ input: w.input }) }),
      })
      return yield* w.branch('audit', {
        select: Effect.succeed('record' as const),
        cases: (p) => ({
          record: p.record({ input: Effect.map(sent, ({ mail }) => mail) }),
          skip: p.skip({ input: Effect.succeed(1) }),
        }),
      })
    },
  )
  const NotifyImplementation = Notify.implement({ mail: send, record })
  // A parent with no activity of its own, two levels above one that has some.
  const Parent = StaticWorkflow.make(
    'parent',
    { ...strings, uses: { each: Notify } },
    function* (w) {
      yield* w.each.map({
        item: Schema.String,
        items: Effect.map(w.input, (value) => [value]),
        input: (item) => Effect.succeed(item),
      })
      return w.input
    },
  )
  const Root = StaticWorkflow.make(
    'root',
    { ...strings, uses: { parent: Parent } },
    function* (w) {
      return yield* w.parent({ input: w.input })
    },
  )

  // A workflow requires what its own activities use, and nothing more.
  expectTypeOf<
    ImplementationServices<typeof NotifyImplementation>
  >().toEqualTypeOf<Audit | Mailer>()
  const parent = Parent.implement({})
  expectTypeOf<ImplementationServices<typeof parent>>().toEqualTypeOf<never>()
  expectTypeOf<
    ImplementationServices<typeof ShipImplementation>
  >().toEqualTypeOf<Carriers>()
  // What a worker serves requires everything its implementations do.
  const implementations = [NotifyImplementation, LabelImplementation]
  expectTypeOf<
    PoolServices<(typeof implementations)[number], string>
  >().toEqualTypeOf<Audit | Mailer>()
  expectTypeOf<
    PoolServices<(typeof FulfillmentImplementations)[number], string>
  >().toEqualTypeOf<Carriers>()

  const audit = Context.make(Audit, {
    record: (entry) => Effect.succeed(entry),
  })
  const context = Context.add(audit, Mailer, {
    send: (to) => Effect.succeed(to),
  })
  const root = { workflows: [Root], implementations }

  expect(serve(root, context)).toBeDefined()
  // @ts-expect-error The context must provide Mailer for a nested member.
  void (() => serve(root, audit))
  // @ts-expect-error A workflow two levels up requires them all the same.
  void (() => serve(root, Context.empty()))

  const book = () => Effect.succeed('tracking')
  const fulfillment = {
    workflows: [Fulfillment],
    implementations: FulfillmentImplementations,
  }
  expect(serve(fulfillment, Context.make(Carriers, { book }))).toBeDefined()
  // @ts-expect-error Nothing supplies Carriers for the child's activity.
  void (() => serve(fulfillment, Context.empty()))
})
