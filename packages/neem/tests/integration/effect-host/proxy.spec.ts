import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as TestClock from 'effect/testing/TestClock'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { RuntimeSnapshot } from '../../../src/internal/manifest/snapshot.ts'
import { Host } from '../../../src/host.ts'
import { createHostHooks } from '../../../src/internal/hooks.ts'
import { Deadline } from '../../../src/internal/lifetime.ts'
import { createRuntimeSnapshot } from '../../../src/internal/manifest/snapshot.ts'
import { ProxyController } from '../../../src/internal/proxy.ts'
import { createTempDir } from '../../support/temp.ts'
import { createSupervisor, listenToWorkers } from './support/runtime.ts'

const native = vi.hoisted(() => ({
  attempts: 0,
  fail: 0,
  stopped: 0,
  failRemove: false,
  registered: new Set<number>(),
  // Every readiness the host published, in order.
  published: [] as boolean[],
}))
vi.mock('@nmtjs/proxy', () => ({
  Proxy: class {
    async start() {}
    async stop() {
      native.stopped++
      native.registered.clear()
    }
    address() {
      throw new Error('address inspection unavailable')
    }
    async addUpstream(_name: string, upstream: { port: number }) {
      native.attempts++
      if (native.attempts <= native.fail)
        throw new Error('temporary add failure')
      if (native.registered.has(upstream.port)) throw new Error('duplicate add')
      native.registered.add(upstream.port)
    }
    async removeUpstream(_name: string, upstream: { port: number }) {
      if (native.failRemove) throw new Error('temporary removal failure')
      if (!native.registered.delete(upstream.port))
        throw new Error('missing upstream')
    }
    setHealth(status: { ready: boolean }) {
      native.published.push(status.ready)
    }
  },
}))

beforeEach(() => {
  native.attempts = 0
  native.fail = 0
  native.stopped = 0
  native.failRemove = false
  native.registered.clear()
  native.published = []
})
const desired = [
  {
    runtimeName: 'app',
    upstreams: [{ type: 'http' as const, url: 'http://127.0.0.1:4101' }],
  },
]
const test = (body: (proxy: ProxyController) => Effect.Effect<void, Error>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { snapshot } = createSupervisor({ plan: [] })
      snapshot.config.runtimes.app = { proxy: {} }
      const proxy = new ProxyController(snapshot)
      yield* proxy.start([])
      yield* body(proxy).pipe(
        Effect.ensuring(
          Deadline.make(1000).pipe(
            Effect.flatMap((d) => proxy.stop(d)),
            Effect.orDie,
          ),
        ),
      )
    }).pipe(Effect.provide(TestClock.layer())),
  )

describe('Effect proxy reconciliation', () => {
  it('retries transient mutations and restores readiness using the provided clock', () =>
    test((proxy) =>
      Effect.gen(function* () {
        native.fail = 1
        expect((yield* Effect.exit(proxy.setUpstreams(desired)))._tag).toBe(
          'Failure',
        )
        expect(proxy.getHealth().ready).toBe(false)
        yield* TestClock.adjust(99)
        expect(native.attempts).toBe(1)
        yield* TestClock.adjust(1)
        expect(native.attempts).toBe(2)
        expect(proxy.getHealth()).toMatchObject({
          ready: true,
          failedUpstreams: [],
          pending: 0,
        })
        yield* TestClock.adjust(10_000)
        expect(native.attempts).toBe(2)
      }),
    ))
  it('cancels a retry when its upstream is no longer wanted', () =>
    test((proxy) =>
      Effect.gen(function* () {
        native.fail = Infinity
        yield* Effect.exit(proxy.setUpstreams(desired))
        yield* proxy.setUpstreams([])
        yield* TestClock.adjust(10_000)
        expect(native.attempts).toBe(1)
        expect(proxy.getHealth()).toMatchObject({
          ready: true,
          failedUpstreams: [],
          upstreams: [],
        })
      }),
    ))
  it('stops retries and rejects further mutations after shutdown', async () => {
    await test((proxy) =>
      Effect.gen(function* () {
        native.fail = Infinity
        yield* Effect.exit(proxy.setUpstreams(desired))
        yield* proxy.stop(yield* Deadline.make(1000))
        yield* TestClock.adjust(10_000)
        yield* proxy.setUpstreams(desired)
        expect(native.attempts).toBe(1)
        expect(native.stopped).toBe(1)
        expect(proxy.getHealth().running).toBe(false)
      }),
    )
    expect(native.stopped).toBe(1)
  })
})

it('clears an obsolete removal failure when the applied upstream is wanted again', () =>
  test((proxy) =>
    Effect.gen(function* () {
      yield* proxy.setUpstreams(desired)
      native.failRemove = true
      expect((yield* Effect.exit(proxy.setUpstreams([])))._tag).toBe('Failure')
      expect(proxy.getHealth().ready).toBe(false)
      yield* proxy.setUpstreams(desired)
      expect(proxy.getHealth()).toMatchObject({
        ready: true,
        failedUpstreams: [],
      })
      yield* TestClock.adjust(10_000)
      expect(native.attempts).toBe(1)
    }),
  ))

it('does not execute an interrupted host operation after it leaves the queue', async () => {
  const { snapshot } = createSupervisor({ plan: [] })
  snapshot.manifest.runtimes = {}
  const hooks = createHostHooks()
  const entered = Deferred.makeUnsafe<void>(),
    release = Deferred.makeUnsafe<void>()
  let starts = 0
  hooks.hook('server:start', () =>
    Effect.gen(function* () {
      starts++
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(release)
    }),
  )
  const host = new Host({ snapshot, hooks })
  const starting = Effect.runFork(host.start())
  await Effect.runPromise(Deferred.await(entered))
  const queued = Effect.runFork(host.reload(snapshot))
  await Effect.runPromise(Fiber.interrupt(queued))
  Deferred.doneUnsafe(release, Effect.void)
  try {
    await Effect.runPromise(Fiber.join(starting))
    expect(starts).toBe(1)
  } finally {
    await Effect.runPromise(host.stop(Deadline.after(1000)))
  }
})

it('keeps a stopping host unready when the stop interrupts a patch in flight', async () => {
  const workers = listenToWorkers()
  const { snapshot } = createSupervisor({
    plan: [{ id: 'held', holdPatch: true }],
  })
  const host = new Host({ snapshot, hooks: createHostHooks() })
  try {
    await Effect.runPromise(host.start())
    expect(native.published.at(-1)).toBe(true)
    const patching = Effect.runFork(
      host.applyPatch('app', {
        type: 'Changed',
        changedIds: [],
        staleIds: [],
        gen: 1,
      }),
    )
    await workers.waitFor('held:patch')
    expect(native.published.at(-1)).toBe(false)
    const since = native.published.length

    const stopping = Effect.runFork(host.stop(Deadline.after(5_000)))
    // The host abandons the patch at once; the worker still holds it, as a
    // worker holds an instance replacement it cannot interrupt. The release
    // comes later, so a stale publish has time to happen meanwhile.
    await Effect.runPromise(Fiber.await(patching))
    await new Promise((resolve) => setTimeout(resolve, 50))
    workers.release('held')
    await Effect.runPromise(Fiber.join(stopping))
    expect(native.published.slice(since)).not.toContain(true)
  } finally {
    workers.close()
    await Effect.runPromise(host.stop(Deadline.after(1000)))
  }
})

it('stays ready and announces the new upstreams while one of two workers is replaced', async () => {
  const workers = listenToWorkers()
  const marker = join(await createTempDir('neem-replace-ready-'), 'crash')
  writeFileSync(marker, '')
  const { snapshot } = createSupervisor({
    host: false,
    plan: [
      {
        id: 'crashing',
        crashOnceFile: marker,
        upstream: 'http://127.0.0.1:4101',
      },
      { id: 'sibling', upstream: 'http://127.0.0.1:4102' },
    ],
  })
  snapshot.config.runtimes.app = { proxy: {} }
  const hooks = createHostHooks()
  const reloads: { upstreams: readonly unknown[]; routed: number[] }[] = []
  hooks.hook('runtime:reload', ({ upstreams = [] }) => {
    reloads.push({ upstreams, routed: [...native.registered] })
  })
  const host = new Host({
    snapshot,
    hooks,
    recovery: { attempts: 1, delayMs: 0 },
  })
  try {
    await Effect.runPromise(host.start())
    expect(native.published.at(-1)).toBe(true)
    const since = native.published.length
    workers.crash('crashing')

    await vi.waitUntil(() => reloads.length > 0, 10_000)
    expect(reloads).toEqual([
      {
        upstreams: [
          { type: 'http', url: 'http://127.0.0.1:4101' },
          { type: 'http', url: 'http://127.0.0.1:4102' },
        ],
        routed: [4102, 4101],
      },
    ])
    expect(native.published.slice(since)).not.toContain(false)
  } finally {
    workers.close()
    await Effect.runPromise(host.stop(Deadline.after(5_000)))
  }
})

it('keeps ownership and the original failure until the missing runtime reloads', async () => {
  const { snapshot: base } = createSupervisor({ plan: [] })
  const other = structuredClone(base.manifest.runtimes.app!)
  other.name = 'other'
  for (const artifact of [other.host!, other.planner, other.worker!])
    artifact.owner = { type: 'runtime', name: 'other' }
  base.manifest.runtimes.other = other
  base.manifest.config.runtimes.other = {}
  const snapshot = createRuntimeSnapshot(base)
  const hooks = createHostHooks()
  const host = new Host({ snapshot, hooks })
  const readyAtReload: boolean[] = []
  hooks.hook('runtime:reload', () => {
    readyAtReload.push(host.getHealth().ready)
  })
  try {
    await Effect.runPromise(host.start())
    const remove = hooks.hook('runtime:start', ({ name }) => {
      if (name === 'app') throw new Error('broken app')
    })
    await Effect.runPromise(host.reloadRuntime('app', snapshot))
    await expect(Effect.runPromise(host.start())).rejects.toThrow(
      'Reload or stop',
    )
    await Effect.runPromise(host.reloadRuntime('other', snapshot))
    expect(host.getHealth()).toMatchObject({
      state: 'failed',
      ready: false,
      lastError: { message: 'broken app' },
    })
    expect(native.published.at(-1)).toBe(false)
    remove()
    await Effect.runPromise(host.reloadRuntime('app', snapshot))
    expect(host.getHealth().ready).toBe(true)
    expect(readyAtReload).toEqual([false, true])
  } finally {
    await Effect.runPromise(host.stop(Deadline.after(5000)))
  }
  expect(native.stopped).toBe(1)
})

it.each([
  {
    way: 'a full reload',
    recover: (host: Host, snapshot: RuntimeSnapshot) => host.reload(snapshot),
  },
  {
    way: 'a stop and a start',
    recover: (host: Host) =>
      Effect.andThen(host.stop(Deadline.after(5000)), host.start()),
  },
])('recovers from a failed runtime reload by $way', async ({ recover }) => {
  const { snapshot } = createSupervisor({ plan: [] })
  const hooks = createHostHooks()
  const host = new Host({ snapshot, hooks })
  try {
    await Effect.runPromise(host.start())
    const remove = hooks.hook('runtime:start', () => {
      throw new Error('broken app')
    })
    await Effect.runPromise(host.reloadRuntime('app', snapshot))
    remove()
    expect(host.getHealth().ready).toBe(false)
    await Effect.runPromise(recover(host, snapshot))
    expect(host.getHealth()).toMatchObject({ state: 'running', ready: true })
  } finally {
    await Effect.runPromise(host.stop(Deadline.after(5000)))
  }
})
