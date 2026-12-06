import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type { CleanupTimeout, StorageError, Store } from '../../src/index.ts'
import {
  Client,
  describeDefinition,
  Durable,
  DynamicWorkflow,
  projectStructure,
  StaticWorkflow,
  Task,
  Worker,
} from '../../src/index.ts'
import {
  Draft,
  DraftImplementation,
  Review,
  ReviewImplementations,
} from '../fixtures/review.ts'
import { idle } from '../support.ts'
import { coordinate, deployment, serve } from '../typed-support.ts'

const records = (runId: string) =>
  Effect.map(Client.get(runId), (found) => found!)

/** Node names in the order the run admitted them. */
const admitted = (runId: string) =>
  Effect.map(records(runId), ({ nodes }) =>
    nodes
      .toSorted(
        (a, b) => (a.operation?.ordinal ?? 0) - (b.operation?.ordinal ?? 0),
      )
      .map(({ name }) => name),
  )

describe('durable workflows', () => {
  it.effect(
    'runs steps decided by the run and branches on their outputs',
    () => {
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const run = yield* Client.start(Review, {
            steps: [
              { id: 'a', hard: false },
              { id: 'b', hard: true },
              { id: 'c', hard: false },
            ],
          })
          yield* serve({
            workflows: [Review],
            implementations: ReviewImplementations,
          })

          const { run: done } = yield* records(run.id)
          expect(done.status).toBe('completed')
          expect(done.output).toEqual([
            'draft a',
            'draft b',
            'fixed b',
            'draft c',
          ])
          expect(yield* admitted(run.id)).toEqual([
            'draft:a',
            'draft:b',
            'fix:b',
            'draft:c',
          ])
        }),
      )
    },
  )

  it.effect('opens the branches of a concurrent join in one pass', () => {
    const Both = DynamicWorkflow.make('durable.both', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Array(Schema.String),
      uses: { draft: Draft },
    })
    const BothImplementation = Both.implement((_, d) =>
      Effect.all(
        [
          d.draft({ id: 'l', hard: false }, { name: 'left' }),
          d.draft({ id: 'r', hard: false }, { name: 'right' }),
        ],
        { concurrency: 'unbounded' },
      ).pipe(Effect.map((drafts) => drafts.map(({ text }) => text))),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Both, undefined)
        // One pass, nothing executed: both nodes are open and waiting.
        yield* coordinate({
          workflows: [Both],
          implementations: [BothImplementation],
        })
        // Given by name, as every read gives nodes.
        const { nodes } = yield* records(run.id)
        expect(nodes.map(({ name, status }) => [name, status])).toEqual([
          ['left', 'waiting'],
          ['right', 'waiting'],
        ])

        yield* serve({
          workflows: [Both],
          implementations: [BothImplementation, DraftImplementation],
        })
        const { run: done } = yield* records(run.id)
        expect(done.output).toEqual(['draft l', 'draft r'])
      }),
    )
  })

  it.effect(
    'sleeps durably, from when the run first comes to the sleep',
    () => {
      const Wait = DynamicWorkflow.make('durable.wait', {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.Struct({
          before: Schema.Number,
          after: Schema.Number,
        }),
      })
      const WaitImplementation = Wait.implement(() =>
        Effect.gen(function* () {
          const before = yield* Durable.now('before')
          yield* Durable.sleep('pause', '1h')
          const after = yield* Durable.now('after')
          return { before, after }
        }),
      )
      const served = {
        workflows: [Wait],
        implementations: [WaitImplementation],
      }
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const run = yield* Client.start(Wait, undefined)
          yield* serve(served, 30 * 60_000)
          expect((yield* records(run.id)).run.status).toBe('waiting')

          yield* serve(served, 31 * 60_000)
          const { run: done } = yield* records(run.id)
          expect(done.status).toBe('completed')
          const { before, after } = done.output as {
            before: number
            after: number
          }
          expect(after - before).toBeGreaterThanOrEqual(60 * 60_000)
        }),
      )
    },
  )

  it.effect('gives a failed operation to the body, which may go on', () => {
    const Flaky = Task.make('durable.flaky', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
    })
    const FlakyImplementation = Flaky.implement(() =>
      Effect.fail(new Error('provider down')),
    )
    const Recover = DynamicWorkflow.make('durable.recover', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
      uses: { call: Flaky },
    })
    const RecoverImplementation = Recover.implement((_, d) =>
      d
        .call(undefined, { onFailure: 'fail' })
        .pipe(
          Effect.catchTag('OperationFailed', ({ operation, error }) =>
            Effect.succeed(`${operation}: ${error.message}`),
          ),
        ),
    )
    const Unhandled = DynamicWorkflow.make('durable.unhandled', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
      uses: { call: Flaky },
      onFailure: 'fail',
    })
    const UnhandledImplementation = Unhandled.implement((_, d) =>
      d.call(undefined),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const recovered = yield* Client.start(Recover, undefined)
        const failing = yield* Client.start(Unhandled, undefined)
        yield* serve({
          workflows: [Recover, Unhandled],
          implementations: [
            RecoverImplementation,
            UnhandledImplementation,
            FlakyImplementation,
          ],
        })

        expect((yield* records(recovered.id)).run.output).toBe(
          'call: provider down',
        )
        const { run } = yield* records(failing.id)
        expect(run.status).toBe('failed')
        expect(run.error?.message).toContain('Durable operation [call] failed')
        // What the body decided from the failure stands: no retry in place.
        const refused = yield* Effect.flip(Client.retry(failing.id))
        expect(refused._tag).toBe('RunNotRetryable')
      }),
    )
  })

  it.effect('blocks a run whose body asks for one name twice', () => {
    const Twice = DynamicWorkflow.make('durable.twice', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
      uses: { draft: Draft },
    })
    // Without a name of its own, each call is named after its key: `draft`.
    const TwiceImplementation = Twice.implement((_, d) =>
      Effect.gen(function* () {
        for (const id of ['a', 'b']) {
          yield* d.draft({ id, hard: false })
        }
      }),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Twice, undefined)
        yield* serve({
          workflows: [Twice],
          implementations: [TwiceImplementation, DraftImplementation],
        })
        const { run: done } = yield* records(run.id)
        expect(done.status).toBe('blocked')
        expect(done.error?.name).toBe('ReplayMismatch')
      }),
    )
  })

  it.effect(
    'blocks a run whose code asks for an operation it was not opened with',
    () => {
      const Changed = DynamicWorkflow.make('durable.changed', {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.String,
        uses: { draft: Draft },
      })
      const Before = Changed.implement((_, d) =>
        Effect.map(d.draft({ id: 'old', hard: false }), ({ text }) => text),
      )
      // The same revision deployed again with a body that asks otherwise.
      const After = Changed.implement((_, d) =>
        Effect.map(d.draft({ id: 'new', hard: false }), ({ text }) => text),
      )
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const run = yield* Client.start(Changed, undefined)
          yield* coordinate({ workflows: [Changed], implementations: [Before] })
          yield* serve({
            workflows: [Changed],
            implementations: [After, DraftImplementation],
          })
          const { run: done } = yield* records(run.id)
          expect(done.status).toBe('blocked')
          expect(done.error?.name).toBe('ReplayMismatch')
          expect(done.error?.message).toContain('another input')
        }),
      )
    },
  )

  it.effect('fails a body that waits on anything but its operations', () => {
    const Waiting = DynamicWorkflow.make('durable.waiting', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
    })
    const WaitingImplementation = Waiting.implement(() =>
      Effect.promise(() => new Promise<void>(() => {})),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Waiting, undefined)
        yield* serve({
          workflows: [Waiting],
          implementations: [WaitingImplementation],
        })
        const { run: done } = yield* records(run.id)
        expect(done.status).toBe('failed')
        expect(done.error?.message).toContain('cannot wait')
      }),
    )
  })

  it.effect('stops a branch the body let go of before the run ends', () => {
    const Slow = Task.make('durable.slow', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
    })
    const SlowImplementation = Slow.implement(() => Effect.never)
    const Broken = Task.make('durable.broken', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
    })
    const BrokenImplementation = Broken.implement(() =>
      Effect.fail(new Error('broken')),
    )
    const Race = DynamicWorkflow.make('durable.race', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
      uses: { slow: Slow, broken: Broken },
      onFailure: 'fail',
    })
    const RaceImplementation = Race.implement((_, d) =>
      Effect.asVoid(
        Effect.all([d.slow(undefined), d.broken(undefined)], {
          concurrency: 'unbounded',
        }),
      ),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Race, undefined)
        yield* serve(
          {
            workflows: [Race],
            implementations: [
              RaceImplementation,
              SlowImplementation,
              BrokenImplementation,
            ],
          },
          60_000,
        )
        const found = yield* records(run.id)
        expect(found.run.status).toBe('failed')
        const slow = found.children.find(({ nodeName }) => nodeName === 'slow')!
        const child = yield* Client.get(slow.childRunId!)
        expect(child?.run.status).toBe('cancelled')
      }),
    )
  })

  it.effect('is cancelled while it sleeps', () => {
    const Sleeper = DynamicWorkflow.make('durable.sleeper', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
    })
    const SleeperImplementation = Sleeper.implement(() =>
      Durable.sleep('long', '7d'),
    )
    const served = {
      workflows: [Sleeper],
      implementations: [SleeperImplementation],
    }
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Sleeper, undefined)
        yield* coordinate(served)
        yield* Client.cancel(run.id)
        yield* coordinate(served, 2_000)
        yield* idle
        const { run: done, nodes } = yield* records(run.id)
        expect(done.status).toBe('cancelled')
        expect(nodes[0]?.status).toBe('cancelled')
      }),
    )
  })

  it('refuses what a durable workflow cannot pin', () => {
    const Loose = Task.make('durable.loose', {
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
    })
    expect(() =>
      DynamicWorkflow.make('durable.loose-user', {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.Void,
        uses: { loose: Loose },
      }),
    ).toThrow(/unversioned task/)
  })

  it('types what a body may start and require', () => {
    class Mailer extends Context.Service<
      Mailer,
      { readonly send: Effect.Effect<void> }
    >()('durable/Mailer') {}
    const Typed = DynamicWorkflow.make('durable.typed', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
      uses: { draft: Draft },
    })

    expect(() =>
      Typed.implement((_, d) =>
        // @ts-expect-error a task the declaration does not say it uses
        d.other(undefined),
      ),
    ).not.toThrow()
    expect(() =>
      Typed.implement(
        // @ts-expect-error a body requires nothing but `Durable`
        () => Effect.flatMap(Mailer, ({ send }) => send),
      ),
    ).not.toThrow()
  })

  it.effect('goes on in another pass past what one pass may replay', () => {
    const Clocks = DynamicWorkflow.make('durable.clocks', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Number,
    })
    const ClocksImplementation = Clocks.implement(() =>
      Effect.gen(function* () {
        let count = 0
        for (let index = 0; index < 150; index++) {
          yield* Durable.now(`now:${index}`)
          count += 1
        }
        return count
      }),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Clocks, undefined)
        yield* serve({
          workflows: [Clocks],
          implementations: [ClocksImplementation],
        })
        const { run: done } = yield* records(run.id)
        expect(done.status).toBe('completed')
        expect(done.output).toBe(150)
      }),
    )
  })

  it.effect('opens nothing a finalizer comes to while the body waits', () => {
    const Guarded = DynamicWorkflow.make('durable.guarded', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
      uses: { draft: Draft },
    })
    const GuardedImplementation = Guarded.implement((_, d) =>
      d
        .draft({ id: 'main', hard: false }, { name: 'main' })
        .pipe(
          Effect.ensuring(
            Effect.orDie(
              d.draft({ id: 'cleanup', hard: false }, { name: 'cleanup' }),
            ),
          ),
          Effect.asVoid,
        ),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Guarded, undefined)
        yield* coordinate({
          workflows: [Guarded],
          implementations: [GuardedImplementation],
        })
        expect((yield* records(run.id)).nodes.map(({ name }) => name)).toEqual([
          'main',
        ])
        yield* serve({
          workflows: [Guarded],
          implementations: [GuardedImplementation, DraftImplementation],
        })
        expect(yield* admitted(run.id)).toEqual(['main', 'cleanup'])
      }),
    )
  })

  it('describes itself as its runs save it', () => {
    expect(describeDefinition(Review).graphHash).toBe(
      Review.definition.graphHash,
    )
    expect(projectStructure(Review)).toMatchObject({
      mode: 'durable',
      uses: [
        { kind: 'task', name: 'durable.draft' },
        { kind: 'workflow', name: 'durable.fix' },
      ],
    })
  })

  it('refuses two revisions of one target', () => {
    const DraftV2 = Task.make(Draft.name, {
      revision: 'v2',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
    })
    expect(() =>
      DynamicWorkflow.make('durable.two-revisions', {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.Void,
        uses: { draft: Draft, draftV2: DraftV2 },
      }),
    ).toThrow(/more than once/)
  })

  it('needs no services of a worker but those of what it starts', () => {
    const worker: Effect.Effect<never, CleanupTimeout | StorageError, Store> =
      Worker.execution({
        workflows: [Review],
        implementations: ReviewImplementations,
      })
    expect(worker).toBeDefined()
  })

  it.effect(
    'is not retried in place, even when it failed before any operation',
    () => {
      const Early = DynamicWorkflow.make('durable.early', {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.Void,
      })
      const EarlyImplementation = Early.implement(() =>
        Effect.fail(new Error('refused at once')),
      )
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const run = yield* Client.start(Early, undefined)
          yield* serve({
            workflows: [Early],
            implementations: [EarlyImplementation],
          })
          expect((yield* records(run.id)).run.status).toBe('failed')
          const refused = yield* Effect.flip(Client.retry(run.id))
          expect(refused._tag).toBe('RunNotRetryable')
        }),
      )
    },
  )

  it.effect(
    'fails a body that waits outside its operations, whatever its finalizers do',
    () => {
      const Stuck = DynamicWorkflow.make('durable.stuck', {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.Void,
        uses: { draft: Draft },
      })
      const StuckImplementation = Stuck.implement((_, d) =>
        Effect.never.pipe(
          Effect.ensuring(
            Effect.orDie(
              d.draft({ id: 'c', hard: false }, { name: 'cleanup' }),
            ),
          ),
        ),
      )
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const run = yield* Client.start(Stuck, undefined)
          yield* serve({
            workflows: [Stuck],
            implementations: [StuckImplementation, DraftImplementation],
          })
          const { run: done, nodes } = yield* records(run.id)
          expect(done.status).toBe('failed')
          expect(done.error?.message).toContain('cannot wait')
          expect(nodes).toEqual([])
        }),
      )
    },
  )

  it.effect('is never started by a static step', () => {
    // Types refuse a durable child of a static workflow; code that bypasses
    // them is refused where the run would be started.
    const Static = StaticWorkflow.make(
      'durable.static-parent',
      {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.Void,
        uses: { child: Review as never },
      },
      function* (w) {
        return yield* w.child({
          input: Effect.succeed({ steps: [] }) as never,
        })
      },
    )
    const { provide } = deployment({ maxDeliveries: 2 })
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Static, undefined)
        yield* serve(
          {
            workflows: [Static, Review],
            implementations: ReviewImplementations,
          },
          120_000,
        )
        const { run: done, children } = yield* records(run.id)
        expect(done.status).toBe('failed')
        expect(done.error?.message).toContain('from a static step')
        expect(
          children.every(({ childRunId }) => childRunId === undefined),
        ).toBe(true)
      }),
    )
  })
})
