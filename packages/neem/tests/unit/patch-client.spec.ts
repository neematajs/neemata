import { runInThisContext } from 'node:vm'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { WorkerUpdate } from '../../src/internal/build/updates.ts'
import type {
  PatchClient,
  PatchGlobal,
} from '../../src/internal/worker/patch-globals.ts'
import { NEEM_DEV_RUNTIME } from '../../src/internal/build/dev-runtime.ts'

type HotContext = {
  data: Record<string, unknown>
  accept: (callback?: (module: unknown) => unknown) => void
  dispose: (callback: (data: Record<string, unknown>) => unknown) => void
}

type ModuleBody = (hot: HotContext) => unknown

type TestGlobal = PatchGlobal & { __rolldown_runtime__?: StubDevRuntime }

const testGlobal = globalThis as TestGlobal

afterEach(() => {
  delete testGlobal.__rolldown_runtime__
  delete testGlobal.__neem_patches__
  delete testGlobal.__neem_output_generation__
  delete testGlobal.__neem_patch_guard__
  delete testGlobal.__neem_dev_runtime__
})

// Models what the client needs from Rolldown's DevRuntime: the initial bundle
// runs modules without factories; a pull registers factories that initModule
// runs once the module cache no longer holds the module.
class StubDevRuntime {
  importers = new Map<string, Set<string>>()
  hooks: {
    createModuleHotContext: (id: string) => unknown
    onModuleCacheRemoval: (id: string) => void
  } | null = null
  readonly executed = new Set<string>()
  readonly factories = new Map<string, ModuleBody>()
  readonly exports = new Map<string, unknown>()
  readonly stale: [ids: string[], gen: number][] = []
  knownGen = 0
  appliedGen = 0
  registerCount = 0
  // What a pull registers; a rejection is a failed request.
  pull = vi.fn(async (_updateIds: Set<string>) => {})
  // Changes the next ensureRunnable reports from a catch-up.
  caughtUp: string[] | undefined

  isExecuted(id: string): boolean {
    return this.executed.has(id)
  }

  getImporters(id: string): string[] {
    return [...(this.importers.get(id) ?? [])]
  }

  hasFactory(id: string): boolean {
    return this.factories.has(id)
  }

  removeModuleCache(id: string): void {
    this.executed.delete(id)
    this.exports.delete(id)
    this.hooks?.onModuleCacheRemoval(id)
  }

  initModule(id: string): unknown {
    if (this.executed.has(id)) return this.exports.get(id)
    const factory = this.factories.get(id)
    if (!factory) throw new Error(`no factory for ${id}`)
    return this.run(id, factory)
  }

  loadExports(id: string): unknown {
    return this.exports.get(id)
  }

  setOutputGeneration(gen: number): void {
    this.knownGen = Math.max(this.knownGen, gen)
    this.appliedGen = Math.max(this.appliedGen, gen)
  }

  markStale(ids: string[], gen: number): void {
    this.stale.push([ids, gen])
    if (gen === this.knownGen + 1) this.knownGen = gen
  }

  refetchDropped = vi.fn(async () => {})

  canRun(updateIds: Set<string>): boolean {
    return [...updateIds].every((id) => this.factories.has(id))
  }

  async ensureRunnable(updateIds: Set<string>) {
    const caughtUp = this.caughtUp
    this.caughtUp = undefined
    if (caughtUp) return { type: 'caught-up' as const, changedIds: caughtUp }
    for (let pulls = 0; ; pulls++) {
      const missing = [...updateIds].find((id) => !this.factories.has(id))
      if (missing === undefined) return { type: 'ready' as const }
      if (pulls === 2) {
        return {
          type: 'reload' as const,
          reason: `no factory for ${missing} after 2 requests`,
        }
      }
      await this.pull(updateIds)
    }
  }

  run(id: string, body: ModuleBody): unknown {
    this.executed.add(id)
    this.registerCount++
    const hot = this.hooks!.createModuleHotContext(id) as HotContext
    const exports = body(hot)
    this.exports.set(id, exports)
    return exports
  }
}

describe('patch client', () => {
  it('starts from the generation of the output it loaded', () => {
    expect(install({ outputGeneration: 4 }).runtime).toMatchObject({
      knownGen: 4,
      appliedGen: 4,
    })
    expect(install().runtime.knownGen).toBe(-1)
  })

  it('applies a no-op update', async () => {
    const { client } = install()

    await expect(client.apply({ type: 'Noop' })).resolves.toEqual({
      outcome: 'applied',
    })
  })

  it('rejects a full reload with its reason', async () => {
    const { client } = install()

    await expect(
      client.apply({ type: 'FullReload', reason: 'entry changed' }),
    ).resolves.toEqual({ outcome: 'rejected', reason: 'entry changed' })
    await expect(client.apply({ type: 'FullReload' })).resolves.toEqual({
      outcome: 'rejected',
      reason: 'Rolldown requested a full reload',
    })
  })

  it('only marks modules stale for an update its output already has', async () => {
    const { client, runtime } = install({ outputGeneration: 3 })
    const app = acceptingApp(runtime)

    await expect(client.apply(changed(3, ['dep']))).resolves.toEqual({
      outcome: 'applied',
    })
    expect(runtime.stale).toEqual([[['dep'], 3]])
    expect(runtime.pull).not.toHaveBeenCalled()
    expect(app.events).toEqual([])
  })

  it('rejects a change that reaches no accepting module', async () => {
    const { client, runtime } = install()
    runtime.importers.set('dep', new Set(['entry']))
    runtime.run('entry', () => ({}))
    runtime.run('dep', () => ({}))

    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'rejected',
      reason: 'no patch boundary for entry',
    })
    expect(runtime.pull).not.toHaveBeenCalled()
  })

  it('rejects a change to modules that have not run without pulling', async () => {
    const { client, runtime } = install()

    await expect(client.apply(changed(1, ['lazy']))).resolves.toEqual({
      outcome: 'rejected',
      reason: 'update changes modules that have not run yet: lazy',
    })
    expect(runtime.pull).not.toHaveBeenCalled()
  })

  it('rejects a pulled patch whose other changes no update reaches', async () => {
    const { client, runtime } = install()
    const app = acceptingApp(runtime)

    await expect(client.apply(changed(1, ['dep', 'lazy']))).resolves.toEqual({
      outcome: 'rejected',
      reason: 'update changes modules that have not run yet: lazy',
    })
    expect(runtime.pull).toHaveBeenCalledOnce()
    expect(app.events).toEqual([])
  })

  it('rejects a patch whose pull fails', async () => {
    const { client, runtime } = install()
    acceptingApp(runtime)
    runtime.pull.mockRejectedValue(new Error('boom'))

    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'rejected',
      reason: 'failed to pull patch: Error: boom',
    })
  })

  it('rejects a patch whose pulls bring no factory for a module it replaces', async () => {
    const { client, runtime } = install()
    const app = acceptingApp(runtime)
    runtime.pull.mockImplementation(async () => {})
    const guard = vi.fn(() => undefined)
    testGlobal.__neem_patch_guard__ = guard

    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'rejected',
      reason: 'no factory for dep after 2 requests',
    })
    expect(guard).not.toHaveBeenCalled()
    expect(app.events).toEqual([])
  })

  it('walks again with the changes a catch-up brought', async () => {
    const { client, runtime } = install()
    const app = acceptingApp(runtime)
    runtime.caughtUp = ['dep']

    await expect(client.apply(changed(2, []))).resolves.toEqual({
      outcome: 'applied',
    })
    expect(app.events).toEqual([
      'dispose:entry',
      'run:entry:undefined',
      'run:dep',
      'accept:v2',
    ])
  })

  it('still walks a newer update whose changes a pull already brought', async () => {
    const { client, runtime } = install({ outputGeneration: 0 })
    const app = acceptingApp(runtime)
    const register = runtime.pull.getMockImplementation()!
    // The pull for generation 1 is answered at generation 2, which changed a
    // module that has not run: DevRuntime reports no change for it.
    runtime.pull.mockImplementation(async (ids) => {
      await register(ids)
      runtime.knownGen = 2
    })

    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'applied',
    })
    expect(runtime.appliedGen).toBe(1)
    await expect(client.apply(changed(2, ['lazy']))).resolves.toEqual({
      outcome: 'rejected',
      reason: 'update changes modules that have not run yet: lazy',
    })
    expect(app.events).toHaveLength(4)
  })

  it('reports the instance unavailable when a disposer throws', async () => {
    const { client, runtime } = install()
    acceptingApp(runtime, {
      dispose: () => {
        throw new Error('dispose failed')
      },
    })

    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'unavailable',
      reason: 'failed to apply patch: Error: dispose failed',
    })
  })

  it('restarts instead of swapping when a module ran while the instance was disposing', async () => {
    const { client, runtime } = install()
    const app = acceptingApp(runtime, {
      // The old instance still serves here; it loads a module for the first
      // time, which may import the exports this update replaces.
      dispose: () => void runtime.run('late', () => ({})),
    })

    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'unavailable',
      reason:
        'failed to apply patch: Error: modules changed while the instance was disposing',
    })
    expect(app.events).toEqual(['dispose:entry'])
  })

  it('fetches dropped factories after the update pulled, and not for a rejected one', async () => {
    const { client, runtime } = install()
    acceptingApp(runtime)

    await client.apply(changed(1, ['dep']))
    expect(runtime.pull.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.refetchDropped.mock.invocationCallOrder[0]!,
    )

    runtime.refetchDropped.mockClear()
    await expect(client.apply(changed(2, ['lazy']))).resolves.toMatchObject({
      outcome: 'rejected',
    })
    expect(runtime.refetchDropped).not.toHaveBeenCalled()
  })

  it('rejects a patch the worker guard refuses before disposing anything', async () => {
    const { client, runtime } = install()
    const app = acceptingApp(runtime)
    const guard = vi.fn(() => "Worker requires reload: 'thread'")
    testGlobal.__neem_patch_guard__ = guard

    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'rejected',
      reason: "Worker requires reload: 'thread'",
    })
    expect(runtime.pull).toHaveBeenCalledOnce()
    expect(guard).toHaveBeenCalledOnce()
    expect(app.events).toEqual([])
  })

  it('reports the instance unavailable when the accept callback fails', async () => {
    const { client, runtime } = install()
    const app = acceptingApp(runtime, {
      accept: () => {
        throw new Error("Updated worker requires reload: 'thread'")
      },
    })
    testGlobal.__neem_patch_guard__ = () => undefined

    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'unavailable',
      reason:
        "failed to apply patch: Error: Updated worker requires reload: 'thread'",
    })
    expect(app.events).toEqual([
      'dispose:entry',
      'run:entry:undefined',
      'run:dep',
      'accept:v2',
    ])
  })

  it('re-executes up to the accepting module and hands dispose data over', async () => {
    const { client, runtime } = install({ outputGeneration: 0 })
    const app = acceptingApp(runtime, {
      dispose: (data) => {
        data.instance = 1
      },
    })

    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'applied',
    })
    expect(app.events).toEqual([
      'dispose:entry',
      'run:entry:1',
      'run:dep',
      'accept:v2',
    ])
    expect(runtime.appliedGen).toBe(1)
    // A repeated push of an applied generation runs nothing again.
    await expect(client.apply(changed(1, ['dep']))).resolves.toEqual({
      outcome: 'applied',
    })
    expect(app.events).toHaveLength(4)
  })
})

function install(options: { outputGeneration?: number } = {}) {
  testGlobal.__neem_output_generation__ = options.outputGeneration
  // The worker entry sets the real DevRuntime class; the stub stands in here.
  testGlobal.__neem_dev_runtime__ = StubDevRuntime
  delete testGlobal.__rolldown_runtime__
  runInThisContext(NEEM_DEV_RUNTIME)
  const client = testGlobal.__neem_patches__ as PatchClient
  const runtime = testGlobal.__rolldown_runtime__!
  return { client, runtime }
}

function changed(gen: number, changedIds: string[]): WorkerUpdate {
  return { type: 'Changed', changedIds, staleIds: changedIds, gen }
}

// `entry` imports `dep` and accepts itself, as a worker definition does.
function acceptingApp(
  runtime: StubDevRuntime,
  hooks: {
    dispose?: (data: Record<string, unknown>) => void
    accept?: (module: unknown) => void
  } = {},
) {
  const events: string[] = []
  let version = 1
  const dep: ModuleBody = () => {
    if (version > 1) events.push('run:dep')
    return { value: `v${version}` }
  }
  const entry: ModuleBody = (hot) => {
    if (version > 1) events.push(`run:entry:${String(hot.data.instance)}`)
    hot.dispose((data) => {
      events.push('dispose:entry')
      hooks.dispose?.(data)
    })
    hot.accept((module) => {
      events.push(`accept:${(module as { value: string }).value}`)
      hooks.accept?.(module)
    })
    return runtime.initModule('dep')
  }
  runtime.importers.set('dep', new Set(['entry']))
  runtime.run('dep', dep)
  runtime.run('entry', entry)
  runtime.pull.mockImplementation(async () => {
    version = 2
    runtime.factories.set('dep', dep)
    runtime.factories.set('entry', entry)
  })
  return { events }
}
