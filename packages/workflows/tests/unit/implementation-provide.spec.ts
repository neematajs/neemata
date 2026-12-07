import { describe, expect, expectTypeOf, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Tracer from 'effect/Tracer'

import type {
  AnyImplementation,
  DefinitionConflict,
  StorageError,
  Store,
} from '../../src/index.ts'
import {
  Activity,
  CleanupTimeout,
  DynamicWorkflow,
  Implementation,
  Instrumentation,
  StaticWorkflow,
  Task,
  Worker,
} from '../../src/index.ts'
import { idle } from '../support.ts'
import { coordinate, deployment, execute, serve } from '../typed-support.ts'

class Db extends Context.Service<Db, { readonly name: string }>()(
  'provide.spec/Db',
) {}
class Config extends Context.Service<Config, { readonly region: string }>()(
  'provide.spec/Config',
) {}

/** A layer of `Db`, and how often it was built and released. */
const database = (name: string) => {
  const seen = { built: 0, released: 0 }
  const layer = Layer.effect(
    Db,
    Effect.acquireRelease(
      Effect.sync(() => {
        seen.built += 1
        return { name }
      }),
      () => Effect.sync(() => void (seen.released += 1)),
    ),
  )
  return { seen, layer }
}

const io = { input: Schema.String, output: Schema.String } as const
const which = () => Effect.map(Db, (db) => db.name)
const Charge = Task.make('provide.charge', { ...io, pool: 'payments' })
const Report = Task.make('provide.report', { ...io, pool: 'reports' })
const ChargeImplementation = Charge.implement(which)
const ReportImplementation = Report.implement(which)

const worker = Effect.provideService(Db, { name: 'the worker’s' })

describe('Implementation.provide', () => {
  it.effect('gives a handler services of its own, before the worker’s', () => {
    const replica = database('a replica')
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const charge = yield* Charge.start('x')
        const report = yield* Report.start('x')
        yield* worker(
          serve({
            tasks: [Charge, Report],
            implementations: [
              ChargeImplementation,
              ReportImplementation.pipe(Implementation.provide(replica.layer)),
            ],
          }),
        )
        expect(yield* Charge.wait(charge.id)).toBe('the worker’s')
        expect(yield* Report.wait(report.id)).toBe('a replica')
      }),
    )
  })

  it.effect(
    'is built once by a worker for all it was given to, and released when the worker stops',
    () => {
      const shared = database('shared')
      const own = Implementation.provide(shared.layer)
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const charge = yield* Charge.start('x')
          const report = yield* Report.start('x')
          // A coordinator and an execution worker: the first builds none.
          yield* serve({
            tasks: [Charge, Report],
            implementations: [
              own(ChargeImplementation),
              own(ReportImplementation),
            ],
          })
          expect(yield* Charge.wait(charge.id)).toBe('shared')
          expect(yield* Report.wait(report.id)).toBe('shared')
          expect(shared.seen).toEqual({ built: 1, released: 1 })
        }),
      )
    },
  )

  it.effect(
    'is built by the workers that run its handlers, and no other',
    () => {
      const payments = database('payments')
      const reports = database('reports')
      // A workflow as well: a coordinator advances it, and still runs none
      // of its activities.
      const Fixed = StaticWorkflow.make(
        'provide.coordinated',
        { ...io, pool: 'reports', activities: { name: Activity.make(io) } },
        function* (w) {
          return yield* w.name({ input: w.input })
        },
      )
      const served = {
        workflows: [Fixed],
        tasks: [Charge, Report],
        implementations: [
          ChargeImplementation.pipe(Implementation.provide(payments.layer)),
          ReportImplementation.pipe(Implementation.provide(reports.layer)),
          Fixed.implement({ name: which }).pipe(
            Implementation.provide(reports.layer),
          ),
        ],
      }
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          yield* Fixed.start('x')
          yield* coordinate({
            workflows: served.workflows,
            implementations: served.implementations,
          })
          expect([payments.seen.built, reports.seen.built]).toEqual([0, 0])

          yield* execute({ ...served, pool: 'payments' })
          expect([payments.seen.built, reports.seen.built]).toEqual([1, 0])

          yield* execute(served)
          expect([payments.seen.built, reports.seen.built]).toEqual([2, 1])
        }),
      )
    },
  )

  it.effect('is the one instance of a layer the worker runs in as well', () => {
    const shared = database('shared')
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const charge = yield* Charge.start('x')
        const report = yield* Report.start('x')
        yield* serve({
          tasks: [Charge, Report],
          implementations: [
            ChargeImplementation,
            ReportImplementation.pipe(Implementation.provide(shared.layer)),
          ],
        }).pipe(Effect.provide(shared.layer))
        expect(yield* Charge.wait(charge.id)).toBe('shared')
        expect(yield* Report.wait(report.id)).toBe('shared')
        expect(shared.seen.built).toBe(1)
      }),
    )
  })

  it.effect(
    'takes the layer given first as the nearer one, fed by the next',
    () => {
      const regional = Layer.effect(
        Db,
        Effect.map(Config, ({ region }) => ({ name: `db in ${region}` })),
      )
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const report = yield* Report.start('x')
          yield* serve({
            tasks: [Report],
            implementations: [
              ReportImplementation.pipe(
                Implementation.provide(regional),
                // Feeds `regional`; its own Db is the farther one.
                Implementation.provide(
                  Layer.merge(
                    Layer.succeed(Config, { region: 'eu' }),
                    Layer.succeed(Db, { name: 'farther' }),
                  ),
                ),
              ),
            ],
          })
          expect(yield* Report.wait(report.id)).toBe('db in eu')
        }),
      )
    },
  )

  it.effect(
    'reaches the activities of a static and of a dynamic workflow',
    () => {
      const activities = { name: Activity.make(io) }
      const Fixed = StaticWorkflow.make(
        'provide.fixed',
        { ...io, pool: 'reports', activities },
        function* (w) {
          return yield* w.name({ input: w.input })
        },
      )
      const Replayed = DynamicWorkflow.make('provide.replayed', {
        ...io,
        revision: 'v1',
        pool: 'reports',
        activities,
      })
      const own = Implementation.provide(database('own').layer)
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const fixed = yield* Fixed.start('x')
          const replayed = yield* Replayed.start('x')
          yield* serve({
            workflows: [Fixed, Replayed],
            implementations: [
              own(Fixed.implement({ name: which })),
              own(
                Replayed.implement({ name: which }, (input, d) =>
                  d.name(input),
                ),
              ),
            ],
          })
          expect(yield* Fixed.wait(fixed.id)).toBe('own')
          expect(yield* Replayed.wait(replayed.id)).toBe('own')
        }),
      )
    },
  )

  it.effect('fails the worker that cannot build it, as it starts', () => {
    const down = Layer.effect(Db, Effect.fail('database down' as const))
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const failed = yield* Effect.flip(
          Worker.execution({
            tasks: [Report],
            implementations: [
              ReportImplementation.pipe(Implementation.provide(down)),
            ],
          }),
        )
        expect(failed).toBe('database down')
      }),
    )
  })

  it.effect('leaves an attempt the scope and the span that are its own', () =>
    Effect.gen(function* () {
      const finalized: string[] = []
      // Provided around every attempt, and again inside the handler: found
      // there as already built, by the memo map of the attempt.
      const around = database('around')
      // Never closed: a finalizer added to it would never run.
      const other = yield* Scope.make()
      const Scoped = Task.make('provide.scoped', { ...io, pool: 'reports' })
      const ScopedImplementation = Scoped.implement((text) =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => void finalized.push(text)),
          )
          yield* Effect.provide(Effect.void, around.layer)
          return (yield* Effect.orDie(Effect.currentSpan)).name
        }),
      ).pipe(
        Implementation.provide(
          Layer.merge(
            Layer.succeed(Scope.Scope, other),
            Layer.span('the layer’s'),
          ),
        ),
      )
      const { provide } = deployment()
      yield* provide(
        Effect.gen(function* () {
          const run = yield* Scoped.start('x')
          yield* serve({
            tasks: [Scoped],
            implementations: [ScopedImplementation],
          })
          expect(yield* Scoped.wait(run.id)).toBe('the attempt’s')
          expect(finalized).toEqual(['x'])
          expect(around.seen).toEqual({ built: 1, released: 1 })
        }),
      ).pipe(
        Effect.provideService(Instrumentation, {
          handler: (_attempt, run) =>
            Effect.provide(Effect.withSpan(run, 'the attempt’s'), around.layer),
        }),
      )
    }),
  )

  it.effect(
    'is not built for a workflow without activities, which has no handler',
    () => {
      const unused = database('unused')
      const own = Implementation.provide(unused.layer)
      const Replayed = DynamicWorkflow.make('provide.pure', {
        ...io,
        revision: 'v1',
        pool: 'reports',
      })
      const Fixed = StaticWorkflow.make(
        'provide.pure-fixed',
        { ...io, pool: 'reports', uses: { report: Report } },
        function* (w) {
          return yield* w.report({ input: w.input })
        },
      )
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          // The task the second one calls has a handler, with no layer.
          yield* worker(
            execute({
              workflows: [Replayed, Fixed],
              implementations: [
                own(Replayed.implement((input) => Effect.succeed(input))),
                own(Fixed.implement({})),
                ReportImplementation,
              ],
            }),
          )
          expect(unused.seen.built).toBe(0)
        }),
      )
    },
  )

  it.effect('is released after a handler it stopped has ended', () => {
    const ended: string[] = []
    const Long = Task.make('provide.long', { ...io, pool: 'reports' })
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        yield* Long.start('x')
        // Stopped over a handler that is still running.
        yield* serve({
          tasks: [Long],
          implementations: [
            Long.implement(() =>
              Effect.onInterrupt(Effect.never, () =>
                Effect.sync(() => void ended.push('the handler')),
              ),
            ).pipe(
              Implementation.provide(
                Layer.effectDiscard(
                  Effect.addFinalizer(() =>
                    Effect.sync(() => void ended.push('its layer')),
                  ),
                ),
              ),
            ),
          ],
        })
        expect(ended).toEqual(['the handler', 'its layer'])
      }),
    )
  })

  it.effect(
    'is one for each of two workers at once, which share what they both run in',
    () => {
      const outer = database('outer')
      const own = database('own')
      const served = {
        tasks: [Report],
        implementations: [
          ReportImplementation.pipe(
            Implementation.provide(Layer.merge(own.layer, outer.layer)),
          ),
        ],
      }
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          yield* Effect.all([execute(served), execute(served)], {
            concurrency: 2,
          }).pipe(Effect.provide(outer.layer))
          expect([own.seen.built, outer.seen.built]).toEqual([2, 1])
        }),
      )
    },
  )

  it.effect('builds a layer that asks for the scope it is built in', () =>
    Effect.gen(function* () {
      const seen = { released: 0 }
      const scoped = Layer.fromBuild(() =>
        Effect.gen(function* () {
          yield* Scope.addFinalizer(
            yield* Effect.scope,
            Effect.sync(() => void (seen.released += 1)),
          )
          return Context.make(Db, { name: 'scoped' })
        }),
      )
      // Not the scope the worker is run in, which is never closed here.
      const ambient = yield* Scope.make()
      const { provide } = deployment()
      yield* provide(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              Worker.execution({
                tasks: [Report],
                implementations: [
                  ReportImplementation.pipe(Implementation.provide(scoped)),
                ],
              }).pipe(Effect.provideService(Scope.Scope, ambient)),
            )
            yield* idle
          }),
        ),
      )
      expect(seen.released).toBe(1)
    }),
  )

  it.effect(
    'releases what it built when a later layer fails as a handler that outlived its cleanup would',
    () => {
      const first = database('first')
      // What a worker fails with over a handler it could not stop, when its
      // layers are kept. Here no handler ran.
      const timeout = new CleanupTimeout({ timeoutMs: 1 })
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const failed = yield* Effect.flip(
            Worker.execution({
              tasks: [Charge, Report],
              implementations: [
                ChargeImplementation.pipe(Implementation.provide(first.layer)),
                ReportImplementation.pipe(
                  Implementation.provide(
                    Layer.effect(Db, Effect.fail(timeout)),
                  ),
                ),
              ],
            }),
          )
          expect(failed).toBe(timeout)
          expect(first.seen).toEqual({ built: 1, released: 1 })
        }),
      )
    },
  )

  it('takes only what a contract’s `.implement` made', () => {
    // A copy made by hand, which a worker refuses, must not become one it
    // takes by being given a layer.
    const copy = { ...ReportImplementation, programs: [] }
    expect(() => Implementation.provide(copy, Layer.empty)).toThrow(
      'Workflow implementations must be what a contract’s `.implement` returns',
    )
  })

  it('moves what a handler requires from the worker to the layer', () => {
    type Worker<E, R> = Effect.Effect<
      never,
      CleanupTimeout | StorageError | E,
      R
    >
    const regional = Layer.effect(
      Db,
      Effect.flatMap(Config, ({ region }) =>
        region === ''
          ? Effect.fail('no region' as const)
          : Effect.succeed({ name: region }),
      ),
    )
    const tasks = [Charge, Report]

    // Without one, the handler's services are the worker's to provide.
    expectTypeOf(
      Worker.execution({ tasks, implementations: [ReportImplementation] }),
    ).toEqualTypeOf<Worker<never, Store | Db>>()

    // With one, what the layer requires and can fail with are, on the pool
    // that runs the handler and on no other.
    const implementations = [
      ChargeImplementation,
      Implementation.provide(ReportImplementation, regional),
    ]
    expectTypeOf(
      Worker.execution({ tasks, implementations, pool: 'reports' }),
    ).toEqualTypeOf<Worker<'no region', Store | Config>>()
    expectTypeOf(
      Worker.execution({ tasks, implementations, pool: 'payments' }),
    ).toEqualTypeOf<Worker<never, Store | Db>>()
    // A pool that may be absent narrows nothing: without one the worker
    // runs every pool's handlers.
    const maybe: { readonly pool?: 'payments' } = {}
    expectTypeOf(
      Worker.execution({ tasks, implementations, ...maybe }),
    ).toEqualTypeOf<Worker<'no region', Store | Db | Config>>()
    // A pool known only as a string is every pool, and both roles at once
    // run every pool.
    expectTypeOf(
      Worker.execution({ tasks, implementations, pool: 'reports' as string }),
    ).toEqualTypeOf<Worker<'no region', Store | Db | Config>>()
    expectTypeOf(Worker.serve({ tasks, implementations })).toEqualTypeOf<
      Worker<DefinitionConflict | 'no region', Store | Db | Config>
    >()
    // Erased, what they require and can fail with is not known.
    const erased: readonly AnyImplementation[] = implementations
    expectTypeOf(
      Worker.execution({ tasks, implementations: erased }),
    ).toEqualTypeOf<Effect.Effect<never, unknown, unknown>>()
    // The span of an attempt is not a layer's to give: a handler that
    // requires one still requires it of its worker.
    const Traced = Task.make('provide.traced', { ...io, pool: 'reports' })
    const traced = Traced.implement(() =>
      Effect.map(Tracer.ParentSpan, (span) => span.spanId),
    )
    expectTypeOf(
      Worker.execution({
        tasks: [Traced],
        implementations: [
          Implementation.provide(traced, Layer.span('the layer’s')),
        ],
      }),
    ).toEqualTypeOf<Worker<never, Store | Tracer.ParentSpan>>()
    // Whatever the layer is said to provide.
    expectTypeOf(
      Worker.execution({
        tasks: [Traced],
        implementations: [
          Implementation.provide(traced, Layer.span('any') as Layer.Layer<any>),
        ],
      }),
    ).toEqualTypeOf<Worker<never, Store | Tracer.ParentSpan>>()
    // A coordinator runs no handler: it requires and builds none of it.
    expectTypeOf(Worker.coordinator({ implementations })).toEqualTypeOf<
      Effect.Effect<never, DefinitionConflict | StorageError, Store>
    >()

    // A layer that provides nothing the handler requires changes nothing
    // of what it requires.
    const unrelated = Implementation.provide(
      ReportImplementation,
      Layer.succeed(Config, { region: 'eu' }),
    )
    expectTypeOf(
      Worker.execution({ tasks: [Report], implementations: [unrelated] }),
    ).toEqualTypeOf<Worker<never, Store | Db>>()
  })
})
