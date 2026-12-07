import { dirname, resolve } from 'node:path'

import type { ResolveOptions } from 'rolldown/experimental'
import { ResolverFactory } from 'rolldown/experimental'

import type {
  NeemArtifactEntry,
  NeemRolldownOptions,
} from '../../shared/types.ts'

// Rolldown's own resolver, so entries follow the same resolver version and
// tsconfig handling as the bundle. A standalone oxc-resolver drifts from it:
// 11.25 applies tsconfig `customConditions` and gives files outside `include`
// the nearest tsconfig, while Rolldown 1.4 bundles without either.

// The resolver reads its Yarn PnP default from this variable. The oxc-resolver
// package set it on load; Rolldown's export does not.
if (process.versions.pnp) process.env.OXC_RESOLVER_YARN_PNP = '1'

// The options an entry resolves with: the artifact's Rolldown `resolve` and
// `tsconfig` settings, so an entry resolves the way the same import would in
// its bundle.
export type BuildEntryResolveOptions = Pick<
  NeemRolldownOptions,
  'resolve' | 'tsconfig'
>

// What Rolldown resolves imports with on the `node` platform, which every Neem
// artifact builds for. Its docs list `import, node, default`, but by default it
// also matches the `module` export condition; a `conditionNames` override
// replaces all of them.
const rolldownNodeDefaults = {
  conditionNames: ['import', 'module', 'node', 'default'],
  mainFields: ['main', 'module'],
  extensions: ['.tsx', '.ts', '.jsx', '.js', '.json'],
}

const resolvers = new Map<string, ResolverFactory>()

export function resolveBuildEntry(
  importer: string,
  entry: NeemArtifactEntry | undefined,
  options?: BuildEntryResolveOptions,
): NeemArtifactEntry | undefined {
  if (!entry) return undefined
  if (entry instanceof URL) return assertFileUrlEntry(entry)
  if (entry.startsWith('/')) return entry
  if (entry.startsWith('.')) return resolve(dirname(importer), entry)
  return resolveImportFile(importer, entry, options)
}

export function resolveRequiredBuildEntry(
  importer: string,
  entry: NeemArtifactEntry,
  options?: BuildEntryResolveOptions,
): NeemArtifactEntry {
  return resolveBuildEntry(importer, entry, options) ?? entry
}

function resolveImportFile(
  importer: string,
  specifier: string,
  options: BuildEntryResolveOptions | undefined,
): string {
  const result = getResolver(options).resolveFileSync(importer, specifier)
  if (result.path) return result.path

  throw new Error(
    `Failed to resolve import [${specifier}] from [${importer}]: ${result.error ?? 'unknown resolver error'}`,
  )
}

function getResolver(
  options: BuildEntryResolveOptions | undefined,
): ResolverFactory {
  const resolveOptions = toResolveOptions(options)
  const key = JSON.stringify(resolveOptions)
  let resolver = resolvers.get(key)
  if (!resolver) {
    resolver = new ResolverFactory(resolveOptions)
    resolvers.set(key, resolver)
  }
  return resolver
}

function toResolveOptions(
  options: BuildEntryResolveOptions | undefined,
): ResolveOptions {
  const user = options?.resolve ?? {}
  const resolveOptions: ResolveOptions = { ...rolldownNodeDefaults }
  // Only the options Neem lets users set; they replace the defaults as they
  // do in Rolldown.
  for (const key of passthroughKeys) {
    if (user[key] !== undefined)
      Object.assign(resolveOptions, { [key]: user[key] })
  }
  if (user.alias) resolveOptions.alias = toAlias(user.alias)
  const tsconfig = toTsconfig(options?.tsconfig)
  if (tsconfig) resolveOptions.tsconfig = tsconfig
  return resolveOptions
}

const passthroughKeys = [
  'conditionNames',
  'extensionAlias',
  'exportsFields',
  'extensions',
  'mainFields',
  'mainFiles',
  'modules',
  'symlinks',
] as const satisfies readonly (keyof NonNullable<
  BuildEntryResolveOptions['resolve']
>)[]

// Rolldown accepts a single target or `false` (ignore the module); the
// resolver takes a list, with `null` for ignore.
function toAlias(
  alias: Record<string, string | string[] | false>,
): Record<string, Array<string | null>> {
  return Object.fromEntries(
    Object.entries(alias).map(([key, value]) => [
      key,
      value === false ? [null] : Array.isArray(value) ? value : [value],
    ]),
  )
}

// Rolldown's `tsconfig`: `true` (the default) discovers it per file, a path
// uses that file, and `false` turns tsconfig handling off.
function toTsconfig(
  value: boolean | string | undefined,
): ResolveOptions['tsconfig'] {
  if (value === false) return undefined
  if (typeof value === 'string') return { configFile: value }
  return 'auto'
}

function assertFileUrlEntry(entry: URL): URL {
  if (entry.protocol === 'file:') return entry
  throw new Error(
    `Unsupported Neem artifact URL [${entry.href}]: only file: URLs are supported`,
  )
}
