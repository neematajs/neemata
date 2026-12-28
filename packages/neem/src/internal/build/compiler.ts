import { createHash } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path'

import type { MaybePromise } from '@nmtjs/common'
import type { OutputOptions, PreRenderedAsset, RolldownOutput } from 'rolldown'
import type { BindingHmrUpdate } from 'rolldown/experimental'
import { createFuture } from '@nmtjs/common'
import * as rolldown from 'rolldown'
import { dev } from 'rolldown/experimental'

import type {
  NeemBuildCommand,
  NeemBuildContext,
  NeemBuildWatchConfig,
  NeemChunkGroup,
  NeemChunkingOptions,
  NeemResolvedArtifact,
  NeemRolldownPlugin,
} from '../../shared/types.ts'
import type { PatchPull, RenderedPatch } from '../patch-channel.ts'
import type {
  BuildGraph,
  BuildGroup,
  BuildTarget,
  PluginBuildNode,
  RuntimeBuildNode,
} from './graph.ts'
import type { WorkerUpdate } from './updates.ts'
import { mergeRolldownOptions } from '../../shared/rolldown.ts'
import { normalizeError, settleAll, toFilePath } from '../utils.ts'
import {
  createUnmappedDependenciesPlugin,
  NEEM_PACKAGE_DIR,
} from './dependencies.ts'
import { NEEM_DEV_RUNTIME } from './dev-runtime.ts'
import {
  DEFAULT_PROD_MINIFY,
  isSourceInfraGroup,
  tryMaterializePrebuiltInfra,
} from './infra.ts'

type ArtifactInput = { entry: string; input: string; targetKey?: string }

type ArtifactBuildMetadata = {
  entryFileName?: string
  entryFileNames?: Map<string, string | undefined>
  watch: boolean
}

export type CompiledTarget = {
  target: BuildTarget
  artifact: NeemResolvedArtifact
  bundle?: RolldownOutput
}

export type CompiledRuntime = {
  name: string
  node: RuntimeBuildNode
  worker?: CompiledTarget
  host?: CompiledTarget
  planner: CompiledTarget
}

export type CompiledPlugin = { node: PluginBuildNode; entry?: CompiledTarget }

export type CompiledGraph = {
  graph: BuildGraph
  runtimes: readonly CompiledRuntime[]
  plugins: readonly CompiledPlugin[]
  targets: readonly CompiledTarget[]
}

export type TargetChange = {
  target: BuildTarget
  compiled: CompiledTarget
  compiledTargets?: readonly CompiledTarget[]
  initial: boolean
}

export type TargetWatcher = {
  target: BuildTarget
  ready: Promise<CompiledTarget>
  close: () => Promise<void>
}

type PatchController = {
  renderPatch: (pull: PatchPull) => Promise<RenderedPatch>
  ensureOutput: () => Promise<void>
}

type WatchHandlers = {
  onRebuild?: (change: TargetChange) => MaybePromise<void>
  onError?: (error: Error) => MaybePromise<void>
}

export type GraphWatcher = {
  renderPatch: (pull: PatchPull) => Promise<RenderedPatch>
  ensureWorkerOutput: (runtimeName: string) => Promise<void>
  ready: Promise<CompiledGraph>
  snapshot: () => CompiledGraph
  close: () => Promise<void>
}

export async function compileGraph(
  graph: BuildGraph,
  command: Exclude<NeemBuildCommand, 'dev'> = 'build',
): Promise<CompiledGraph> {
  await configurePlugins(graph, createBuildContext(graph, command))
  // No bundle may still write to the output once the caller puts the previous
  // one back.
  const groups = await settleAll(
    graph.buildGroups.map((group) => compileBuildGroup(group)),
    'Neem build failed',
  )
  return createCompiledGraph(graph, groups.flat())
}

async function compileBuildGroup(
  group: BuildGroup,
): Promise<readonly CompiledTarget[]> {
  if (group.kind === 'target') return [await compileTarget(group.target)]
  const prebuilt = await tryMaterializePrebuiltInfra(group.targets)
  if (prebuilt) return prebuilt
  return compileTargetGroup(group.targets)
}

export async function compileTarget(
  target: BuildTarget,
): Promise<CompiledTarget> {
  const metadata: ArtifactBuildMetadata = { watch: false }
  await mkdir(target.outDir, { recursive: true })
  const bundle = await rolldown.build(createRolldownOptions(target, metadata))
  const artifact = createResolvedArtifact(target, bundle, metadata)
  return { target, artifact }
}

async function compileTargetGroup(
  targets: readonly BuildTarget[],
): Promise<readonly CompiledTarget[]> {
  const metadata: ArtifactBuildMetadata = {
    entryFileNames: new Map(),
    watch: false,
  }
  await mkdirTargetDirs(targets)
  const bundle = await rolldown.build(
    createGroupedRolldownOptions(targets, metadata),
  )
  return createResolvedTargets(targets, bundle, metadata)
}

export async function watchGraph(
  graph: BuildGraph,
  handlers: {
    onChange?: (change: TargetChange) => MaybePromise<void>
    onError?: (error: Error) => MaybePromise<void>
    onUpdates?: (
      runtimeName: string,
      update: WorkerUpdate,
    ) => MaybePromise<void>
    onUpdateError?: (runtimeName: string, error: Error) => MaybePromise<void>
  } = {},
): Promise<GraphWatcher> {
  await configurePlugins(graph, createBuildContext(graph, 'dev'))
  const compiled = new Map<string, CompiledTarget>()
  const watchConfig = graph.config.build?.watch
  const controllers = new Map<string, PatchController>()
  const watchers = await Promise.all(
    graph.buildGroups.map(async (group): Promise<BuildGroupWatcher> => {
      async function onRebuild(change: TargetChange) {
        for (const target of change.compiledTargets ?? [change.compiled]) {
          compiled.set(target.target.key, target)
        }
        await handlers.onChange?.(change)
      }
      if (group.kind !== 'target' || group.target.kind !== 'runtime-worker') {
        return watchBuildGroup(
          group,
          { onRebuild, onError: handlers.onError },
          watchConfig,
        )
      }
      const target = group.target
      const runtimeName =
        target.owner.type === 'runtime' ? target.owner.name : target.key
      const watcher = await watchWorkerTarget(
        target,
        {
          onRebuild,
          onError: handlers.onError,
          onUpdates: (update) => handlers.onUpdates?.(runtimeName, update),
          onUpdateError: (error) =>
            handlers.onUpdateError?.(runtimeName, error),
        },
        watchConfig,
      )
      controllers.set(runtimeName, watcher.patches)
      return {
        ready: watcher.ready.then((target) => [target]),
        close: watcher.close,
      }
    }),
  )
  const ready = Promise.all(watchers.map((watcher) => watcher.ready)).then(
    (groups) => {
      const targets = groups.flat()
      for (const target of targets) compiled.set(target.target.key, target)
      return createCompiledGraph(graph, targets)
    },
  )

  return {
    ready,
    async renderPatch(pull) {
      const { runtimeName } = pull
      const controller = controllers.get(runtimeName)
      if (!controller) {
        return {
          type: 'Reload',
          reason: `Runtime [${runtimeName}] has no development worker`,
        }
      }
      return controller.renderPatch(pull)
    },
    async ensureWorkerOutput(runtimeName) {
      await controllers.get(runtimeName)?.ensureOutput()
    },
    snapshot() {
      return createCompiledGraph(graph, [...compiled.values()])
    },
    async close() {
      await Promise.all(watchers.map((watcher) => watcher.close()))
    },
  }
}

type BuildGroupWatcher = {
  ready: Promise<readonly CompiledTarget[]>
  close: () => Promise<void>
}

async function watchBuildGroup(
  group: BuildGroup,
  handlers: WatchHandlers = {},
  watchConfig?: NeemBuildWatchConfig,
): Promise<BuildGroupWatcher> {
  if (group.kind === 'target') {
    const watcher = await watchTarget(group.target, handlers, watchConfig)
    return {
      ready: watcher.ready.then((target) => [target]),
      close: watcher.close,
    }
  }

  const { targets } = group
  const prebuilt = await tryMaterializePrebuiltInfra(targets)
  if (prebuilt) {
    return { ready: Promise.resolve(prebuilt), close: async () => {} }
  }
  // Installed packages hitting the Rolldown fallback (e.g. inline maps,
  // embedded sources, or overridden dependency versions) build once without
  // keeping a persistent watcher open on immutable node_modules.
  if (!isSourceInfraGroup(targets)) {
    const compiled = await compileTargetGroup(targets)
    return { ready: Promise.resolve(compiled), close: async () => {} }
  }

  const metadata: ArtifactBuildMetadata = {
    entryFileNames: new Map(),
    watch: true,
  }
  await mkdirTargetDirs(targets)
  return watchBundle(
    {
      ...createGroupedRolldownOptions(targets, metadata),
      watch: createWatchOptions(watchConfig),
    },
    () => createResolvedTargets(targets, undefined, metadata),
    {
      onRebuild: (compiledTargets) =>
        handlers.onRebuild?.({
          target: targets[0]!,
          compiled: compiledTargets[0]!,
          compiledTargets,
          initial: false,
        }),
      onError: handlers.onError,
    },
  )
}

export async function watchTarget(
  target: BuildTarget,
  handlers: WatchHandlers = {},
  watchConfig?: NeemBuildWatchConfig,
): Promise<TargetWatcher> {
  const metadata: ArtifactBuildMetadata = { watch: true }
  await mkdir(target.outDir, { recursive: true })
  const watcher = watchBundle(
    {
      ...createRolldownOptions(target, metadata),
      watch: createWatchOptions(watchConfig),
    },
    () => ({
      target,
      artifact: createResolvedArtifact(target, undefined, metadata),
    }),
    {
      onRebuild: (compiled) =>
        handlers.onRebuild?.({ target, compiled, initial: false }),
      onError: handlers.onError,
    },
  )
  return { target, ...watcher }
}

/**
 * Runs one Rolldown watcher. The first build resolves `ready`; each later
 * bundle is a rebuild. `resolve` reads the artifacts once a bundle is written,
 * which is all that differs between a single target and a grouped one.
 */
function watchBundle<TCompiled>(
  options: rolldown.WatchOptions,
  resolveCompiled: () => TCompiled,
  handlers: {
    onRebuild: (compiled: TCompiled) => MaybePromise<void>
    onError?: (error: Error) => MaybePromise<void>
  },
): { ready: Promise<TCompiled>; close: () => Promise<void> } {
  const watcher = rolldown.watch(options)
  let initialWatchBuild = true
  let initialCompiled: TCompiled | undefined
  let pendingBuilds = 0
  const ready = createFuture<TCompiled>()

  const startBuild = () => {
    pendingBuilds++
    onWatchBuildStarted()
  }

  const finishBuild = () => {
    if (pendingBuilds === 0) return
    pendingBuilds--
    onWatchBuildFinished()
  }

  watcher.on('event', async (event) => {
    const code = event?.code
    if (code === 'START') return
    if (code === 'BUNDLE_START') {
      startBuild()
      return
    }

    if (code === 'BUNDLE_END') {
      try {
        const compiled = resolveCompiled()
        if (initialWatchBuild) {
          initialCompiled = compiled
          return
        }

        await handlers.onRebuild(compiled)
      } finally {
        if ('result' in event) await event.result?.close?.()
        finishBuild()
      }
      return
    }

    if (code === 'END') {
      if (initialWatchBuild) {
        initialWatchBuild = false
        ready.resolve(initialCompiled ?? resolveCompiled())
      }
      return
    }

    if (code === 'ERROR') {
      finishBuild()
      ready.reject(event.error)
      await handlers.onError?.(event.error)
      if ('result' in event) await event.result?.close?.()
    }
  })

  return {
    ready: ready.promise,
    async close() {
      while (pendingBuilds > 0) finishBuild()
      await watcher.close()
    },
  }
}

// Rolldown rebuilds retain sizeable allocations between watch builds; nudge V8
// to release them during long dev sessions (no-op unless the process runs with
// --expose-gc, which bin/neem.js enables). A full collection blocks this
// thread, so it cancels whenever a build starts and only arms once every
// active watch build has settled.
const GC_IDLE_MS = 1_000
let gcTimer: NodeJS.Timeout | undefined
let activeWatchBuilds = 0

function onWatchBuildStarted(): void {
  activeWatchBuilds++
  clearTimeout(gcTimer)
  gcTimer = undefined
}

function onWatchBuildFinished(): void {
  activeWatchBuilds = Math.max(0, activeWatchBuilds - 1)
  if (!globalThis.gc || activeWatchBuilds > 0) return
  clearTimeout(gcTimer)
  gcTimer = setTimeout(() => {
    gcTimer = undefined
    if (activeWatchBuilds === 0) globalThis.gc?.()
  }, GC_IDLE_MS)
  gcTimer.unref()
}

// Rolldown's own default. Every edit waits this long before it rebuilds, so it
// is most of a worker patch's latency; it still coalesces an editor's save.
const DEFAULT_DEBOUNCE_DELAY_MS = 10

// Exclude pnpm's virtual store from file watching. Under pnpm on Linux,
// Rolldown places direct file-level inotify watches on hard-linked store files
// inside `node_modules/.pnpm`, so any concurrent `pnpm install` or cleanup
// linking/unlinking the same store inodes emits IN_ATTRIB and triggers spurious
// rebuilds. Scoping to `node_modules/.pnpm` keeps workspace packages under
// `resolve.symlinks: false` and editable bare package entries watchable, while
// matching absolute POSIX and Windows paths.
const DEFAULT_WATCH_EXCLUDE = /(?:^|[/\\])node_modules[/\\]\.pnpm(?:[/\\]|$)/

function createWatchOptions(
  config: NeemBuildWatchConfig | undefined,
): NonNullable<rolldown.BuildOptions['watch']> {
  return {
    ...(config?.buildDelay !== undefined
      ? { buildDelay: config.buildDelay }
      : {}),
    clearScreen: false,
    exclude: DEFAULT_WATCH_EXCLUDE,
    watcher: {
      debounceDelay: config?.debounceDelay ?? DEFAULT_DEBOUNCE_DELAY_MS,
      useDebounce: true,
      ...resolvePollingOptions(config),
    },
  }
}

// Only set when the user opted in, so the bundle watcher and the dev engine
// keep their own native-watching defaults otherwise.
function resolvePollingOptions(config: NeemBuildWatchConfig | undefined): {
  usePolling?: boolean
  pollInterval?: number
} {
  if (!config?.usePolling) return {}
  return {
    usePolling: true,
    ...(config.pollInterval !== undefined
      ? { pollInterval: config.pollInterval }
      : {}),
  }
}

async function watchWorkerTarget(
  target: BuildTarget,
  handlers: WatchHandlers & {
    onUpdates: (update: WorkerUpdate) => MaybePromise<void>
    onUpdateError: (error: Error) => MaybePromise<void>
  },
  watchConfig?: NeemBuildWatchConfig,
): Promise<TargetWatcher & { patches: PatchController }> {
  const metadata: ArtifactBuildMetadata = { watch: true }
  const ready = createFuture<CompiledTarget>()
  void ready.promise.catch(() => {})
  let initial = true
  // Each link reports its own failure and resolves, so one failure never
  // rejects every later link of a long dev session.
  let outputApplied = Promise.resolve()
  let assetsWritten = Promise.resolve()
  let updatesApplied = Promise.resolve()
  // A failed asset write fails the next update, which needs those assets.
  let assetFailure: Error | undefined
  // Every patch file on disk, with the latest runtime run that pulled it.
  const patchFiles = new Map<string, { run: number; written: Promise<void> }>()
  let latestRun = 0
  let patchesRetired = Promise.resolve()

  await mkdir(target.outDir, { recursive: true })
  const { output, ...input } = createRolldownOptions(target, metadata)
  input.experimental = {
    ...input.experimental,
    devMode: { implement: NEEM_DEV_RUNTIME, lazy: false },
  }
  input.plugins = [
    ...normalizePlugins(input.plugins),
    {
      name: 'neem:runtime-restart-boundary',
      transform: {
        filter: { id: toFilePath(target.artifact.entry) },
        handler(code) {
          // The worker definition owns replacement; edits to its dependencies
          // bubble to this boundary before Neem starts a new runtime instance.
          return {
            code: `${code}\nif (import.meta.hot) import.meta.hot.accept(m => globalThis.__neem_accept_worker__?.(m.default))\n`,
            // Appending leaves existing locations intact. An omitted map
            // discards this module's mappings, misattributing worker errors.
            map: null,
          }
        },
      },
    },
  ]

  const engine = await dev(input, output, {
    rebuildStrategy: 'never',
    watch: {
      skipWrite: false,
      exclude: DEFAULT_WATCH_EXCLUDE,
      watcher: {
        useDebounce: true,
        debounceDelay: watchConfig?.debounceDelay ?? DEFAULT_DEBOUNCE_DELAY_MS,
        ...resolvePollingOptions(watchConfig),
      },
    },
    onOutput(result, info) {
      // DevEngine does not await callbacks. Keep the application promise so a
      // fresh-output request also waits for the compiled snapshot to catch up.
      outputApplied = settle(
        applyOutput(result, info?.hmrGeneration),
        handlers.onError,
      )
    },
    onAdditionalAssets(result) {
      assetsWritten = assetsWritten.then(() =>
        settle(writeOutput(target.outDir, result), (error) => {
          assetFailure = error
          return handlers.onError?.(error)
        }),
      )
    },
    // Returns nothing: a returned promise would hold DevEngine's next
    // rebuild, and applying an update pulls through `renderPatch`, which
    // waits for that build.
    onHmrUpdates(result) {
      updatesApplied = updatesApplied.then(() =>
        settle(applyUpdate(result), handlers.onUpdateError),
      )
    },
  })

  onWatchBuildStarted()
  try {
    await engine.run()
    await ready.promise
  } catch (error) {
    await engine.close()
    throw error
  } finally {
    onWatchBuildFinished()
  }

  return {
    target,
    ready: ready.promise,
    patches: {
      renderPatch,
      async ensureOutput() {
        onWatchBuildStarted()
        try {
          await engine.ensureLatestBuildOutput()
          // While the latest source fails to build, DevEngine resolves without
          // writing output, so the files on disk may predate accepted patches.
          const state = await engine.getBundleState()
          if (state.lastBuildErrored || state.hasStaleOutput) {
            throw new Error(
              `Worker [${target.key}] source has build errors; its output was not refreshed`,
            )
          }
          await outputApplied
        } finally {
          onWatchBuildFinished()
        }
      },
    },
    async close() {
      await engine.close()
      await Promise.allSettled([
        outputApplied,
        assetsWritten,
        updatesApplied,
        patchesRetired,
      ])
    },
  }

  async function applyUpdate(
    result: Error | { update: BindingHmrUpdate },
  ): Promise<void> {
    if (result instanceof Error) throw result
    // DevEngine reports the assets an update emitted right after it, from a
    // later callback; yield so they join the chain awaited below. Threads
    // pull and run the update's code only once they are written.
    await new Promise<void>((resolve) => setImmediate(resolve))
    await assetsWritten
    const failure = assetFailure
    assetFailure = undefined
    if (failure) {
      throw new Error(
        `Worker [${target.key}] update assets were not written: ${failure.message}`,
        { cause: failure },
      )
    }
    await handlers.onUpdates(toWorkerUpdate(result.update))
  }

  // Threads of one runtime usually send the same query, so a patch is named
  // by its content and written once; a second writer would truncate the file
  // under a thread importing it.
  async function renderPatch({
    run,
    query,
  }: PatchPull): Promise<RenderedPatch> {
    const response = await engine.renderPatch(query)
    if (response.type === 'Reload') return response
    const { code, sourcemap } = response
    const name = `__neem_patch_${createHash('sha256')
      .update(code)
      .update(sourcemap ?? '')
      .digest('hex')
      .slice(0, 16)}.js`
    let file = patchFiles.get(name)
    if (file) {
      file.run = Math.max(file.run, run)
    } else {
      // The map is prepared for a patch file in outDir. Without a map,
      // `code` is either unmapped or ends with an inline one.
      const written = (async () => {
        // A retired patch rendered again must not lose its new file.
        await patchesRetired
        if (sourcemap) {
          await writeOutputFile(target.outDir, `${name}.map`, sourcemap)
        }
        await writeOutputFile(
          target.outDir,
          name,
          sourcemap && output?.sourcemap !== 'hidden'
            ? `${code}\n//# sourceMappingURL=${name}.map\n`
            : code,
        )
      })()
      const added = { run, written }
      file = added
      patchFiles.set(name, added)
      written.catch(() => {
        if (patchFiles.get(name) === added) patchFiles.delete(name)
      })
    }
    if (run > latestRun) {
      latestRun = run
      retirePatches()
    }
    await file.written
    return { type: 'Patch', file: resolve(target.outDir, name) }
  }

  // A pull from a later run proves that every thread of the earlier ones has
  // exited: nothing imports their patches or maps an error through them now.
  // Files of the current run stay, since its threads may do both at any time;
  // `maxPatches` bounds them.
  function retirePatches(): void {
    const retired = [...patchFiles].filter(([, { run }]) => run < latestRun)
    for (const [name] of retired) patchFiles.delete(name)
    const previous = patchesRetired
    patchesRetired = (async () => {
      await previous
      // A file that cannot be removed is left to the next watcher start, which
      // cleans the output directory.
      await Promise.allSettled(
        retired.map(async ([name, { written }]) => {
          await written.catch(() => {})
          const file = resolve(target.outDir, name)
          await Promise.all([
            rm(file, { force: true }),
            rm(`${file}.map`, { force: true }),
          ])
        }),
      )
    })()
  }

  async function applyOutput(
    result: Error | RolldownOutput,
    hmrGeneration: number | undefined,
  ): Promise<void> {
    if (result instanceof Error) {
      if (initial) ready.reject(result)
      throw result
    }
    const artifact = {
      ...createResolvedArtifact(target, result, metadata),
      hmrGeneration,
    }
    const compiled = { target, artifact }
    if (initial) {
      initial = false
      ready.resolve(compiled)
      return
    }
    await handlers.onRebuild?.({ target, compiled, initial: false })
  }
}

// The only place a DevEngine update crosses into Neem's own types.
function toWorkerUpdate(update: BindingHmrUpdate): WorkerUpdate {
  switch (update.type) {
    case 'Changed':
      return {
        type: 'Changed',
        changedIds: update.changedIds,
        staleIds: update.staleIds,
        gen: update.gen,
      }
    case 'FullReload':
      return { type: 'FullReload', reason: update.reason }
    case 'Noop':
      return { type: 'Noop' }
  }
}

// Reports a failed link of a callback chain and resolves, so the next runs.
async function settle(
  work: Promise<void>,
  report: ((error: Error) => MaybePromise<void>) | undefined,
): Promise<void> {
  try {
    await work
  } catch (error) {
    try {
      await report?.(normalizeError(error))
    } catch {
      // Nothing is left to report a failing reporter to.
    }
  }
}

async function writeOutput(
  outDir: string,
  output: RolldownOutput,
): Promise<void> {
  await Promise.all(
    output.output.map((item) => {
      const content = item.type === 'asset' ? item.source : item.code
      return writeOutputFile(outDir, item.fileName, content)
    }),
  )
}

async function writeOutputFile(
  outDir: string,
  filename: string,
  content: string | Uint8Array,
): Promise<void> {
  const file = resolve(outDir, filename)
  const pathFromOutput = relative(outDir, file)
  if (
    pathFromOutput === '..' ||
    pathFromOutput.startsWith(`..${sep}`) ||
    isAbsolute(pathFromOutput)
  ) {
    throw new Error(`Rolldown output escaped target directory: ${filename}`)
  }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
}

export function createCompiledGraph(
  graph: BuildGraph,
  targets: readonly CompiledTarget[],
): CompiledGraph {
  const byKey = new Map(targets.map((target) => [target.target.key, target]))
  const runtimes = graph.runtimes.map((runtime) => {
    const worker = runtime.worker ? byKey.get(runtime.worker.key) : undefined
    const host = runtime.host ? byKey.get(runtime.host.key) : undefined
    const planner = byKey.get(runtime.planner.key)
    if (runtime.worker && !worker) {
      throw new Error(`Compiled runtime [${runtime.name}] worker is missing`)
    }
    if (runtime.host && !host) {
      throw new Error(`Compiled runtime [${runtime.name}] host is missing`)
    }
    if (!planner) {
      throw new Error(`Compiled runtime [${runtime.name}] planner is missing`)
    }

    return { name: runtime.name, node: runtime, worker, host, planner }
  })
  const plugins = graph.plugins.map((plugin) => ({
    node: plugin,
    entry: plugin.entry ? byKey.get(plugin.entry.key) : undefined,
  }))

  return { graph, runtimes, plugins, targets }
}

function createRolldownOptions(
  target: BuildTarget,
  metadata: ArtifactBuildMetadata,
): rolldown.BuildOptions {
  const userOptions = mergeRolldownOptions(target.artifact.rolldown) ?? {}
  const userOutput =
    typeof userOptions.output === 'object' && userOptions.output
      ? userOptions.output
      : {}
  const input = createArtifactInput(target)
  const output: OutputOptions = Object.assign(
    {
      sourcemap: true,
      minify: metadata.watch ? false : DEFAULT_PROD_MINIFY,
      dir: target.outDir,
      format: 'esm' as const,
      entryFileNames: resolveTargetFileNames(target, metadata),
      chunkFileNames: resolveTargetFileNames(target, metadata),
      assetFileNames: metadata.watch
        ? createStableWatchAssetFileName
        : '[name]-[hash][extname]',
    },
    userOutput,
    { codeSplitting: resolveCodeSplitting(target.artifact.chunks) },
  )

  return {
    input: input.input,
    platform: 'node',
    ...userOptions,
    experimental: {
      // Chunk optimization may regroup chunks between rebuilds; artifact file
      // names must stay stable for running dev workers.
      chunkOptimization: false,
      incrementalBuild: metadata.watch,
      ...userOptions.experimental,
    },
    external: createExternalOption(
      target.bundleDependencies ? undefined : userOptions.external,
      metadata.watch && target.artifact.dev?.externalize === 'installed',
    ),
    plugins: [
      createNativeAddonPlugin(),
      ...normalizePlugins(userOptions.plugins),
      ...dependencyMapPlugins(target, output),
      createArtifactMetadataPlugin(input, metadata),
    ],
    output,
  }
}

function createGroupedRolldownOptions(
  targets: readonly BuildTarget[],
  metadata: ArtifactBuildMetadata,
): rolldown.BuildOptions {
  const firstTarget = targets[0]
  if (!firstTarget) throw new Error('Cannot compile an empty build group')
  const userOptions = mergeRolldownOptions(firstTarget.artifact.rolldown) ?? {}
  const userOutput =
    typeof userOptions.output === 'object' && userOptions.output
      ? userOptions.output
      : {}
  const inputs = createArtifactInputs(targets)
  const output: OutputOptions = Object.assign(
    {
      sourcemap: true,
      // When source maps are enabled at startup, every isolate caches these
      // infrastructure maps. Keep their locations without embedding dependency
      // source text; application artifacts still include sources, and an
      // explicit root option wins.
      sourcemapExcludeSources: true,
      minify: DEFAULT_PROD_MINIFY,
      dir: firstTarget.outDir,
      format: 'esm' as const,
    },
    userOutput,
    {
      entryFileNames: '[name].js',
      chunkFileNames: metadata.watch ? '[name].js' : '[name]-[hash].js',
      assetFileNames: metadata.watch
        ? createStableWatchAssetFileName
        : '[name]-[hash][extname]',
    },
  )

  return {
    input: Object.fromEntries(
      inputs.map((input) => [input.input, input.entry]),
    ),
    platform: 'node',
    ...userOptions,
    experimental: { chunkOptimization: false, ...userOptions.experimental },
    external: createExternalOption(
      firstTarget.bundleDependencies ? undefined : userOptions.external,
    ),
    plugins: [
      createNativeAddonPlugin(),
      ...normalizePlugins(userOptions.plugins),
      ...dependencyMapPlugins(firstTarget, output, {
        ownPackage: NEEM_PACKAGE_DIR,
      }),
      createArtifactMetadataPlugin(inputs, metadata),
    ],
    output,
  }
}

function dependencyMapPlugins(
  target: BuildTarget,
  output: OutputOptions,
  options?: Parameters<typeof createUnmappedDependenciesPlugin>[0],
): rolldown.RolldownPlugin[] {
  if (target.artifact.sourcemapDependencies === 'include') return []
  // Nothing to rewrite without a map, and an inline one is part of the code.
  if (output.sourcemap === false || output.sourcemap === 'inline') return []
  return [createUnmappedDependenciesPlugin(options)]
}

// The dev host imports plugin entries and the logger into its own process on
// every restart, and ESM offers no way to evict a module once loaded. Emitting
// these targets under content-hashed names gives a changed build a new path,
// so a plain import loads it on any runtime. Every other watched target keeps
// stable names: workers for the DevEngine, the rest for fresh threads.
const HOST_RELOADED_TARGETS: ReadonlySet<BuildTarget['kind']> = new Set([
  'plugin-entry',
  'logger',
])

function resolveTargetFileNames(
  target: BuildTarget,
  metadata: ArtifactBuildMetadata,
): string {
  if (metadata.watch && !HOST_RELOADED_TARGETS.has(target.kind)) {
    return '[name].js'
  }
  return '[name]-[hash].js'
}

const DEFAULT_DEPS_CHUNK_TEST = /node_modules/

const DEFAULT_DEPS_CHUNK_GROUP = {
  name: 'deps',
  test: DEFAULT_DEPS_CHUNK_TEST,
  // One chunk per set of entries that reach a dependency, so one behind a
  // dynamic import loads with that import. In a single chunk, every thread
  // that loads the entry loads every dependency of the artifact.
  entriesAware: true,
} satisfies NeemChunkGroup

function resolveCodeSplitting(
  chunks: NeemChunkingOptions | undefined,
): OutputOptions['codeSplitting'] {
  if (chunks === false) return undefined

  const groups = chunks?.groups ?? []
  if (groups.some((group) => group.name === DEFAULT_DEPS_CHUNK_GROUP.name)) {
    return { groups: [...groups] }
  }

  return {
    groups: [...groups, DEFAULT_DEPS_CHUNK_GROUP],
  }
}

/** JavaScript that Node or Bun can load from where it is installed. */
const INSTALLED_JS = /[\\/]node_modules[\\/].*\.[cm]?js$/

function createExternalOption(
  userExternal: rolldown.BuildOptions['external'],
  externalizeInstalled = false,
): rolldown.BuildOptions['external'] {
  return (id, importer, isResolved) => {
    if (isBuiltin(id)) return true
    // Match resolved paths only: they tell installed packages from linked
    // workspaces, and the generated worker may not resolve a package by name.
    if (externalizeInstalled && isResolved && INSTALLED_JS.test(id)) return true
    if (!userExternal) return false
    if (typeof userExternal === 'function') {
      return userExternal(id, importer, isResolved)
    }
    if (Array.isArray(userExternal)) {
      return userExternal.some((external) =>
        typeof external === 'string' ? external === id : external.test(id),
      )
    }
    return typeof userExternal === 'string'
      ? userExternal === id
      : userExternal.test(id)
  }
}

function createArtifactInput(target: BuildTarget): ArtifactInput {
  const entry = toFilePath(target.artifact.entry)
  return { entry, input: entry }
}

function createArtifactInputs(
  targets: readonly BuildTarget[],
): ArtifactInput[] {
  return targets.map((target) => {
    const entry = toFilePath(target.artifact.entry)
    const input = getArtifactInputName(target)
    return { entry, input, targetKey: target.key }
  })
}

function getArtifactInputName(target: BuildTarget): string {
  switch (target.kind) {
    case 'start-entry':
      return 'start'
    case 'worker-entry':
      return 'worker-entry'
    case 'host-runner-entry':
      return 'runner-entry'
    default:
      return target.artifact.id
  }
}

function createResolvedArtifact(
  target: BuildTarget,
  bundle: RolldownOutput | undefined,
  metadata: ArtifactBuildMetadata,
): NeemResolvedArtifact {
  const entryChunk = bundle?.output.find(
    (chunk) =>
      chunk.type === 'chunk' &&
      chunk.isEntry &&
      chunk.fileName &&
      chunk.facadeModuleId === toFilePath(target.artifact.entry),
  )
  const entryFileName = metadata.entryFileName ?? entryChunk?.fileName
  const groupedEntryFileName = metadata.entryFileNames?.get(target.key)
  const file = resolve(
    target.outDir,
    groupedEntryFileName ?? entryFileName ?? 'index.js',
  )

  return {
    id: target.artifact.id,
    kind: target.artifact.kind,
    owner: target.owner,
    file,
    outDir: target.outDir,
  }
}

function createResolvedTargets(
  targets: readonly BuildTarget[],
  bundle: RolldownOutput | undefined,
  metadata: ArtifactBuildMetadata,
): readonly CompiledTarget[] {
  return targets.map((target) => {
    const artifact = createResolvedArtifact(target, bundle, metadata)
    return { target, artifact }
  })
}

async function mkdirTargetDirs(targets: readonly BuildTarget[]): Promise<void> {
  const dirs = new Set<string>()
  for (const { outDir } of targets) dirs.add(outDir)

  await Promise.all(Array.from(dirs, (dir) => mkdir(dir, { recursive: true })))
}

function createArtifactMetadataPlugin(
  input: ArtifactInput | readonly ArtifactInput[],
  metadata: ArtifactBuildMetadata,
): rolldown.RolldownPlugin {
  const inputs = Array.isArray(input) ? input : [input]
  const collect = (bundle: rolldown.OutputBundle) => {
    for (const input of inputs) {
      const entryChunk = Object.values(bundle).find(
        (chunk) =>
          chunk.type === 'chunk' &&
          chunk.isEntry &&
          chunk.fileName &&
          chunk.facadeModuleId === input.entry,
      )
      if (metadata.entryFileNames) {
        metadata.entryFileNames.set(
          input.targetKey ?? input.input,
          entryChunk?.fileName,
        )
      } else {
        metadata.entryFileName = entryChunk?.fileName
      }
    }
  }

  return {
    name: 'neem-entry-metadata',
    generateBundle(_options, bundle) {
      collect(bundle)
    },
    writeBundle(_options, bundle) {
      collect(bundle)
    },
  } satisfies rolldown.RolldownPlugin
}

function createNativeAddonPlugin(): rolldown.RolldownPlugin {
  return {
    name: 'neem:native-addon',
    load: {
      // Without a filter, Rolldown calls into JS for every module it loads.
      filter: { id: /\.node$/ },
      async handler(this: rolldown.PluginContext, id: string) {
        const accessible = await this.fs.stat(id).then(
          () => true,
          () => false,
        )
        if (!accessible) return null

        const refId = this.emitFile({
          type: 'asset',
          name: basename(id),
          source: await this.fs.readFile(id),
        })
        const runtimePath = `./${this.getFileName(refId)}`

        return [
          'import { createRequire } from "node:module"',
          'const require = createRequire(import.meta.url)',
          `export default require(${JSON.stringify(runtimePath)})`,
        ].join('\n')
      },
    },
  }
}

function createBuildContext(
  graph: BuildGraph,
  command: NeemBuildCommand,
): NeemBuildContext {
  return {
    command,
    mode: command === 'dev' ? 'development' : 'production',
    sourcemap:
      graph.config.build?.sourcemap ?? (command === 'build' ? undefined : true),
  }
}

// Hands every user plugin the command's context before any build starts, so a
// pipeline can depend on it from its first hook. Plugin options may nest
// arrays and promises; Rolldown awaits the same promises again later.
async function configurePlugins(
  graph: BuildGraph,
  context: NeemBuildContext,
): Promise<void> {
  const configured = new Set<NeemRolldownPlugin>()
  const visit = async (option: rolldown.RolldownPluginOption) => {
    const value = await option
    if (!value) return
    if (Array.isArray(value)) {
      for (const item of value) await visit(item)
      return
    }
    const plugin = value as NeemRolldownPlugin
    if (configured.has(plugin)) return
    configured.add(plugin)
    plugin.configureNeemBuild?.(context)
  }
  for (const target of graph.targets) {
    await visit(target.artifact.rolldown?.plugins)
  }
}

function normalizePlugins(
  value: rolldown.RolldownPluginOption,
): rolldown.RolldownPluginOption[] {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}

function createStableWatchAssetFileName(asset: PreRenderedAsset): string {
  const source = asset.originalFileNames[0] ?? asset.names[0] ?? 'asset'
  const dirHash = createHash('sha1')
    .update(dirname(source))
    .digest('hex')
    .slice(0, 8)
  return `assets/${dirHash}/[name][extname]`
}
