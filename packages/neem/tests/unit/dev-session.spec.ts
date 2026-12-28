import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { WorkerUpdate } from '../../src/internal/build/updates.ts'
import type { HostControllerOptions } from '../../src/internal/host/controller.ts'
import type { RuntimePatchResult } from '../../src/internal/runtime.ts'
import type { WorkerServiceClientOptions } from '../../src/internal/services/client.ts'
import type { ConfigSignalWatchOptions } from '../../src/internal/services/config-signal.ts'
import type {
  WatcherEvent,
  WatcherManifestIdentity,
  WatcherStartResult,
} from '../../src/internal/services/protocol.ts'
import { DevFreshness } from '../../src/internal/dev/freshness.ts'
import { DevSession } from '../../src/internal/dev/session.ts'

type Request = { type: string; runtimeName?: string; clientId?: string }

const state = vi.hoisted(() => ({
  watchers: [] as FakeWatcher[],
  controllers: [] as FakeController[],
  signals: [] as FakeSignal[],
  // The config source on disk; undefined while it fails to build.
  config: 'v1' as string | undefined,
  // Declarations the signal watchers created from now on read.
  declarations: [] as string[],
  // Runs while a watcher starts, after it loaded the config.
  onWatcherStart: undefined as (() => void) | undefined,
  // Whether the next watchers fail to start.
  watcherFails: false,
  // Whether the next ensure-worker-output request finds a build.
  outputBuilds: true,
  // Set to time out the next ensure-worker-output requests; collects what
  // reports their late results.
  lateResults: undefined as (() => void)[] | undefined,
  // Whether the next controllers fail to start.
  startFails: false,
}))

type FakeWatcher = {
  options: WorkerServiceClientOptions<WatcherEvent>
  requests: Request[]
  stop: ReturnType<typeof vi.fn>
  emit: (event: WatcherEvent) => void
}

type FakeSignal = {
  close: ReturnType<typeof vi.fn>
  onInvalidated: () => unknown
}

type FakeController = {
  options: HostControllerOptions
  threadId: string
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  reloadRuntime: ReturnType<typeof vi.fn>
  applyPatch: ReturnType<typeof vi.fn<() => Promise<RuntimePatchResult>>>
}

const manifest = {
  manifestFile: '/out/neem.manifest.json',
  manifestRevision: 1,
  manifestHash: 'hash',
}

vi.mock('../../src/internal/services/client.ts', () => ({
  resolveServiceEntry: () => new URL('file:///watcher-entry.js'),
  WorkerServiceClient: class {
    options: WorkerServiceClientOptions<WatcherEvent>
    requests: Request[] = []
    stop = vi.fn(async () => {})
    constructor(options: WorkerServiceClientOptions<WatcherEvent>) {
      this.options = options
      state.watchers.push(this as unknown as FakeWatcher)
    }
    emit(event: WatcherEvent) {
      this.options.onEvent?.(event)
    }
    async request(
      type: string,
      params: Omit<Request, 'type'>,
      options?: { onLateResult?: () => void },
    ): Promise<WatcherStartResult | WatcherManifestIdentity | undefined> {
      this.requests.push({ type, ...params })
      switch (type) {
        case 'start':
          state.onWatcherStart?.()
          if (state.watcherFails) throw new Error('config failed to load')
          // The real watcher announces its first build before it answers.
          this.emit({ type: 'ready', ...manifest })
          return { manifestFile: manifest.manifestFile, configSignalFiles: [] }
        case 'ensure-worker-output':
          if (state.lateResults) {
            state.lateResults.push(() => options?.onLateResult?.())
            throw new Error('request timed out')
          }
          if (!state.outputBuilds) throw new Error('source has build errors')
          return manifest
      }
      return undefined
    }
  },
}))

vi.mock('../../src/internal/host/controller.ts', () => ({
  HostController: class {
    options: HostControllerOptions
    threadId = `api:${state.controllers.length}`
    start = vi.fn(async () => {
      if (state.startFails) throw new Error('plugin failed to initialize')
      this.thread('thread-started')
    })
    stop = vi.fn(async () => this.thread('thread-stopped'))
    reloadRuntime = vi.fn(async () => {})
    applyPatch = vi.fn(async (): Promise<RuntimePatchResult> => ({
      outcome: 'applied',
    }))
    constructor(options: HostControllerOptions) {
      this.options = options
      state.controllers.push(this as unknown as FakeController)
    }
    getHealth() {
      return { runtimes: [{ name: 'api', ready: true }] }
    }
    getSnapshot() {
      return { runtimeNames: ['api'] }
    }
    private thread(type: 'thread-started' | 'thread-stopped') {
      this.options.onThreadEvent?.({
        type,
        runtimeName: 'api',
        threadId: this.threadId,
      })
    }
  },
}))

vi.mock('../../src/internal/host/bootstrap.ts', () => ({
  loadRuntimeSnapshot: async () => ({ config: {} }),
}))

vi.mock('../../src/internal/manifest/manifest.ts', () => ({
  readManifest: async () => ({ config: {} }),
}))

vi.mock(
  '../../src/internal/services/config-signal.ts',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../src/internal/services/config-signal.ts')
    >()),
    watchConfigSignal: async ({
      onInvalidated,
    }: Pick<ConfigSignalWatchOptions, 'onInvalidated'>) => {
      // A signal watcher reads the config once, then again on every event.
      let read = state.config
      const declarations = state.declarations
      const signal = {
        close: vi.fn(async () => {}),
        contents: () =>
          read === undefined
            ? undefined
            : new Map([
                ['/app/neem.config.ts', read],
                ...declarations.map((id) => [id, 'declaration'] as const),
              ]),
        onInvalidated: () => {
          read = state.config
          return onInvalidated()
        },
      }
      state.signals.push(signal)
      return signal
    },
  }),
)

vi.mock('../../src/internal/logger.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/internal/logger.ts')>()),
  createDefaultLogger: () => pino({ level: 'silent' }),
  resolveManifestLogger: async () => pino({ level: 'silent' }),
}))

afterEach(() => {
  state.watchers.length = 0
  state.controllers.length = 0
  state.signals.length = 0
  state.outputBuilds = true
  state.lateResults = undefined
  state.startFails = false
  state.config = 'v1'
  state.declarations = []
  state.onWatcherStart = undefined
  state.watcherFails = false
})

describe('DevFreshness', () => {
  it('keeps the covering deferral and settles what a restart covers', () => {
    const freshness = new DevFreshness()
    freshness.markStale('api')
    freshness.defer('api', 'reload')
    freshness.defer('api', 'recovery')
    expect(freshness.resumable('api')).toBe('reload')

    // A recovery does not settle a deferred reload; a reload settles both.
    freshness.resume('api', 'recovery')
    expect(freshness.resumable('api')).toBe('reload')
    freshness.resume('api', 'reload')
    expect(freshness.resumable('api')).toBeUndefined()
  })

  it('resumes only for stale output, and a deferred host restart for any stale runtime', () => {
    const freshness = new DevFreshness()
    freshness.defer('api', 'recovery')
    expect(freshness.resumable('api')).toBeUndefined()

    freshness.markStale('api')
    freshness.markStale('aux')
    freshness.defer('aux', 'restart')
    expect(freshness.resumable('api')).toBe('restart')
    expect(freshness.staleRuntimes()).toEqual(['api', 'aux'])

    // A reload leaves the session-wide restart in place.
    freshness.resume('aux', 'reload')
    expect(freshness.resumable('aux')).toBe('restart')

    // A deferred host restart resumes even once the output was refreshed.
    freshness.outputRefreshed('api')
    expect(freshness.resumable('api')).toBe('restart')
    expect(freshness.hasPendingRestart()).toBe(true)
    freshness.restarted()
    expect(freshness.hasPendingRestart()).toBe(false)
    expect(freshness.resumable('api')).toBeUndefined()
    expect(freshness.resumable('aux')).toBeUndefined()
    expect(freshness.isStale('aux')).toBe(true)

    freshness.reset()
    expect(freshness.staleRuntimes()).toEqual([])
  })
})

describe('DevSession', () => {
  it('restarts only the watcher after it crashes and the host from its build', async () => {
    const { session, probe } = await startSession()
    const [first] = state.watchers
    const [running] = state.controllers

    first!.options.onFailure?.(new Error('watcher crashed'))
    // The dead worker also reports its exit; one restart covers both.
    first!.options.onFailure?.(new Error('exited with code [1]'))

    await vi.waitFor(() => expect(state.controllers).toHaveLength(2))
    const second = state.watchers[1]!
    await waitForThread(probe, 'api:1')
    expect(state.watchers).toHaveLength(2)
    expect(first!.stop).toHaveBeenCalled()
    expect(running!.stop).toHaveBeenCalled()
    expect(probe.emit).toHaveBeenCalledWith('watcher:restarted')
    // Output of the dead watcher is not trusted.
    expect(second.requests.map((request) => request.type)).toEqual([
      'start',
      'ensure-worker-output',
    ])
    await expectOpen(session)
  })

  it('reports a runtime that recovery restarted', async () => {
    const { session, probe } = await startSession()

    state.controllers[0]!.options.onRuntimeRecovered?.('api')

    expect(probe.emit).toHaveBeenCalledWith('runtime:recovered', {
      runtimeName: 'api',
    })
    await expectOpen(session)
  })

  it('recovers a runtime whose patch left no runtime instance from refreshed output', async () => {
    const { session, probe } = await startSession()
    const [controller] = state.controllers
    controller!.applyPatch.mockResolvedValueOnce({
      outcome: 'unavailable',
      reason: 'failed to apply patch: Error: setup failed',
    })

    state.watchers[0]!.emit(workerPatch())
    await vi.waitFor(() =>
      expect(probe.emit).toHaveBeenCalledWith('runtime:patch-unavailable', {
        runtimeName: 'api',
        reason: 'failed to apply patch: Error: setup failed',
      }),
    )
    expect(controller!.reloadRuntime).not.toHaveBeenCalled()

    // Host recovery waits for output that includes the retired patch.
    state.outputBuilds = false
    const recovery = controller!.options.prepareRecovery!('api')
    const released = vi.fn()
    void recovery.then(released)
    await vi.waitFor(() =>
      expect(probe.emit).toHaveBeenCalledWith('runtime:restart-deferred', {
        runtimeName: 'api',
      }),
    )
    expect(released).not.toHaveBeenCalled()

    state.outputBuilds = true
    state.watchers[0]!.emit(workerPatch())
    await recovery
    expect(controller!.applyPatch).toHaveBeenCalledOnce()
    expect(controller!.reloadRuntime).not.toHaveBeenCalled()
    await expectOpen(session)
  })

  it('keeps running after a runtime failure and restarts it on the next build', async () => {
    const { session, probe } = await startSession()
    const [controller] = state.controllers

    controller!.options.onFailure?.(new Error('recovery exhausted'), 'api')
    expect(probe.emit).toHaveBeenCalledWith(
      'runtime:error',
      expect.objectContaining({ runtimeName: 'api' }),
    )

    state.watchers[0]!.emit(workerPatch())
    await vi.waitFor(() =>
      expect(controller!.reloadRuntime).toHaveBeenCalledOnce(),
    )
    expect(controller!.applyPatch).not.toHaveBeenCalled()
    expect(state.watchers[0]!.requests).toContainEqual({
      type: 'ensure-worker-output',
      runtimeName: 'api',
    })
    await expectOpen(session)
  })
})

describe('DevSession output refreshes that outlive their request', () => {
  it('runs the deferred restart once the output lands', async () => {
    const { session, probe } = await startSession()
    const [controller] = state.controllers
    const late = await deferReload(probe)
    expect(controller!.reloadRuntime).not.toHaveBeenCalled()

    late()

    await vi.waitFor(() =>
      expect(controller!.reloadRuntime).toHaveBeenCalledOnce(),
    )
    await expectOpen(session)
    expect(controller!.reloadRuntime).toHaveBeenCalledOnce()
  })

  it('leaves out a restart that a newer build already ran', async () => {
    const { session, probe } = await startSession()
    const [controller] = state.controllers
    const late = await deferReload(probe)

    state.watchers[0]!.emit(workerPatch())
    await vi.waitFor(() =>
      expect(controller!.reloadRuntime).toHaveBeenCalledOnce(),
    )
    late()

    await expectOpen(session)
    expect(controller!.reloadRuntime).toHaveBeenCalledOnce()
  })

  // Rejects a patch and times out the refresh its restart asks for. Returns
  // what delivers the refresh's result.
  async function deferReload(probe: { emit: ReturnType<typeof vi.fn> }) {
    const late: (() => void)[] = (state.lateResults = [])
    state.controllers[0]!.applyPatch.mockResolvedValueOnce({
      outcome: 'rejected',
      reason: 'no patch boundary',
    })
    state.watchers[0]!.emit(workerPatch())
    await vi.waitFor(() =>
      expect(probe.emit).toHaveBeenCalledWith('runtime:restart-deferred', {
        runtimeName: 'api',
      }),
    )
    state.lateResults = undefined
    expect(late).toHaveLength(1)
    return late[0]!
  }
})

describe('DevSession config edits', () => {
  it('replaces the watcher once more for an edit made while it was replaced', async () => {
    const { session, probe } = await startSession()

    state.onWatcherStart = () => {
      state.onWatcherStart = undefined
      state.config = 'v3'
    }
    editConfig('v2')

    await waitForThread(probe, 'api:2')
    await expectOpen(session)
    expect(state.watchers).toHaveLength(3)
  })

  it('replaces the watcher only once when the config stays as it was loaded', async () => {
    const { session, probe } = await startSession()

    editConfig('v2')

    await waitForThread(probe, 'api:1')
    await expectOpen(session)
    expect(state.watchers).toHaveLength(2)
  })

  it('settles after one more replacement when the config adds a runtime', async () => {
    const { session, probe } = await startSession()

    state.declarations = ['/app/jobs.runtime.ts']
    editConfig('v2')

    await waitForThread(probe, 'api:2')
    await expectOpen(session)
    expect(state.watchers).toHaveLength(3)
  })

  it('replaces a crashed watcher once more for an edit made meanwhile', async () => {
    const { session, probe } = await startSession()

    state.onWatcherStart = () => {
      state.onWatcherStart = undefined
      state.config = 'v2'
    }
    state.watchers[0]!.options.onFailure?.(new Error('watcher crashed'))

    await waitForThread(probe, 'api:2')
    await expectOpen(session)
    expect(state.watchers).toHaveLength(3)
  })

  it('retries a failed replacement for a fix saved while it was failing', async () => {
    const { session, probe } = await startSession()

    state.watcherFails = true
    state.onWatcherStart = () => {
      state.onWatcherStart = undefined
      state.config = 'fixed'
      // Only this start had loaded the broken config.
      queueMicrotask(() => {
        state.watcherFails = false
      })
    }
    editConfig(undefined)

    await waitForThread(probe, 'api:1')
    await expectOpen(session)
    expect(state.watchers).toHaveLength(3)
  })
})

describe('DevSession deferred host restarts', () => {
  it('runs a deferred host restart once a runtime reload refreshed its output', async () => {
    const { session, probe } = await startSession()
    const [controller] = state.controllers
    // An applied patch leaves the output on disk behind the running threads.
    state.watchers[0]!.emit(workerPatch())
    await vi.waitFor(() =>
      expect(probe.emit).toHaveBeenCalledWith(
        'runtime:patch-applied',
        expect.objectContaining({ runtimeName: 'api' }),
      ),
    )

    state.outputBuilds = false
    state.watchers[0]!.emit({ type: 'plugin-changed', ...manifest })
    await vi.waitFor(() =>
      expect(probe.emit).toHaveBeenCalledWith('runtime:restart-deferred', {
        runtimeName: 'api',
      }),
    )
    expect(state.controllers).toHaveLength(1)

    state.outputBuilds = true
    state.watchers[0]!.emit({
      type: 'runtime-changed',
      runtimeName: 'api',
      ...manifest,
    })

    await vi.waitFor(() => expect(state.controllers).toHaveLength(2))
    expect(controller!.stop).toHaveBeenCalledOnce()
    // The restart replaced the runtime the reload was for.
    expect(controller!.reloadRuntime).not.toHaveBeenCalled()
    await expectOpen(session)
  })

  it('keeps running after a failed host restart and retries it on the next build', async () => {
    const { session, probe } = await startSession()
    const [first] = state.controllers

    state.startFails = true
    state.watchers[0]!.emit({ type: 'plugin-changed', ...manifest })
    await vi.waitFor(() =>
      expect(probe.emit).toHaveBeenCalledWith(
        'runtime:error',
        expect.objectContaining({
          error: expect.objectContaining({
            message: 'plugin failed to initialize',
          }),
        }),
      ),
    )
    const failed = state.controllers[1]!
    expect(first!.stop).toHaveBeenCalledOnce()
    expect(failed.stop).toHaveBeenCalledOnce()

    state.startFails = false
    state.watchers[0]!.emit(workerPatch())
    await vi.waitFor(() => expect(state.controllers).toHaveLength(3))
    // The patch alone is not in the output the restart loads.
    expect(state.watchers[0]!.requests).toContainEqual({
      type: 'ensure-worker-output',
      runtimeName: 'api',
    })
    expect(failed.applyPatch).not.toHaveBeenCalled()
    await waitForThread(probe, 'api:2')
    await expectOpen(session)
  })

  it('still fails the session when the first host start fails', async () => {
    state.startFails = true
    const session = new DevSession({
      configFile: '/app/neem.config.ts',
      outDir: '/out',
      signal: new AbortController().signal,
    })

    await session.start()

    await expect(session.closed).rejects.toThrow('plugin failed to initialize')
    await session.stop().catch(() => undefined)
  })
})

function editConfig(config: string | undefined) {
  state.config = config
  state.signals.at(-1)!.onInvalidated()
}

async function startSession() {
  const probe = { emit: vi.fn() }
  const abort = new AbortController()
  const session = new DevSession({
    configFile: '/app/neem.config.ts',
    outDir: '/out',
    signal: abort.signal,
    probe,
  })
  await session.start()
  await waitForThread(probe, 'api:0')
  return { session, probe }
}

async function waitForThread(
  probe: { emit: ReturnType<typeof vi.fn> },
  threadId: string,
) {
  await vi.waitFor(() =>
    expect(probe.emit).toHaveBeenCalledWith(
      'runtime:thread-started',
      expect.objectContaining({ threadId }),
    ),
  )
}

function workerPatch(): WatcherEvent {
  const update: WorkerUpdate = {
    type: 'Changed',
    changedIds: [],
    staleIds: [],
    gen: 1,
  }
  return { type: 'worker-patch', runtimeName: 'api', update }
}

// The session is still serving: stopping it now is its first outcome.
async function expectOpen(session: DevSession) {
  const closed = vi.fn()
  session.closed.then(closed, closed)
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(closed).not.toHaveBeenCalled()
  await session.stop()
}
