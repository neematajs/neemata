import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type { RunRecords } from '../../src/model.ts'
import { Activity, StaticWorkflow, Task } from '../../src/dsl/index.ts'
import { serializeWorkflowGraph } from '../../src/graph/index.ts'
import { serving } from '../../src/worker/serve.ts'
import { node, programOf, serve, shape } from '../dsl-support.ts'
import {
  Carriers,
  Fulfillment,
  FulfillmentImplementations,
} from '../fixtures/fulfillment.ts'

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
const Labels = Schema.Array(Label)
const Tracking = Schema.Array(Schema.String)
const Summary = Schema.Struct({
  order: Schema.String,
  units: Schema.Number,
  risk: Risk,
  tracking: Tracking,
  note: Schema.String,
})

const text = { pool: 'test', input: Schema.String, output: Schema.String }

/** Authors fulfillment once, logging every handler call and computed value. */
function author() {
  const log: [step: string, input?: unknown][] = []

  function logged<Input, Output>(
    step: string,
    run: (input: Input) => Output,
  ): (input: Input) => Effect.Effect<Output> {
    return (input) =>
      Effect.sync(() => {
        log.push([step, input])
        return run(input)
      })
  }

  const Screen = Task.make('order.screen', {
    pool: 'risk',
    input: Schema.String,
    output: Risk,
  })
  const ScreenImplementation = Screen.implement(
    logged('screen', (_order: string) => 'low' as const),
  )
  const Reserve = Task.make('stock.reserve', {
    pool: 'warehouse',
    input: Line,
    output: Reserved,
  })
  const ReserveImplementation = Reserve.implement(
    logged('reserve', ({ sku, quantity }: typeof Line.Type) => ({
      sku,
      bin: `bin-${quantity}`,
    })),
  )

  const Ship = StaticWorkflow.make(
    'parcel.ship',
    {
      pool: 'shipping',
      input: Parcel,
      output: Label,
      activities: {
        label: Activity.make({ title: 'Label', input: Parcel, output: Label }),
      },
    },
    function* (w) {
      return yield* w.label({ input: w.input })
    },
  )
  const ShipImplementation = Ship.implement({
    label: logged('label', ({ order, sku }: typeof Parcel.Type) => ({
      sku,
      tracking: `${order}/${sku}`,
    })),
  })

  const Root = StaticWorkflow.make(
    'fulfillment',
    {
      pool: 'fulfillment',
      input: Order,
      output: Summary,
      activities: {
        units: Activity.make({
          description: 'Counts the units',
          input: Lines,
          // Stored as a string, read back as a number.
          output: Schema.NumberFromString,
          retry: { attempts: 2 },
          timeout: '5s',
        }),
        gift: Activity.make({
          title: 'Gift',
          input: Schema.String,
          output: Schema.String,
        }),
        plain: Activity.make({
          input: Schema.Number,
          output: Schema.String,
          timeout: '1s',
        }),
        collect: Activity.make({
          title: 'Collect',
          description: 'Lists the tracking codes',
          input: Labels,
          output: Tracking,
          retry: { attempts: 3 },
          timeout: '15s',
        }),
      },
      uses: { screen: Screen, reserve: Reserve, ship: Ship },
    },
    function* (w) {
      const checks = yield* w.parallel('checks', {
        title: 'Checks',
        members: (p) => ({
          units: p.units({
            input: Effect.map(w.input, ({ lines }) => {
              log.push(['units input'])
              return lines
            }),
          }),
          risk: p.screen({
            input: Effect.map(w.input, ({ id }) => id),
            timeout: '10s',
          }),
        }),
      })
      const reserved = yield* w.reserve.map({
        description: 'Reserves every line',
        item: Line,
        items: Effect.map(w.input, ({ lines }) => {
          log.push(['items'])
          return lines
        }),
        input: (line, index) =>
          Effect.sync(() => {
            log.push(['item input', index])
            return line
          }),
        concurrency: 2,
        retry: { attempts: 2 },
        timeout: '20s',
      })
      const shipped = yield* w.ship.map({
        title: 'Ship',
        item: Reserved,
        items: Effect.map(reserved, ({ items }) =>
          items.map(({ output }) => output),
        ),
        input: ({ sku, bin }) =>
          Effect.map(w.input, ({ id }) => ({ order: id, sku, bin })),
        cancellation: 'detach',
      })
      const note = yield* w.branch('wrap', {
        select: Effect.map(w.input, ({ gift }) => {
          log.push(['select'])
          return gift ? 'gift' : 'plain'
        }),
        cases: (p) => ({
          gift: p.gift({ input: Effect.map(w.input, ({ id }) => id) }),
          plain: p.plain({ input: Effect.map(checks, ({ units }) => units) }),
        }),
      })
      const tracking = yield* w.collect({
        input: Effect.map(shipped, ({ items }) =>
          items.map(({ output }) => output),
        ),
      })

      return Effect.gen(function* () {
        const { units, risk } = yield* checks
        return {
          order: (yield* w.input).id,
          units,
          risk,
          tracking: yield* tracking,
          note: yield* note,
        }
      })
    },
  )
  const RootImplementation = Root.implement({
    units: logged('units', (lines: typeof Lines.Type) =>
      lines.reduce((sum, line) => sum + line.quantity, 0),
    ),
    gift: logged('gift', (order: string) => `gift:${order}`),
    plain: logged('plain', (units: number) => `plain:${units}`),
    collect: logged('collect', (labels: typeof Labels.Type) =>
      labels.map((label) => label.tracking),
    ),
  })

  return {
    log,
    Root,
    RootImplementation,
    Ship,
    served: {
      workflows: [Root],
      implementations: [
        RootImplementation,
        ShipImplementation,
        ScreenImplementation,
        ReserveImplementation,
      ],
    },
  }
}

const order = {
  id: 'o-1',
  gift: false,
  lines: [
    { sku: 'a', quantity: 2 },
    { sku: 'b', quantity: 3 },
    { sku: 'c', quantity: 1 },
  ],
}

describe('activities, parallel and maps', () => {
  it('builds every node without calling a handler or computing a value', () => {
    const { log, Root, Ship } = author()

    expect(log).toEqual([])
    expect(Root.workflows.map(({ name }) => name)).toEqual([
      'fulfillment',
      'parcel.ship',
    ])
    expect(Root.tasks.map(({ name }) => name)).toEqual([
      'order.screen',
      'stock.reserve',
    ])
    expect(serializeWorkflowGraph(Ship).nodes).toEqual([
      { name: 'label', kind: 'activity', title: 'Label' },
    ])
    expect(log).toEqual([])
  })

  it('builds the program the engine runs, and the graph a frontend receives', () => {
    const { RootImplementation, Root } = author()

    expect(shape(programOf(RootImplementation))).toEqual({
      kind: 'workflow',
      name: 'fulfillment',
      steps: [
        {
          name: 'checks',
          kind: 'parallel',
          members: {
            units: {
              kind: 'activity',
              execute: 'function',
              input: 'function',
              retry: { attempts: 2 },
              timeout: '5s',
            },
            risk: {
              kind: 'task',
              task: { name: 'order.screen' },
              input: 'function',
              timeout: '10s',
            },
          },
        },
        {
          name: 'reserve',
          kind: 'map',
          items: 'function',
          input: 'function',
          target: {
            kind: 'task',
            task: { name: 'stock.reserve' },
            retry: { attempts: 2 },
            timeout: '20s',
          },
          concurrency: 2,
        },
        {
          name: 'ship',
          kind: 'map',
          items: 'function',
          input: 'function',
          target: {
            kind: 'workflow',
            workflow: { name: 'parcel.ship' },
            cancellation: 'detach',
          },
        },
        {
          name: 'wrap',
          kind: 'branch',
          select: 'function',
          cases: {
            gift: { kind: 'activity', execute: 'function', input: 'function' },
            plain: {
              kind: 'activity',
              execute: 'function',
              input: 'function',
              timeout: '1s',
            },
          },
        },
        {
          name: 'collect',
          kind: 'activity',
          execute: 'function',
          input: 'function',
          retry: { attempts: 3 },
          timeout: '15s',
        },
      ],
      result: 'function',
    })
    expect(serializeWorkflowGraph(Root)).toEqual({
      name: 'fulfillment',
      nodes: [
        {
          name: 'checks',
          kind: 'parallel',
          title: 'Checks',
          cases: [
            { key: 'units', kind: 'activity', description: 'Counts the units' },
            {
              key: 'risk',
              kind: 'task',
              target: { kind: 'task', name: 'order.screen' },
            },
          ],
        },
        {
          name: 'reserve',
          kind: 'mapTask',
          description: 'Reserves every line',
          target: { kind: 'task', name: 'stock.reserve' },
        },
        {
          name: 'ship',
          kind: 'mapWorkflow',
          title: 'Ship',
          target: { kind: 'workflow', name: 'parcel.ship' },
        },
        {
          name: 'wrap',
          kind: 'branch',
          cases: [
            { key: 'gift', kind: 'activity', title: 'Gift' },
            { key: 'plain', kind: 'activity' },
          ],
        },
        {
          name: 'collect',
          kind: 'activity',
          title: 'Collect',
          description: 'Lists the tracking codes',
        },
      ],
    })
  })

  it.effect.each([
    { gift: false, note: 'plain:6', ran: 'plain', skipped: 'gift' },
    { gift: true, note: 'gift:o-1', ran: 'gift', skipped: 'plain' },
  ])(
    'runs every node and only the $ran activity case',
    ({ gift, note, ran, skipped }) =>
      Effect.gen(function* () {
        const { log, Root, served } = author()

        const records = yield* serve(served).run(Root, {
          ...order,
          gift,
        })

        expect(records.run).toMatchObject({
          status: 'completed',
          output: {
            order: 'o-1',
            units: 6,
            risk: 'low',
            tracking: ['o-1/a', 'o-1/b', 'o-1/c'],
            note,
          },
        })
        expect(
          records.nodes.map(({ name, status, selectedCase }) => ({
            name,
            status,
            selectedCase,
          })),
        ).toEqual([
          { name: 'checks', status: 'completed', selectedCase: undefined },
          { name: 'reserve', status: 'completed', selectedCase: undefined },
          { name: 'ship', status: 'completed', selectedCase: undefined },
          { name: 'wrap', status: 'completed', selectedCase: ran },
          { name: 'collect', status: 'completed', selectedCase: undefined },
        ])

        const steps = log.map(([step]) => step)
        expect(steps).toContain(ran)
        expect(steps).not.toContain(skipped)
        // Each value was computed and each handler ran once per unit of work.
        expect(steps.toSorted()).toEqual(
          [
            'units input',
            'units',
            'screen',
            'items',
            'item input',
            'item input',
            'item input',
            'reserve',
            'reserve',
            'reserve',
            'label',
            'label',
            'label',
            'select',
            ran,
            'collect',
          ].toSorted(),
        )

        const inputs = Object.fromEntries(log)
        // Handlers see decoded values; the parallel output is keyed by member.
        expect(inputs.units).toEqual(order.lines)
        expect(inputs.screen).toBe('o-1')
        expect(inputs[ran]).toBe(gift ? 'o-1' : 6)
        expect(inputs.collect).toEqual([
          { sku: 'a', tracking: 'o-1/a' },
          { sku: 'b', tracking: 'o-1/b' },
          { sku: 'c', tracking: 'o-1/c' },
        ])
        expect(log.filter(([step]) => step === 'label')).toEqual([
          ['label', { order: 'o-1', sku: 'a', bin: 'bin-2' }],
          ['label', { order: 'o-1', sku: 'b', bin: 'bin-3' }],
          ['label', { order: 'o-1', sku: 'c', bin: 'bin-1' }],
        ])

        // Records hold the schemas' encodings: quantities and units as strings.
        expect(node(records, 'checks')?.output).toEqual({
          units: '6',
          risk: 'low',
        })
        expect(node(records, 'reserve')?.input).toEqual([
          { sku: 'a', quantity: '2' },
          { sku: 'b', quantity: '3' },
          { sku: 'c', quantity: '1' },
        ])
      }),
  )

  it.effect(
    'runs the documented fulfillment example with the worker services',
    () =>
      Effect.gen(function* () {
        const context = Context.make(Carriers, {
          book: (order, sku) => Effect.succeed(`${order}-${sku}`),
        })
        const outputs: unknown[] = []

        for (const gift of [false, true]) {
          const records = yield* serve(
            {
              workflows: [Fulfillment],
              implementations: FulfillmentImplementations,
            },
            context,
          ).run(Fulfillment, { ...order, gift })
          outputs.push(records.run.output)
        }

        const shared = {
          order: 'o-1',
          units: 6,
          risk: 'low',
          tracking: ['o-1-a', 'o-1-b', 'o-1-c'],
        }
        expect(outputs).toEqual([
          { ...shared, note: '6 units' },
          { ...shared, note: 'gift receipt for o-1' },
        ])
      }),
  )

  it.effect(
    'gives a frontend the whole graph and one run`s state as plain JSON',
    () =>
      Effect.gen(function* () {
        const graph = serializeWorkflowGraph(Fulfillment)

        expect(JSON.parse(JSON.stringify(graph))).toEqual({
          name: 'fulfillment',
          nodes: [
            {
              name: 'checks',
              kind: 'parallel',
              cases: [
                { key: 'units', kind: 'activity' },
                {
                  key: 'risk',
                  kind: 'task',
                  target: { kind: 'task', name: 'fulfillment.screen' },
                },
              ],
            },
            {
              name: 'reserve',
              kind: 'mapTask',
              target: { kind: 'task', name: 'fulfillment.reserve' },
            },
            {
              name: 'ship',
              kind: 'mapWorkflow',
              target: { kind: 'workflow', name: 'fulfillment.ship' },
            },
            {
              name: 'wrap',
              kind: 'branch',
              cases: [
                { key: 'gift', kind: 'activity' },
                { key: 'plain', kind: 'activity' },
              ],
            },
          ],
        })

        const context = Context.make(Carriers, {
          book: (order, sku) => Effect.succeed(`${order}-${sku}`),
        })
        const engine = serve(
          {
            workflows: [Fulfillment],
            implementations: FulfillmentImplementations,
          },
          context,
        )
        const records: RunRecords = JSON.parse(
          JSON.stringify(
            yield* engine.run(Fulfillment, { ...order, gift: true }),
          ),
        )
        const units = (name: string) =>
          records.children.filter(({ nodeName }) => nodeName === name)

        // The graph keeps both cases; the run says which one it took.
        expect(
          records.nodes.map(({ name, status, selectedCase }) => [
            name,
            status,
            selectedCase,
          ]),
        ).toEqual([
          ['checks', 'completed', undefined],
          ['reserve', 'completed', undefined],
          ['ship', 'completed', undefined],
          ['wrap', 'completed', 'gift'],
        ])
        // A map is one node of the graph and one child run per item of the run.
        const runs = new Map(
          engine.inspect.runs().map(({ run }) => [run.id, run.name]),
        )
        expect(
          units('ship').map(({ childKey, status, childRunId }) => [
            childKey,
            status,
            runs.get(childRunId!),
          ]),
        ).toEqual([
          ['item:0', 'completed', 'fulfillment.ship'],
          ['item:1', 'completed', 'fulfillment.ship'],
          ['item:2', 'completed', 'fulfillment.ship'],
        ])
        // Members are in the order the graph's `cases` declare them.
        expect(units('checks').map(({ childKey }) => childKey)).toEqual([
          'member:units',
          'member:risk',
        ])
        expect(units('wrap').map(({ childKey }) => childKey)).toEqual([
          'case:gift',
        ])
      }),
  )
})

describe('parallel settlement', () => {
  function author() {
    const calls = { card: 0, stock: 0, audit: 0, after: 0 }

    const Stock = Task.make('stock', text)
    const StockImplementation = Stock.implement((input) =>
      Effect.sync(() => {
        calls.stock++
        return `stock:${input}`
      }),
    )
    const Audit = StaticWorkflow.make(
      'audit',
      {
        ...text,
        activities: {
          record: Activity.make({
            input: Schema.String,
            output: Schema.String,
          }),
        },
      },
      function* (w) {
        return yield* w.record({ input: w.input })
      },
    )
    const AuditImplementation = Audit.implement({
      record: (input) =>
        Effect.sync(() => {
          calls.audit++
          return `audit:${input}`
        }),
    })
    const After = Task.make('after', text)
    const AfterImplementation = After.implement((input) =>
      Effect.sync(() => {
        calls.after++
        return input
      }),
    )

    const flow = (fail: boolean) => {
      const Flow = StaticWorkflow.make(
        'flow',
        {
          ...text,
          activities: {
            card: Activity.make({
              input: Schema.String,
              output: Schema.String,
            }),
          },
          uses: { stock: Stock, audit: Audit, after: After },
        },
        function* (w) {
          const all = yield* w.parallel('all', {
            members: (p) => ({
              card: p.card({ input: w.input }),
              stock: p.stock({ input: w.input }),
              audit: p.audit({ input: w.input }),
            }),
          })

          return yield* w.after({
            input: Effect.map(all, (members) =>
              Object.values(members).join(' '),
            ),
          })
        },
      )
      const FlowImplementation = Flow.implement({
        card: (input) =>
          Effect.suspend(() => {
            calls.card++
            return fail
              ? Effect.fail(new Error('card declined'))
              : Effect.succeed(`card:${input}`)
          }),
      })
      const engine = serve({
        workflows: [Flow],
        implementations: [
          FlowImplementation,
          StockImplementation,
          AuditImplementation,
          AfterImplementation,
        ],
      })
      return { Flow, engine }
    }

    return { calls, flow }
  }

  it.effect('settles every member before failing', () =>
    Effect.gen(function* () {
      const { calls, flow } = author()
      const { Flow, engine } = flow(true)

      const failed = yield* engine.run(Flow, 'o-1')

      // The failure does not stop its siblings, and nothing later runs.
      expect(failed.run).toMatchObject({
        status: 'failed',
        error: { message: 'card declined' },
      })
      expect(failed.nodes.map(({ name, status }) => [name, status])).toEqual([
        ['all', 'failed'],
      ])
      expect(calls).toEqual({ card: 1, stock: 1, audit: 1, after: 0 })
      expect(
        failed.children.map(({ childKey, status }) => [childKey, status]),
      ).toEqual([
        ['member:card', 'failed'],
        ['member:stock', 'completed'],
        ['member:audit', 'completed'],
      ])
    }),
  )

  it.effect('hands every member`s output to the next step, by key', () =>
    Effect.gen(function* () {
      const { calls, flow } = author()
      const { Flow, engine } = flow(false)

      const records = yield* engine.run(Flow, 'o-1')

      expect(records.run).toMatchObject({
        status: 'completed',
        output: 'card:o-1 stock:o-1 audit:o-1',
      })
      expect(calls).toEqual({ card: 1, stock: 1, audit: 1, after: 1 })
    }),
  )

  it.effect('retries an activity under the policy its step declares', () =>
    Effect.gen(function* () {
      const attempts = { count: 0 }
      const Flow = StaticWorkflow.make(
        'flaky',
        {
          ...text,
          activities: {
            step: Activity.make({
              input: Schema.String,
              output: Schema.String,
            }),
          },
        },
        function* (w) {
          return yield* w.step({ input: w.input, retry: { attempts: 2 } })
        },
      )
      const FlowImplementation = Flow.implement({
        step: (input) =>
          Effect.suspend(() =>
            ++attempts.count === 1
              ? Effect.fail(new Error('first attempt failed'))
              : Effect.succeed(input.toUpperCase()),
          ),
      })

      const records = yield* serve({
        workflows: [Flow],
        implementations: [FlowImplementation],
      }).run(Flow, 'paid')

      expect(records.run).toMatchObject({ status: 'completed', output: 'PAID' })
      expect(attempts.count).toBe(2)
    }),
  )
})

describe('maps', () => {
  const Numbers = Schema.Array(Schema.NumberFromString)
  const Doubled = Schema.Struct({
    values: Schema.Array(Schema.Number),
    runs: Schema.Number,
  })

  /** Doubles each number; a `flaky` number fails the first time it is seen. */
  function author(
    options: { concurrency?: number; retry?: { attempts: number } } = {},
    flaky: readonly number[] = [],
  ) {
    const calls: number[] = []
    const computed = { items: 0, input: [] as [item: number, index: number][] }
    const failed = new Set<number>()

    const Double = Task.make('double', {
      pool: 'test',
      input: Schema.NumberFromString,
      output: Schema.Number,
    })
    const DoubleImplementation = Double.implement((value) =>
      Effect.suspend(() => {
        calls.push(value)
        if (!flaky.includes(value) || failed.has(value)) {
          return Effect.succeed(value * 2)
        }

        failed.add(value)
        return Effect.fail(new Error(`cannot double ${value}`))
      }),
    )
    const Flow = StaticWorkflow.make(
      'doubling',
      {
        pool: 'test',
        input: Numbers,
        output: Doubled,
        activities: {
          collect: Activity.make({
            input: Schema.Array(Schema.Number),
            output: Doubled,
          }),
        },
        uses: { double: Double },
      },
      function* (w) {
        const doubled = yield* w.double.map({
          ...options,
          name: 'each',
          item: Schema.NumberFromString,
          items: Effect.map(w.input, (numbers) => {
            computed.items++
            return numbers
          }),
          input: (item, index) =>
            Effect.sync(() => {
              computed.input.push([item, index])
              return item
            }),
        })

        return yield* w.collect({
          input: Effect.map(doubled, ({ items }) =>
            items.map(({ output }) => output),
          ),
        })
      },
    )
    const FlowImplementation = Flow.implement({
      collect: (values) => Effect.succeed({ values, runs: values.length }),
    })
    const engine = serve({
      workflows: [Flow],
      implementations: [FlowImplementation, DoubleImplementation],
    })

    return { calls, computed, Flow, engine }
  }

  it.effect('completes an empty map and runs the steps after it', () =>
    Effect.gen(function* () {
      const { calls, computed, Flow, engine } = author()

      const records = yield* engine.run(Flow, [])

      expect(records.run).toMatchObject({
        status: 'completed',
        output: { values: [], runs: 0 },
      })
      expect(node(records, 'each')).toMatchObject({
        status: 'completed',
        input: [],
        output: { items: [] },
      })
      expect(calls).toEqual([])
      expect(computed).toEqual({ items: 1, input: [] })
    }),
  )

  it.effect(
    'starts at most `concurrency` items at once and lists outputs by index',
    () =>
      Effect.gen(function* () {
        const { calls, computed, Flow, engine } = author({ concurrency: 2 })
        const run = yield* engine.start(Flow, [5, 4, 3, 2, 1])
        const started: number[] = []

        for (let round = 0; round < 3; round++) {
          yield* engine.pass
          yield* engine.execute
          started.push(calls.length)
        }
        const records = yield* engine.drain(run.id)

        // Two per pass: an item starts only once a slot is free.
        expect(started).toEqual([2, 4, 5])
        expect(calls).toEqual([5, 4, 3, 2, 1])
        expect(computed).toEqual({
          items: 1,
          input: [
            [5, 0],
            [4, 1],
            [3, 2],
            [2, 3],
            [1, 4],
          ],
        })
        expect(records.run.output).toEqual({
          values: [10, 8, 6, 4, 2],
          runs: 5,
        })

        // Items are stored encoded, each beside its index and its own run.
        expect(node(records, 'each')?.output).toEqual({
          items: [5, 4, 3, 2, 1].map((item, index) => ({
            item: `${item}`,
            index,
            runId: records.children[index]?.childRunId,
            output: item * 2,
          })),
        })
      }),
  )

  it.effect('keeps item order when a retried item finishes last', () =>
    Effect.gen(function* () {
      const { calls, Flow, engine } = author({ retry: { attempts: 2 } }, [7])

      const records = yield* engine.run(Flow, [7, 8, 9])

      expect(calls).toEqual([7, 8, 9, 7])
      expect(records.run.output).toEqual({ values: [14, 16, 18], runs: 3 })
    }),
  )

  it.effect('settles every item before failing', () =>
    Effect.gen(function* () {
      const { calls, computed, Flow, engine } = author({}, [2])

      const failed = yield* engine.run(Flow, [1, 2, 3])

      expect(failed.run).toMatchObject({
        status: 'failed',
        error: { message: 'cannot double 2' },
      })
      expect(calls).toEqual([1, 2, 3])
      expect(failed.children.map(({ status }) => status)).toEqual([
        'completed',
        'failed',
        'completed',
      ])
      expect(computed.items).toBe(1)
      expect(computed.input).toHaveLength(3)
    }),
  )

  it.effect('starts one child workflow per item', () =>
    Effect.gen(function* () {
      const Shout = StaticWorkflow.make(
        'shout',
        {
          ...text,
          activities: {
            upper: Activity.make({
              input: Schema.String,
              output: Schema.String,
            }),
          },
        },
        function* (w) {
          return yield* w.upper({ input: w.input })
        },
      )
      const ShoutImplementation = Shout.implement({
        upper: (input) => Effect.succeed(input.toUpperCase()),
      })
      const Flow = StaticWorkflow.make(
        'shouting',
        {
          pool: 'test',
          input: Schema.Array(Schema.String),
          output: Schema.String,
          uses: { shout: Shout },
        },
        function* (w) {
          const shouted = yield* w.shout.map({
            name: 'each',
            item: Schema.String,
            items: w.input,
            input: (word, index) =>
              Effect.map(
                w.input,
                (words) => `${index + 1}/${words.length} ${word}`,
              ),
          })

          return Effect.map(shouted, ({ items }) =>
            items.map(({ output }) => output).join(', '),
          )
        },
      )
      const served = {
        workflows: [Flow],
        implementations: [ShoutImplementation],
      }
      const engine = serve(served)

      const records = yield* engine.run(Flow, ['a', 'b'])

      expect(Flow.workflows).toEqual([Flow, Shout])
      const registry = serving(served)
      expect(registry.tasks).toEqual([])
      expect(
        registry.workflows.map((route) => registry.workflow(route)),
      ).toEqual([programOf(Flow), programOf(ShoutImplementation)])
      expect(records.run.output).toBe('1/2 A, 2/2 B')
      expect(
        engine.inspect
          .runs()
          .filter(({ run }) => run.name === 'shout')
          .map(({ run }) => [run.input, run.status]),
      ).toEqual([
        ['1/2 a', 'completed'],
        ['2/2 b', 'completed'],
      ])
    }),
  )
})

describe('node misuse', () => {
  const Echo = Task.make('echo', text)
  const EchoImplementation = Echo.implement((input) => Effect.succeed(input))
  const echoing = { ...text, uses: { echo: Echo } }
  const echo = { input: Schema.String, output: Schema.String }
  const handler = (input: string) => Effect.succeed(input)

  it('rejects a parallel member that was not built by the members builder', () => {
    expect(() =>
      StaticWorkflow.make('rooted', echoing, function* (w) {
        yield* w.parallel('both', {
          // @ts-expect-error A step plan is not a member.
          members: () => ({ only: w.echo({ name: 'step', input: w.input }) }),
        })
        return w.input
      }),
    ).toThrow(
      'Parallel member [rooted.both.only] must be built with the members builder',
    )
  })

  it('rejects member keys and map options the engine rejects', () => {
    expect(() =>
      StaticWorkflow.make('reserved', echoing, function* (w) {
        yield* w.parallel('both', {
          members: (p) => ({ constructor: p.echo({ input: w.input }) }),
        })
        return w.input
      }),
    ).toThrow('Workflow parallel member key cannot be "constructor": both')
    expect(() =>
      StaticWorkflow.make('unbounded', echoing, function* (w) {
        yield* w.echo.map({
          name: 'each',
          item: Schema.String,
          items: Effect.succeed([]),
          input: (item) => Effect.succeed(item),
          concurrency: 0,
        })
        return w.input
      }),
    ).toThrow('Map node concurrency must be a positive integer')
  })

  it('rejects a computed `__proto__` member key without calling its handler', () => {
    let calls = 0

    // Only a computed key makes `__proto__` an own property of the literal.
    expect(() =>
      StaticWorkflow.make(
        'reserved',
        { ...text, activities: { echo: Activity.make(echo) } },
        function* (w) {
          yield* w.parallel('both', {
            members: (p) => ({ ['__proto__']: p.echo({ input: w.input }) }),
          })
          return w.input
        },
      ).implement({
        echo: (input) => Effect.sync(() => `${input}:${++calls}`),
      }),
    ).toThrow('Workflow parallel member key cannot be "__proto__": both')
    expect(calls).toBe(0)
  })

  it('rejects an activity without a source or a handler', () => {
    expect(() =>
      StaticWorkflow.make(
        'sourceless',
        { ...text, activities: { step: Activity.make(echo) } },
        function* (w) {
          // @ts-expect-error An activity declares where its input comes from.
          return yield* w.step({})
        },
      ),
    ).toThrow(
      '[sourceless.step] needs a reference or an Effect computed from references, received undefined',
    )
    const Idle = StaticWorkflow.make(
      'idle',
      { ...text, activities: { only: Activity.make(echo) } },
      function* (w) {
        return yield* w.branch('choice', {
          select: Effect.succeed('only' as const),
          cases: (p) => ({ only: p.only({ input: w.input }) }),
        })
      },
    )
    // The handler is the implementation's: it is refused where it is given.
    expect(() =>
      // @ts-expect-error An activity declares its handler.
      Idle.implement({ only: undefined }),
    ).toThrow('Missing activity handler [idle.only]')
  })

  it('rejects a map without its items or its item input', () => {
    expect(() =>
      StaticWorkflow.make('itemless', echoing, function* (w) {
        // @ts-expect-error A map declares its items.
        yield* w.echo.map<string>({
          name: 'each',
          item: Schema.String,
          input: (item) => Effect.succeed(item),
        })
        return w.input
      }),
    ).toThrow(
      '[itemless.each] needs a reference or an Effect computed from references, received undefined',
    )
    expect(() =>
      StaticWorkflow.make('inputless', echoing, function* (w) {
        // @ts-expect-error A map declares each item's input.
        yield* w.echo.map({
          name: 'each',
          item: Schema.String,
          items: Effect.succeed([]),
        })
        return w.input
      }),
    ).toThrow(
      '[inputless.each] needs an input callback for its items, received undefined',
    )
  })

  it('rejects a step declared without one of its schemas', () => {
    expect(() =>
      StaticWorkflow.make('schemaless', echoing, function* (w) {
        // @ts-expect-error A map declares the schema of its items.
        yield* w.echo.map({
          name: 'each',
          items: Effect.succeed([]),
          input: (_item, index) => Effect.succeed(`${index}`),
        })
        return w.input
      }),
    ).toThrow('Missing schema for map item [schemaless.each]')
    expect(() =>
      StaticWorkflow.make(
        'schemaless',
        {
          ...text,
          activities: {
            step: Activity.make({
              ...echo,
              // @ts-expect-error An activity declares the schema of its output.
              output: undefined,
            }),
          },
        },
        function* (w) {
          yield* w.step({ input: w.input })
          return w.input
        },
      ),
    ).toThrow('Missing schema for activity output [schemaless.step]')
  })

  it('rejects another workflow`s reference in any new construct', () => {
    function build(inner: (outer: string) => unknown) {
      return () =>
        StaticWorkflow.make('outer', echoing, function* (w) {
          const first = yield* w.echo({ name: 'first', input: w.input })
          // The reference is smuggled past the types on purpose.
          inner(first as unknown as string)
          return first
        })
    }
    const foreign = (label: string) =>
      `Reference [outer.first] belongs to another workflow and cannot be read in [${label}]`
    const stepping = { ...echoing, activities: { step: Activity.make(echo) } }

    expect(
      build((first) =>
        StaticWorkflow.make('inner', stepping, function* (w) {
          // @ts-expect-error A value is not a reference.
          return yield* w.step({ input: first })
        }),
      ),
    ).toThrow(foreign('inner.step'))
    expect(
      build((first) =>
        StaticWorkflow.make('inner', stepping, function* (w) {
          yield* w.parallel('both', {
            members: (p) => ({
              // @ts-expect-error A value is not a reference.
              one: p.step({ input: first }),
            }),
          })
          return w.input
        }),
      ),
    ).toThrow(foreign('inner.both.one'))
    expect(
      build((first) =>
        StaticWorkflow.make('inner', echoing, function* (w) {
          yield* w.echo.map({
            name: 'each',
            item: Schema.String,
            // @ts-expect-error A value is not a reference.
            items: first,
            input: (item) => Effect.succeed(item),
          })
          return w.input
        }),
      ),
    ).toThrow(foreign('inner.each'))
    expect(
      build((first) =>
        StaticWorkflow.make('inner', echoing, function* (w) {
          yield* w.branch('choice', {
            // @ts-expect-error A value is not a reference.
            select: first,
            cases: (p) => ({ only: p.echo({ input: w.input }) }),
          })
          return w.input
        }),
      ),
    ).toThrow(foreign('inner.choice'))
  })

  it.effect.each([
    {
      name: 'a parallel member',
      message:
        'Reference [late.second] is produced after [late.both.one] and cannot be read there',
      build: () => {
        const Flow = StaticWorkflow.make(
          'late',
          { ...echoing, activities: { one: Activity.make(echo) } },
          function* (w) {
            // Built before `second` exists, so only a run can tell.
            yield* w.parallel('both', {
              members: (p) => ({
                one: p.one({ input: Effect.suspend(() => second) }),
              }),
            })
            const second = yield* w.echo({ name: 'second', input: w.input })
            return second
          },
        )
        return serve({
          workflows: [Flow],
          implementations: [
            Flow.implement({ one: handler }),
            EchoImplementation,
          ],
        }).run(Flow, 'x')
      },
    },
    {
      name: 'a map item input',
      message:
        'Reference [late.second] is produced after [late.each] and cannot be read there',
      build: () => {
        const Flow = StaticWorkflow.make('late', echoing, function* (w) {
          yield* w.echo.map({
            name: 'each',
            item: Schema.String,
            items: Effect.map(w.input, (value) => [value]),
            // A bare reference, but returned by a callback only a run calls.
            input: () => second,
          })
          const second = yield* w.echo({ name: 'second', input: w.input })
          return second
        })
        return serve({
          workflows: [Flow],
          implementations: [EchoImplementation],
        }).run(Flow, 'x')
      },
    },
  ])('fails the run when $name reads a later step', ({ build, message }) =>
    Effect.gen(function* () {
      const records = yield* build()

      expect(records.run).toMatchObject({
        status: 'failed',
        error: { message },
      })
    }),
  )
})
