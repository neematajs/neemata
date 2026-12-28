import type { Future } from '@nmtjs/common'
import { createFuture } from '@nmtjs/common'
import { describe, expect, it, vi } from 'vitest'

import type {
  GraphWatcher,
  TargetChange,
} from '../../src/internal/build/compiler.ts'
import { WatcherService } from '../../src/internal/services/watcher.ts'

const state = vi.hoisted(() => ({
  refreshes: [] as Future<void>[],
  rebuilt: undefined as ((change: TargetChange) => unknown) | undefined,
}))

vi.mock('../../src/internal/build/compiler.ts', () => ({
  watchGraph: async (
    _graph: unknown,
    handlers: { onChange: (change: TargetChange) => unknown },
  ) => {
    state.rebuilt = handlers.onChange
    return {
      ready: Promise.resolve({}),
      snapshot: () => ({}),
      close: async () => {},
      renderPatch: async () => ({ type: 'Reload', reason: 'unused' }),
      ensureWorkerOutput: () => {
        const refresh = createFuture<void>()
        state.refreshes.push(refresh)
        return refresh.promise
      },
    } as unknown as GraphWatcher
  },
}))
vi.mock('../../src/internal/build/clean.ts', () => ({
  assertSafeNeemOutDir: () => {},
  cleanNeemOutDir: async () => {},
}))
vi.mock('../../src/internal/build/declarations.ts', () => ({
  resolveNeemRuntimeDeclarations: async () => ({}),
}))
vi.mock('../../src/internal/build/graph.ts', () => ({
  createBuildGraph: () => ({ runtimes: [], plugins: [], targets: [] }),
}))
vi.mock('../../src/internal/manifest/manifest.ts', () => ({
  createManifest: () => ({}),
  preloadManifestSchema: () => {},
  // Any readable file; the service only hashes it.
  writeManifest: async () => import.meta.filename,
}))
vi.mock('../../src/internal/utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/internal/utils.ts')>()),
  importDefault: async () => ({ logger: { enabled: false } }),
}))

describe('WatcherService worker output refreshes', () => {
  it('announces no rebuild until every overlapping refresh settled', async () => {
    const emit = vi.fn()
    const service = new WatcherService({
      configFile: '/app/neem.config.ts',
      outDir: '/app/dist',
      emit,
    })
    await service.start()
    emit.mockClear()
    const change = {
      target: {
        key: 'runtime:api:worker',
        kind: 'runtime-worker',
        owner: { type: 'runtime', name: 'api' },
        artifact: { id: 'worker' },
      },
    } as TargetChange

    // The first request timed out in the session, which then asked again.
    const first = service.ensureWorkerOutput('api')
    const second = service.ensureWorkerOutput('api')
    state.refreshes[0]!.resolve()
    await first
    await state.rebuilt!(change)
    expect(emit).not.toHaveBeenCalled()

    state.refreshes[1]!.resolve()
    await second
    await state.rebuilt!(change)
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'runtime-changed', runtimeName: 'api' }),
    )
    await service.stop()
  })
})
