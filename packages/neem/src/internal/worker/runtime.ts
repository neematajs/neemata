import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'

import type {
  NeemMode,
  NeemRuntime,
  NeemRuntimeUpstream,
  NeemRuntimeWorker,
  NeemRuntimeWorkerContext,
} from '../../shared/types.ts'
import type { Deadline } from '../lifetime.ts'
import type { WorkerStartFailure } from '../protocol.ts'
import { attempt, causeErrors, closeWithin, within } from '../lifetime.ts'
import { parseRuntimeStartResult } from '../schemas/runtime.ts'
import { normalizeError } from '../utils.ts'

// The share of a worker's stop budget its runtime may spend draining. The rest
// is for what follows the drain: force-closing what is left, the logger flush
// and the exit, then the host's own hooks, proxy and plugins.
const DRAIN_SHARE = 2 / 3
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

/** One runtime the user's worker created, and the scope that stops it. */
type RuntimeInstance = {
  readonly scope: Scope.Closeable
  readonly runtime: NeemRuntime
  /** Aborts this instance's stop signal ahead of a worker stop. */
  readonly forceStop: AbortController
}

export type Bootstrap = {
  worker: NeemRuntimeWorker
  context: NeemRuntimeWorkerContext
}

export type WorkerRuntimeOptions = {
  mode: NeemMode
  /** The running instance ended although nobody stopped it. */
  onFinished: (error: Error) => void
  onStartError: (error: Error, origin: WorkerStartFailure['origin']) => void
  onCleanupError: (error: Error) => void
}

/**
 * Owns the user's runtime inside a worker thread. Every instance lives in a
 * child scope of the worker's root, so stopping the worker releases whatever
 * exists, including a runtime whose factory resolves after the stop: it is
 * released as soon as it is acquired. In development a patch replaces the
 * instance without restarting the thread.
 */
export class WorkerRuntime {
  /** The first start: upstreams, or why the runtime did not come up. */
  readonly ready = Deferred.makeUnsafe<
    readonly NeemRuntimeUpstream[],
    WorkerStartFailure
  >()

  private readonly root = Scope.makeUnsafe()
  // Patches build on each other, so one runs at a time.
  private readonly patchPermit = Semaphore.makeUnsafe(1)
  private readonly options: WorkerRuntimeOptions
  private booting: Fiber.Fiber<unknown, unknown> | undefined
  private current: RuntimeInstance | undefined
  private worker: NeemRuntimeWorker | undefined
  private context: NeemRuntimeWorkerContext | undefined
  private upstreams: readonly NeemRuntimeUpstream[] = []
  private replacing = false
  private stopped = false
  // Aborts the stop signal of every instance once a worker stop has used
  // its drain share.
  private readonly forceStop = new AbortController()

  constructor(options: WorkerRuntimeOptions) {
    this.options = options
  }

  /** What the running instance serves; empty while none runs. */
  getUpstreams(): readonly NeemRuntimeUpstream[] {
    return this.upstreams
  }

  /** Starts the first instance as soon as the thread boots. */
  boot(load: Effect.Effect<Bootstrap, Error>): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      this.booting = yield* Effect.forkIn(
        this.start(load).pipe(
          Effect.onExit((exit) => Deferred.done(this.ready, exit)),
        ),
        this.root,
      )
    })
  }

  /**
   * Why an in-place reload would be refused right now, before the patch
   * client touches anything.
   */
  refusal(): string | undefined {
    if (this.worker?.reload === 'thread') {
      return "Worker requires reload: 'thread'"
    }
    if (this.options.mode !== 'development') {
      return 'In-place worker reload is only available in development'
    }
    if (this.stopped) return 'Neem runtime stopped'
    if (this.replacing) return 'Neem runtime is already reloading'
    return undefined
  }

  /**
   * Runs one patch. Waiting for the previous patch can be interrupted; once
   * this one runs, it runs to the end even if the host stops waiting, since
   * the next patch builds on what it leaves behind.
   */
  patch<A>(apply: Effect.Effect<A>): Effect.Effect<A> {
    return this.patchPermit.withPermit(Effect.uninterruptible(apply))
  }

  /**
   * Replaces the running instance with one from `next`, which may serve
   * other upstreams. Anything failing after the old instance stopped leaves
   * none serving.
   */
  replace(next: NeemRuntimeWorker): Effect.Effect<void, Error> {
    return Effect.gen({ self: this }, function* () {
      const refusal = this.refusal()
      if (refusal) return yield* Effect.fail(new Error(refusal))
      if (next.reload === 'thread') {
        return yield* Effect.fail(
          new Error("Updated worker requires reload: 'thread'"),
        )
      }
      this.replacing = true
      const previous = this.current
      if (previous) {
        this.current = undefined
        this.upstreams = []
        // A reload has no drain budget: the old instance makes way at once.
        previous.forceStop.abort()
        const errors = yield* closeScope(previous.scope)
        if (errors.length > 0) return yield* Effect.fail(aggregate(errors))
      }
      const context = { ...this.context!, definition: next.definition }
      const instance = yield* this.acquire(next, context)
      this.upstreams = yield* this.startInstance(instance)
      this.worker = next
      this.context = context
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          this.replacing = false
        }),
      ),
    )
  }

  /**
   * Stops whatever runs, joining a first start or a patch still acquiring an
   * instance, all within the deadline. Resolves with every error.
   */
  stop(deadline: Deadline): Effect.Effect<readonly Error[]> {
    return Effect.gen({ self: this }, function* () {
      this.stopped = true
      this.scheduleForceStop(deadline)
      const errors: Error[] = []
      // The interrupt only ends waits; an acquisition in flight completes and
      // is released at once, inside the fiber joined here.
      if (this.booting) {
        yield* within(Fiber.interrupt(this.booting), deadline)
      }
      errors.push(
        ...(yield* closeWithin('Neem runtime stop', this.root, deadline)),
      )
      // A patch replacing the instance owns what it acquires after the close.
      const settled = yield* within(
        this.patchPermit.withPermit(Effect.void),
        deadline,
      )
      if (settled._tag === 'None') {
        errors.push(new Error('A worker patch did not settle before the stop'))
      }
      return errors
    })
  }

  private scheduleForceStop(deadline: Deadline): void {
    const delay = deadline.remaining() * DRAIN_SHARE
    // setTimeout treats a delay beyond its 32-bit range as an immediate one.
    if (delay > MAX_TIMER_DELAY_MS) return
    const timer = setTimeout(() => this.forceStop.abort(), delay)
    // Nothing else may keep the thread alive once the runtime has stopped.
    timer.unref()
  }

  private start(
    load: Effect.Effect<Bootstrap, Error>,
  ): Effect.Effect<readonly NeemRuntimeUpstream[], WorkerStartFailure> {
    return Effect.gen({ self: this }, function* () {
      const { worker, context } = yield* load
      this.worker = worker
      this.context = context
      return yield* this.acquire(worker, context)
    }).pipe(
      Effect.mapError((error) => this.startFailure('bootstrap', error)),
      Effect.flatMap((instance) =>
        this.startInstance(instance).pipe(
          Effect.mapError((error) => this.startFailure('start', error)),
        ),
      ),
      Effect.tap((upstreams) =>
        Effect.sync(() => {
          this.upstreams = upstreams
        }),
      ),
    )
  }

  private startFailure(
    origin: WorkerStartFailure['origin'],
    error: Error,
  ): WorkerStartFailure {
    this.options.onStartError(error, origin)
    return { error: normalizeError(error), origin }
  }

  // Published as current before it starts, so a stop reaches an instance
  // whose start is still pending.
  private acquire(
    worker: NeemRuntimeWorker,
    context: NeemRuntimeWorkerContext,
  ): Effect.Effect<RuntimeInstance, Error> {
    return Effect.suspend(() => {
      if (this.stopped) {
        return Effect.fail(new Error('Neem runtime stopped'))
      }
      const scope = Scope.forkUnsafe(this.root)
      const forceStop = new AbortController()
      const signal = AbortSignal.any([this.forceStop.signal, forceStop.signal])
      return Effect.acquireRelease(
        attempt(() => worker.createRuntime(context)),
        (runtime) => attempt(() => runtime.stop({ signal })).pipe(Effect.orDie),
      ).pipe(
        Scope.provide(scope),
        Effect.map((runtime) => {
          const instance = { scope, runtime, forceStop }
          this.current = instance
          return instance
        }),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      )
    })
  }

  // An instance that fails to start is stopped before the failure is
  // reported; the runtime may have acquired resources on its way.
  private startInstance(
    instance: RuntimeInstance,
  ): Effect.Effect<readonly NeemRuntimeUpstream[], Error> {
    return attempt(() => instance.runtime.start()).pipe(
      Effect.flatMap((result) =>
        Effect.try({
          try: () => parseRuntimeStartResult(result),
          catch: normalizeError,
        }),
      ),
      Effect.tap(() => this.watch(instance)),
      Effect.tapError(() => this.discard(instance)),
    )
  }

  private discard(instance: RuntimeInstance): Effect.Effect<void> {
    if (this.current === instance) this.current = undefined
    // It never served, or cannot stay: nothing in it is worth draining.
    instance.forceStop.abort()
    return closeScope(instance.scope).pipe(
      Effect.flatMap((errors) =>
        Effect.sync(() => {
          for (const error of errors) this.options.onCleanupError(error)
        }),
      ),
    )
  }

  // A runtime that settles `finished` before anyone stopped it is a failure:
  // a ready worker must not become a silent zombie. Closing the instance
  // interrupts this watch before it stops the runtime.
  private watch(instance: RuntimeInstance): Effect.Effect<void> {
    const { finished } = instance.runtime
    if (!finished) return Effect.void
    return attempt(() => finished).pipe(
      Effect.match({
        onSuccess: () =>
          new Error('Neem runtime finished before stop was requested'),
        onFailure: (error) => error,
      }),
      Effect.flatMap((error) =>
        Effect.sync(() => {
          if (!this.stopped && this.current === instance) {
            this.options.onFinished(error)
          }
        }),
      ),
      Effect.forkIn(instance.scope),
      Effect.asVoid,
    )
  }
}

function closeScope(scope: Scope.Closeable): Effect.Effect<readonly Error[]> {
  return Effect.exit(Scope.close(scope, Exit.void)).pipe(
    Effect.map((exit) => (Exit.isFailure(exit) ? causeErrors(exit.cause) : [])),
  )
}

function aggregate(errors: readonly Error[]): Error {
  return errors.length === 1
    ? errors[0]!
    : new AggregateError(
        errors,
        errors.map((error) => error.message).join('; '),
      )
}
