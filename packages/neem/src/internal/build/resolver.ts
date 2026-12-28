import * as rolldown from 'rolldown'

import type {
  NeemArtifactEntry,
  NeemRolldownOptions,
} from '../../shared/types.ts'
import type { BuildGraph } from './graph.ts'
import { normalizeError, toFilePath } from '../utils.ts'

// Entries used to resolve with these extensions. They stay a fallback for when
// Rolldown finds no file with its own, so an extensionless entry backed by,
// say, a `.mts` file still builds.
const FALLBACK_EXTENSIONS = ['.ts', '.mts', '.js', '.mjs', '.json', '.node']

/**
 * Replaces every entry of the graph with the file it names. Apart from the
 * builds, so an entry that names none fails before the output of an earlier
 * build is cleaned.
 */
export async function resolveGraphEntries(
  graph: BuildGraph,
): Promise<BuildGraph> {
  await Promise.all(
    graph.targets.map(async ({ artifact }) => {
      const { entry, importer, rolldown } = artifact
      artifact.entry = await resolveEntry(entry, importer, rolldown)
    }),
  )
  return graph
}

/**
 * The file an entry names, resolved by Rolldown as an import of `importer`
 * with the `resolve` and `tsconfig` settings of the artifact it is built for.
 * The artifact's plugins and externals are for what the entry imports, so they
 * have no say in it.
 */
export async function resolveEntry(
  entry: NeemArtifactEntry,
  importer: string | undefined,
  options: Pick<NeemRolldownOptions, 'resolve' | 'tsconfig'> = {},
): Promise<string> {
  if (entry instanceof URL) {
    if (entry.protocol === 'file:') return toFilePath(entry)
    throw new Error(
      `Unsupported Neem artifact URL [${entry.href}]: only file: URLs are supported`,
    )
  }

  const { resolve, tsconfig } = options
  try {
    return await resolveImport(entry, importer, { resolve, tsconfig })
  } catch (error) {
    if (!resolve?.extensions) {
      const file = await resolveImport(entry, importer, {
        resolve: { ...resolve, extensions: FALLBACK_EXTENSIONS },
        tsconfig,
      }).catch(() => undefined)
      if (file) return file
    }
    throw new Error(
      `Failed to resolve entry [${entry}] from [${importer}]: ${normalizeError(error).message}`,
      { cause: error },
    )
  }
}

// Rolldown resolves only within a build, so this is one in which every module
// is empty.
async function resolveImport(
  specifier: string,
  importer: string | undefined,
  options: rolldown.InputOptions,
): Promise<string> {
  const input = '\0neem:resolve'
  let file: string | undefined
  const bundle = await rolldown.rolldown({
    ...options,
    input,
    platform: 'node',
    plugins: {
      name: 'neem:resolve',
      buildStart() {
        this.emitFile({ type: 'chunk', id: specifier, importer })
      },
      resolveId: (id) => (id === input ? id : null),
      load(id) {
        if (id !== input) file = id
        return ''
      },
    },
  })
  try {
    await bundle.generate()
  } finally {
    await bundle.close()
  }
  if (!file) throw new Error('The build ignores it')
  return file
}
