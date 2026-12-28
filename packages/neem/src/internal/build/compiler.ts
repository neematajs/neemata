import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path'
import { fileURLToPath } from 'node:url'

import type { MaybePromise } from '@nmtjs/common'
import type { OutputOptions, PreRenderedAsset, RolldownOutput } from 'rolldown'
import type { BindingHmrUpdate } from 'rolldown/experimental'
import { createFuture } from '@nmtjs/common'
import * as rolldown from 'rolldown'
import { dev } from 'rolldown/experimental'

import type {
  NeemArtifactEntry,
  NeemBuildCommand,
  NeemBuildContext,
  NeemBuildWatchConfig,
  NeemChunkGroup,
  NeemChunkingOptions,
  NeemResolvedArtifact,
  NeemRolldownPlugin,
} from '../../shared/types.ts'
import type { RenderedPatch } from '../patch-channel.ts'
import type {
  BuildGraph,
  BuildGroup,
  BuildTarget,
  PluginBuildNode,
  RuntimeBuildNode,
} from './graph.ts'
import type { WorkerUpdate } from './updates.ts'
import { normalizeError } from '../utils.ts'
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

type BuildState = { watch: boolean; files: Map<string, string> }

export type CompiledTarget = {
  target: BuildTarget
  artifact: NeemResolvedArtifact
}

export type CompiledRuntime = {
  name: string
  node: RuntimeBuildNode
  worker?: CompiledTarget
  host: CompiledTarget
  planner: CompiledTarget
}

export type CompiledPlugin = { node: PluginBuildNode; entry?: CompiledTarget }

export type CompiledGraph = {
  graph: BuildGraph
  runtimes: readonly CompiledRuntime[]
  plugins: readonly CompiledPlugin[]
  targets: readonly CompiledTarget[]
}

/** A rebuild of one build group; its targets are built together. */
export type TargetChange = {
  target: BuildTarget
  compiled: readonly CompiledTarget[]
}

type PatchController = {
  renderPatch: (query: string) => Promise<RenderedPatch>
  ensureOutput: () => Promise<void>
}

type WatchHandlers = {
  onRebuild?: (change: TargetChange) => MaybePromise<void>
  onError?: (error: Error) => MaybePromise<void>
}

export type GraphWatcher = {
  renderPatch: (runtimeName: string, query: string) => Promise<RenderedPatch>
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
  const groups = await Promise.all(
    graph.buildGroups.map((group) => compileBuildGroup(group)),
  )
  return createCompiledGraph(graph, groups.flat())
}

async function compileBuildGroup({
  targets,
}: BuildGroup): Promise<readonly CompiledTarget[]> {
  const prebuilt = targets[0]!.bundleDependencies
    ? await tryMaterializePrebuiltInfra(targets)
    : undefined
  return prebuilt ?? compileTargets(targets)
}

export async function compileTargets(
  targets: readonly BuildTarget[],
): Promise<readonly CompiledTarget[]> {
  const state: BuildState = { watch: false, files: new Map() }
  await rolldown.build(createRolldownOptions(targets, state))
  return resolveTargets(targets, state)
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
        for (const target of change.compiled) {
          compiled.set(target.target.key, target)
        }
        await handlers.onChange?.(change)
      }
      const target = group.targets[0]!
      if (target.kind !== 'runtime-worker') {
        return watchBuildGroup(
          group,
          { onRebuild, onError: handlers.onError },
          watchConfig,
        )
      }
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
      return watcher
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
    async renderPatch(runtimeName, query) {
      const controller = controllers.get(runtimeName)
      if (!controller) {
        return {
          type: 'Reload',
          reason: `Runtime [${runtimeName}] has no development worker`,
        }
      }
      return controller.renderPatch(query)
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
  { targets }: BuildGroup,
  handlers: WatchHandlers = {},
  watchConfig?: NeemBuildWatchConfig,
): Promise<BuildGroupWatcher> {
  if (targets[0]!.bundleDependencies) {
    // Installed packages build once, without keeping a persistent watcher
    // open on immutable node_modules.
    const compiled =
      (await tryMaterializePrebuiltInfra(targets)) ??
      (isSourceInfraGroup(targets) ? undefined : await compileTargets(targets))
    if (compiled) {
      return { ready: Promise.resolve(compiled), close: async () => {} }
    }
  }
  return watchTargets(targets, handlers, watchConfig)
}

/**
 * Watches one build. The first build resolves `ready`; each later bundle is a
 * rebuild.
 */
export function watchTargets(
  targets: readonly BuildTarget[],
  handlers: WatchHandlers = {},
  watchConfig?: NeemBuildWatchConfig,
): BuildGroupWatcher {
  const state: BuildState = { watch: true, files: new Map() }
  const watcher = rolldown.watch({
    ...createRolldownOptions(targets, state),
    watch: createWatchOptions(watchConfig),
  })
  let initialWatchBuild = true
  let pendingBuilds = 0
  const ready = createFuture<readonly CompiledTarget[]>()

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
        if (initialWatchBuild) return
        await handlers.onRebuild?.({
          target: targets[0]!,
          compiled: resolveTargets(targets, state),
        })
      } finally {
        if ('result' in event) await event.result?.close?.()
        finishBuild()
      }
      return
    }

    if (code === 'END') {
      if (initialWatchBuild) {
        initialWatchBuild = false
        ready.resolve(resolveTargets(targets, state))
      }
      return
    }

    if (code === 'ERROR') {
      finishBuild()
      // An END follows, with no output to resolve.
      initialWatchBuild = false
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
): Promise<BuildGroupWatcher & { patches: PatchController }> {
  const state: BuildState = { watch: true, files: new Map() }
  const ready = createFuture<readonly CompiledTarget[]>()
  void ready.promise.catch(() => {})
  let initial = true
  // Each link reports its own failure and resolves, so one failure never
  // rejects every later link of a long dev session.
  let outputApplied = Promise.resolve()
  let assetsWritten = Promise.resolve()
  let updatesApplied = Promise.resolve()
  // A failed asset write fails the next update, which needs those assets.
  let assetFailure: Error | undefined
  const patchFiles = new Map<string, Promise<void>>()

  const { output, ...input } = createRolldownOptions([target], state)
  input.experimental = {
    ...input.experimental,
    devMode: { implement: NEEM_DEV_RUNTIME, lazy: false },
  }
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
        (error) => {
          // Ends the start when it is the first output that failed.
          ready.reject(error)
          return handlers.onError?.(error)
        },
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
      await Promise.allSettled([outputApplied, assetsWritten, updatesApplied])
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
  async function renderPatch(query: string): Promise<RenderedPatch> {
    const response = await engine.renderPatch(query)
    if (response.type === 'Reload') return response
    const { code, sourcemap } = response
    const name = `__neem_patch_${createHash('sha256')
      .update(code)
      .update(sourcemap ?? '')
      .digest('hex')
      .slice(0, 16)}.js`
    let written = patchFiles.get(name)
    if (!written) {
      // The map is prepared for a patch file in outDir. Without a map,
      // `code` is either unmapped or ends with an inline one.
      written = (async () => {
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
      patchFiles.set(name, written)
      written.catch(() => patchFiles.delete(name))
    }
    await written
    return { type: 'Patch', file: resolve(target.outDir, name) }
  }

  async function applyOutput(
    result: Error | RolldownOutput,
    hmrGeneration: number | undefined,
  ): Promise<void> {
    if (result instanceof Error) throw result
    const compiled = resolveTargets([target], state).map(
      ({ target, artifact }) => ({
        target,
        artifact: { ...artifact, hmrGeneration },
      }),
    )
    if (initial) {
      initial = false
      ready.resolve(compiled)
      return
    }
    await handlers.onRebuild?.({ target, compiled })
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
    const host = byKey.get(runtime.host.key)
    const planner = byKey.get(runtime.planner.key)
    if (runtime.worker && !worker) {
      throw new Error(`Compiled runtime [${runtime.name}] worker is missing`)
    }
    if (!host) {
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
  targets: readonly BuildTarget[],
  state: BuildState,
): rolldown.BuildOptions {
  const target = targets[0]!
  const infra = target.bundleDependencies === true
  const { output: userOutput, ...userOptions } = target.artifact.rolldown ?? {}
  const fileNames = resolveTargetFileNames(target, state)
  const output: OutputOptions = {
    sourcemap: true,
    // When source maps are enabled at startup, every isolate caches these
    // infrastructure maps. Keep their locations without embedding dependency
    // source text; application artifacts still include sources, and an
    // explicit root option wins.
    ...(infra ? { sourcemapExcludeSources: true } : {}),
    minify: state.watch && !infra ? false : DEFAULT_PROD_MINIFY,
    dir: target.outDir,
    format: 'esm',
    entryFileNames: infra ? '[name].js' : fileNames,
    chunkFileNames: fileNames,
    assetFileNames: state.watch
      ? createStableWatchAssetFileName
      : '[name]-[hash][extname]',
    ...(userOutput as OutputOptions | undefined),
    ...(infra
      ? {}
      : { codeSplitting: resolveCodeSplitting(target.artifact.chunks) }),
  }

  return {
    input: Object.fromEntries(
      targets.map((target) => [entryName(target), ENTRY_PREFIX + target.key]),
    ),
    platform: 'node',
    ...userOptions,
    experimental: {
      // Chunk optimization may regroup chunks between rebuilds; artifact file
      // names must stay stable for running dev workers.
      chunkOptimization: false,
      incrementalBuild: state.watch && !infra,
      ...userOptions.experimental,
    },
    external: createExternalOption(
      targets,
      infra ? undefined : userOptions.external,
    ),
    plugins: [
      createEntryPlugin(targets, state),
      createNativeAddonPlugin(),
      ...normalizePlugins(userOptions.plugins),
      ...dependencyMapPlugins(
        target,
        output,
        infra ? { ownPackage: NEEM_PACKAGE_DIR } : undefined,
      ),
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
  state: BuildState,
): string {
  if (state.watch && !HOST_RELOADED_TARGETS.has(target.kind)) {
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

function createExternalOption(
  targets: readonly BuildTarget[],
  userExternal: rolldown.BuildOptions['external'],
): rolldown.BuildOptions['external'] {
  return (id, importer, isResolved) => {
    if (isBuiltin(id)) return true
    if (!userExternal) return false
    // An entry is what gets built, also when it is in a package whose imports
    // stay external.
    if (importer && targets.some((target) => isEntry(target, id, importer))) {
      return false
    }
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

const ENTRY_PREFIX = 'neem:entry:'
const RESTART_BOUNDARY = '\0neem:worker'
const WORKER_DEFINITION = 'neem:worker-definition'
const ACCEPT_WORKER =
  'if (import.meta.hot) import.meta.hot.accept(m => globalThis.__neem_accept_worker__?.(m.default))'
// Tried after Rolldown's own extensions, which leave these out.
const ENTRY_EXTENSIONS = ['', '.mts', '.mjs', '.node']

function isEntry(
  { artifact }: BuildTarget,
  id: string,
  importer: string,
): boolean {
  // The boundary module imports nothing but the entry.
  if (importer === RESTART_BOUNDARY) return true
  if (importer !== artifact.importer) return false
  const specifier = toEntrySpecifier(artifact.entry)
  return ENTRY_EXTENSIONS.some((extension) => id === specifier + extension)
}

function toEntrySpecifier(entry: NeemArtifactEntry): string {
  if (typeof entry === 'string') return entry
  if (entry.protocol === 'file:') return fileURLToPath(entry)
  throw new Error(
    `Unsupported Neem artifact URL [${entry.href}]: only file: URLs are supported`,
  )
}

function entryName({ kind, artifact }: BuildTarget): string {
  if (kind === 'host-runner-entry') return 'runner-entry'
  if (kind === 'start-entry' || kind === 'worker-entry') return artifact.id
  return basename(toEntrySpecifier(artifact.entry)).replace(
    /\.[cm]?[jt]sx?$/,
    '',
  )
}

/**
 * Lets Rolldown resolve each target's entry as an import of the file that
 * declares it, and records the file it was written to.
 */
function createEntryPlugin(
  targets: readonly BuildTarget[],
  { files, watch }: BuildState,
): rolldown.RolldownPlugin {
  const byInput = new Map(targets.map((t) => [ENTRY_PREFIX + t.key, t]))
  const byModule = new Map<string, string>()
  let definition: rolldown.PartialResolvedId | undefined
  return {
    name: 'neem:entry',
    resolveId: {
      order: 'pre',
      filter: { id: /^neem:(?:entry:|worker-definition$)/ },
      async handler(id) {
        if (id === WORKER_DEFINITION) return definition
        const { key, kind, artifact } = byInput.get(id)!
        const { entry, importer } = artifact
        const file = toEntrySpecifier(entry)
        for (const extension of ENTRY_EXTENSIONS) {
          const found = await this.resolve(file + extension, importer)
          if (!found) continue
          const resolved = { ...found, external: false }
          if (watch && kind === 'runtime-worker') {
            definition = resolved
            byModule.set(RESTART_BOUNDARY, key)
            return { id: RESTART_BOUNDARY }
          }
          byModule.set(found.id, key)
          return resolved
        }
        throw new Error(`Failed to resolve entry [${file}] from [${importer}]`)
      },
    },
    // The worker definition owns replacement: edits to it and to its
    // dependencies bubble to this module before Neem starts a new instance.
    load: {
      filter: { id: /^\0neem:worker$/ },
      handler: () =>
        [
          `import definition from '${WORKER_DEFINITION}'`,
          'export default definition',
          ACCEPT_WORKER,
        ].join('\n'),
    },
    // An entry that accepts its own updates keeps them from the boundary, so it
    // hands its replacement over itself.
    transform: {
      order: 'post',
      filter: { code: 'import.meta.hot' },
      handler: (code, id) =>
        // Appending leaves locations intact; without a map they would be lost.
        id === definition?.id
          ? { code: `${code}\n${ACCEPT_WORKER}\n`, map: null }
          : null,
    },
    // Last, for the names other plugins leave.
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk' || !chunk.isEntry) continue
          const key = byModule.get(chunk.facadeModuleId ?? '')
          if (key) files.set(key, chunk.fileName)
        }
      },
    },
  }
}

function resolveTargets(
  targets: readonly BuildTarget[],
  { files }: BuildState,
): readonly CompiledTarget[] {
  return targets.map((target) => {
    const { artifact, key, outDir, owner } = target
    const file = files.get(key)
    if (!file) throw new Error(`Neem target [${key}] emitted no entry`)
    return {
      target,
      artifact: {
        id: artifact.id,
        kind: artifact.kind,
        owner,
        file: resolve(outDir, file),
        outDir,
      },
    }
  })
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
