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
  // A fresh resolver per entry: a build has few entries, and a long-lived
  // cache would keep stale tsconfig and package.json reads across rebuilds.
  const resolveOptions = toResolveOptions(specifier, options)
  const result = new ResolverFactory(resolveOptions).resolveFileSync(
    importer,
    specifier,
  )
  if (result.path) return result.path

  // Entries used to resolve with these extensions. They stay a fallback for
  // when Rolldown's own lookup finds no file, so an existing extensionless
  // entry backed by, say, a `.mts` file still builds. Other outcomes, such as
  // an ignored module or an unexported subpath, are final.
  if (
    !options?.resolve?.extensions &&
    result.error?.startsWith('Cannot find module')
  ) {
    const legacy = new ResolverFactory({
      ...resolveOptions,
      extensions: ['.ts', '.mts', '.js', '.mjs', '.json', '.node'],
    }).resolveFileSync(importer, specifier)
    if (legacy.path) return legacy.path
  }

  throw new Error(
    `Failed to resolve import [${specifier}] from [${importer}]: ${result.error ?? 'unknown resolver error'}`,
  )
}

// A port of how Rolldown 1.4 builds the resolver it uses for `import`
// statements on the `node` platform, which every Neem artifact builds for
// (`ResolverConfig::build` and `prepare_build_context` in Rolldown's crates).
// Rolldown's docs omit the implicit conditions and extension aliases below.
function toResolveOptions(
  specifier: string,
  options: BuildEntryResolveOptions | undefined,
): ResolveOptions {
  const user = options?.resolve ?? {}
  const alias = user.alias && dropShadowedAliases(user.alias, specifier)
  const tsconfig = toTsconfig(options?.tsconfig)
  return {
    // `module` only when the user sets no conditions; `import`, `default`
    // and the platform condition always apply.
    conditionNames: unique([
      'import',
      'default',
      ...(user.conditionNames ?? ['module']),
      'node',
    ]),
    mainFields: user.mainFields ?? ['main', 'module'],
    extensions: user.extensions ?? ['.tsx', '.ts', '.jsx', '.js', '.json'],
    extensionAlias: toExtensionAlias(user.extensionAlias),
    exportsFields: user.exportsFields ?? [['exports']],
    mainFiles: user.mainFiles ?? ['index'],
    modules: user.modules ?? ['node_modules'],
    symlinks: user.symlinks ?? true,
    ...(alias ? { alias: toAlias(alias) } : {}),
    ...(tsconfig ? { tsconfig } : {}),
  }
}

// Rolldown lets `.js` and friends resolve to their TypeScript sources, after
// any aliases the user sets for the same extension.
function toExtensionAlias(
  user: Record<string, string[]> | undefined,
): Record<string, string[]> {
  const rewrites: Record<string, string[]> = {
    '.js': ['.js', '.ts', '.tsx'],
    '.jsx': ['.jsx', '.ts', '.tsx'],
    '.mjs': ['.mjs', '.mts'],
    '.cjs': ['.cjs', '.cts'],
  }
  const result: Record<string, string[]> = {}
  for (const [extension, aliases] of Object.entries(user ?? {})) {
    result[extension] = [...aliases, ...(rewrites[extension] ?? [])]
  }
  // A user key written without the dot (`js`) is kept beside Rolldown's `.js`
  // and wins by order there; the resolver's map is unordered, so the built-in
  // one is left out instead.
  for (const [extension, aliases] of Object.entries(rewrites)) {
    if (!(extension in result) && !(extension.slice(1) in result)) {
      result[extension] = aliases
    }
  }
  return result
}

// Rolldown tries aliases in the order they are declared, while the resolver
// takes an unordered map, so when several aliases match the entry, which one
// wins would be random. Only the first of those is kept; aliases that match
// other specifiers stay for chained and nested resolution. This differs from
// Rolldown only when the first match does not apply and a later one would.
function dropShadowedAliases<T>(
  alias: Record<string, T>,
  specifier: string,
): Record<string, T> {
  let matched = false
  return Object.fromEntries(
    Object.entries(alias).filter(([key]) => {
      if (!aliasMatches(key, specifier)) return true
      if (matched) return false
      matched = true
      return true
    }),
  )
}

// oxc-resolver's alias keys: a trailing `$` matches the exact specifier, a
// `*` matches any middle part, and any other key matches itself or a subpath.
function aliasMatches(key: string, specifier: string): boolean {
  if (key.endsWith('$')) return specifier === key.slice(0, -1)
  const wildcard = key.indexOf('*')
  if (wildcard !== -1) {
    const prefix = key.slice(0, wildcard)
    const suffix = key.slice(wildcard + 1)
    return (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    )
  }
  return (
    specifier === key ||
    specifier.startsWith(`${key}/`) ||
    specifier.startsWith(`${key}\\`)
  )
}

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
// (relative to the working directory) uses that file and its project
// references, and `false` turns tsconfig handling off.
function toTsconfig(
  value: boolean | string | undefined,
): ResolveOptions['tsconfig'] {
  if (value === false) return undefined
  if (typeof value === 'string') {
    return { configFile: resolve(value), references: 'auto' }
  }
  return 'auto'
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}

function assertFileUrlEntry(entry: URL): URL {
  if (entry.protocol === 'file:') return entry
  throw new Error(
    `Unsupported Neem artifact URL [${entry.href}]: only file: URLs are supported`,
  )
}
