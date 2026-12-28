import { isDeepStrictEqual } from 'node:util'

import type { Logger } from 'pino'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'

import type {
  NeemRuntimeServerRuntimeHealth,
  NeemRuntimeState,
  NeemRuntimeUpstream,
  NeemWorkerPoolHealth,
  NeemWorkerPoolState,
  NeemWorkerState,
} from '../shared/types.ts'
import type { WorkerUpdate } from './build/updates.ts'
import type { HostContext } from './context.ts'
import type { RecoveryOptions, RecoveryPolicy } from './host/recovery.ts'
import type { Deadline } from './lifetime.ts'
import type { RuntimeSnapshot } from './manifest/snapshot.ts'
import type { WorkerPatchResult } from './protocol.ts'
import { callHook, hookCall, lifecycleOf } from './context.ts'
import { createRuntimeEnv } from './host/env.ts'
import { CrashBudget, createRecoveryPolicy } from './host/recovery.ts'
import {
  resolveRequiredRuntimeArtifact,
  resolveThreadTopology,
} from './host/topology.ts'
import {
  attempt,
  Deadline as DeadlineClass,
  detachedWithin,
  Lifetime,
  releaseStep,
  within,
} from './lifetime.ts'
import { childLogger, runtimeLabel } from './logger.ts'
import { HostRunner } from './runner.ts'
import { callbackRunner } from './tasks.ts'
import { Thread } from './thread.ts'

export type RuntimeSupervisorOptions = {
  context: HostContext
  snapshot: RuntimeSnapshot
  runtimeName: string
  recovery?: RecoveryOptions
  // Runs after the failed run is released and before the next starts.
  prepareRecovery?: () => Promise<void>
  /** A failure recovery could not repair. */
  onFailure: (error: Error) => void
  onRecovered: () => void
  // The threads' upstreams changed, by a failure, a release or a patch:
  // publishes the current ones to routing, and fails when it could not.
  onUpstreamsChange: () => Effect.Effect<void, Error>
  // Runtime state and patches in flight feed the host's readiness.
  onStateChange: () => void
}

type PatchOutcome = {
  thread: Thread
  result: WorkerPatchResult
}

/**
 * One start attempt: the host runner and the threads it planned, all owned by
 * one lifetime. Members report failures to `failure`; only the attempt that is
 * still current listens, so a released run cannot steer its successor.
 */
type RuntimeRun = {
  readonly lifetime: Lifetime
  readonly failure: Deferred.Deferred<never, Error>
  threads: readonly Thread[]
}

/**
 * Sole owner of one runtime. A start or a recovery is the runtime's one
 * operation at a time; `stop` interrupts it, joins it and closes everything
 * the runtime still owns, within one deadline.
 */
export class RuntimeSupervisor {
  readonly name: string
  private readonly options: RuntimeSupervisorOptions
  private readonly logger: Logger
  private readonly lifetime: Lifetime
  private state: NeemRuntimeState = 'idle'
  private lastError: Error | undefined
  private patching = 0
  private reachable = true
  private readonly crashBudget = new CrashBudget()
  private current: RuntimeRun | undefined
  private recovery: Fiber.Fiber<void> | undefined
  private stopping: Fiber.Fiber<readonly Error[]> | undefined
  private runRecovery:
    | ((effect: Effect.Effect<void>) => Fiber.Fiber<void>)
    | undefined

  constructor(options: RuntimeSupervisorOptions) {
    this.options = options
    this.name = options.runtimeName
    this.logger = childLogger(options.snapshot.logger, runtimeLabel(this.name))
    this.lifetime = Lifetime.make(lifecycleOf(options.snapshot).stopTimeout)
  }

  getState(): NeemRuntimeState {
    return this.state
  }

  getLastError(): Error | undefined {
    return this.lastError
  }

  listThreads(): readonly Thread[] {
    return this.current?.threads ?? []
  }

  getUpstreams(): readonly NeemRuntimeUpstream[] {
    // A stopping runtime takes no new traffic while its threads drain.
    if (this.state === 'stopping' || this.state === 'stopped') return []
    return this.listThreads().flatMap((thread) => thread.getUpstreams())
  }

  getHealth(): NeemRuntimeServerRuntimeHealth {
    return {
      name: this.name,
      // A recovering runtime has no threads for a moment and still serves nothing.
      // Neither does a patching one: a worker closes its runtime instance
      // before it starts the replacement, so nothing serves the runtime
      // meanwhile, and routing may still hold the upstreams the replacement
      // left.
      ready: this.state === 'ready' && this.patching === 0 && this.reachable,
      state: this.state,
      pool: this.getPoolHealth(),
      threads: this.listThreads().map((thread) => thread.getHealth()),
    }
  }

  /** Brings the first run up; an interrupted start leaves it to `stop`. */
  start(): Effect.Effect<void, Error> {
    return Effect.suspend(() => {
      if (this.state !== 'idle') {
        return Effect.fail(
          new Error(`Runtime [${this.name}] cannot start while ${this.state}`),
        )
      }
      this.setState('starting')
      return Effect.gen({ self: this }, function* () {
        this.lifetime.clock = yield* Clock.Clock
        this.runRecovery = yield* callbackRunner(this.lifetime)
        yield* this.startRun()
      }).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => this.setState('failed', error)),
        ),
        Effect.tap(() => Effect.sync(() => this.setState('ready'))),
      )
    })
  }

  /**
   * Stops within the deadline and resolves with every cleanup error. A stop
   * requested while one runs joins it and shares its deadline.
   */
  stop(deadline: Deadline): Effect.Effect<readonly Error[]> {
    // Every step of the stop bounds itself by the first deadline, so joining
    // it needs no bound of its own.
    return Effect.gen({ self: this }, function* () {
      this.stopping ??= yield* Effect.forkDetach(this.runStop(deadline))
      return yield* Fiber.join(this.stopping)
    })
  }

  /**
   * Applies one DevEngine update to every thread. Each thread tells from the
   * update's generation whether the output it loaded already has it, or
   * whether it missed earlier ones and must catch up. A thread whose runtime
   * instance the patch retired without a replacement fails as if it had
   * crashed, so recovery restarts the runtime from the output on disk. A replacement may
   * serve other upstreams, such as a newly assigned port; routing follows
   * before the runtime reports ready again.
   */
  applyPatch(update: WorkerUpdate): Effect.Effect<RuntimePatchResult> {
    return Effect.suspend(() => {
      if (this.state !== 'ready') {
        return Effect.succeed(rejected(`Runtime [${this.name}] is not ready`))
      }
      const threads = this.listThreads()
      const maxPatches =
        this.options.snapshot.manifest.config.build?.updates?.maxPatches ?? 50
      // The budget allows exactly maxPatches patches; the restart before the
      // next one rebuilds with that edit included.
      if (threads.some((thread) => thread.patches >= maxPatches)) {
        return Effect.succeed({
          ...rejected(`Worker patch budget reached (${maxPatches})`),
          reset: true as const,
        })
      }
      const run = this.current!
      const served = this.getUpstreams()
      const patch = Effect.forEach(
        threads,
        (thread): Effect.Effect<PatchOutcome> =>
          thread.applyPatch(update).pipe(
            // A timed-out patch or a worker gone mid-patch: neither shows
            // that the runtime instance survived.
            Effect.catch((error) =>
              Effect.succeed(patchResult('unavailable', error.message)),
            ),
            Effect.map((result) => ({ thread, result })),
          ),
        { concurrency: 'unbounded' },
      ).pipe(
        Effect.map((results) => this.summarizePatch(results)),
        Effect.tap((summary) => {
          // Recovery withdraws the routes of threads left without a runtime
          // instance, and a runtime replaced or stopped meanwhile published
          // its own.
          const updated = this.getUpstreams()
          if (
            summary.outcome === 'unavailable' ||
            this.current !== run ||
            this.state !== 'ready' ||
            isDeepStrictEqual(served, updated)
          ) {
            return Effect.void
          }
          return this.syncRoutes(
            DeadlineClass.after(
              lifecycleOf(this.options.snapshot).stopTimeout,
              this.lifetime.clock,
            ),
            'update',
          ).pipe(
            Effect.flatMap((error) => this.warnRoutes(error)),
            Effect.andThen(this.checkRoutes(run)),
          )
        }),
      )
      // Only readiness changes: the state stays ready, so a thread the patch
      // retires still fails into recovery. Routing is updated inside, so the
      // runtime is not ready while the proxy still holds replaced upstreams.
      return Effect.acquireUseRelease(
        Effect.sync(() => this.trackPatch(1)),
        () => patch,
        () => Effect.sync(() => this.trackPatch(-1)),
      )
    })
  }

  private trackPatch(delta: 1 | -1): void {
    this.patching += delta
    this.options.onStateChange()
  }

  private summarizePatch(results: readonly PatchOutcome[]): RuntimePatchResult {
    let rejectedReason: string | undefined
    let unavailable: string | undefined
    for (const { thread, result } of results) {
      if (result.outcome === 'rejected') rejectedReason ??= result.reason
      if (result.outcome === 'unavailable') {
        unavailable ??= result.reason
        thread.reportFailure(
          new Error(
            `Worker [${thread.name}] has no running runtime after a failed patch: ${result.reason}`,
          ),
        )
      }
    }
    if (unavailable !== undefined) {
      return { outcome: 'unavailable', reason: unavailable }
    }
    if (rejectedReason !== undefined) {
      return { outcome: 'rejected', reason: rejectedReason }
    }
    return { outcome: 'applied' }
  }

  private runStop(deadline: Deadline): Effect.Effect<readonly Error[]> {
    return Effect.gen({ self: this }, function* () {
      this.setState('stopping')
      const errors: Error[] = []
      // Routing stops before any thread does, so requests never reach a
      // thread that is already shutting down.
      const withdrawal = yield* this.withdrawRoutes(deadline)
      if (withdrawal) errors.push(withdrawal)
      const recovery = this.recovery
      if (recovery) {
        recovery.interruptUnsafe()
        // A recovery releasing a run finishes that release first.
        const joined = yield* within(Fiber.await(recovery), deadline)
        if (Option.isNone(joined)) {
          errors.push(
            new Error(
              `Runtime [${this.name}] recovery did not settle before the stop deadline`,
            ),
          )
        }
      }
      errors.push(...(yield* this.lifetime.close(deadline)))
      this.current = undefined
      this.setState('stopped')
      return errors
    })
  }

  // One start attempt: a run brought to ready, or released and failed.
  // An interrupted attempt leaves its run to whoever interrupted it.
  private startRun(): Effect.Effect<void, Error> {
    return Effect.gen({ self: this }, function* () {
      const lifetime = this.lifetime.fork()
      const run: RuntimeRun = {
        lifetime,
        failure: Deferred.makeUnsafe(),
        threads: [],
      }
      this.current = run
      this.logger.debug('Neem runtime starting')

      // Registered first, so it runs last, after the threads and runner.
      yield* Scope.addFinalizer(
        lifetime.scope,
        Effect.suspend(() => {
          this.logger.debug('Neem runtime stopping')
          return releaseStep(
            `Runtime [${this.name}] hook [runtime:stop]`,
            this.hook('runtime:stop'),
            lifetime.deadline(),
          )
        }),
      )

      const bringUp = Effect.gen({ self: this }, function* () {
        yield* this.hook('runtime:start')
        const runner = yield* HostRunner.start(lifetime, {
          snapshot: this.options.snapshot,
          data: this.runnerData(),
          env: this.runtimeEnv(),
          registry: this.options.context.registry,
          onFailure: (error) => this.report(run, error, 'host'),
        })
        const plan = yield* runner.plan()
        const plans = yield* Effect.try({
          try: () =>
            resolveThreadTopology({
              snapshot: this.options.snapshot,
              runtimeName: this.name,
              plan,
            }),
          catch: (error) => error as Error,
        })
        this.logger.trace(
          {
            threads: plans.map((plan) => ({
              name: plan.name,
              artifactId: plan.artifact.id,
            })),
          },
          'Neem runtime worker topology',
        )
        const threadsLifetime = lifetime.fork('parallel')
        run.threads = plans.map(
          (plan, index) =>
            new Thread({
              context: this.options.context,
              snapshot: this.options.snapshot,
              runtimeName: this.name,
              plan,
              index,
              onFailure: (error, thread) =>
                this.report(run, error, `worker ${thread.name}`),
            }),
        )
        yield* Effect.forEach(
          run.threads,
          (thread) => thread.start(threadsLifetime.fork()),
          { concurrency: 'unbounded', discard: true },
        )
        // Registered after the threads, so the user's host stops before them.
        yield* Scope.addFinalizer(
          lifetime.scope,
          Effect.suspend(() =>
            releaseStep(
              `Runtime [${this.name}] host stop`,
              runner.stopHost(lifetime.deadline()),
              lifetime.deadline(),
            ),
          ),
        )
        yield* runner.start(run.threads.map((thread) => thread.getHandle()))
        yield* this.hook('runtime:ready', this.getUpstreams())
        yield* this.checkRoutes(run)
      })

      // A member failing while the attempt starts fails the attempt.
      const started = yield* Effect.raceFirst(
        bringUp,
        Deferred.await(run.failure),
      ).pipe(Effect.exit)

      if (started._tag === 'Success') {
        yield* Deferred.await(run.failure).pipe(
          Effect.flatMap(() => Effect.void),
          Effect.catch((error) =>
            Effect.sync(() => this.onFailure(run, error)),
          ),
          Effect.forkIn(lifetime.scope),
        )
        if (this.options.snapshot.config.runtimes[this.name]?.proxy) {
          yield* this.monitorRoutes(run).pipe(Effect.forkIn(lifetime.scope))
        }
        this.logger.debug('Neem runtime ready')
        return
      }
      if (Cause.hasInterruptsOnly(started.cause)) {
        return yield* Effect.interrupt
      }
      const error = Cause.squash(started.cause) as Error
      yield* this.failHook(error)
      if (this.current === run) this.current = undefined
      const cleanup = yield* lifetime.close(
        DeadlineClass.after(
          lifecycleOf(this.options.snapshot).stopTimeout,
          this.lifetime.clock,
        ),
      )
      for (const cleanupError of cleanup) {
        this.logger.warn(
          new Error(`Runtime [${this.name}] cleanup failed`, {
            cause: cleanupError,
          }),
        )
      }
      return yield* Effect.fail(error)
    })
  }

  // A healthy sibling can cover a failed listener of the same transport.
  // Host-only runtimes and workers advertising nothing have nothing to check.
  private checkRoutes(run: RuntimeRun): Effect.Effect<void> {
    if (!this.options.snapshot.config.runtimes[this.name]?.proxy)
      return Effect.void
    return Effect.gen({ self: this }, function* () {
      const advertised = run.threads.map((thread) => thread.getUpstreams())
      const available = yield* Effect.forEach(
        run.threads,
        (thread) => thread.probe(run.lifetime.scope),
        { concurrency: 'unbounded' },
      )
      // A patch or replacement can change the listeners while a probe runs.
      if (
        this.current !== run ||
        run.threads.some((thread, i) => thread.getUpstreams() !== advertised[i])
      )
        return
      const transports = new Set(available.flat())
      this.reachable = advertised.every((list) =>
        list.every((upstream) => transports.has(upstream.type)),
      )
    })
  }

  private monitorRoutes(run: RuntimeRun): Effect.Effect<void> {
    const interval = Math.max(
      100,
      this.options.snapshot.config.server?.upstreamChecks?.interval ?? 5_000,
    )
    return Effect.gen({ self: this }, function* () {
      while (this.current === run) {
        yield* Effect.sleep(interval)
        if (this.state !== 'ready' || this.patching) continue
        const before = this.reachable
        yield* this.checkRoutes(run)
        if (before !== this.reachable) this.options.onStateChange()
      }
    })
  }

  private report(run: RuntimeRun, error: Error, source: string): void {
    if (this.current !== run) return
    this.logger.warn({ err: error }, `Neem runtime ${source} failed`)
    Deferred.doneUnsafe(run.failure, Effect.fail(error))
  }

  // Only a ready runtime recovers; any other state already has an owner.
  private onFailure(run: RuntimeRun, error: Error): void {
    if (this.current !== run || this.state !== 'ready') return
    const policy = createRecoveryPolicy(
      this.options.snapshot.mode,
      this.options.recovery,
    )
    const exhausted =
      policy.attempts > 0 &&
      this.crashBudget.exhausted(
        this.lifetime.clock.monotonicTimeNanosUnsafe(),
        policy,
      )
    this.setState(
      policy.attempts === 0 || exhausted ? 'failed' : 'recovering',
      error,
    )
    this.recovery = this.runRecovery!(
      this.recover(error, policy, exhausted).pipe(
        Effect.withSpan('neem.runtime.recovery', {
          attributes: { runtime: this.name },
        }),
        // A defect must not leave the runtime recovering forever.
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (Cause.hasInterruptsOnly(cause)) return
            const failure = Cause.squash(cause) as Error
            this.logger.error({ err: failure }, 'Neem runtime recovery failed')
            this.setState('failed', failure)
            this.options.onFailure(failure)
          }),
        ),
      ),
    )
  }

  private recover(
    initialError: Error,
    policy: RecoveryPolicy,
    exhausted: boolean,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      // Detached before hooks and delays, so routing stops reaching the dead
      // worker. Bounded, so a stuck update cannot hold up a stop's join.
      yield* this.withdrawRoutes(
        DeadlineClass.after(
          lifecycleOf(this.options.snapshot).stopTimeout,
          this.lifetime.clock,
        ),
      ).pipe(Effect.flatMap((error) => this.warnRoutes(error)))
      yield* this.failHook(initialError)
      if (exhausted || policy.attempts === 0) {
        if (exhausted) {
          this.logger.error(
            { err: initialError },
            'Neem runtime crash loop exhausted recovery',
          )
          yield* this.releaseCurrent()
        }
        this.options.onFailure(initialError)
        return
      }

      let attemptNumber = 0
      let lastError = initialError
      const next = yield* Schedule.toStepWithSleep(
        Schedule.exponential(policy.delayMs, policy.factor).pipe(
          Schedule.modifyDelay(({ duration }) =>
            Effect.succeed(
              Math.min(Duration.toMillis(duration), policy.maxDelayMs),
            ),
          ),
        ),
      )
      const restart = Effect.gen({ self: this }, function* () {
        attemptNumber++
        this.logger.warn(
          { err: lastError },
          `Restarting Neem runtime after failure (${attemptNumber}/${policy.attempts})`,
        )
        yield* next(lastError).pipe(Effect.orDie)
        yield* this.releaseCurrent()
        if (this.options.prepareRecovery)
          yield* attempt(this.options.prepareRecovery)
        yield* this.startRun()
      }).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
          lastError = Cause.squash(cause) as Error
          return Effect.fail(lastError)
        }),
      )
      // The first restart also waits; retry counts are additional attempts.
      const started = yield* Effect.exit(
        restart.pipe(Effect.retry(Schedule.recurs(policy.attempts - 1))),
      )
      if (started._tag === 'Success') {
        this.setState('ready')
        this.options.onRecovered()
        return
      }
      if (Cause.hasInterruptsOnly(started.cause)) return yield* Effect.interrupt
      this.logger.error({ err: lastError }, 'Neem runtime recovery exhausted')
      this.setState('failed', lastError)
      this.options.onFailure(lastError)
    })
  }

  // A replaced run is gone either way: what missed the deadline was
  // terminated. Its replacement still starts. Its surviving threads leave
  // routing before they stop, so they drain instead of failing requests.
  private releaseCurrent(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const run = this.current
      if (!run) return Effect.void
      this.current = undefined
      const deadline = DeadlineClass.after(
        lifecycleOf(this.options.snapshot).stopTimeout,
        this.lifetime.clock,
      )
      return this.withdrawRoutes(deadline).pipe(
        Effect.flatMap((error) => this.warnRoutes(error)),
        Effect.andThen(run.lifetime.close(deadline)),
        Effect.flatMap((errors) =>
          Effect.sync(() => {
            for (const error of errors) {
              this.logger.error(
                { err: error },
                'Neem runtime did not stop cleanly before its replacement',
              )
            }
          }),
        ),
      )
    })
  }

  // Routing changes are normally instant. One stuck in native code may take
  // half of what is left at most, so the threads keep time to stop. Waiting
  // for it stays interruptible, so a stop never joins a stuck update.
  // Resolves with why routing may not match the threads; they go on anyway.
  // The update covers every runtime, so the failure may be another one's.
  private syncRoutes(
    deadline: Deadline,
    change: 'withdrawal' | 'update',
  ): Effect.Effect<Error | undefined> {
    return Effect.suspend(() =>
      detachedWithin(
        this.options.onUpstreamsChange(),
        DeadlineClass.after(deadline.remaining() / 2, this.lifetime.clock),
      ),
    ).pipe(
      Effect.map((done) =>
        Option.isSome(done) ? undefined : new Error('timed out'),
      ),
      Effect.catch((error) => Effect.succeed(error)),
      Effect.map(
        (cause) =>
          cause &&
          new Error(
            `Runtime [${this.name}] route ${change} was not confirmed`,
            { cause },
          ),
      ),
    )
  }

  // Routing stops reaching threads that are about to stop.
  private withdrawRoutes(deadline: Deadline): Effect.Effect<Error | undefined> {
    return this.syncRoutes(deadline, 'withdrawal')
  }

  // A recovery or a patch goes on without the change; only a stop reports it.
  private warnRoutes(error: Error | undefined): Effect.Effect<void> {
    return Effect.sync(() => {
      if (error) this.logger.warn({ err: error }, error.message)
    })
  }

  // Stopping and stopped belong to stop: an operation settling after the stop
  // began must not move the runtime to another state.
  private setState(state: NeemRuntimeState, error?: Error): void {
    if (this.state === 'stopped') return
    if (this.state === 'stopping' && state !== 'stopped') return
    if (state === 'ready')
      this.crashBudget.ready(this.lifetime.clock.monotonicTimeNanosUnsafe())
    this.state = state
    this.lastError = error
    this.logger.trace({ state, err: error }, 'Neem runtime state')
    this.options.onStateChange()
  }

  private runtimeEnv(): NodeJS.ProcessEnv {
    return createRuntimeEnv({
      manifest: this.options.snapshot.manifest,
      runtimeName: this.name,
      overrideEnv: this.options.snapshot.env,
    })
  }

  private runnerData() {
    const { snapshot } = this.options
    return {
      mode: snapshot.mode,
      runtimeName: this.name,
      logger: snapshot.manifest.config.logger,
      outDir: snapshot.outDir,
      hostArtifact: resolveRequiredRuntimeArtifact(snapshot, this.name, 'host'),
      plannerArtifact: resolveRequiredRuntimeArtifact(
        snapshot,
        this.name,
        'planner',
      ),
    }
  }

  private hook(
    name: 'runtime:start' | 'runtime:ready' | 'runtime:stop' | 'runtime:fail',
    upstreams?: readonly NeemRuntimeUpstream[],
    error?: Error,
  ): Effect.Effect<void, Error> {
    const { context, snapshot } = this.options
    return callHook(hookCall(context.hooks, snapshot), name, {
      mode: snapshot.mode,
      name: this.name,
      upstreams,
      error,
    })
  }

  private failHook(error: Error): Effect.Effect<void> {
    return this.hook('runtime:fail', undefined, error).pipe(
      Effect.catch((hookError) =>
        Effect.sync(() =>
          this.logger.warn(
            new Error(`Runtime [${this.name}] fail hook failed`, {
              cause: hookError,
            }),
          ),
        ),
      ),
    )
  }

  private getPoolHealth(): NeemWorkerPoolHealth {
    const threads = this.listThreads()
    const counts: Record<NeemWorkerState, number> = {
      idle: 0,
      starting: 0,
      ready: 0,
      stopping: 0,
      stopped: 0,
      failed: 0,
    }
    for (const thread of threads) counts[thread.getState()]++
    const size = threads.length
    return {
      name: `runtime:${this.name}`,
      state: poolState(counts, size),
      size,
      ready: counts.ready,
      failed: counts.failed,
      stopped: counts.stopped,
      starting: counts.starting,
    }
  }
}

function poolState(
  counts: Record<NeemWorkerState, number>,
  size: number,
): NeemWorkerPoolState {
  if (size === 0) return 'ready'
  if (counts.idle === size) return 'idle'
  if (counts.starting > 0) return 'starting'
  if (counts.stopping > 0) return 'stopping'
  if (counts.stopped === size) return 'stopped'
  if (counts.ready === size) return 'ready'
  if (counts.ready > 0) return 'degraded'
  if (counts.failed > 0) return 'failed'
  return 'idle'
}

function rejected(reason: string): RuntimePatchResult {
  return { outcome: 'rejected', reason }
}

function patchResult(
  outcome: 'rejected' | 'unavailable',
  reason: string,
): WorkerPatchResult {
  return { outcome, patches: 0, reason }
}

export type RuntimePatchResult =
  | { outcome: 'applied' }
  // `reset` marks the patch budget: the runtime restarts although nothing
  // failed, so the next bundle carries every patch.
  | { outcome: 'rejected'; reason: string; reset?: true }
  // A thread was left without a runtime instance, so recovery is already
  // restarting the runtime.
  | { outcome: 'unavailable'; reason: string }
