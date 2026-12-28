import { isDeepStrictEqual } from 'node:util'

import type { Logger } from 'pino'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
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
import type { RecoveryOptions } from './host/recovery.ts'
import type { Deadline } from './lifetime.ts'
import type { RuntimeSnapshot } from './manifest/snapshot.ts'
import type { WorkerPatchResult } from './protocol.ts'
import type { ThreadPlan } from './thread.ts'
import { callHook, hookCall, lifecycleOf } from './context.ts'
import { createRuntimeEnv } from './host/env.ts'
import { createRecoveryPolicy, RecoveryBudget } from './host/recovery.ts'
import {
  resolveRequiredRuntimeArtifact,
  resolveRuntimeArtifact,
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

/** A planned worker and the thread that currently runs it. */
type WorkerSlot = {
  readonly plan: ThreadPlan
  readonly budget: RecoveryBudget
  thread: Thread
  lifetime: Lifetime
  replacing: boolean
  /** Swaps in a new thread, in a lifetime of its own. */
  readonly renew: () => void
}

/**
 * One start attempt: the host runner and the threads it planned, all owned by
 * one lifetime. Members report failures to `failure`; only the attempt that is
 * still current listens, so a released run cannot steer its successor.
 */
type RuntimeRun = {
  readonly id: number
  readonly lifetime: Lifetime
  readonly failure: Deferred.Deferred<never, Error>
  slots: readonly WorkerSlot[]
}

// Numbers every run of this process, so a later run of a runtime always has a
// higher id, also across supervisors. A run starts only once the threads of the
// one before it exited, which lets the watcher retire their patch files as soon
// as it hears from a later run.
let runs = 0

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
  private readonly budget: RecoveryBudget
  private state: NeemRuntimeState = 'idle'
  private lastError: Error | undefined
  private patching = 0
  private current: RuntimeRun | undefined
  private readonly recoveries = new Set<Fiber.Fiber<void>>()
  private stopping: Fiber.Fiber<readonly Error[]> | undefined
  private runRecovery:
    | ((effect: Effect.Effect<void>) => Fiber.Fiber<void>)
    | undefined

  constructor(options: RuntimeSupervisorOptions) {
    this.options = options
    this.name = options.runtimeName
    this.logger = childLogger(options.snapshot.logger, runtimeLabel(this.name))
    this.lifetime = Lifetime.make(lifecycleOf(options.snapshot).stopTimeout)
    this.budget = this.createBudget()
  }

  getState(): NeemRuntimeState {
    return this.state
  }

  getLastError(): Error | undefined {
    return this.lastError
  }

  listThreads(): readonly Thread[] {
    return this.current?.slots.map((slot) => slot.thread) ?? []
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
      // left. A worker being replaced leaves the others of its group serving.
      ready:
        this.state === 'ready' && this.patching === 0 && this.groupsServe(),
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
      const run = this.current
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
          if (
            summary.outcome === 'unavailable' ||
            this.current !== run ||
            this.state !== 'ready' ||
            isDeepStrictEqual(served, this.getUpstreams())
          ) {
            return Effect.void
          }
          return this.syncRoutes(this.freshDeadline(), 'update').pipe(
            Effect.flatMap((error) => this.warnRoutes(error)),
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
      const recoveries = [...this.recoveries]
      if (recoveries.length > 0) {
        for (const recovery of recoveries) recovery.interruptUnsafe()
        // A recovery releasing a run or a worker finishes that release first.
        const joined = yield* within(Fiber.awaitAll(recoveries), deadline)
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
        id: ++runs,
        lifetime,
        failure: Deferred.makeUnsafe(),
        slots: [],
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
        const runnerLifetime = lifetime.fork()
        const runner = yield* HostRunner.start(runnerLifetime, {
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
        run.slots = plans.map((plan, index) =>
          this.createSlot(run, threadsLifetime, plan, index),
        )
        const startThreads = Effect.forEach(
          run.slots,
          ({ thread, lifetime }) => thread.start(lifetime),
          { concurrency: 'unbounded', discard: true },
        )
        if (this.hasHost()) {
          yield* startThreads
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
          yield* runner.start(this.listThreads().map((t) => t.getHandle()))
        } else {
          // The plan was all the runner had to do; its thread would only hold
          // memory for as long as the runtime runs.
          yield* Effect.all(
            [
              startThreads,
              this.release(
                runnerLifetime,
                'Neem host runner did not stop cleanly',
              ),
            ],
            { concurrency: 'unbounded', discard: true },
          )
        }
        yield* this.hook('runtime:ready', this.getUpstreams())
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
        this.logger.debug('Neem runtime ready')
        return
      }
      if (Cause.hasInterruptsOnly(started.cause)) {
        return yield* Effect.interrupt
      }
      const error = Cause.squash(started.cause) as Error
      yield* this.failHook(error)
      if (this.current === run) this.current = undefined
      yield* this.release(lifetime, `Runtime [${this.name}] cleanup failed`)
      return yield* Effect.fail(error)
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
    this.budget.markFailed()
    this.setState(this.budget.exhausted ? 'failed' : 'recovering', error)
    this.runRecoveryFiber(this.recover(error))
  }

  private runRecoveryFiber(recovery: Effect.Effect<void>): void {
    const fiber = this.runRecovery!(
      recovery.pipe(
        Effect.withSpan('neem.runtime.recovery', {
          attributes: { runtime: this.name },
        }),
        // A defect must not leave the runtime recovering forever.
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (Cause.hasInterruptsOnly(cause)) return
            this.giveUp(
              Cause.squash(cause) as Error,
              'Neem runtime recovery failed',
            )
          }),
        ),
      ),
    )
    this.recoveries.add(fiber)
    fiber.addObserver(() => this.recoveries.delete(fiber))
  }

  private giveUp(error: Error, message: string): void {
    this.logger.error({ err: error }, message)
    this.setState('failed', error)
    this.options.onFailure(error)
  }

  private createSlot(
    run: RuntimeRun,
    threadsLifetime: Lifetime,
    plan: ThreadPlan,
    index: number,
  ): WorkerSlot {
    const createThread = () =>
      new Thread({
        context: this.options.context,
        snapshot: this.options.snapshot,
        runtimeName: this.name,
        run: run.id,
        plan,
        index,
        onFailure: (error) => this.onWorkerFailure(run, slot, error),
      })
    const slot: WorkerSlot = {
      plan,
      budget: this.createBudget(),
      replacing: false,
      lifetime: threadsLifetime.fork(),
      thread: createThread(),
      renew: () => {
        slot.lifetime = threadsLifetime.fork()
        slot.thread = createThread()
      },
    }
    return slot
  }

  // A custom host holds a port to every thread it started with, and a
  // development runtime restarts from rewritten output, so both restart as a
  // whole. Any other worker is replaced on its own while its siblings serve.
  private onWorkerFailure(
    run: RuntimeRun,
    slot: WorkerSlot,
    error: Error,
  ): void {
    if (
      this.state !== 'ready' ||
      this.hasHost() ||
      this.options.snapshot.mode !== 'production'
    ) {
      this.report(run, error, `worker ${slot.plan.name}`)
      return
    }
    // A replacement under way learns of the failure from the thread's state.
    if (this.current !== run || slot.replacing) return
    slot.replacing = true
    slot.budget.markFailed()
    // Health and routing drop the failed worker at once.
    this.options.onStateChange()
    this.runRecoveryFiber(this.replaceWorker(slot, error))
  }

  private replaceWorker(
    slot: WorkerSlot,
    initialError: Error,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      let lastError = initialError
      while (!slot.budget.exhausted) {
        const { delayMs, label } = slot.budget.spend()
        this.logger.warn(
          { err: lastError },
          `Replacing Neem worker ${slot.plan.name} after failure (${label})`,
        )
        yield* slot.thread.failureHandled()
        yield* this.release(
          slot.lifetime,
          `Worker [${slot.plan.name}] did not stop cleanly before its replacement`,
        )
        yield* Effect.sleep(delayMs)
        slot.renew()
        const started = yield* Effect.exit(slot.thread.start(slot.lifetime))
        if (started._tag === 'Failure') {
          if (Cause.hasInterruptsOnly(started.cause)) {
            return yield* Effect.interrupt
          }
          lastError = Cause.squash(started.cause) as Error
          continue
        }
        if (slot.thread.getState() !== 'ready') {
          lastError = slot.thread.getHealth().lastError ?? lastError
          continue
        }
        slot.replacing = false
        slot.budget.markReady()
        yield* this.syncRoutes(this.freshDeadline(), 'update').pipe(
          Effect.flatMap((error) => this.warnRoutes(error)),
        )
        this.options.onStateChange()
        // Hooks learn a runtime's upstreams from its start or reload, and the
        // new worker may serve others.
        yield* this.hook('runtime:reload', this.getUpstreams()).pipe(
          Effect.catch((error) =>
            Effect.sync(() =>
              this.logger.warn(
                { err: error },
                'Neem runtime reload hook failed after a worker replacement',
              ),
            ),
          ),
        )
        return
      }
      yield* slot.thread.failureHandled()
      yield* this.failHook(lastError)
      this.giveUp(
        lastError,
        `Neem worker ${slot.plan.name} has no recovery attempts left`,
      )
    })
  }

  private recover(initialError: Error): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      // Detached before hooks and delays, so routing stops reaching the dead
      // worker. Bounded, so a stuck update cannot hold up a stop's join.
      yield* this.withdrawRoutes(this.freshDeadline()).pipe(
        Effect.flatMap((error) => this.warnRoutes(error)),
      )
      yield* this.failHook(initialError)

      let lastError = initialError
      while (!this.budget.exhausted) {
        const { delayMs, label } = this.budget.spend()
        this.logger.warn(
          { err: lastError },
          `Restarting Neem runtime after failure (${label})`,
        )
        const started = yield* Effect.exit(this.restart(delayMs))
        if (started._tag === 'Success') {
          this.setState('ready')
          this.options.onRecovered()
          return
        }
        if (Cause.hasInterruptsOnly(started.cause)) {
          return yield* Effect.interrupt
        }
        lastError = Cause.squash(started.cause) as Error
      }
      this.giveUp(lastError, 'Neem runtime has no recovery attempts left')
    })
  }

  private restart(delayMs: number): Effect.Effect<void, Error> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.sleep(delayMs)
      yield* this.releaseCurrent()
      if (this.options.prepareRecovery)
        yield* attempt(this.options.prepareRecovery)
      yield* this.startRun()
    })
  }

  private createBudget(): RecoveryBudget {
    const { snapshot, recovery } = this.options
    return new RecoveryBudget(
      createRecoveryPolicy(
        snapshot.mode,
        snapshot.config.lifecycle?.recovery,
        recovery,
      ),
      () => Number(this.lifetime.clock.monotonicTimeNanosUnsafe()) / 1e6,
    )
  }

  private hasHost(): boolean {
    return (
      this.options.snapshot.manifest.runtimes[this.name]?.host !== undefined
    )
  }

  // Readiness takes workers of one planner group as interchangeable: the group
  // serves as long as one of them does.
  private groupsServe(): boolean {
    const slots = this.current?.slots ?? []
    const serving = new Set(
      slots
        .filter((slot) => slot.thread.getState() === 'ready')
        .map((slot) => slot.plan.group),
    )
    return slots.every((slot) => serving.has(slot.plan.group))
  }

  private freshDeadline(): Deadline {
    return DeadlineClass.after(
      lifecycleOf(this.options.snapshot).stopTimeout,
      this.lifetime.clock,
    )
  }

  /** Closes a part of the runtime on its own; what fails is only logged. */
  private release(
    lifetime: Lifetime,
    failMessage: string,
    deadline = this.freshDeadline(),
  ): Effect.Effect<void> {
    return lifetime.close(deadline).pipe(
      Effect.flatMap((errors) =>
        Effect.sync(() => {
          for (const error of errors) {
            this.logger.error({ err: error }, failMessage)
          }
        }),
      ),
    )
  }

  // A replaced run is gone either way: what missed the deadline was
  // terminated. Its replacement still starts. Its surviving threads leave
  // routing before they stop, so they drain instead of failing requests.
  private releaseCurrent(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const run = this.current
      if (!run) return Effect.void
      this.current = undefined
      const deadline = this.freshDeadline()
      return this.withdrawRoutes(deadline).pipe(
        Effect.flatMap((error) => this.warnRoutes(error)),
        Effect.andThen(
          this.release(
            run.lifetime,
            'Neem runtime did not stop cleanly before its replacement',
            deadline,
          ),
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
    this.state = state
    this.lastError = error
    if (state === 'ready') this.markReady()
    this.logger.trace({ state, err: error }, 'Neem runtime state')
    this.options.onStateChange()
  }

  private markReady(): void {
    this.budget.markReady()
    for (const slot of this.current?.slots ?? []) slot.budget.markReady()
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
      hostArtifact: resolveRuntimeArtifact(snapshot, this.name, 'host'),
      plannerArtifact: resolveRequiredRuntimeArtifact(
        snapshot,
        this.name,
        'planner',
      ),
    }
  }

  private hook(
    name:
      | 'runtime:start'
      | 'runtime:ready'
      | 'runtime:reload'
      | 'runtime:stop'
      | 'runtime:fail',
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
