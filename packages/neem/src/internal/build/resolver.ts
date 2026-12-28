import { isAbsolute } from 'node:path'

import * as rolldown from 'rolldown'

import type {
  NeemArtifactEntry,
  NeemRolldownOptions,
} from '../../shared/types.ts'
import { toFilePath } from '../utils.ts'

// Entries used to resolve with these extensions. They stay a fallback for when
// Rolldown finds no file with its own, so an extensionless entry backed by, say, a
// `.mts` file still builds.
const FALLBACK_EXTENSIONS = ['.ts', '.mts', '.js', '.mjs', '.json', '.node']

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
  const file =
    (await resolveImport(entry, importer, { resolve, tsconfig })) ??
    (resolve?.extensions
      ? undefined
      : await resolveImport(entry, importer, {
          resolve: { ...resolve, extensions: FALLBACK_EXTENSIONS },
          tsconfig,
        }))
  if (file && isAbsolute(file)) return file
  throw new Error(`Failed to resolve entry [${entry}] from [${importer}]`)
}

// Rolldown resolves only within a build, so this is one of an empty module.
async function resolveImport(
  specifier: string,
  importer: string | undefined,
  options: rolldown.InputOptions,
): Promise<string | undefined> {
  const input = '\0neem:resolve'
  let file: string | undefined
  const bundle = await rolldown.rolldown({
    ...options,
    input,
    platform: 'node',
    plugins: {
      name: 'neem:resolve',
      async buildStart() {
        file = (await this.resolve(specifier, importer))?.id
      },
      resolveId: (id) => (id === input ? id : null),
      load: (id) => (id === input ? '' : null),
    },
  })
  try {
    await bundle.generate()
  } finally {
    await bundle.close()
  }
  return file
}
