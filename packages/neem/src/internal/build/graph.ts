import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import type { OutputOptions, RolldownOptions } from 'rolldown'

import type {
  NeemArtifactEntry,
  NeemArtifactKind,
  NeemArtifactOwner,
  NeemBuildConfig,
  NeemChunkingOptions,
  NeemResolvedConfig,
  NeemResolvedRuntimeDeclaration,
  NeemRuntimeBuildConfig,
} from '../../shared/types.ts'
import {
  mergeRolldownOptions,
  mergeUserRolldownOptions,
} from '../../shared/rolldown.ts'
import {
  assertRuntimeNamesExist,
  normalizeRuntimeNames,
} from '../runtime-selection.ts'
import { sanitizePathPart, toSafeDirName } from '../utils.ts'

export type BuildTargetKind =
  | 'runtime-worker'
  | 'runtime-host'
  | 'runtime-planner'
  | 'start-entry'
  | 'worker-entry'
  | 'host-runner-entry'
  | 'plugin-entry'
  | 'logger'

export type BuildTarget = {
  // Host infrastructure must carry its own runtime dependencies.
  bundleDependencies?: boolean
  key: string
  kind: BuildTargetKind
  artifact: {
    id: string
    kind: NeemArtifactKind
    /** As declared, until `resolveGraphEntries` replaces it with its file. */
    entry: NeemArtifactEntry
    /**
     * The file that declares the entry, which a specifier resolves from. Unset
     * for Neem's own entries.
     */
    importer?: string
    rolldown?: RolldownOptions
    chunks?: NeemChunkingOptions
    dev?: NeemRuntimeBuildConfig['dev']
    /** `build.sourcemapDependencies`; dependency code is unmapped when unset. */
    sourcemapDependencies?: NeemBuildConfig['sourcemapDependencies']
  }
  owner: NeemArtifactOwner
  outDir: string
}

export type RuntimeBuildNode = {
  name: string
  declaration: NeemResolvedRuntimeDeclaration
  worker?: BuildTarget
  /** Only a runtime that declares a host has one. */
  host?: BuildTarget
  planner: BuildTarget
}

export type PluginBuildNode = {
  key: string
  name: string
  entry?: BuildTarget
  rolldown?: RolldownOptions
  options?: unknown
}

/** Targets that one Rolldown build produces. */
export type BuildGroup = { targets: readonly BuildTarget[] }

export type BuildGraph = {
  configFile: string
  outDir: string
  config: NeemResolvedConfig
  startEntry: BuildTarget
  workerEntry: BuildTarget
  hostRunnerEntry: BuildTarget
  logger?: BuildTarget
  runtimes: readonly RuntimeBuildNode[]
  plugins: readonly PluginBuildNode[]
  targets: readonly BuildTarget[]
  buildGroups: readonly BuildGroup[]
}

export function createBuildGraph(options: {
  configFile: string
  outDir: string
  config: NeemResolvedConfig
  runtimes?: readonly string[]
}): BuildGraph {
  const { config, configFile, outDir } = options
  const names = normalizeRuntimeNames(options.runtimes)
  assertRuntimeNamesExist(names, Object.keys(config.runtimes))
  const selected = names ? new Set(names) : undefined
  const rootRolldown = createRootBuildRolldownOptions(config.build)
  const infraRolldown = createInfraBuildRolldownOptions(config.build)
  const plugins = createPluginNodes(configFile, outDir, config, rootRolldown)
  const pluginRolldown = mergePluginRolldownOptions(plugins)
  const infraTargets = createInfraTargets(outDir, infraRolldown)
  const [startEntry, workerEntry, hostRunnerEntry] = infraTargets
  const logger = createLoggerTarget(configFile, outDir, config, rootRolldown)
  const runtimes: RuntimeBuildNode[] = []
  for (const [name, runtime] of Object.entries(config.runtimes)) {
    if (selected && !selected.has(name)) continue
    runtimes.push(
      createRuntimeNode({
        outDir,
        name,
        runtime,
        pluginRolldown,
        rootRolldown,
      }),
    )
  }

  const targets: BuildTarget[] = [...infraTargets]
  if (logger) targets.push(logger)
  for (const { worker, host, planner } of runtimes) {
    if (worker) targets.push(worker)
    if (host) targets.push(host)
    targets.push(planner)
  }
  for (const { entry } of plugins) {
    if (entry) targets.push(entry)
  }
  // One setting for every artifact, and not a Rolldown option that could
  // travel with the others.
  for (const target of targets) {
    target.artifact.sourcemapDependencies = config.build?.sourcemapDependencies
  }

  const buildGroups: BuildGroup[] = [
    { targets: infraTargets },
    ...targets
      .slice(infraTargets.length)
      .map((target) => ({ targets: [target] })),
  ]

  return {
    configFile,
    outDir,
    config,
    startEntry,
    workerEntry,
    hostRunnerEntry,
    logger,
    runtimes,
    plugins,
    targets,
    buildGroups,
  }
}

function createPluginNodes(
  configFile: string,
  outDir: string,
  config: NeemResolvedConfig,
  rootRolldown?: RolldownOptions,
): readonly PluginBuildNode[] {
  return (config.plugins ?? []).map((plugin, index) => {
    const name = plugin.name.trim()
    if (!name)
      throw new Error(`Neem plugin at index [${index}] must have a name`)

    const key = `${String(index).padStart(3, '0')}-${sanitizePathPart(name)}`
    const { entry } = plugin

    return {
      key,
      name,
      entry: entry
        ? {
            key: `plugin:${key}`,
            kind: 'plugin-entry',
            artifact: {
              id: 'plugin',
              kind: 'module',
              entry,
              importer: configFile,
              rolldown: rootRolldown,
            },
            owner: { type: 'config' },
            outDir: resolve(outDir, 'config', 'plugins', key),
          }
        : undefined,
      rolldown: normalizeUserRolldownOptions(plugin.build?.rolldown),
      options: plugin.options,
    } satisfies PluginBuildNode
  })
}

// Neem's own entries, built together and with their dependencies.
function createInfraTargets(outDir: string, rolldown?: RolldownOptions) {
  const target = (
    kind: BuildTargetKind,
    owner: string,
    artifact: Pick<BuildTarget['artifact'], 'id' | 'kind' | 'entry'>,
  ): BuildTarget => ({
    bundleDependencies: true,
    key: `runtime:${kind}`,
    kind,
    artifact: { ...artifact, rolldown },
    owner: { type: 'runtime', name: owner },
    outDir: resolve(outDir, 'runtime'),
  })
  return [
    target('start-entry', 'start', {
      id: 'start',
      kind: 'module',
      entry: resolveInternalEntry('../standalone/entry'),
    }),
    target('worker-entry', 'worker', {
      id: 'worker-entry',
      kind: 'worker',
      entry: resolveInternalEntry('../worker/entry'),
    }),
    target('host-runner-entry', 'host-runner', {
      id: 'host-runner-entry',
      kind: 'worker',
      entry: resolveInternalEntry('../host/runner-entry'),
    }),
  ] as const
}

function createLoggerTarget(
  configFile: string,
  outDir: string,
  config: NeemResolvedConfig,
  rootRolldown?: RolldownOptions,
): BuildTarget | undefined {
  const logger = config.logger
  if (!logger || (typeof logger !== 'string' && !(logger instanceof URL))) {
    return undefined
  }

  return {
    key: 'config:logger',
    kind: 'logger',
    artifact: {
      id: 'logger',
      kind: 'module',
      entry: logger,
      importer: configFile,
      rolldown: rootRolldown,
    },
    owner: { type: 'config' },
    outDir: resolve(outDir, 'config', 'logger'),
  }
}

function resolveInternalEntry(name: string): URL {
  const source = new URL(`./${name}.ts`, import.meta.url)
  if (existsSync(source)) return source

  return new URL(`./${name}.js`, import.meta.url)
}

function mergePluginRolldownOptions(
  plugins: readonly PluginBuildNode[],
): RolldownOptions | undefined {
  return plugins.reduce<RolldownOptions | undefined>(
    (merged, plugin) => mergeRolldownOptions(plugin.rolldown, merged),
    undefined,
  )
}

function createRuntimeNode(options: {
  outDir: string
  name: string
  runtime: NeemResolvedRuntimeDeclaration
  pluginRolldown?: RolldownOptions
  rootRolldown?: RolldownOptions
}): RuntimeBuildNode {
  const runtimeDir = resolve(
    options.outDir,
    'runtime',
    toSafeDirName(options.name),
  )
  const declaration = options.runtime.declaration
  const workerRolldown = mergeOptionalRolldownOptions(
    normalizeUserRolldownOptions(declaration.worker?.build?.rolldown),
    options.pluginRolldown,
    options.rootRolldown,
  )
  // The planner runs in the host runner, so it shares the host's build.
  const hostRolldown = mergeOptionalRolldownOptions(
    normalizeUserRolldownOptions(declaration.host?.build?.rolldown),
    options.rootRolldown,
  )
  const importer = options.runtime.file
  const workerEntry = declaration.worker?.entry
  const hostEntry = declaration.host?.entry
  if (!workerEntry && !hostEntry) {
    throw new Error(
      `Runtime [${options.name}] must configure a worker or host entry`,
    )
  }

  return {
    name: options.name,
    declaration: options.runtime,
    worker: workerEntry
      ? {
          key: `runtime:${options.name}:worker`,
          kind: 'runtime-worker',
          artifact: {
            id: 'worker',
            kind: 'worker',
            entry: workerEntry,
            importer,
            rolldown: workerRolldown,
            chunks: declaration.worker?.build?.chunks,
            dev: declaration.worker?.build?.dev,
          },
          owner: { type: 'runtime', name: options.name },
          outDir: resolve(runtimeDir, 'worker'),
        }
      : undefined,
    host: hostEntry
      ? {
          key: `runtime:${options.name}:host`,
          kind: 'runtime-host',
          artifact: {
            id: 'host',
            kind: 'module',
            entry: hostEntry,
            importer,
            rolldown: hostRolldown,
            chunks: declaration.host?.build?.chunks,
          },
          owner: { type: 'runtime', name: options.name },
          outDir: resolve(runtimeDir, 'host'),
        }
      : undefined,
    planner: {
      key: `runtime:${options.name}:planner`,
      kind: 'runtime-planner',
      artifact: {
        id: 'planner',
        kind: 'module',
        entry: options.runtime.planner,
        importer,
        rolldown: hostRolldown,
        chunks: declaration.host?.build?.chunks,
      },
      owner: { type: 'runtime', name: options.name },
      outDir: resolve(runtimeDir, 'planner'),
    },
  }
}

function createRootBuildRolldownOptions(
  build: NeemBuildConfig | undefined,
): RolldownOptions | undefined {
  if (!build) return undefined

  const output: OutputOptions = {}
  if (build.sourcemap !== undefined) output.sourcemap = build.sourcemap
  if (build.minify !== undefined) output.minify = build.minify
  if (build.sourcemapSources !== undefined) {
    output.sourcemapExcludeSources = build.sourcemapSources === 'exclude'
  }

  const rolldown: RolldownOptions = {
    ...(Object.keys(output).length > 0 ? { output } : {}),
    ...(build.define ? { transform: { define: build.define } } : {}),
  }

  return Object.keys(rolldown).length > 0 ? rolldown : undefined
}

// Infrastructure entries are Neem's own runtime bootstrap; user `define` and
// `minify` target application code so pre-bundled infra can be reused across
// build configs without falling back to Rolldown.
function createInfraBuildRolldownOptions(
  build: NeemBuildConfig | undefined,
): RolldownOptions | undefined {
  if (!build) return undefined

  const output: OutputOptions = {}
  if (build.sourcemap !== undefined) output.sourcemap = build.sourcemap
  if (build.sourcemapSources !== undefined) {
    output.sourcemapExcludeSources = build.sourcemapSources === 'exclude'
  }

  return Object.keys(output).length > 0 ? { output } : undefined
}

function normalizeUserRolldownOptions(
  options: RolldownOptions | undefined,
): RolldownOptions | undefined {
  const merged = mergeUserRolldownOptions(options)
  return Object.keys(merged).length > 0 ? merged : undefined
}

function mergeOptionalRolldownOptions(
  ...options: [RolldownOptions | undefined, ...(RolldownOptions | undefined)[]]
): RolldownOptions | undefined {
  const merged = mergeRolldownOptions(...options)
  return Object.keys(merged).length > 0 ? merged : undefined
}
