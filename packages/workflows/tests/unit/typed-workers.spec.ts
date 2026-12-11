import { describe, expect, expectTypeOf, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schema from 'effect/Schema'

import type {
  DefinitionConflict,
  StorageError,
  Store,
} from '../../src/index.ts'
import {
  CleanupTimeout,
  Client,
  schedule,
  StaticWorkflow,
  Task,
  Worker,
} from '../../src/index.ts'
import {
  Billing,
  BillingImplementations,
  CreateInvoiceImplementation,
  ManualBilling,
  Payments,
  RecordPaymentImplementation,
  RequestApprovalImplementation,
} from '../fixtures/billing.ts'
import {
  Carriers,
  Fulfillment,
  FulfillmentImplementations,
  FulfillmentImplementation,
  ReserveImplementation,
  ScreenImplementation,
  Ship,
  ShipImplementation,
} from '../fixtures/fulfillment.ts'
import { elapse, idle } from '../support.ts'
import { deployment } from '../typed-support.ts'

// Roots: every child workflow and task they can start is served with them.
const billing = {
  workflows: [Billing],
  implementations: BillingImplementations,
}
const fulfillment = {
  workflows: [Fulfillment],
  implementations: FulfillmentImplementations,
}

const options = { pollMs: 1_000, concurrency: 4 }

const payments = Effect.provideService(Payments, {
  charge: (invoice, cents) => Effect.succeed(`card for ${invoice}: ${cents}`),
})
const carriers = Effect.provideService(Carriers, {
  book: (order, sku) => Effect.succeed(`trk-${order}-${sku}`),
})

describe('the services a worker requires', () => {
  it('are those of the handlers its pool runs', () => {
    // No task or workflow of the `billing` pool has a handler that needs any.
    expectTypeOf(
      Worker.execution({ ...billing, pool: 'billing' }),
    ).toEqualTypeOf<
      Effect.Effect<never, CleanupTimeout | StorageError, Store>
    >()
    expectTypeOf(
      Worker.execution({ ...billing, pool: 'payments' }),
    ).toEqualTypeOf<
      Effect.Effect<never, CleanupTimeout | StorageError, Store | Payments>
    >()

    // An activity runs on its workflow's pool: `label` is Ship's, not
    // Fulfillment's, though only Fulfillment starts it.
    expectTypeOf(
      Worker.execution({ ...fulfillment, pool: 'fulfillment' }),
    ).toEqualTypeOf<
      Effect.Effect<never, CleanupTimeout | StorageError, Store>
    >()
    expectTypeOf(
      Worker.execution({ ...fulfillment, pool: 'shipping' }),
    ).toEqualTypeOf<
      Effect.Effect<never, CleanupTimeout | StorageError, Store | Carriers>
    >()
  })

  it('are those of every handler when the worker names no pool', () => {
    expectTypeOf(Worker.execution(billing)).toEqualTypeOf<
      Effect.Effect<never, CleanupTimeout | StorageError, Store | Payments>
    >()
    expectTypeOf(
      Worker.execution({
        workflows: [...billing.workflows, ...fulfillment.workflows],
        implementations: [
          ...billing.implementations,
          ...fulfillment.implementations,
        ],
      }),
    ).toEqualTypeOf<
      Effect.Effect<
        never,
        CleanupTimeout | StorageError,
        Store | Payments | Carriers
      >
    >()
  })

  it('count every declaration for a pool the types cannot tell', () => {
    const pool: string = 'payments'
    expectTypeOf(Worker.execution({ ...billing, pool })).toEqualTypeOf<
      Effect.Effect<never, CleanupTimeout | StorageError, Store | Payments>
    >()

    // A contract whose pool is only `string` to the types: its handler's
    // services count for every pool.
    const erasedPool: string = 'shipping'
    const Erased = Task.make('erased', {
      pool: erasedPool,
      input: Schema.String,
      output: Schema.String,
    })
    const ErasedImplementation = Erased.implement((order) =>
      Effect.flatMap(Carriers, (carriers) => carriers.book(order, 'erased')),
    )
    expectTypeOf(
      Worker.execution({
        tasks: [Erased],
        implementations: [ErasedImplementation],
        pool: 'payments',
      }),
    ).toEqualTypeOf<
      Effect.Effect<never, CleanupTimeout | StorageError, Store | Carriers>
    >()
  })

  it('leave out the scope of an attempt, which the worker gives a handler', () => {
    const Scoped = Task.make('scoped', {
      pool: 'io',
      input: Schema.String,
      output: Schema.String,
    })
    const ScopedImplementation = Scoped.implement((text) =>
      Effect.acquireRelease(Effect.succeed(text), () => Effect.void),
    )
    expectTypeOf(
      Worker.execution({
        tasks: [Scoped],
        implementations: [ScopedImplementation],
      }),
    ).toEqualTypeOf<
      Effect.Effect<never, CleanupTimeout | StorageError, Store>
    >()
  })

  it('must be provided before the worker can run', () => {
    const needsStore = (
      worker: Effect.Effect<
        never,
        CleanupTimeout | DefinitionConflict | StorageError,
        Store
      >,
    ) => worker

    needsStore(Worker.coordinator({ workflows: billing.workflows }))
    needsStore(Worker.execution({ ...billing, pool: 'billing' }))
    needsStore(payments(Worker.execution({ ...billing, pool: 'payments' })))
    // @ts-expect-error ChargeCard runs on `payments` and requires Payments.
    needsStore(Worker.execution({ ...billing, pool: 'payments' }))
    // @ts-expect-error Without a pool the worker runs ChargeCard too.
    needsStore(Worker.execution(billing))
    needsStore(
      // @ts-expect-error Ship's activity runs on `shipping` and requires Carriers.
      Worker.execution({
        workflows: [Ship],
        implementations: [ShipImplementation],
        pool: 'shipping',
      }),
    )
    needsStore(
      // @ts-expect-error Payments is not what Ship's activity requires.
      payments(
        Worker.execution({
          workflows: [Ship],
          implementations: [ShipImplementation],
        }),
      ),
    )
  })
})

describe('typed workers', () => {
  it.effect(
    'run billing through the client, each pool its own handlers',
    () => {
      const { provide, inspect } = deployment()
      const summary = { order: 'o-1', invoice: 'inv-o-1' }

      return provide(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            Worker.coordinator({ ...billing, ...options }),
          )
          yield* Effect.forkScoped(
            Worker.execution({ ...billing, pool: 'billing', ...options }),
          )
          const manual = yield* Client.start(Billing, {
            id: 'o-1',
            mode: 'manual',
            cents: 500,
          })
          const automatic = yield* Client.start(Billing, {
            id: 'o-2',
            mode: 'automatic',
            cents: 900,
          })
          yield* elapse(10_000)

          // Every handler of the manual case is of the `billing` pool.
          expect((yield* Client.get(manual.id))!.run).toMatchObject({
            status: 'completed',
            output: { ...summary, paidBy: 'finance' },
          })
          // ChargeCard is not: its attempt waits for a worker of its pool.
          expect((yield* Client.get(automatic.id))!.run.status).toBe('waiting')
          expect(inspect.queue()).toMatchObject([
            {
              command: { kind: 'runTask', name: 'billing.charge' },
              deliveries: 0,
            },
          ])

          yield* Effect.forkScoped(
            payments(
              Worker.execution({ ...billing, pool: 'payments', ...options }),
            ),
          )
          yield* elapse(10_000)
          expect((yield* Client.get(automatic.id))!.run).toMatchObject({
            status: 'completed',
            output: {
              order: 'o-2',
              invoice: 'inv-o-2',
              paidBy: 'card for inv-o-2: 900',
            },
          })
          expect(inspect.queue()).toHaveLength(0)
        }),
      )
    },
  )

  it.effect(
    'run fulfillment through the client, an activity on its workflow`s pool',
    () => {
      const { provide, inspect } = deployment()
      const worker = (pool: string) =>
        Worker.execution({ ...fulfillment, pool, ...options })

      return provide(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            Worker.coordinator({ ...fulfillment, ...options }),
          )
          for (const pool of ['fulfillment', 'risk', 'warehouse']) {
            yield* Effect.forkScoped(carriers(worker(pool)))
          }
          const run = yield* Client.start(Fulfillment, {
            id: 'o-7',
            gift: false,
            lines: [
              { sku: 'a', quantity: 2 },
              { sku: 'b', quantity: 3 },
            ],
          })
          yield* elapse(10_000)

          // Everything but the labels, which are activities of Ship.
          expect((yield* Client.get(run.id))!.run.status).toBe('waiting')
          expect(inspect.queue()).toMatchObject([
            { command: { kind: 'runAttempt', name: 'fulfillment.ship' } },
            { command: { kind: 'runAttempt', name: 'fulfillment.ship' } },
          ])

          yield* Effect.forkScoped(carriers(worker('shipping')))
          yield* elapse(10_000)
          const done = (yield* Client.get(run.id))!.run
          expect(done).toMatchObject({
            status: 'completed',
            output: {
              order: 'o-7',
              units: 5,
              risk: 'low',
              tracking: ['trk-o-7-a', 'trk-o-7-b'],
              note: '5 units',
            },
          })
          // The lines were stored through their schema: quantities as text.
          expect(done.input).toMatchObject({
            lines: [
              { sku: 'a', quantity: '2' },
              { sku: 'b', quantity: '3' },
            ],
          })
        }),
      )
    },
  )

  it.effect('serve what they are given and what it can start', () => {
    const { provide } = deployment()

    return provide(
      Effect.gen(function* () {
        // The manual case alone: Billing is a root nobody advances here.
        yield* Effect.forkScoped(
          Worker.coordinator({ workflows: [ManualBilling], ...options }),
        )
        yield* Effect.forkScoped(
          payments(Worker.execution({ ...billing, ...options })),
        )
        const run = yield* Client.start(Billing, {
          id: 'o-1',
          mode: 'manual',
          cents: 1,
        })
        yield* elapse(10_000)

        const queued = (yield* Client.inspect(run.id))!
        expect(queued.detail.run.status).toBe('queued')
        expect(queued.detail.childRuns).toEqual([])

        // Billing as a root serves the manual case it can start as well.
        yield* Effect.forkScoped(
          Worker.coordinator({ workflows: [Billing], ...options }),
        )
        yield* idle
        yield* elapse(10_000)
        const done = (yield* Client.inspect(run.id))!
        expect(done.detail.run.status).toBe('completed')
        expect(done.detail.childRuns).toMatchObject([
          { name: 'billing.invoice', status: 'completed' },
          { name: 'billing.manual', status: 'completed' },
        ])
      }),
    )
  })

  it.effect(
    'served in one Effect, say what they left running when they are stopped',
    () => {
      const { provide, inspect } = deployment()
      let started = false
      const Stuck = Task.make('stuck', {
        pool: 'p',
        input: Schema.String,
        output: Schema.String,
      })
      const StuckImplementation = Stuck.implement(() =>
        Effect.uninterruptible(
          Effect.andThen(
            Effect.sync(() => (started = true)),
            Effect.never,
          ),
        ),
      )

      return provide(
        Effect.gen(function* () {
          const workers = yield* Effect.forkScoped(
            Worker.serve({
              tasks: [Stuck],
              implementations: [StuckImplementation],
              coordinator: options,
              execution: { ...options, cleanupTimeoutMs: 1_000 },
            }),
          )
          yield* Client.start(Stuck, 'a')
          yield* elapse(1_000)
          expect(started).toBe(true)

          yield* Effect.forkScoped(Fiber.interrupt(workers))
          yield* elapse(1_000, 100)

          // As an execution worker alone says it: whoever stopped them must
          // not take the store from under the handler that is still there.
          const ended = yield* Fiber.await(workers)
          expect(
            Exit.isFailure(ended) &&
              ended.cause.reasons.flatMap((reason) =>
                Cause.isFailReason(reason) ? [reason.error] : [],
              ),
          ).toStrictEqual([new CleanupTimeout({ timeoutMs: 1_000 })])
          expect(inspect.queue()).toMatchObject([{ claim: {} }])
        }),
      )
    },
  )

  it('refuse two declarations of one revision', () => {
    const copy = () => {
      const Twice = Task.make('twice', {
        pool: 'p',
        input: Schema.String,
        output: Schema.String,
      })
      return {
        Twice,
        TwiceImplementation: Twice.implement((input) => Effect.succeed(input)),
      }
    }
    const one = copy()
    const other = copy()

    expect(() =>
      Worker.execution({
        tasks: [one.Twice, other.Twice],
        implementations: [one.TwiceImplementation],
      }),
    ).toThrow('Task [twice] is registered twice for one revision')
    expect(() =>
      Worker.execution({
        tasks: [one.Twice, other.Twice],
        implementations: [one.TwiceImplementation, other.TwiceImplementation],
      }),
    ).toThrow('Implementations of [task [twice]] are given more than once')
  })
})

describe('checking what a deployment serves', () => {
  const io = { pool: 'test', input: Schema.String, output: Schema.String }
  const family = (revision?: string, taskRevision = revision) => {
    const Leaf = Task.make('registry.leaf', { ...io, revision: taskRevision })
    const LeafImplementation = Leaf.implement((input) => Effect.succeed(input))
    const Child = StaticWorkflow.make(
      'registry.child',
      { ...io, revision, uses: { leaf: Leaf } },
      function* (w) {
        yield* w.parallel('both', {
          members: (p) => ({ leaf: p.leaf({ input: w.input }) }),
        })
        return w.input
      },
    )
    const Parent = StaticWorkflow.make(
      'registry.parent',
      { ...io, revision, uses: { each: Child, work: Leaf } },
      function* (w) {
        yield* w.each.map({
          item: Schema.String,
          items: Effect.succeed([]),
          input: (item) => Effect.succeed(item),
        })
        return yield* w.work({ input: w.input })
      },
    )
    return { Leaf, LeafImplementation, Child, Parent }
  }

  it('accepts complete lists, several revisions of one name among them', () => {
    const generations = [family(), family('v1'), family('v2')]

    expect(() =>
      Worker.verify({
        workflows: generations.map(({ Parent }) => Parent),
        implementations: generations.map(
          ({ LeafImplementation }) => LeafImplementation,
        ),
        pools: ['test'],
      }),
    ).not.toThrow()
    expect(() => Worker.verify(billing)).not.toThrow()
    expect(() => Worker.verify(fulfillment)).not.toThrow()
    expect(() => Worker.verify({})).not.toThrow()
  })

  it('names the child workflows and tasks nothing implements', () => {
    const { Parent } = family()

    expect(() => Worker.verify({ workflows: [Parent] })).toThrow(
      'Contracts [task [registry.leaf]] have no implementation',
    )
    // A child workflow with activities needs its own implementation.
    expect(() =>
      Worker.verify({
        workflows: [Fulfillment],
        implementations: [
          FulfillmentImplementation,
          ScreenImplementation,
          ReserveImplementation,
        ],
      }),
    ).toThrow('Contracts [workflow [fulfillment.ship]] have no implementation')
    // A case of a branch counts though a run may never take it.
    expect(() =>
      Worker.verify({
        workflows: [Billing],
        implementations: [
          CreateInvoiceImplementation,
          RequestApprovalImplementation,
          RecordPaymentImplementation,
        ],
      }),
    ).toThrow('Contracts [task [billing.charge]] have no implementation')
  })

  it('takes a revision for what it is: another revision does not serve it', () => {
    const v1 = family('v1')
    const v2 = family('v2')

    expect(() =>
      Worker.verify({
        workflows: [v1.Parent, v2.Parent],
        implementations: [v2.LeafImplementation],
      }),
    ).toThrow('Contracts [task [registry.leaf@v1]] have no implementation')
  })

  it('refuses a contract or an implementation given twice', () => {
    const v1 = family('v1')

    expect(() =>
      Worker.verify({
        workflows: [v1.Parent, family('v1').Parent],
        implementations: [v1.LeafImplementation],
      }),
    ).toThrow(
      'Contracts [workflow [registry.parent@v1], workflow [registry.child@v1], task [registry.leaf@v1]] exist as more than one object',
    )
    expect(() =>
      Worker.verify({
        tasks: [v1.Leaf],
        implementations: [v1.LeafImplementation, v1.LeafImplementation],
      }),
    ).toThrow(
      'Implementations of [task [registry.leaf@v1]] are given more than once',
    )
  })

  it('takes only what a contract’s `.implement` returned', () => {
    const { Leaf, LeafImplementation, Child } = family()
    // A look-alike made by hand could pair a contract with another's
    // programs, which no check of what is served would see.
    const forged = { contract: Leaf, programs: LeafImplementation.programs }

    expect(() =>
      Worker.verify({ tasks: [Leaf], implementations: [forged] }),
    ).toThrow(
      'Workflow implementations must be what a contract’s `.implement` returns',
    )
    // What a workflow without activities carries is one the contract made,
    // so it is taken when given by hand.
    expect(() =>
      Worker.verify({
        workflows: [Child],
        implementations: [LeafImplementation, Child.builtIn!],
      }),
    ).not.toThrow()
  })

  it('refuses a reference to a copy of what is served', () => {
    const one = family()
    const copy = family()

    // `one.Parent` starts `one.Child` and `one.Leaf` by route, and the
    // served objects of those routes would read what it wrote.
    expect(() =>
      Worker.verify({
        workflows: [one.Parent, copy.Child],
        implementations: [one.LeafImplementation],
      }),
    ).toThrow(
      'Contracts [workflow [registry.child], task [registry.leaf]] exist as more than one object',
    )
    expect(() =>
      Worker.verify({
        tasks: [one.Leaf],
        implementations: [copy.LeafImplementation],
      }),
    ).toThrow(
      'Implementations of [task [registry.leaf]] were made from another object than the contract served',
    )
    // A static workflow may go unimplemented, but not implemented by a copy.
    expect(() =>
      Worker.verify({
        workflows: [one.Child],
        implementations: [one.LeafImplementation, copy.Child.implement({})],
      }),
    ).toThrow(
      'Implementations of [workflow [registry.child]] were made from another object than the contract served',
    )
  })

  it('holds what a schedule starts to what a step starts', () => {
    const { Leaf, LeafImplementation, Child, Parent } = family()
    const nightly = (runnable: typeof Leaf | typeof Child) =>
      schedule({ name: 'nightly', runnable, input: 'n', every: '1d' })

    expect(() =>
      Worker.verify({
        workflows: [Parent],
        implementations: [LeafImplementation],
        schedules: [nightly(Leaf), nightly(Child)],
        pools: ['test'],
      }),
    ).not.toThrow()
    // It fires whether or not any worker has code for its run.
    expect(() => Worker.verify({ schedules: [nightly(Leaf)] })).toThrow(
      'Contracts [task [registry.leaf]] referenced by schedules are not served',
    )
    expect(() =>
      Worker.verify({
        tasks: [Leaf],
        implementations: [LeafImplementation],
        schedules: [nightly(Child)],
      }),
    ).toThrow(
      'Contracts [workflow [registry.child]] referenced by schedules are not served',
    )
    const other = family()
    expect(() =>
      Worker.verify({
        tasks: [other.Leaf],
        implementations: [other.LeafImplementation],
        schedules: [nightly(Leaf)],
      }),
    ).toThrow(
      'Contracts [task [registry.leaf]] referenced by schedules are not served',
    )
    expect(() =>
      Worker.verify({
        tasks: [Leaf],
        implementations: [LeafImplementation],
        schedules: [nightly(Leaf)],
        pools: ['other'],
      }),
    ).toThrow('Execution pools [test] named by contracts are not declared')
  })

  it('refuses a pool the deployment runs no worker for', () => {
    expect(() =>
      Worker.verify({ ...billing, pools: ['billing', 'paymnets'] }),
    ).toThrow('Execution pools [payments] named by contracts are not declared')
    expect(() =>
      Worker.verify({ ...billing, pools: ['billing', 'payments'] }),
    ).not.toThrow()
  })
})
