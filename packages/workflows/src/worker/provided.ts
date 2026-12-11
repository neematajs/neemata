import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import * as Tracer from 'effect/Tracer'

import type { AnyImplementation } from '../dsl/implementation.ts'
import type { Program } from '../program.ts'
import { CleanupTimeout } from '../errors.ts'

/**
 * A handler that outlived its cleanup is still running and may still use the
 * services it was given, so those are not released under it: the worker
 * fails as it is, and its process or thread is to be replaced.
 *
 * A defect counts as the failure does: of workers that ran side by side,
 * what one failed with as it stopped is a defect in the cause when another
 * ended them all with a defect of its own.
 */
export const abandoned = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some(
    (reason) =>
      (Cause.isFailReason(reason) && reason.error instanceof CleanupTimeout) ||
      (Cause.isDieReason(reason) && reason.defect instanceof CleanupTimeout),
  )

/**
 * Whether a handler of an implementation runs at all: a task's, or an
 * activity's. A workflow without activities is advanced by a coordinator
 * alone, and none of it runs in an execution worker.
 */
const handled = ({ contract }: AnyImplementation) =>
  contract.kind === 'task' || Object.keys(contract.activities ?? {}).length > 0

/** The services built for the handlers of a program. */
export type Provided = ReadonlyMap<Program, Context.Context<never>>

/**
 * Builds the layers implementations were given, each once, in `scope`, and
 * has the services of each for the programs of its implementation.
 */
export const built = (
  implementations: readonly AnyImplementation[],
  scope: Scope.Scope,
): Effect.Effect<Provided, unknown, unknown> =>
  Effect.gen(function* () {
    // Under the memo map of whatever layers the worker runs in: a layer
    // given there and to an implementation is then one instance, as two
    // implementations given one layer share theirs.
    const memo = Layer.CurrentMemoMap.forkOrCreate(
      yield* Effect.context<never>(),
    )
    const provided = new Map<Program, Context.Context<never>>()
    for (const implementation of implementations) {
      const { programs, provided: layer } = implementation
      if (!layer || !handled(implementation)) continue
      const own = yield* Layer.buildWithMemoMap(layer, memo, scope).pipe(
        // A layer may ask for the scope it is built in.
        Effect.provideService(Scope.Scope, scope),
      )
      // What an attempt owns stays the attempt's, whatever the layer has:
      // the scope its finalizers run in before it settles, and the span
      // instrumentation opened for it. Nor is the memo map of this build
      // the handler's, which the build adds to what it built: a layer
      // instrumentation provided around an attempt would not be found in it.
      const services = Context.omit(
        Scope.Scope,
        Tracer.ParentSpan,
        Layer.CurrentMemoMap,
      )(own)
      for (const program of programs) provided.set(program, services)
    }
    return provided
  })

/**
 * Runs a worker with the layers its implementations were given built. They
 * are released once the worker has stopped: after its handlers. A handler
 * that outlived its cleanup may still use them, so then they are kept; a
 * start that failed ran no handler, so whatever it built is released.
 */
export const providing = <A, E, R>(
  implementations: readonly AnyImplementation[],
  worker: (provided: Provided) => Effect.Effect<A, E, R>,
): Effect.Effect<A, unknown, unknown> =>
  Effect.suspend(() => {
    // Of this run of the worker, which may be run again.
    let started = false
    return Effect.acquireUseRelease(
      Scope.make(),
      (scope) =>
        Effect.flatMap(built(implementations, scope), (provided) => {
          started = true
          return worker(provided)
        }),
      (scope, exit) =>
        started && abandoned(exit) ? Effect.void : Scope.close(scope, exit),
    )
  })
