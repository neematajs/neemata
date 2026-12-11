import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Plugin } from 'rolldown'

/** A path inside a `node_modules` directory: dependency code. */
const DEPENDENCY_PATH = /(?:^|[\\/])node_modules[\\/]/

/** Where this package is, which installed is inside `node_modules`. */
export const NEEM_PACKAGE_DIR = fileURLToPath(
  new URL('../../../', import.meta.url),
)

/** What a source map holds that leaving sources out changes. */
type SourceMapJson = {
  sources: (string | null)[]
  sourcesContent?: (string | null)[]
  names: string[]
  mappings: string
  ignoreList?: number[]
}

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const DIGITS = new Int8Array(128)
for (let digit = 0; digit < BASE64.length; digit++) {
  DIGITS[BASE64.charCodeAt(digit)] = digit
}

function vlq(value: number): string {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1
  let encoded = ''
  do {
    const digit = rest & 31
    rest >>>= 5
    encoded += BASE64[rest > 0 ? digit | 32 : digit]
  } while (rest > 0)
  return encoded
}

/**
 * A source map without the sources `drop` names, or `undefined` when it
 * names none of them.
 *
 * Where generated code of a dropped source follows mapped code, a segment
 * without a source marks it unmapped: a consumer resolves a position to the
 * nearest segment before it, and would otherwise report that code as the
 * mapped code it follows.
 */
export function withoutSources<M extends SourceMapJson>(
  map: M,
  drop: (source: string) => boolean,
): M | undefined {
  const sources: M['sources'] = []
  const sourcesContent: (string | null)[] = []
  // Of each source in what is kept; -1 for a dropped one.
  const kept = map.sources.map((source, index) => {
    if (source !== null && drop(source)) return -1
    sourcesContent.push(map.sourcesContent?.[index] ?? null)
    return sources.push(source) - 1
  })
  if (sources.length === map.sources.length) return undefined

  const names: string[] = []
  const nameIds = new Map<number, number>()
  const { mappings } = map
  // A segment's fields are relative to the segment before it, so what was
  // read and what is written are tracked apart.
  const read = { column: 0, source: 0, line: 0, sourceColumn: 0, name: 0 }
  const written = { column: 0, source: 0, line: 0, sourceColumn: 0, name: 0 }
  const fields = [0, 0, 0, 0, 0]
  let rewritten = ''
  let first = true
  let mapped = false
  let at = 0
  while (at < mappings.length) {
    const char = mappings.charCodeAt(at)
    if (char === 59 /* ; */) {
      rewritten += ';'
      read.column = 0
      written.column = 0
      first = true
      at++
      continue
    }
    if (char === 44 /* , */) {
      at++
      continue
    }

    let count = 0
    do {
      let value = 0
      let shift = 0
      let digit: number
      do {
        digit = DIGITS[mappings.charCodeAt(at++)]!
        value |= (digit & 31) << shift
        shift += 5
      } while (digit & 32)
      fields[count++] = value & 1 ? -(value >>> 1) : value >>> 1
    } while (
      at < mappings.length &&
      mappings.charCodeAt(at) !== 44 &&
      mappings.charCodeAt(at) !== 59
    )

    read.column += fields[0]!
    let source = -1
    if (count > 1) {
      read.source += fields[1]!
      read.line += fields[2]!
      read.sourceColumn += fields[3]!
      if (count > 4) read.name += fields[4]!
      source = kept[read.source]!
    }
    // Unmapped code that follows unmapped code needs no second mark.
    if (source === -1 && !mapped) continue

    rewritten += `${first ? '' : ','}${vlq(read.column - written.column)}`
    written.column = read.column
    first = false
    mapped = source !== -1
    if (!mapped) continue

    rewritten +=
      vlq(source - written.source) +
      vlq(read.line - written.line) +
      vlq(read.sourceColumn - written.sourceColumn)
    written.source = source
    written.line = read.line
    written.sourceColumn = read.sourceColumn
    if (count > 4) {
      let name = nameIds.get(read.name)
      if (name === undefined) {
        name = names.push(map.names[read.name]!) - 1
        nameIds.set(read.name, name)
      }
      rewritten += vlq(name - written.name)
      written.name = name
    }
  }
  // Node reads a segment that ends the mappings as one with a source, so
  // one without is followed by the end of its line.
  if (!mapped && rewritten !== '' && !rewritten.endsWith(';')) rewritten += ';'

  return {
    ...map,
    sources,
    ...(map.sourcesContent ? { sourcesContent } : {}),
    ...(map.ignoreList
      ? {
          ignoreList: map.ignoreList
            .map((index) => kept[index]!)
            .filter((index) => index !== -1),
        }
      : {}),
    names,
    mappings: rewritten,
  }
}

/**
 * Leaves dependency code out of a bundle's source maps.
 *
 * Node parses a file's map the first time a stack trace has a frame in that
 * file, and keeps it for the life of the thread. Effect reads a stack trace
 * as it loads, so with source maps enabled every thread holds the map of
 * whatever chunk bundles it, and dependency code is most of that map. An
 * unmapped frame still reports its bundled position and function name.
 *
 * The emitted maps are rewritten, not the modules': Rolldown drops a segment
 * without a source from a module's map, and a chunk of application and
 * dependency code needs them (see `withoutSources`).
 */
export function createUnmappedDependenciesPlugin(
  options: {
    /**
     * The directory of a package whose own code stays mapped wherever it is
     * installed, with a trailing separator: Neem's, in its infrastructure,
     * where it is the application.
     */
    ownPackage?: string
  } = {},
): Plugin {
  return {
    name: 'neem:unmapped-dependencies',
    generateBundle({ dir }, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || !chunk.sourcemapFileName) continue
        const asset = bundle[chunk.sourcemapFileName]
        if (asset?.type !== 'asset' || typeof asset.source !== 'string') {
          continue
        }
        const mapDir = resolve(dir ?? '', dirname(chunk.sourcemapFileName))
        const map = withoutSources(
          JSON.parse(asset.source) as SourceMapJson,
          (source) => {
            if (!DEPENDENCY_PATH.test(source)) return false
            const { ownPackage } = options
            if (!ownPackage) return true
            const file = resolve(mapDir, source)
            return !(
              file.startsWith(ownPackage) &&
              // From the separator on, for a dependency nested in it.
              !DEPENDENCY_PATH.test(file.slice(ownPackage.length - 1))
            )
          },
        )
        if (map) asset.source = JSON.stringify(map)
      }
    },
  }
}
