import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { serve, type Host } from '../../../src/host.ts'
import { createHostHooks } from '../../../src/internal/hooks.ts'
import { Deadline } from '../../../src/internal/lifetime.ts'
import { createTempDir } from '../../support/temp.ts'
import { createSupervisor, listenToWorkers } from './support/runtime.ts'

let workers: ReturnType<typeof listenToWorkers>
afterEach(() => workers?.close())

describe('RuntimeSupervisor', () => {
  it('releases a scoped host when its consumer fails', async () => {
    workers = listenToWorkers()
    const { snapshot } = createSupervisor({ plan: [{ id: 'scoped' }] })
    let host: Host | undefined
    const failure = new Error('consumer failed')
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          host = yield* serve(snapshot)
          expect(host.getHealth().ready).toBe(true)
          return yield* Effect.fail(failure)
        }),
      ),
    )
    expect(exit._tag).toBe('Failure')
    expect(host?.getSnapshot().state).toBe('stopped')
    expect(workers.events).toContain('scoped:stop')
  })

  it('releases late acquisitions when a scoped host is interrupted during startup', async () => {
    workers = listenToWorkers()
    const { snapshot } = createSupervisor({
      plan: [{ id: 'scoped-late', createDelayMs: 300 }],
    })
    const serving = Effect.runFork(Effect.scoped(serve(snapshot)))
    await workers.waitFor('scoped-late:create')
    await Effect.runPromise(Fiber.interrupt(serving))
    expect(workers.events).toEqual([
      'scoped-late:create',
      'scoped-late:created',
      'scoped-late:stop',
    ])
  })

  it('stops a run whose start it interrupted, including a runtime created afterwards', async () => {
    workers = listenToWorkers()
    const { supervisor, registry } = createSupervisor({
      plan: [{ id: 'slow', createDelayMs: 300 }],
    })
    const starting = Effect.runFork(supervisor.start())
    await workers.waitFor('slow:create')
    await Effect.runPromise(Fiber.interrupt(starting))

    const errors = await Effect.runPromise(
      supervisor.stop(Deadline.after(5_000)),
    )
    expect(errors).toEqual([])
    // The factory finished after the stop began; its runtime was still stopped
    // before the thread exited, and never started.
    expect(workers.events).toEqual(['slow:create', 'slow:created', 'slow:stop'])
    expect(registry.size).toBe(0)
    expect(supervisor.getState()).toBe('stopped')
  })

  it('shares the first stop deadline and terminates a worker that misses it', async () => {
    workers = listenToWorkers()
    const { supervisor, registry } = createSupervisor({
      plan: [{ id: 'stuck', stop: 'block' }, { id: 'clean' }],
    })
    await Effect.runPromise(supervisor.start())

    const startedAt = Date.now()
    const deadline = Deadline.after(400)
    const [first, second] = await Promise.all([
      Effect.runPromise(supervisor.stop(deadline)),
      // A later stop joins the first; it cannot extend the deadline.
      Effect.runPromise(supervisor.stop(Deadline.after(10_000))),
    ])
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeGreaterThanOrEqual(350)
    expect(elapsed).toBeLessThan(2_000)
    expect(first[0]?.message).toMatch(
      /^Worker \[app:0\] did not stop within \d+ms and was terminated$/,
    )
    // The runner shuts down after the threads, with little or no budget left.
    expect(first.slice(1).map((error) => error.message)).not.toContainEqual(
      expect.stringContaining('Worker [app:1]'),
    )
    expect(second).toEqual(first)
    expect(workers.events).toContain('clean:stop')
    expect(registry.size).toBe(0)
  })

  it('has a worker report a runtime stop that outlives its exit budget', async () => {
    workers = listenToWorkers()
    const { supervisor, registry } = createSupervisor({
      plan: [{ id: 'hanging', stop: 'hang' }],
    })
    await Effect.runPromise(supervisor.start())

    const errors = await Effect.runPromise(supervisor.stop(Deadline.after(600)))
    // The worker gave up within its own budget and said why, before the host
    // had to terminate it.
    expect(errors.map((error) => error.message)).toEqual([
      'Worker [app:0] runtime error: Neem runtime stop did not finish within the stop budget',
    ])
    expect(registry.size).toBe(0)
  })

  it('fails a stop with the error a worker reports on its way out', async () => {
    workers = listenToWorkers()
    const { supervisor } = createSupervisor({
      plan: [{ id: 'broken', stop: 'throw' }],
    })
    await Effect.runPromise(supervisor.start())

    const errors = await Effect.runPromise(
      supervisor.stop(Deadline.after(5_000)),
    )
    expect(errors.map((error) => error.message)).toEqual([
      'Worker [app:0] runtime error: stop failed broken',
    ])
  })

  it('recovers once and ignores what the replaced run reports while it stops', async () => {
    workers = listenToWorkers()
    const marker = join(await createTempDir('neem-recovery-'), 'crash')
    writeFileSync(marker, '')
    const { supervisor, failures, recovered } = createSupervisor({
      // The sibling's failing stop happens while its run is replaced.
      plan: [
        { id: 'crashing', crashOnceFile: marker },
        { id: 'sibling', stop: 'throw' },
      ],
      recoveryAttempts: 2,
    })
    await Effect.runPromise(supervisor.start())
    workers.crash('crashing')

    const until = Date.now() + 10_000
    while (recovered() === 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(recovered()).toBe(1)
    expect(supervisor.getState()).toBe('ready')
    expect(failures).toEqual([])
    expect(
      workers.events.filter((event) => event === 'sibling:start'),
    ).toHaveLength(2)

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(recovered()).toBe(1)
    expect(supervisor.getState()).toBe('ready')
    // The current run's sibling still throws on stop.
    const errors = await Effect.runPromise(
      supervisor.stop(Deadline.after(5_000)),
    )
    expect(errors).toHaveLength(1)
  })

  it('reports a runtime unready while a patch is in flight, also when the patch is rejected', async () => {
    const readiness: boolean[] = []
    const { supervisor } = createSupervisor({
      plan: [{ id: 'patched' }],
      onStateChange: () => readiness.push(supervisor.getHealth().ready),
    })
    await Effect.runPromise(supervisor.start())
    expect(supervisor.getHealth().ready).toBe(true)
    readiness.length = 0

    // The fixture worker has no patch client, so the worker rejects the patch.
    const result = await Effect.runPromise(
      supervisor.applyPatch({
        type: 'Changed',
        changedIds: [],
        staleIds: [],
        gen: 1,
      }),
    )
    expect(result).toMatchObject({ outcome: 'rejected' })
    expect(readiness).toEqual([false, true])
    expect(supervisor.getState()).toBe('ready')
    expect(supervisor.getHealth().ready).toBe(true)
  })

  it('routes to the upstream a patch moved before the runtime is ready again', async () => {
    const published: { ready: boolean; upstreams: readonly unknown[] }[] = []
    const { supervisor } = createSupervisor({
      mode: 'development',
      plan: [
        {
          id: 'moved',
          upstream: 'http://127.0.0.1:1',
          patchUpstream: 'http://127.0.0.1:2',
        },
      ],
      onUpstreamsChange: () => {
        published.push({
          ready: supervisor.getHealth().ready,
          upstreams: supervisor.getUpstreams(),
        })
      },
    })
    await Effect.runPromise(supervisor.start())
    published.length = 0

    const update = { type: 'FullReload' as const }
    const patch = () => Effect.runPromise(supervisor.applyPatch(update))
    expect(await patch()).toMatchObject({ outcome: 'applied' })
    expect(published).toEqual([
      {
        ready: false,
        upstreams: [{ type: 'http', url: 'http://127.0.0.1:2' }],
      },
    ])
    expect(supervisor.getHealth().ready).toBe(true)

    // A patch that leaves the upstreams alone publishes nothing.
    expect(await patch()).toMatchObject({ outcome: 'applied' })
    expect(published).toHaveLength(1)
  })

  it('fails the runtime when preparing every recovery attempt fails', async () => {
    workers = listenToWorkers()
    const marker = join(await createTempDir('neem-recovery-'), 'crash')
    writeFileSync(marker, '')
    let prepared = 0
    const { supervisor, failures, recovered } = createSupervisor({
      plan: [{ id: 'crashing', crashOnceFile: marker }],
      recoveryAttempts: 2,
      prepareRecovery: async () => {
        prepared++
        throw new Error('output refresh failed')
      },
    })
    await Effect.runPromise(supervisor.start())
    workers.crash('crashing')

    const until = Date.now() + 10_000
    while (failures.length === 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(prepared).toBe(2)
    expect(recovered()).toBe(0)
    expect(failures.map((error) => error.message)).toEqual([
      'output refresh failed',
    ])
    expect(supervisor.getState()).toBe('failed')
    expect(
      await Effect.runPromise(supervisor.stop(Deadline.after(5_000))),
    ).toEqual([])
  })

  it.each([
    { stableAfterMs: 60_000, recoveries: 2, state: 'failed' },
    // Any time spent ready counts as stable.
    { stableAfterMs: 0, recoveries: 3, state: 'ready' },
  ])(
    'spends one recovery budget on failures less than $stableAfterMs ms apart',
    async ({ stableAfterMs, recoveries, state }) => {
      workers = listenToWorkers()
      const marker = join(await createTempDir('neem-crash-loop-'), 'crash')
      const { supervisor, failures, recovered } = createSupervisor({
        plan: [{ id: 'crashing', crashOnceFile: marker }],
        recoveryAttempts: 2,
        recoveryStableAfterMs: stableAfterMs,
      })
      await Effect.runPromise(supervisor.start())

      for (let crash = 1; crash <= 3; crash++) {
        writeFileSync(marker, '')
        workers.crash('crashing')
        await vi.waitUntil(
          () => recovered() === crash || failures.length > 0,
          10_000,
        )
      }
      expect(recovered()).toBe(recoveries)
      expect(supervisor.getState()).toBe(state)
      expect(failures.map((error) => error.message)).toEqual(
        state === 'failed'
          ? ['Worker [app:0] runtime error: crash crashing']
          : [],
      )
    },
  )

  it('takes its recovery from the lifecycle config', async () => {
    workers = listenToWorkers()
    const marker = join(await createTempDir('neem-recovery-config-'), 'crash')
    writeFileSync(marker, '')
    const { supervisor, failures } = createSupervisor({
      plan: [{ id: 'crashing', crashOnceFile: marker }],
      recovery: { attempts: 0 },
    })
    await Effect.runPromise(supervisor.start())
    workers.crash('crashing')

    await vi.waitUntil(() => failures.length > 0, 10_000)
    expect(supervisor.getState()).toBe('failed')
  })

  it('withdraws surviving routes before it stops their threads', async () => {
    workers = listenToWorkers()
    const marker = join(await createTempDir('neem-withdraw-'), 'crash')
    writeFileSync(marker, '')
    // What routing would publish at each change, and how many native workers
    // (threads and host runner) were still running then.
    const published: { routes: number; running: number }[] = []
    const harness = createSupervisor({
      plan: [
        {
          id: 'crashing',
          crashOnceFile: marker,
          upstream: 'http://127.0.0.1:1',
        },
        { id: 'sibling', upstream: 'http://127.0.0.1:2' },
      ],
      recoveryAttempts: 1,
      onUpstreamsChange: () => {
        published.push({
          routes: harness.supervisor.getUpstreams().length,
          running: harness.registry.size,
        })
      },
    })
    const { supervisor, recovered } = harness
    await Effect.runPromise(supervisor.start())
    workers.crash('crashing')

    const until = Date.now() + 10_000
    while (recovered() === 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(recovered()).toBe(1)
    // The replaced run's sibling left routing while it still ran.
    const withdrawal = published.find(({ routes }) => routes === 0)
    expect(withdrawal?.running).toBeGreaterThan(0)

    published.length = 0
    await Effect.runPromise(supervisor.stop(Deadline.after(5_000)))
    expect(published[0]).toEqual({ routes: 0, running: 3 })
  })

  it('stops its threads although withdrawing their routes never finishes', async () => {
    workers = listenToWorkers()
    const { supervisor, registry } = createSupervisor({
      plan: [{ id: 'unrouted', upstream: 'http://127.0.0.1:1' }],
      // A native proxy mutation cannot be interrupted.
      onUpstreamsChange: () => Effect.uninterruptible(Effect.never),
    })
    await Effect.runPromise(supervisor.start())

    const errors = await Effect.runPromise(
      supervisor.stop(Deadline.after(1_000)),
    )
    expect(errors).toMatchObject([
      {
        message: 'Runtime [app] route withdrawal was not confirmed',
        cause: { message: 'timed out' },
      },
    ])
    expect(workers.events).toContain('unrouted:stop')
    expect(registry.size).toBe(0)
  })

  it('reports a stop that could not withdraw its routes, and still stops its threads', async () => {
    workers = listenToWorkers()
    let failing = false
    const { supervisor, registry } = createSupervisor({
      plan: [{ id: 'routed', upstream: 'http://127.0.0.1:1' }],
      onUpstreamsChange: () =>
        failing ? Effect.fail(new Error('proxy refused')) : undefined,
    })
    await Effect.runPromise(supervisor.start())
    failing = true

    const errors = await Effect.runPromise(
      supervisor.stop(Deadline.after(5_000)),
    )
    expect(errors).toMatchObject([
      {
        message: 'Runtime [app] route withdrawal was not confirmed',
        cause: { message: 'proxy refused' },
      },
    ])
    expect(workers.events).toContain('routed:stop')
    expect(registry.size).toBe(0)
  })

  it('counts the time a stop request waits for a busy worker against its budget', async () => {
    workers = listenToWorkers()
    const { supervisor } = createSupervisor({
      plan: [{ id: 'busy', stop: 'drain' }],
    })
    await Effect.runPromise(supervisor.start())
    // The stop request reaches the worker well into the budget. Told only
    // how long it has, the worker would start counting then and signal its
    // drain to end after the host has already terminated it.
    workers.busy('busy', 2_500)
    await workers.waitFor('busy:busy')

    const errors = await Effect.runPromise(
      supervisor.stop(Deadline.after(4_000)),
    )
    expect(errors).toEqual([])
    expect(workers.events).toContain('busy:forced')
  })

  it('stops a recovery whose route withdrawal never finishes, and its sibling cleanly', async () => {
    workers = listenToWorkers()
    const marker = join(await createTempDir('neem-stuck-recovery-'), 'crash')
    writeFileSync(marker, '')
    let stuck = false
    const { supervisor, registry } = createSupervisor({
      plan: [
        {
          id: 'crashing',
          crashOnceFile: marker,
          upstream: 'http://127.0.0.1:1',
        },
        { id: 'sibling', upstream: 'http://127.0.0.1:2' },
      ],
      recoveryAttempts: 1,
      // Every update after the crash hangs, like a stuck native mutation.
      onUpstreamsChange: () =>
        stuck ? Effect.uninterruptible(Effect.never) : undefined,
    })
    await Effect.runPromise(supervisor.start())
    stuck = true
    workers.crash('crashing')
    const until = Date.now() + 10_000
    while (supervisor.getState() !== 'recovering' && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    const errors = await Effect.runPromise(
      supervisor.stop(Deadline.after(2_000)),
    )
    // The stop's own withdrawal is stuck as well; nothing else fails.
    expect(errors).toMatchObject([
      { message: 'Runtime [app] route withdrawal was not confirmed' },
    ])
    expect(workers.events).toContain('sibling:stop')
    expect(registry.size).toBe(0)
  })

  it('recovers although a fail hook never settles', async () => {
    workers = listenToWorkers()
    const marker = join(await createTempDir('neem-fail-hook-'), 'crash')
    writeFileSync(marker, '')
    const hooks = createHostHooks()
    hooks.hook('runtime:fail', () => new Promise<void>(() => {}))
    const { supervisor, recovered } = createSupervisor({
      plan: [{ id: 'crashing', crashOnceFile: marker }],
      recoveryAttempts: 1,
      hooks,
      hookTimeout: 100,
    })
    await Effect.runPromise(supervisor.start())
    workers.crash('crashing')

    const until = Date.now() + 10_000
    while (recovered() === 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(recovered()).toBe(1)
    expect(supervisor.getState()).toBe('ready')
  })

  it('leaves threads time to stop when the runtime host stop hangs', async () => {
    workers = listenToWorkers()
    const { supervisor, registry } = createSupervisor({
      plan: [{ id: 'drained' }],
      hostStop: 'hang',
    })
    await Effect.runPromise(supervisor.start())

    const errors = await Effect.runPromise(
      supervisor.stop(Deadline.after(1_000)),
    )
    // The host spent its half of the budget; the thread still stopped itself.
    expect(errors.map((error) => error.message)).toEqual([
      expect.stringMatching(/request \[stop\] timed out after \d+ms$/),
    ])
    expect(workers.events).toContain('drained:stop')
    expect(registry.size).toBe(0)
  })

  describe('without a runtime host', () => {
    const upstream = (port: number) => `http://127.0.0.1:${port}`
    const count = (event: string) =>
      workers.events.filter((candidate) => candidate === event).length
    const ports = (upstreams: readonly { url: string }[]) =>
      upstreams.map(({ url }) => Number(new URL(url).port))

    it('ends the runner once it planned', async () => {
      const { supervisor, registry } = createSupervisor({
        host: false,
        plan: [{ id: 'first' }, { id: 'second' }],
      })
      await Effect.runPromise(supervisor.start())
      expect(registry.size).toBe(2)
    })

    it('replaces only the worker that crashed, while its sibling keeps serving', async () => {
      workers = listenToWorkers()
      const marker = join(await createTempDir('neem-replace-'), 'crash')
      writeFileSync(marker, '')
      const seen: { ready: boolean; ports: number[] }[] = []
      const { supervisor, failures } = createSupervisor({
        host: false,
        plan: [
          { id: 'crashing', crashOnceFile: marker, upstream: upstream(1) },
          { id: 'sibling', upstream: upstream(2) },
        ],
        recoveryAttempts: 1,
        onStateChange: () =>
          seen.push({
            ready: supervisor.getHealth().ready,
            ports: ports(supervisor.getUpstreams()),
          }),
      })
      await Effect.runPromise(supervisor.start())
      seen.length = 0
      workers.crash('crashing')

      await vi.waitUntil(() => seen.length === 2, 10_000)
      expect(seen).toEqual([
        { ready: true, ports: [2] },
        { ready: true, ports: [1, 2] },
      ])
      expect(count('crashing:start')).toBe(2)
      expect(count('sibling:start')).toBe(1)
      expect(count('sibling:stop')).toBe(0)
      expect(failures).toEqual([])
    })

    it('lets every fail hook finish before it releases the failed worker', async () => {
      workers = listenToWorkers()
      const marker = join(await createTempDir('neem-replace-hooks-'), 'crash')
      writeFileSync(marker, '')
      const called: string[] = []
      const hooks = createHostHooks()
      hooks.hook('worker:fail', async () => {
        await new Promise((resolve) => setTimeout(resolve, 200))
        called.push('slow fail')
      })
      hooks.hook('worker:fail', () => void called.push('fail'))
      hooks.hook('worker:stop', () => void called.push('stop'))
      const { supervisor, failures } = createSupervisor({
        host: false,
        plan: [{ id: 'crashing', crashOnceFile: marker }],
        recoveryAttempts: 1,
        recoveryStableAfterMs: 60_000,
        hooks,
      })
      await Effect.runPromise(supervisor.start())
      workers.crash('crashing')

      await vi.waitUntil(() => count('crashing:start') === 2, 10_000)
      expect(called).toEqual(['slow fail', 'fail', 'stop'])

      // The last failure brings the server down, which would cut them off too.
      await vi.waitUntil(() => supervisor.getHealth().ready, 10_000)
      called.length = 0
      writeFileSync(marker, '')
      workers.crash('crashing')
      await vi.waitUntil(() => failures.length > 0, 10_000)
      expect(called).toEqual(['slow fail', 'fail'])
    })

    it('is not ready while a group has no worker left', async () => {
      workers = listenToWorkers()
      const marker = join(await createTempDir('neem-group-'), 'crash')
      writeFileSync(marker, '')
      const readiness: boolean[] = []
      const { supervisor } = createSupervisor({
        host: false,
        plan: {
          http: [{ id: 'http' }],
          jobs: [{ id: 'jobs', crashOnceFile: marker }],
        },
        recoveryAttempts: 1,
        onStateChange: () => readiness.push(supervisor.getHealth().ready),
      })
      await Effect.runPromise(supervisor.start())
      readiness.length = 0
      workers.crash('jobs')

      await vi.waitUntil(() => readiness.length === 2, 10_000)
      expect(readiness).toEqual([false, true])
    })

    it.each([
      { crashed: 'only', ready: [false, true] },
      { crashed: 'replica', ready: [true, true] },
    ] as const)(
      'is ready while every role of a group has a worker ($crashed worker of its role)',
      async ({ crashed, ready }) => {
        workers = listenToWorkers()
        const marker = join(await createTempDir('neem-role-'), 'crash')
        writeFileSync(marker, '')
        const readiness: boolean[] = []
        const { supervisor } = createSupervisor({
          host: false,
          plan: {
            jobs: ['only', 'replica', 'other'].map((id) => ({
              id,
              crashOnceFile: marker,
            })),
          },
          roles: { jobs: ['mail', 'pay', 'pay'] },
          recoveryAttempts: 1,
          onStateChange: () => readiness.push(supervisor.getHealth().ready),
        })
        await Effect.runPromise(supervisor.start())
        readiness.length = 0
        workers.crash(crashed)

        await vi.waitUntil(() => readiness.length === 2, 10_000)
        expect(readiness).toEqual(ready)
      },
    )

    it('gives every worker attempts of its own and fails once one spent them', async () => {
      workers = listenToWorkers()
      const dir = await createTempDir('neem-worker-budget-')
      const files = { first: join(dir, 'first'), second: join(dir, 'second') }
      const { supervisor, failures } = createSupervisor({
        host: false,
        plan: [
          { id: 'first', crashOnceFile: files.first },
          { id: 'second', crashOnceFile: files.second },
        ],
        recoveryAttempts: 1,
        recoveryStableAfterMs: 60_000,
      })
      await Effect.runPromise(supervisor.start())
      const crash = (id: 'first' | 'second') => {
        writeFileSync(files[id], '')
        workers.crash(id)
      }
      crash('first')
      crash('second')
      await vi.waitUntil(
        () =>
          count('first:start') === 2 &&
          count('second:start') === 2 &&
          supervisor.getHealth().pool.ready === 2,
        10_000,
      )
      expect(failures).toEqual([])

      crash('second')
      await vi.waitUntil(() => failures.length > 0, 10_000)
      expect(failures.map((error) => error.message)).toEqual([
        'Worker [app:1] runtime error: crash second',
      ])
      expect(supervisor.getState()).toBe('failed')
      expect(count('first:start')).toBe(2)
    })

    it('retries a replacement that fails to start', async () => {
      workers = listenToWorkers()
      const dir = await createTempDir('neem-replace-retry-')
      const crash = join(dir, 'crash')
      const down = join(dir, 'down')
      writeFileSync(crash, '')
      const { supervisor, failures } = createSupervisor({
        host: false,
        plan: [{ id: 'app', crashOnceFile: crash, failStartFile: down }],
        recoveryAttempts: 1_000,
      })
      await Effect.runPromise(supervisor.start())
      writeFileSync(down, '')
      workers.crash('app')
      await vi.waitUntil(() => count('app:start') === 3, 10_000)
      rmSync(down)

      await vi.waitUntil(() => supervisor.getHealth().ready, 10_000)
      expect(failures).toEqual([])
    })

    it('stops a replacement that is still starting', async () => {
      workers = listenToWorkers()
      const marker = join(await createTempDir('neem-replace-stop-'), 'crash')
      writeFileSync(marker, '')
      const { supervisor, registry } = createSupervisor({
        host: false,
        plan: [{ id: 'slow', crashOnceFile: marker, createDelayMs: 300 }],
        recoveryAttempts: 1,
      })
      await Effect.runPromise(supervisor.start())
      workers.crash('slow')
      await vi.waitUntil(() => count('slow:create') === 2, 10_000)

      const errors = await Effect.runPromise(
        supervisor.stop(Deadline.after(5_000)),
      )
      expect(errors).toEqual([])
      expect(count('slow:start')).toBe(1)
      expect(registry.size).toBe(0)
    })

    it('replaces a worker whose event loop stays blocked', async () => {
      workers = listenToWorkers()
      const { supervisor, registry } = createSupervisor({
        host: false,
        plan: [{ id: 'blocked' }, { id: 'sibling' }],
        recoveryAttempts: 1,
        livenessTimeout: 500,
      })
      await Effect.runPromise(supervisor.start())
      workers.busy('blocked', 60_000)

      await vi.waitUntil(() => count('blocked:start') === 2, 10_000)
      await vi.waitUntil(() => supervisor.getHealth().pool.ready === 2, 10_000)
      expect(count('sibling:stop')).toBe(0)
      expect(registry.size).toBe(2)
    })

    // Bun has no heap limits for workers.
    it.skipIf(process.versions.bun !== undefined)(
      'replaces a worker that exceeds its heap limit',
      async () => {
        workers = listenToWorkers()
        const { supervisor } = createSupervisor({
          host: false,
          plan: [{ id: 'leaking' }, { id: 'sibling' }],
          recoveryAttempts: 1,
          resourceLimits: { maxOldGenerationSizeMb: 64 },
        })
        await Effect.runPromise(supervisor.start())
        workers.leak('leaking')

        await vi.waitUntil(() => count('leaking:start') === 2, 20_000)
        expect(count('sibling:stop')).toBe(0)
      },
    )
  })
})
