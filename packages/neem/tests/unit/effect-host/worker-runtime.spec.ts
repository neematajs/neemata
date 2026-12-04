import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { describe, expect, it } from 'vitest'

import type {
  NeemRuntime,
  NeemRuntimeWorker,
  NeemRuntimeWorkerContext,
} from '../../../src/shared/types.ts'
import { Deadline } from '../../../src/internal/lifetime.ts'
import { WorkerRuntime } from '../../../src/internal/worker/runtime.ts'

type Gate = { promise: Promise<void>; open: () => void }

function gate(): Gate {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

function createHarness(mode: 'development' | 'production' = 'development') {
  const events: string[] = []
  const finished: Error[] = []
  const runtime = new WorkerRuntime({
    mode,
    onFinished: (error) => finished.push(error),
    onStartError: () => {},
    onCleanupError: () => {},
  })
  const worker = (
    name: string,
    options: {
      created?: Promise<void>
      finished?: Promise<void>
      upstreams?: { type: 'http'; url: string }[]
      startError?: Error
      stop?: NeemRuntime['stop']
    } = {},
  ): NeemRuntimeWorker =>
    ({
      definition: { name },
      async createRuntime() {
        events.push(`${name}:create`)
        await options.created
        events.push(`${name}:created`)
        const created: NeemRuntime = {
          start: () => {
            events.push(`${name}:start`)
            if (options.startError) throw options.startError
            return options.upstreams ?? []
          },
          stop: (stopOptions) => {
            events.push(`${name}:stop`)
            return options.stop?.(stopOptions)
          },
          finished: options.finished,
        }
        return created
      },
    }) as NeemRuntimeWorker
  const boot = (next: NeemRuntimeWorker) =>
    Effect.runSync(
      runtime.boot(
        Effect.succeed({
          worker: next,
          context: { definition: next.definition } as NeemRuntimeWorkerContext,
        }),
      ),
    )
  return { runtime, events, finished, worker, boot }
}

describe('WorkerRuntime', () => {
  it('stops a runtime whose factory resolves only after the stop began', async () => {
    const { runtime, events, worker, boot } = createHarness()
    const created = gate()
    boot(worker('first', { created: created.promise }))
    await Promise.resolve()

    const stopping = Effect.runPromise(runtime.stop(Deadline.after(5_000)))
    setTimeout(created.open, 20)
    expect(await stopping).toEqual([])
    // The stop waited for the late runtime and stopped it, without starting it.
    expect(events).toEqual(['first:create', 'first:created', 'first:stop'])
  })

  it('signals a stop still waiting to force-close before the deadline passes', async () => {
    const { runtime, events, worker, boot } = createHarness('production')
    let abortedAfter: number | undefined
    let startedAt = 0
    // A graceful stop that would wait forever, e.g. on a long-lived request,
    // unless it force-closes once signalled.
    const stop: NeemRuntime['stop'] = (options) =>
      new Promise<void>((resolve) => {
        options?.signal.addEventListener('abort', () => {
          abortedAfter = Date.now() - startedAt
          resolve()
        })
      })
    boot(worker('first', { stop }))
    await Effect.runPromise(Deferred.await(runtime.ready))

    startedAt = Date.now()
    expect(await Effect.runPromise(runtime.stop(Deadline.after(900)))).toEqual(
      [],
    )
    expect(events).toEqual([
      'first:create',
      'first:created',
      'first:start',
      'first:stop',
    ])
    // Two thirds of the budget, leaving the rest to what follows the drain.
    expect(abortedAfter).toBeGreaterThanOrEqual(550)
    expect(abortedAfter).toBeLessThan(900)
  })

  it('force-stops a generation a reload replaces, with a fresh signal for the next', async () => {
    const { runtime, events, worker, boot } = createHarness()
    // Like a server with an open request: stops only once force-closed.
    const drain: NeemRuntime['stop'] = (options) =>
      new Promise<void>((resolve) => {
        if (options!.signal.aborted) resolve()
        options!.signal.addEventListener('abort', () => resolve())
      })
    boot(worker('first', { stop: drain }))
    await Effect.runPromise(Deferred.await(runtime.ready))

    let abortedAtStop: boolean | undefined
    await Effect.runPromise(
      runtime.replace(
        worker('second', {
          stop: (options) => {
            abortedAtStop = options!.signal.aborted
          },
        }),
      ),
    )
    expect(events).toContain('second:start')

    expect(
      await Effect.runPromise(runtime.stop(Deadline.after(5_000))),
    ).toEqual([])
    // The first generation's abort did not carry over.
    expect(abortedAtStop).toBe(false)
  }, 2_000)

  it('runs one patch at a time even when the caller stops waiting', async () => {
    const { runtime } = createHarness()
    const first = gate()
    const order: string[] = []
    const patch = (name: string, done?: Promise<void>) =>
      runtime.patch(
        Effect.promise(async () => {
          order.push(`${name}:begin`)
          await done
          order.push(`${name}:end`)
        }),
      )

    const firstFiber = Effect.runFork(patch('first', first.promise))
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The host gave up on the first patch: it still owns the worker's modules.
    const interrupted = Effect.runFork(Fiber.interrupt(firstFiber))
    const second = Effect.runPromise(patch('second'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual(['first:begin'])

    first.open()
    await second
    await Effect.runPromise(Fiber.await(interrupted))
    expect(order).toEqual([
      'first:begin',
      'first:end',
      'second:begin',
      'second:end',
    ])
  })

  it('drops a patch that is interrupted while it waits for its turn', async () => {
    const { runtime } = createHarness()
    const first = gate()
    const ran: string[] = []
    const running = Effect.runPromise(
      runtime.patch(Effect.promise(() => first.promise)),
    )
    const waiting = Effect.runFork(
      runtime.patch(Effect.sync(() => ran.push('waiting'))),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    await Effect.runPromise(Fiber.interrupt(waiting))
    first.open()
    await running
    expect(ran).toEqual([])
  })

  it('reports only an unexpected end of the generation that is current', async () => {
    const { runtime, finished, worker, boot } = createHarness()
    const firstDone = gate()
    boot(worker('first', { finished: firstDone.promise }))
    await Effect.runPromise(Deferred.await(runtime.ready))

    await Effect.runPromise(runtime.replace(worker('second')))
    // The replaced generation ending is expected and must not fail the worker.
    firstDone.open()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(finished).toEqual([])

    const third = gate()
    await Effect.runPromise(
      runtime.replace(worker('third', { finished: third.promise })),
    )
    third.open()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(finished.map((error) => error.message)).toEqual([
      'Neem runtime finished before stop was requested',
    ])
  })

  it('serves the upstreams of a replacement, and none once a replacement fails', async () => {
    const { runtime, events, worker, boot } = createHarness()
    boot(worker('first', { upstreams: [{ type: 'http', url: 'http://a' }] }))
    await Effect.runPromise(Deferred.await(runtime.ready))
    expect(runtime.getUpstreams()).toEqual([{ type: 'http', url: 'http://a' }])

    await Effect.runPromise(
      runtime.replace(
        worker('second', { upstreams: [{ type: 'http', url: 'http://b' }] }),
      ),
    )
    expect(runtime.getUpstreams()).toEqual([{ type: 'http', url: 'http://b' }])
    expect(events).toEqual([
      'first:create',
      'first:created',
      'first:start',
      'first:stop',
      'second:create',
      'second:created',
      'second:start',
    ])

    // The second generation stopped before the third failed to start.
    await Effect.runPromise(
      Effect.flip(
        runtime.replace(worker('third', { startError: new Error('boom') })),
      ),
    )
    expect(runtime.getUpstreams()).toEqual([])
    expect(
      await Effect.runPromise(runtime.stop(Deadline.after(1_000))),
    ).toEqual([])
  })

  it('refuses generation reloads outside development', async () => {
    const { runtime, worker, boot } = createHarness('production')
    boot(worker('first'))
    await Effect.runPromise(Deferred.await(runtime.ready))
    expect(runtime.refusal()).toBe(
      'Worker generation reload is only available in development',
    )
  })
})
