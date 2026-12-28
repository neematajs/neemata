import { connect } from 'node:net'
import { pathToFileURL } from 'node:url'
import { parentPort, workerData as rawWorkerData } from 'node:worker_threads'

import * as NodeWorkerRunner from '@effect/platform-node/NodeWorkerRunner'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as RpcServer from 'effect/rpc/RpcServer'

import type { NeemRuntimeWorker } from '../../shared/types.ts'
import type { WorkerUpdate } from '../build/updates.ts'
import type { ThreadWorkerData, WorkerPatchResult } from '../protocol.ts'
import type { PatchGlobal } from './patch-globals.ts'
import type { PatchOutcome } from './protocol.ts'
import { isNeemRuntimeWorker } from '../../public/worker.ts'
import { hostSettings } from '../config.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS, exitBudget } from '../host/lifecycle.ts'
import {
  normalizeRuntimeUpstream,
  toProxyUpstream,
} from '../host/proxy-config.ts'
import { attempt, Deadline } from '../lifetime.ts'
import { childLogger, resolveManifestLogger, runtimeLabel } from '../logger.ts'
import { createPatchPuller } from '../patch-channel.ts'
import { ThreadRpcs } from '../protocol.ts'
import { inheritSourceMaps } from '../source-maps.ts'
import { importDefault, normalizeError } from '../utils.ts'
import { WorkerExit } from '../worker-exit.ts'
import { importPatch } from './patch-import.ts'
import { WorkerRuntime } from './runtime.ts'

// Before user code loads; see `enableDefaultSourceMaps`.
inheritSourceMaps()

const LABEL = 'Neem runtime'
const data = rawWorkerData as ThreadWorkerData
const patchGlobal = globalThis as PatchGlobal
const exit = new WorkerExit(parentPort, () => data.port.close())
let patches = 0

const runtime = new WorkerRuntime({
  mode: data.mode,
  onFinished: (error) => {
    exit.reportFatal(error, 'runtime', LABEL)
    void exit.exit(1)
  },
  // The host gets a summary; the full failure exists only here.
  onStartError: (error, origin) =>
    exit.logger?.error(new Error(`${LABEL} ${origin} error`, { cause: error })),
  onCleanupError: (error) =>
    exit.logger?.warn(
      new Error('Neem runtime cleanup after start error failed', {
        cause: error,
      }),
    ),
})

const load = Effect.gen(function* () {
  const logger = childLogger(
    yield* attempt(() =>
      resolveManifestLogger(data.logger, {
        mode: data.mode,
        outDir: data.outDir,
      }),
    ),
    runtimeLabel(data.runtimeName, data.name),
  )
  exit.logger = logger
  logger.trace(
    { artifactId: data.artifact.id, file: data.artifact.file },
    'Neem runtime worker initializing',
  )
  const devRuntimeUrl = data.devRuntimeUrl
  if (devRuntimeUrl) {
    const runtimeModule = yield* attempt(
      () => import(devRuntimeUrl) as Promise<{ DevRuntime: unknown }>,
    )
    patchGlobal.__neem_dev_runtime__ = runtimeModule.DevRuntime
    const pull = createPatchPuller(
      data.outDir,
      data.runtimeName,
      DEFAULT_REQUEST_TIMEOUT_MS,
    )
    patchGlobal.__neem_pull_patch__ = async (query) => {
      const patch = await pull(query)
      if (patch.type === 'Reload') return { reload: patch.reason }
      await importPatch(pathToFileURL(patch.file).href)
      return {}
    }
  }
  // The patch client reads these while the artifact evaluates.
  patchGlobal.__neem_output_generation__ = data.artifact.hmrGeneration
  patchGlobal.__neem_patch_guard__ = () => runtime.refusal()
  patchGlobal.__neem_accept_worker__ = acceptWorker
  const worker = yield* attempt(() =>
    importDefault<NeemRuntimeWorker>(data.artifact.file),
  )
  if (!isNeemRuntimeWorker(worker)) {
    return yield* Effect.fail(
      new Error(
        `Runtime worker file [${data.artifact.file}] default export must be a marked runtime worker produced by defineRuntimeWorker`,
      ),
    )
  }
  const context = {
    mode: data.mode,
    name: data.name,
    data: data.data,
    logger,
    definition: worker.definition,
    port: data.port,
  }
  return { worker, context }
})

// Called by the patch client once it disposed the running instance's
// modules and re-ran the worker definition: every failure here leaves no
// instance serving.
async function acceptWorker(next: unknown): Promise<void> {
  if (!isNeemRuntimeWorker(next)) {
    throw new Error(
      'Updated worker default export is not a marked runtime worker',
    )
  }
  await Effect.runPromise(runtime.replace(next))
}

async function applyUpdate(update: WorkerUpdate): Promise<WorkerPatchResult> {
  const client = patchGlobal.__neem_patches__
  let result: PatchOutcome
  try {
    result = client
      ? await client.apply(update)
      : {
          outcome: 'rejected',
          reason: 'Worker artifact was not built with Rolldown DevEngine',
        }
    if (result.outcome === 'applied' && update.type === 'Changed') patches++
  } catch (error) {
    // The client classifies every failure after it starts touching modules;
    // one escaping it happened before that.
    result = { outcome: 'rejected', reason: normalizeError(error).message }
  }
  return result.outcome === 'applied'
    ? { ...result, patches, upstreams: runtime.getUpstreams() }
    : { ...result, patches }
}

const stop = (exitBy: number) =>
  Effect.gen(function* () {
    const deadline = yield* Deadline.make(exitBudget(exitBy))
    exit.logger?.trace('Stopping Neem runtime worker')
    const errors = yield* runtime.stop(deadline)
    if (errors.length > 0) {
      for (const error of errors) exit.reportFatal(error, 'runtime', LABEL)
      return yield* Effect.promise(() => exit.exit(1, deadline.remaining()))
    }
    exit.logger?.trace('Neem runtime worker stopped')
    return yield* Effect.promise(() => exit.exit(0, deadline.remaining()))
  })

// Checking from the worker tests both its event loop and its advertised
// listeners. Opening a TCP socket never invokes an application route.
async function probe() {
  const reachable = await Promise.all(
    runtime.getUpstreams().map(async (upstream) => {
      const { hostname, port } = toProxyUpstream(
        normalizeRuntimeUpstream(upstream),
      )
      const open = await new Promise<boolean>((resolve) => {
        const socket = connect({ host: hostname.replace(/^\[|\]$/g, ''), port })
        const finish = (ok: boolean) => {
          socket.destroy()
          resolve(ok)
        }
        const timer = setTimeout(() => finish(false), 750)
        socket.once('close', () => clearTimeout(timer))
        socket.once('error', () => finish(false))
        socket.once('connect', () => finish(true))
      })
      return open ? [upstream.type] : []
    }),
  )
  return reachable.flat()
}

const handlers = ThreadRpcs.toLayer({
  probe: () => Effect.promise(probe),
  start: () => Deferred.await(runtime.ready),
  patch: ({ update }) =>
    runtime.patch(Effect.promise(() => applyUpdate(update))),
  stop: ({ exitBy }) => stop(exitBy),
})

exit.installCrashHandlers(LABEL)
// Started before the server listens, so the artifact loads while the host
// is still sending its first request.
Effect.runFork(
  Effect.gen(function* () {
    yield* runtime.boot(load)
    const settings = yield* hostSettings(process.env)
    yield* Layer.launch(
      RpcServer.layer(ThreadRpcs, {
        disableTracing: !settings.tracing,
        // A defect fails its own request, not every request of the client.
        disableFatalDefects: true,
      }).pipe(
        Layer.provide(handlers),
        Layer.provide(RpcServer.layerProtocolWorkerRunner),
        Layer.provide(NodeWorkerRunner.layer),
      ),
    )
  }),
)
