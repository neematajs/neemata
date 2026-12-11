import type { NeemRuntimeWorkerContext } from '@nmtjs/neem'
import { defineEffectWorker } from '@nmtjs/effect/neem/worker'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'

import type { AnyImplementation } from '../dsl/implementation.ts'
import type { AnySchedule } from '../dsl/schedule.ts'
import type { Store } from '../store.ts'
import type { PoolServices, Served } from '../worker/index.ts'
import type { Provided as Built } from '../worker/provided.ts'
import type { WorkerData } from './plan.ts'
import { registry } from '../program.ts'
import { coordinator, execution, verify } from '../worker/index.ts'
import { together } from '../worker/pool.ts'
import { abandoned, built } from '../worker/provided.ts'
import { running } from '../worker/serve.ts'
import { logging } from './logger.ts'

/** `data` names the thread's role and pools; `logger` is the worker's logger. */
export type WorkerContext = NeemRuntimeWorkerContext<WorkerData, undefined>

/**
 * What `layer` is to provide: what every implementation's handlers require,
 * but the store, which `store` provides, and the scope each handler is given
 * for its attempt.
 */
type Provided<L> = Exclude<PoolServices<L, string>, Store | Scope.Scope>

/**
 * Everything the deployment serves, the store its threads share, and the
 * services its handlers require. Every thread is given the same definition
 * and takes from it what its role and pools run.
 */
export type WorkflowsWorker<L extends AnyImplementation = AnyImplementation> =
  Served<L> & {
    /**
     * The schedules of the deployment, all of them: a coordinator makes the
     * stored schedules these as it starts, removes any other, and fires those
     * that are due. Omitted, schedules are left alone.
     */
    readonly schedules?: readonly AnySchedule[]
    /**
     * The store of the thread, built when it starts and released when it has
     * stopped. Threads share runs only through a durable store: an in-memory
     * one is a thread's own.
     */
    readonly store: (ctx: WorkerContext) => Layer.Layer<Store, unknown>
  } & ([Provided<L>] extends [never]
      ? { readonly layer?: (ctx: WorkerContext) => HandlerLayer<never> }
      : { readonly layer: (ctx: WorkerContext) => HandlerLayer<Provided<L>> })

/**
 * The services of the handlers, built in the threads that run handlers and
 * released once those have ended. It may use the store, as handlers may.
 */
type HandlerLayer<R> = Layer.Layer<R, unknown, Store>

/**
 * The worker of a thread's role, and the implementations whose layers it is
 * to be given built. Throws for what must not start.
 */
function serve(
  {
    workflows = [],
    tasks = [],
    implementations = [],
    schedules,
  }: Served & Pick<WorkflowsWorker, 'schedules'>,
  data: WorkerData,
): {
  readonly own: readonly AnyImplementation[]
  readonly worker: (provided: Built) => Effect.Effect<never, unknown, unknown>
} {
  // One contract may arrive through several module lists.
  const served = {
    workflows: Array.from(new Set(workflows)),
    tasks: Array.from(new Set(tasks)),
    implementations: Array.from(new Set(implementations)),
  }
  verify({
    ...served,
    ...(schedules === undefined ? {} : { schedules }),
    pools: data.pools,
  })

  switch (data.role) {
    case 'coordinator': {
      // A coordinator runs no handler, so it is given no layer of theirs.
      const worker = coordinator({
        ...data.options,
        workflows: served.workflows,
        implementations: served.implementations,
        ...(schedules === undefined ? {} : { schedules }),
      })
      return { own: [], worker: () => worker }
    }
    case 'execution': {
      // A worker for each pool of the thread: a pool claims for itself,
      // under its own options, whatever else the thread runs.
      const workers = data.serves.map(({ pool, options }) => {
        const own = running(served, pool)
        const programs = own.flatMap(({ programs }) => programs)
        // What is served and the options are checked here, before anything
        // is acquired.
        void execution({ ...options, registry: registry(programs) })
        return {
          own,
          start: (provided: Built) =>
            execution({ ...options, registry: registry(programs, provided) }),
        }
      })
      const [first, ...others] = workers
      if (!first) {
        throw new Error(
          'Workflows execution thread serves no pool: its runtime needs a planner made with defineWorkflowsPlanner',
        )
      }
      return {
        own: workers.flatMap(({ own }) => own),
        // The thread ends when one of them does, as a thread of one pool
        // does, and with what the others left behind as they stopped.
        worker: (provided) =>
          together([
            first.start(provided),
            ...others.map(({ start }) => start(provided)),
          ]),
      }
    }
    default:
      throw new Error(
        'Workflows worker has no role: its runtime needs a planner made with defineWorkflowsPlanner',
      )
  }
}

/**
 * A Neem worker thread that is a coordinator or the execution workers of
 * its pools, one pool or those of a group, as its planner decided. It
 * starts only if what is served is complete and names planned pools, and
 * its options are valid; nothing is acquired before that is known. It is
 * ready once its layers are built, those given to the implementations it
 * runs among them: a thread that cannot run its handlers is not.
 *
 * Stopping interrupts the handlers, gives their commands back and then
 * releases the layers; Neem's stop deadline bounds all of it. The pools of
 * a thread stop at once, and share its end: one that fails ends the thread,
 * and one whose handler outlived its cleanup keeps the layers of them all.
 */
export function defineWorkflowsWorker<
  const L extends AnyImplementation = never,
>(definition: WorkflowsWorker<L>) {
  return defineEffectWorker((ctx: WorkerContext) => ({
    // Around everything the thread runs, the building of its layers included.
    layer: logging(ctx.logger),
    main: (ready) =>
      Effect.suspend(() => {
        const { own, worker } = serve(definition, ctx.data)
        // A start that failed ran no handler: whatever it built is released.
        let started = false
        const store = definition.store(ctx)
        // A coordinator runs no handler.
        const services =
          ctx.data.role === 'execution' && definition.layer
            ? Layer.provideMerge(definition.layer(ctx), store)
            : store

        // Not the preset's scope, which is closed whatever the exit.
        return Effect.acquireUseRelease(
          Scope.make(),
          (scope) =>
            Effect.flatMap(Layer.buildWithScope(services, scope), (context) =>
              // The definition's type is what proves the layers provide
              // what the handlers require: the worker's own is erased.
              Effect.provide(
                Effect.flatMap(built(own, scope), (provided) =>
                  Effect.andThen(
                    ready(),
                    Effect.suspend(() => {
                      started = true
                      return worker(provided)
                    }),
                  ),
                ) as Effect.Effect<never, unknown>,
                context,
              ),
            ),
          (scope, exit) =>
            started && abandoned(exit) ? Effect.void : Scope.close(scope, exit),
        )
      }),
  }))
}
