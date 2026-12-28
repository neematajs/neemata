import { cp, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import { MANIFEST_FILE } from '../manifest/manifest.ts'

export function assertSafeNeemOutDir(options: {
  outDir: string
  configDir: string
}): void {
  const outDir = resolve(options.outDir)
  const configDir = resolve(options.configDir)

  if (outDir === configDir) {
    throw new Error(
      `Neem output directory must not be the config directory [${options.outDir}]`,
    )
  }

  const configRelativePath = relative(outDir, configDir)
  if (
    configRelativePath !== '' &&
    configRelativePath !== '..' &&
    !configRelativePath.startsWith(`..${sep}`) &&
    !isAbsolute(configRelativePath)
  ) {
    throw new Error(
      `Neem output directory must not contain the config directory [${options.outDir}]`,
    )
  }
}

const directories = ['runtime', 'runtimes', 'config']
const owned = ['start.js', 'start.js.map', ...directories, MANIFEST_FILE]

export async function cleanNeemOutDir(outDir: string): Promise<void> {
  await Promise.all(
    owned.map((name) =>
      rm(resolve(outDir, name), {
        force: true,
        recursive: directories.includes(name),
      }),
    ),
  )
}

// A failed compile leaves the live build untouched. Keep staging at the same
// depth as outDir for relative source maps. Publish only Neem-owned entries,
// manifest last, leaving unrelated files in shared output directories alone.
export async function buildAndPublish<T>(
  outDir: string,
  build: (staging: string) => Promise<T>,
): Promise<T> {
  await mkdir(outDir, { recursive: true })
  const staging = await mkdtemp(outDir + '.neem-')
  try {
    const result = await build(staging)
    if (result === false) return result // The preview process was cancelled.
    const previous = new Set<string>()
    for (const entry of await readdir(outDir, { withFileTypes: true })) {
      if (
        owned.includes(entry.name) &&
        entry.isDirectory() &&
        !directories.includes(entry.name)
      )
        throw new Error(
          `Cannot replace directory [${resolve(outDir, entry.name)}] with a Neem file`,
        )
      previous.add(entry.name)
    }
    const next = new Set(await readdir(staging))
    const backup = await mkdtemp(resolve(outDir, '.neem-backup-'))
    const undo: Array<() => Promise<void>> = []
    try {
      for (const name of owned) {
        const live = resolve(outDir, name)
        const saved = resolve(backup, name)
        const built = resolve(staging, name)
        if (previous.has(name)) {
          // OverlayFS cannot rename a directory inherited from an image.
          // Save the complete copy before touching the live directory.
          if (await tryRename(live, saved)) {
            undo.push(() => rename(saved, live))
          } else {
            await cp(live, saved, { recursive: true, verbatimSymlinks: true })
            undo.push(async () => {
              await rm(live, { recursive: true, force: true })
              await rename(saved, live)
            })
            await rm(live, { recursive: true, force: true })
          }
        }
        if (next.has(name)) {
          // A mounted output may also be on another filesystem. On copy
          // failure rollback must remove even a partially installed tree.
          undo.push(() => rm(live, { recursive: true, force: true }))
          if (!(await tryRename(built, live)))
            await cp(built, live, { recursive: true, verbatimSymlinks: true })
        }
      }
    } catch (error) {
      const errors: unknown[] = [error]
      for (const restore of undo.reverse()) {
        try {
          await restore()
        } catch (failure) {
          errors.push(failure)
        }
      }
      if (errors.length > 1)
        throw new AggregateError(
          errors,
          `Failed to restore Neem output. Previous entries remain in [${backup}]`,
        )
      await rm(backup, { recursive: true, force: true })
      throw error
    }
    await rm(backup, { recursive: true, force: true })
    return result
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function tryRename(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EXDEV') return false
    throw error
  }
}
