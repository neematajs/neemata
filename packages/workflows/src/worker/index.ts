import * as Effect from 'effect/Effect'

import type { AnyImplementation } from '../dsl/implementation.ts'
import type {
  CleanupTimeout,
  DefinitionConflict,
  StorageError,
} from '../errors.ts'
import type { ContinueRun } from '../model.ts'
import type { Registry } from '../program.ts'
import type { Claim } from '../store.ts'
import type { MaintenanceOptions } from './maintenance.ts'
import type { PoolOptions } from './pool.ts'
import type { PoolFailures, PoolServices, Served } from './serve.ts'
import { coordinate, drain } from '../engine.ts'
import { registry as registryOf } from '../program.ts'
import { Store } from '../store.ts'
import { runAttempt } from './attempt.ts'
import { jobs, periodically, reconcileSchedules } from './maintenance.ts'
import { backoffMs, pool, resolve, surviving, together } from './pool.ts'
import { providing } from './provided.ts'
import { running, serving, verify } from './serve.ts'

export type Options = PoolOptions & {
  /** The code this worker has: it takes work of these routes only. */
  readonly registry: Registry
}

export type ExecutionOptions = {
  /**
   * How long a handler that was interrupted may take to end, finalizers
   * included, before the worker gives up on it and fails with
   * `CleanupTimeout`. 5 seconds when omitted.
   */
  readonly cleanupTimeoutMs?: number
}

/**
 * Advances the runs of the workflows it is given, until interrupted, and
 * runs the maintenance of the engine beside it. A pass writes all or
 * nothing, so it is never interrupted: stopping waits for the passes under
 * way.
 *
 * A storage failure of a pass or of a maintenance job is logged and the work
 * is tried again later. It fails with `StorageError` only when the store
 * fails it before it holds anything: reconciling its schedules as it starts,
 * or claiming. It fails with `DefinitionConflict` when a declared schedule's
 * runnable is not what is saved for its revision.
 */
export const coordinator = (
  options: MaintenanceOptions &
    (Options | (PoolOptions & Omit<Served, 'tasks'>)),
): Effect.Effect<never, DefinitionConflict | StorageError, Store> => {
  const registry =
    'registry' in options
      ? options.registry
      : serving({
          ...(options.workflows === undefined
            ? {}
            : { workflows: options.workflows }),
          ...(options.implementations === undefined
            ? {}
            : { implementations: options.implementations }),
        })
  const maintenance = jobs(registry, options)
  // Before any slot is fired: a fire pins its run to what is reconciled.
  const reconciled = options.schedules
    ? Effect.catchTag(
        reconcileSchedules(options.schedules),
        'StaleClaim',
        Effect.die,
      )
    : Effect.void

  const pass = (claim: Claim<ContinueRun>) =>
    Effect.gen(function* () {
      const result = yield* coordinate(registry, claim)
      if (result._tag === 'Advanced') {
        // The pass gave up its claim, so a drain may find nothing of the run
        // claimed. One that fails is the sweep's to do again.
        if (result.draining) {
          yield* drain(result.draining).pipe(
            Effect.catchTag('StorageError', (error) =>
              Effect.logWarning('Workflow cancellation drain failed', error),
            ),
          )
        }
        return
      }
      if (result._tag !== 'Unroutable') return
      const { name, revision, runId } = claim.command
      const store = yield* Store
      yield* store.release(claim, {
        error:
          result.error ??
          new Error(
            `No registered workflow advances run [${runId}] of [${name}${revision === undefined ? '' : `@${revision}`}]`,
          ),
        delayMs: backoffMs(claim),
      })
    }).pipe(
      // A claim that is no longer held is another delivery's to work.
      Effect.catchTag('StaleClaim', () => Effect.void),
      surviving(claim),
    )

  const passes = pool(
    [{ kind: 'continueRun', routes: registry.workflows }],
    resolve(options),
    pass,
  )
  return Effect.scoped(
    reconciled.pipe(
      Effect.andThen(
        Effect.forEach(
          maintenance,
          (job) => Effect.forkScoped(periodically(job)),
          { discard: true },
        ),
      ),
      Effect.andThen(passes),
    ),
  )
}

/**
 * Runs the attempts it has handlers for, activities and tasks, until
 * interrupted. Interruption interrupts the handlers, gives their commands
 * back for another worker, and is over when that is done.
 *
 * Given declarations, it runs those of `pool`, or all of them without one,
 * and requires what their handlers do. Given a registry, whose programs do
 * not say, `R` states what the handlers require.
 *
 * It fails with `CleanupTimeout` when a handler it interrupted does not end
 * in time: such a handler can only be left behind, so the process is to be
 * replaced. It fails with `StorageError` when the store fails a claim, once
 * the handlers it has are done; any other storage failure it outlives.
 */
export function execution<R = never>(
  options: Options & ExecutionOptions,
): Effect.Effect<never, CleanupTimeout | StorageError, Store | R>
export function execution<
  const L extends AnyImplementation = never,
  Pool extends string = string,
>(
  options: PoolOptions &
    ExecutionOptions &
    Served<L> & {
      /** The pool this worker is of. */
      readonly pool: Pool
    },
): Effect.Effect<
  never,
  CleanupTimeout | StorageError | PoolFailures<L, Pool>,
  Store | PoolServices<L, Pool>
>
// A pool that may be absent is none to the types: without one the worker
// serves every pool, so it requires what every pool's handlers do.
export function execution<const L extends AnyImplementation = never>(
  options: PoolOptions &
    ExecutionOptions &
    Served<L> & {
      /** It serves every pool when omitted. */
      readonly pool?: string | undefined
    },
): Effect.Effect<
  never,
  CleanupTimeout | StorageError | PoolFailures<L, string>,
  Store | PoolServices<L, string>
>
export function execution(
  options: ExecutionOptions &
    (Options | (PoolOptions & Served & { readonly pool?: string })),
): Effect.Effect<never, unknown, unknown> {
  if ('registry' in options) {
    return executing(options.registry, executionOf(options))
  }
  // What is served and the options are checked here, once, before anything
  // is built.
  const own = running(options, options.pool)
  const programs = own.flatMap(({ programs }) => programs)
  const plain = registryOf(programs)
  const resolved = executionOf(options)
  if (!own.some(({ provided }) => provided)) return executing(plain, resolved)
  // The layers given to the implementations it runs, and no other's.
  return providing(own, (provided) =>
    executing(registryOf(programs, provided), resolved),
  )
}

/** The options of an execution worker, checked. */
function executionOf(options: PoolOptions & ExecutionOptions) {
  const resolved = resolve(options)
  const { cleanupTimeoutMs = 5_000 } = options
  if (!Number.isFinite(cleanupTimeoutMs) || cleanupTimeoutMs < 0) {
    throw new Error(
      'Worker cleanupTimeoutMs must be a finite non-negative number',
    )
  }
  return { ...resolved, cleanupTimeoutMs }
}

function executing(
  registry: Registry,
  { cleanupTimeoutMs, ...resolved }: ReturnType<typeof executionOf>,
): Effect.Effect<never, CleanupTimeout | StorageError, unknown> {
  return pool(
    [
      { kind: 'runAttempt', routes: registry.workflows },
      { kind: 'runTask', routes: registry.tasks },
    ],
    resolved,
    runAttempt(registry, { leaseMs: resolved.leaseMs, cleanupTimeoutMs }),
  )
}

/**
 * A coordinator and an execution worker of every pool, in one Effect: for
 * tests and for applications of one process. It checks what it serves with
 * `verify` before it starts, and ends when either worker fails: with that
 * failure, and with what the other failed with as it was stopped. Stopped
 * over a handler that does not end in time, it fails with `CleanupTimeout`
 * as an execution worker does.
 */
export function serve<const L extends AnyImplementation = never>(
  options: Served<L> &
    Pick<MaintenanceOptions, 'schedules'> & {
      readonly coordinator?: PoolOptions & Omit<MaintenanceOptions, 'schedules'>
      readonly execution?: PoolOptions & ExecutionOptions
    },
): Effect.Effect<
  never,
  CleanupTimeout | DefinitionConflict | StorageError | PoolFailures<L, string>,
  Store | PoolServices<L, string>
> {
  const { coordinator: coordinating = {}, execution: executing_ = {} } = options
  const served = {
    ...(options.workflows === undefined
      ? {}
      : { workflows: options.workflows }),
    ...(options.tasks === undefined ? {} : { tasks: options.tasks }),
    ...(options.implementations === undefined
      ? {}
      : { implementations: options.implementations }),
  }
  return Effect.suspend(() => {
    verify({
      ...served,
      ...(options.schedules === undefined
        ? {}
        : { schedules: options.schedules }),
    })
    return together<CleanupTimeout | DefinitionConflict | StorageError, Store>([
      coordinator({
        ...coordinating,
        ...served,
        ...(options.schedules === undefined
          ? {}
          : { schedules: options.schedules }),
      }),
      execution({ ...executing_, ...served }) as Effect.Effect<
        never,
        CleanupTimeout | StorageError,
        Store
      >,
    ])
  }) as Effect.Effect<
    never,
    | CleanupTimeout
    | DefinitionConflict
    | StorageError
    | PoolFailures<L, string>,
    Store | PoolServices<L, string>
  >
}

export {
  drainCancellations,
  fireSchedules,
  pruneRuns,
  reapDeadCommands,
  reconcileSchedules,
  timeoutRuns,
} from './maintenance.ts'
export type {
  MaintenanceOptions,
  PruneParams,
  SweepOptions,
} from './maintenance.ts'
export { closure, verify } from './serve.ts'
export type { PoolFailures, PoolServices, Served } from './serve.ts'
