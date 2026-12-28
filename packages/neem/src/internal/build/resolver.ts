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
      // Neem's own entries come from `import.meta.url`, a real path already;
      // each resolution adds about 7 MB to a build's peak memory.
      if (!importer) return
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
  importer: string,
  options: Pick<NeemRolldownOptions, 'resolve' | 'tsconfig'> = {},
): Promise<string> {
  if (entry instanceof URL && entry.protocol !== 'file:') {
    throw new Error(
      `Unsupported Neem artifact URL [${entry.href}]: only file: URLs are supported`,
    )
  }

  // A URL too, as Rolldown knows a module by its real path.
  const specifier = entry instanceof URL ? toFilePath(entry) : entry
  const { resolve, tsconfig } = options
  try {
    return await resolveImport(specifier, importer, { resolve, tsconfig })
  } catch (error) {
    if (!resolve?.extensions) {
      const file = await resolveImport(specifier, importer, {
        resolve: { ...resolve, extensions: FALLBACK_EXTENSIONS },
        tsconfig,
      }).catch(() => undefined)
      if (file) return file
    }
    throw new Error(
      `Failed to resolve entry [${specifier}] from [${importer}]: ${normalizeError(error).message}`,
      { cause: error },
    )
  }
}

// Rolldown resolves only within a build, so this is one in which every module
// is empty.
async function resolveImport(
  specifier: string,
  importer: string,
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
        // Whatever its extension: an empty file is not valid JSON.
        return { code: '', moduleType: 'js' }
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
