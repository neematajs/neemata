import { readFileSync } from 'node:fs'
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { OutputOptions } from 'rolldown'
import * as rolldown from 'rolldown'

import type { CompiledTarget } from './compiler.ts'
import type { BuildTarget } from './graph.ts'
import { NEEM_MANIFEST_SCHEMA_VERSION } from '../schemas/version.ts'
import { toFilePath } from '../utils.ts'
import {
  createUnmappedDependenciesPlugin,
  NEEM_PACKAGE_DIR,
} from './dependencies.ts'

export const PREBUILT_INFRA_META_FILE = 'meta.json'
export const PREBUILT_INFRA_DIR = fileURLToPath(
  new URL('../../infra/', import.meta.url),
)

// Preserve function/class names and line breaks so server-side reflection
// (ORMs, DI, Effect tagged errors/services) works, unmapped stack frames stay
// readable, and Node's uncaught-exception printer never dumps a huge single
// minified line (which overflows non-blocking stderr pipes on macOS).
export const DEFAULT_PROD_MINIFY: OutputOptions['minify'] = {
  compress: { keepNames: { function: true, class: true } },
  mangle: { keepNames: true },
  codegen: { removeWhitespace: false },
}

// Direct runtime dependencies inlined into prebuilt infra. Pino is exact-pinned
// and @nmtjs/common is published lockstep; effect and @effect/platform-node are
// caret-range peers, so the prebuilt copy is reused only when the app resolves
// the versions it was built with, and otherwise rebuilt against the app's Effect
// rather than running a second Effect version. Only direct deps are
// version-checked against node_modules: transitive packages use caret ranges
// inside upstream manifests and legitimately resolve newer versions on fresh
// consumer installs, which would force permanent fallback. Use
// NEEM_REBUILD_INFRA=1 when overriding a transitive dependency or using patches.
export const INFRA_PINNED_DEPENDENCIES = [
  '@effect/platform-node',
  '@nmtjs/common',
  'effect',
  'pino',
  'pino-pretty',
  'pino-std-serializers',
] as const

export type PrebuiltInfraMeta = {
  schemaVersion: number
  entries: {
    start: string
    worker: string
    runner: string
  }
  files: readonly string[]
  dependencies: Record<string, string>
}

type PackageOwner = {
  name: string
  version: string
  rootDir: string
  pkgPath: string
}

const SOURCE_MAP_COMMENT_RE = /\r?\n\/\/# sourceMappingURL=[^\r\n]*\r?\n?$/
const requireFromNeem = createRequire(import.meta.url)

const packageOwnerCache = new Map<string, PackageOwner | null>()
let cachedDependencyVersions: Record<string, string> | undefined

export function transformInfraSourceMapPath(
  relativeSourcePath: string,
  sourcemapPath?: string,
): string {
  if (sourcemapPath) {
    const absoluteSource = resolve(dirname(sourcemapPath), relativeSourcePath)
    const owner = findOwningPackage(absoluteSource)
    if (owner) {
      const rel = relative(owner.rootDir, absoluteSource).replaceAll('\\', '/')
      if (owner.name === '@nmtjs/neem') {
        const clean = rel.replace(/^(?:dist|src)\//, '')
        return `@nmtjs/neem/${clean}`
      }
      return `node_modules/${owner.name}@${owner.version}/${rel}`
    }
  }
  const normalized = relativeSourcePath.replaceAll('\\', '/')
  const nodeModulesMatch =
    /(?:^|\/)node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(.+)$/.exec(
      normalized,
    )
  if (nodeModulesMatch?.[1]) {
    return `node_modules/${nodeModulesMatch[1]}`
  }
  const stripped = normalized.replace(/^(?:\.\.\/)+(?:(?:dist|src)\/)?/, '')
  return `@nmtjs/neem/${stripped}`
}

function findOwningPackage(filePath: string): PackageOwner | null {
  let dir = dirname(filePath)
  const visited: string[] = []
  for (;;) {
    const cached = packageOwnerCache.get(dir)
    if (cached !== undefined) {
      for (const entry of visited) packageOwnerCache.set(entry, cached)
      return cached
    }
    visited.push(dir)
    const candidate = resolve(dir, 'package.json')
    const parsed = tryReadPackageOwner(candidate)
    if (parsed) {
      for (const entry of visited) packageOwnerCache.set(entry, parsed)
      return parsed
    }
    const parent = dirname(dir)
    if (parent === dir) {
      for (const entry of visited) packageOwnerCache.set(entry, null)
      return null
    }
    dir = parent
  }
}

function tryReadPackageOwner(pkgPath: string): PackageOwner | null {
  try {
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      name?: unknown
      version?: unknown
    }
    if (typeof raw.name !== 'string' || typeof raw.version !== 'string') {
      return null
    }
    return {
      name: raw.name,
      version: raw.version,
      rootDir: dirname(pkgPath),
      pkgPath,
    }
  } catch {
    return null
  }
}

export function resolveInfraDependencyVersions(): Record<string, string> {
  if (cachedDependencyVersions) return cachedDependencyVersions
  const versions: Record<string, string> = {}
  for (const name of INFRA_PINNED_DEPENDENCIES) {
    versions[name] = readDirectPackageVersion(name)
  }
  cachedDependencyVersions = versions
  return versions
}

function readDirectPackageVersion(name: string): string {
  try {
    const pkgPath = requireFromNeem.resolve(`${name}/package.json`)
    const owner = tryReadPackageOwner(pkgPath)
    if (!owner) throw new Error(`Missing version field in [${pkgPath}]`)
    return owner.version
  } catch (error) {
    // Packages with restrictive `exports` maps (such as @nmtjs/common) do not
    // expose `./package.json`; walk up from their resolved entry instead.
    if (
      (error as { code?: unknown }).code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    ) {
      throw error
    }
  }
  const entryPath = fileURLToPath(import.meta.resolve(name))
  const owner = findOwningPackage(entryPath)
  if (!owner || owner.name !== name) {
    throw new Error(`Unable to locate package.json for [${name}]`)
  }
  return owner.version
}

export async function buildPrebuiltInfra(
  outDir: string = PREBUILT_INFRA_DIR,
): Promise<PrebuiltInfraMeta> {
  const internalDir = fileURLToPath(new URL('../', import.meta.url))
  const entries = {
    start: resolve(internalDir, 'standalone/entry.js'),
    'worker-entry': resolve(internalDir, 'worker/entry.js'),
    'runner-entry': resolve(internalDir, 'host/runner-entry.js'),
  }

  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  await rolldown.build({
    input: entries,
    platform: 'node',
    experimental: { chunkOptimization: false },
    // The default of `build.sourcemapDependencies`; a build that includes
    // them does not use this copy.
    plugins: [
      createUnmappedDependenciesPlugin({ ownPackage: NEEM_PACKAGE_DIR }),
    ],
    output: {
      dir: outDir,
      format: 'esm',
      sourcemap: true,
      sourcemapExcludeSources: true,
      sourcemapPathTransform: transformInfraSourceMapPath,
      minify: DEFAULT_PROD_MINIFY,
      entryFileNames: '[name].js',
      chunkFileNames: '[name]-[hash].js',
      assetFileNames: '[name]-[hash][extname]',
    },
  })

  const files = (await readdir(outDir, { withFileTypes: true }))
    .filter(
      (entry) => entry.isFile() && entry.name !== PREBUILT_INFRA_META_FILE,
    )
    .map((entry) => entry.name)
    .sort()

  const meta: PrebuiltInfraMeta = {
    schemaVersion: NEEM_MANIFEST_SCHEMA_VERSION,
    entries: {
      start: 'start.js',
      worker: 'worker-entry.js',
      runner: 'runner-entry.js',
    },
    files,
    dependencies: resolveInfraDependencyVersions(),
  }

  for (const entryFile of Object.values(meta.entries)) {
    if (!files.includes(entryFile)) {
      throw new Error(
        `Prebuilt Neem infra entry [${entryFile}] was not emitted`,
      )
    }
  }

  await writeFile(
    resolve(outDir, PREBUILT_INFRA_META_FILE),
    `${JSON.stringify(meta, null, 2)}\n`,
  )
  return meta
}

export function isSourceInfraGroup(targets: readonly BuildTarget[]): boolean {
  if (!import.meta.url.endsWith('.js')) return true
  return targets.some(
    (target) => !toFilePath(target.artifact.entry).endsWith('.js'),
  )
}

export async function tryMaterializePrebuiltInfra(
  targets: readonly BuildTarget[],
  options: {
    prebuiltDir?: string
    dependencyVersions?: Record<string, string>
    allowSourceEntries?: boolean
  } = {},
): Promise<readonly CompiledTarget[] | undefined> {
  if (process.env.NEEM_REBUILD_INFRA === '1') return undefined
  if (!options.allowSourceEntries && isSourceInfraGroup(targets)) {
    return undefined
  }
  const firstTarget = targets[0]
  if (!firstTarget) return undefined
  if (targets.some((target) => target.outDir !== firstTarget.outDir)) {
    return undefined
  }

  const sourcemapMode = resolvePrebuiltSourcemapMode(firstTarget)
  if (!sourcemapMode) return undefined

  const prebuiltDir = options.prebuiltDir ?? PREBUILT_INFRA_DIR
  const meta = await readPrebuiltMeta(prebuiltDir)
  if (!meta) return undefined
  if (meta.schemaVersion !== NEEM_MANIFEST_SCHEMA_VERSION) return undefined

  const currentVersions =
    options.dependencyVersions ?? safeResolveDependencyVersions()
  if (
    !currentVersions ||
    !dependenciesMatch(meta.dependencies, currentVersions)
  ) {
    return undefined
  }

  const outDir = firstTarget.outDir
  await mkdir(outDir, { recursive: true })
  const copies = await Promise.allSettled(
    meta.files.map((file) =>
      copyPrebuiltFile(prebuiltDir, outDir, file, sourcemapMode),
    ),
  )
  for (const copy of copies) if (copy.status === 'rejected') throw copy.reason

  return targets.map((target) => {
    const fileName = resolveEntryFileName(target, meta)
    return {
      target,
      artifact: {
        id: target.artifact.id,
        kind: target.artifact.kind,
        owner: target.owner,
        file: resolve(target.outDir, fileName),
        outDir: target.outDir,
      },
    }
  })
}

type PrebuiltSourcemapMode = 'default' | 'false' | 'hidden'

function resolvePrebuiltSourcemapMode(
  target: BuildTarget,
): PrebuiltSourcemapMode | undefined {
  const rolldownOptions = target.artifact.rolldown
  if (
    rolldownOptions?.plugins ||
    rolldownOptions?.external ||
    rolldownOptions?.transform ||
    rolldownOptions?.resolve ||
    target.artifact.chunks !== undefined
  ) {
    return undefined
  }
  // The prebuilt maps leave dependency code out.
  if (target.artifact.sourcemapDependencies === 'include') return undefined

  if (Array.isArray(rolldownOptions?.output)) return undefined
  const output =
    typeof rolldownOptions?.output === 'object' && rolldownOptions.output
      ? rolldownOptions.output
      : undefined
  if (output?.minify !== undefined) return undefined

  const sourcemap = output?.sourcemap
  if (sourcemap === false) return 'false'
  if (sourcemap === 'inline') return undefined
  if (output?.sourcemapExcludeSources === false) return undefined
  if (sourcemap === 'hidden') return 'hidden'
  if (sourcemap === undefined || sourcemap === true) return 'default'
  return undefined
}

async function readPrebuiltMeta(
  prebuiltDir: string,
): Promise<PrebuiltInfraMeta | undefined> {
  try {
    const content = await readFile(
      resolve(prebuiltDir, PREBUILT_INFRA_META_FILE),
      'utf8',
    )
    const parsed = JSON.parse(content) as Partial<PrebuiltInfraMeta>
    if (
      typeof parsed.schemaVersion !== 'number' ||
      !Array.isArray(parsed.files) ||
      !parsed.entries ||
      typeof parsed.entries.start !== 'string' ||
      typeof parsed.entries.worker !== 'string' ||
      typeof parsed.entries.runner !== 'string' ||
      typeof parsed.dependencies !== 'object' ||
      parsed.dependencies === null
    ) {
      return undefined
    }
    const fileSet = new Set<string>()
    for (const file of parsed.files) {
      if (typeof file !== 'string' || !isSafeRelativeFile(prebuiltDir, file)) {
        return undefined
      }
      fileSet.add(file)
    }
    for (const entryFile of Object.values(parsed.entries)) {
      if (!fileSet.has(entryFile)) return undefined
    }
    return parsed as PrebuiltInfraMeta
  } catch {
    return undefined
  }
}

function isSafeRelativeFile(baseDir: string, file: string): boolean {
  if (!file || file.includes('/') || file.includes('\\')) return false
  const resolved = resolve(baseDir, file)
  const rel = relative(baseDir, resolved)
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  )
}

function safeResolveDependencyVersions(): Record<string, string> | undefined {
  try {
    return resolveInfraDependencyVersions()
  } catch {
    return undefined
  }
}

function dependenciesMatch(
  expected: Record<string, string>,
  actual: Record<string, string>,
): boolean {
  const expectedKeys = Object.keys(expected)
  const actualKeys = Object.keys(actual)
  if (expectedKeys.length === 0 || expectedKeys.length !== actualKeys.length) {
    return false
  }
  for (const key of expectedKeys) {
    if (actual[key] !== expected[key]) return false
  }
  return true
}

async function copyPrebuiltFile(
  sourceDir: string,
  outDir: string,
  file: string,
  mode: PrebuiltSourcemapMode,
): Promise<void> {
  const isMap = file.endsWith('.map')
  if (mode === 'false' && isMap) return

  const source = resolve(sourceDir, file)
  const destination = resolve(outDir, file)
  if (mode === 'default' || isMap || !file.endsWith('.js')) {
    await copyFile(source, destination)
    return
  }

  const content = await readFile(source, 'utf8')
  const stripped = content.replace(SOURCE_MAP_COMMENT_RE, '\n')
  await writeFile(destination, stripped)
}

function resolveEntryFileName(
  target: BuildTarget,
  meta: PrebuiltInfraMeta,
): string {
  switch (target.kind) {
    case 'start-entry':
      return meta.entries.start
    case 'worker-entry':
      return meta.entries.worker
    case 'host-runner-entry':
      return meta.entries.runner
    default:
      throw new Error(`Unexpected infra target kind [${target.kind}]`)
  }
}
