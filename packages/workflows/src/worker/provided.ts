import type * as Context from 'effect/Context'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'

import type { AnyImplementation } from '../dsl/implementation.ts'
import type { Program } from '../program.ts'
import { CleanupTimeout } from '../errors.ts'

/**
 * A handler that outlived its cleanup is still running and may still use the
 * services it was given, so those are not released under it: the worker
 * fails as it is, and its process or thread is to be replaced.
 */
export const abandoned = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some(
    (reason) =>
      Cause.isFailReason(reason) && reason.error instanceof CleanupTimeout,
  )

/**
 * Runs a worker with the layers its implementations were given built, each
 * once, and the services of each for the programs of its implementation.
 * They are released once the worker has stopped: after its handlers.
 */
export const providing = <A, E, R>(
  implementations: readonly AnyImplementation[],
  worker: (
    provided: ReadonlyMap<Program, Context.Context<never>>,
  ) => Effect.Effect<A, E, R>,
): Effect.Effect<A, unknown, unknown> =>
  Effect.acquireUseRelease(
    Scope.make(),
    (scope) =>
      Effect.gen(function* () {
        // Under the memo map of whatever layers the worker runs in: a layer
        // given there and to an implementation is then one instance, as two
        // implementations given one layer share theirs.
        const memo = Layer.CurrentMemoMap.forkOrCreate(
          yield* Effect.context<never>(),
        )
        const provided = new Map<Program, Context.Context<never>>()
        for (const { programs, provided: layer } of implementations) {
          if (!layer) continue
          const own = yield* Layer.buildWithMemoMap(layer, memo, scope)
          for (const program of programs) provided.set(program, own)
        }
        return yield* worker(provided)
      }),
    (scope, exit) => (abandoned(exit) ? Effect.void : Scope.close(scope, exit)),
  )
