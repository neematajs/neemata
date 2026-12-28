import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'

import type {
  NeemArtifactKind,
  NeemBuildConfig,
  NeemEnv,
  NeemLifecycleConfig,
  NeemLoggerOptions,
  NeemServerConfig,
  NeemResolvedArtifact,
  NeemRuntimeDeclaration,
  NeemRuntimeProxyConfig,
  NeemWorkerResourceLimits,
} from '../../shared/types.ts'
import type { CompiledGraph } from '../build/compiler.ts'
import type { BuildTargetKind } from '../build/graph.ts'
import {
  assertRuntimeNamesExist,
  normalizeRuntimeNames,
} from '../runtime-selection.ts'
import { NEEM_MANIFEST_SCHEMA_VERSION } from '../schemas/version.ts'
import { toSafeDirName } from '../utils.ts'

export const MANIFEST_FILE = 'neem.manifest.json'
export const MANIFEST_SCHEMA_VERSION = NEEM_MANIFEST_SCHEMA_VERSION

// The schema pulls in Effect's Schema module, which a watcher thread or a
// `neem build` would otherwise load before it starts bundling. Loaded on
// demand, and preloaded while Rolldown builds.
let manifestSchema: Promise<typeof import('../schemas/manifest.ts')> | undefined

export function loadManifestSchema() {
  return (manifestSchema ??= import('../schemas/manifest.ts'))
}

/** Starts loading the manifest schema, for a build to overlap with it. */
export function preloadManifestSchema(): void {
  loadManifestSchema().catch(() => undefined)
}

async function parseManifest(manifest: unknown): Promise<Manifest> {
  const schema = await loadManifestSchema()
  return schema.parseManifest(manifest)
}

export type ManifestArtifact = {
  id: string
  kind: NeemArtifactKind
  owner: NeemResolvedArtifact['owner']
  file: string
  outDir: string
  hmrGeneration?: number
}

export type ManifestLogger =
  | { type: 'options'; options: NeemLoggerOptions }
  | { type: 'module'; file: string }

export type ManifestRuntimeConfig = {
  proxy?: NeemRuntimeProxyConfig
  resourceLimits?: NeemWorkerResourceLimits
}

export type ManifestConfig = {
  build?: Pick<NeemBuildConfig, 'updates'>
  logger?: ManifestLogger
  env?: NeemEnv
  server?: NeemServerConfig
  lifecycle?: NeemLifecycleConfig
  runtimes: Record<string, ManifestRuntimeConfig>
}

export type ManifestPlugin = {
  name: string
  entry?: { file: string }
  options?: unknown
}

export type Manifest = {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION
  // `entry` is the root start.js; `start` is the standalone module it and the
  // per-runtime start files import; `worker` and `runner` are the thread
  // entries every runtime's workers and host runner load.
  runtime: {
    entry: string
    start: ManifestArtifact
    worker: ManifestArtifact
    runner: ManifestArtifact
  }
  plugins?: readonly ManifestPlugin[]
  config: ManifestConfig
  runtimes: Record<
    string,
    {
      name: string
      env?: NeemEnv
      worker?: ManifestArtifact
      // Absent when the runtime declares no host of its own.
      host?: ManifestArtifact
      planner: ManifestArtifact
    }
  >
}

export function createManifest(compiled: CompiledGraph): Manifest {
  const { outDir } = compiled.graph
  const start = toManifestArtifact(
    outDir,
    getRequiredArtifact(compiled, 'start-entry'),
  )
  const worker = toManifestArtifact(
    outDir,
    getRequiredArtifact(compiled, 'worker-entry'),
  )
  const runner = toManifestArtifact(
    outDir,
    getRequiredArtifact(compiled, 'host-runner-entry'),
  )
  const plugins = createPlugins(compiled, outDir)
  const config = createConfig(compiled)
  const manifest: Manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    runtime: {
      entry: 'start.js',
      start,
      worker,
      runner,
    },
    plugins,
    config,
    runtimes: {},
  }

  for (const runtime of compiled.runtimes) {
    const { name, node } = runtime
    const env = copyEnv(node.declaration.declaration.env)
    const worker = runtime.worker
      ? toManifestArtifact(outDir, runtime.worker.artifact)
      : undefined
    const host = runtime.host
      ? toManifestArtifact(outDir, runtime.host.artifact)
      : undefined
    const planner = toManifestArtifact(outDir, runtime.planner.artifact)
    manifest.runtimes[name] = { name, env, worker, host, planner }
  }

  // writeManifest validates it.
  return manifest
}

export async function readManifest(manifestFile: string): Promise<Manifest> {
  const content = await readFile(manifestFile, 'utf8')
  const manifest: unknown = JSON.parse(content)
  assertManifestSchemaVersion(manifestFile, manifest)
  return parseManifest(manifest)
}

// A schema mismatch means the output predates this Neem version; the strict
// schema errors would describe symptoms instead of the fix.
function assertManifestSchemaVersion(
  manifestFile: string,
  manifest: unknown,
): void {
  const version =
    typeof manifest === 'object' && manifest !== null
      ? (manifest as { schemaVersion?: unknown }).schemaVersion
      : undefined
  if (version === MANIFEST_SCHEMA_VERSION) return
  throw new Error(
    `Neem manifest [${manifestFile}] has schema version [${String(version)}], expected [${MANIFEST_SCHEMA_VERSION}]; rebuild it with \`neem build\``,
  )
}

export async function writeManifest(
  outDir: string,
  manifest: Manifest,
): Promise<string> {
  const parsed = await parseManifest(manifest)
  await mkdir(outDir, { recursive: true })
  const manifestFile = resolve(outDir, MANIFEST_FILE)
  await writeFile(`${manifestFile}.tmp`, `${JSON.stringify(parsed, null, 2)}\n`)
  await rename(`${manifestFile}.tmp`, manifestFile)
  await writeStartEntries(outDir, parsed)
  return manifestFile
}

export function selectManifestRuntimes(
  manifest: Manifest,
  runtimes: readonly string[] | undefined,
): Manifest {
  const names = normalizeRuntimeNames(runtimes)
  if (!names) return manifest

  assertRuntimeNamesExist(names, Object.keys(manifest.runtimes))
  const selected = new Set(names)

  return {
    ...manifest,
    config: {
      ...manifest.config,
      runtimes: Object.fromEntries(
        Object.entries(manifest.config.runtimes).filter(([name]) =>
          selected.has(name),
        ),
      ),
    },
    runtimes: Object.fromEntries(
      Object.entries(manifest.runtimes).filter(([name]) => selected.has(name)),
    ),
  }
}

export function toManifestPath(fromDir: string, target: string): string {
  return relative(fromDir, target).replace(/\\/g, '/')
}

export function toManifestArtifact(
  manifestDir: string,
  artifact: NeemResolvedArtifact,
): ManifestArtifact {
  const { id, kind, owner, hmrGeneration } = artifact
  const file = toManifestPath(manifestDir, artifact.file)
  const outDir = toManifestPath(manifestDir, artifact.outDir)
  return hmrGeneration === undefined
    ? { id, kind, owner, file, outDir }
    : { id, kind, owner, file, outDir, hmrGeneration }
}

export async function assertManifestFilesExist(
  outDir: string,
  manifest: Manifest,
): Promise<void> {
  const files: Array<{ label: string; file: string }> = [
    { label: 'runtime.entry', file: manifest.runtime.entry },
    { label: 'runtime.start.file', file: manifest.runtime.start.file },
    { label: 'runtime.worker.file', file: manifest.runtime.worker.file },
    { label: 'runtime.runner.file', file: manifest.runtime.runner.file },
  ]

  if (manifest.config.logger?.type === 'module') {
    files.push({
      label: 'config.logger.file',
      file: manifest.config.logger.file,
    })
  }

  for (const [index, plugin] of (manifest.plugins ?? []).entries()) {
    if (plugin.entry) {
      files.push({
        label: `plugins.${index}.entry.file`,
        file: plugin.entry.file,
      })
    }
  }

  for (const [runtimeName, runtime] of Object.entries(manifest.runtimes)) {
    if (runtime.worker) {
      files.push({
        label: `${runtimeName}.worker.file`,
        file: runtime.worker.file,
      })
    }
    if (runtime.host) {
      files.push({
        label: `${runtimeName}.host.file`,
        file: runtime.host.file,
      })
    }
    files.push({
      label: `${runtimeName}.planner.file`,
      file: runtime.planner.file,
    })
  }

  for (const { label, file } of files) {
    try {
      await access(resolve(outDir, file))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Missing Neem manifest file [${label}]: ${file}`)
      }
      throw error
    }
  }
}

export async function writeStartEntries(
  outDir: string,
  manifest: Pick<Manifest, 'runtime' | 'runtimes'>,
): Promise<void> {
  const runtimeStartFile = resolve(outDir, manifest.runtime.start.file)
  // Each launcher locates the output root from its own URL, so a copied or
  // moved build keeps working wherever the runtime start module lands.
  const launcher = (dir: string, runtimes?: readonly string[]) => {
    const outDirUrl = `new URL(${JSON.stringify(toDirSpecifier(dir, outDir))}, import.meta.url)`
    const options = runtimes
      ? `{ outDir: ${outDirUrl}, runtimes: ${JSON.stringify(runtimes)} }`
      : `{ outDir: ${outDirUrl} }`
    return [
      `import { startStandalone } from ${JSON.stringify(toImportSpecifier(dir, runtimeStartFile))}`,
      `await startStandalone(${options})`,
      '',
    ].join('\n')
  }
  const entry = resolve(outDir, manifest.runtime.entry)
  await writeFile(entry, launcher(dirname(entry)))

  await Promise.all(
    Object.keys(manifest.runtimes).map(async (name) => {
      const dir = resolve(outDir, 'runtimes', toSafeDirName(name))
      await mkdir(dir, { recursive: true })
      await writeFile(resolve(dir, 'start.js'), launcher(dir, [name]))
    }),
  )
}

function toImportSpecifier(fromDir: string, target: string): string {
  const specifier = toManifestPath(fromDir, target)
  return specifier.startsWith('.') ? specifier : `./${specifier}`
}

function toDirSpecifier(fromDir: string, dir: string): string {
  const specifier = toManifestPath(fromDir, dir)
  if (!specifier) return './'
  return `${toImportSpecifier(fromDir, dir)}/`
}

function getRequiredArtifact(
  compiled: CompiledGraph,
  kind: BuildTargetKind,
): NeemResolvedArtifact {
  const target = compiled.targets.find((target) => target.target.kind === kind)
  if (!target) throw new Error(`Compiled Neem ${kind} artifact is missing`)
  return target.artifact
}

function createConfig(compiled: CompiledGraph): ManifestConfig {
  const { server, lifecycle } = compiled.graph.config
  const updates = compiled.graph.config.build?.updates
  const build = updates ? { updates: { ...updates } } : undefined
  const logger = createLogger(compiled)
  const env = copyEnv(compiled.graph.config.env)
  const runtimes = new Map<string, ManifestRuntimeConfig>()
  for (const { name, node } of compiled.runtimes) {
    runtimes.set(name, createRuntimeConfig(node.declaration.declaration))
  }

  return {
    logger,
    build,
    env,
    server,
    lifecycle: lifecycle ? { ...lifecycle } : undefined,
    runtimes: Object.fromEntries(runtimes),
  }
}

function createRuntimeConfig({
  proxy,
  worker,
}: NeemRuntimeDeclaration): ManifestRuntimeConfig {
  return {
    ...(proxy ? { proxy: copyRuntimeProxy(proxy) } : {}),
    ...(worker?.resourceLimits
      ? { resourceLimits: { ...worker.resourceLimits } }
      : {}),
  }
}

function copyEnv(env: NeemEnv | undefined): NeemEnv | undefined {
  if (!env || Object.keys(env).length === 0) return undefined
  return { ...env }
}

function copyRuntimeProxy(
  proxy: NeemRuntimeProxyConfig,
): NeemRuntimeProxyConfig {
  return {
    ...(proxy.routing ? { routing: { ...proxy.routing } } : {}),
    ...(proxy.sni !== undefined ? { sni: proxy.sni } : {}),
    ...(proxy.maxRequestBodySize !== undefined
      ? { maxRequestBodySize: proxy.maxRequestBodySize }
      : {}),
  }
}

function createLogger(compiled: CompiledGraph): ManifestLogger | undefined {
  const logger = compiled.graph.config.logger
  if (!logger) return undefined
  if (typeof logger === 'string' || logger instanceof URL) {
    const artifact = getRequiredArtifact(compiled, 'logger')
    const file = toManifestPath(compiled.graph.outDir, artifact.file)
    return { type: 'module', file }
  }
  return { type: 'options', options: logger }
}

function createPlugins(
  compiled: CompiledGraph,
  outDir: string,
): Manifest['plugins'] {
  if (compiled.plugins.length === 0) return undefined

  return compiled.plugins.map((plugin) => {
    const { name, options } = plugin.node
    const entry = plugin.entry
      ? { file: toManifestPath(outDir, plugin.entry.artifact.file) }
      : undefined
    return { name, entry, options }
  })
}
