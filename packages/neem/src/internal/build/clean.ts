import { existsSync } from 'node:fs'
import { cp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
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

const OUTPUT_ENTRIES = [
  'start.js',
  'start.js.map',
  'runtime',
  'runtimes',
  'config',
  MANIFEST_FILE,
]

/**
 * Holds the previous output while a build runs. A build can be killed at any
 * moment, so what is in here is only known by these empty files, which appear
 * all at once:
 *
 * - `OBSOLETE`: nothing in here is needed.
 * - `COMPLETE`: the whole previous output is in here. What is beside it comes
 *   from a build that did not finish.
 * - Neither: the previous output was being moved in or out. An entry in here is
 *   whole, and one beside it only counts when it is not in here.
 */
const PREVIOUS_DIR = '.neem-previous'
const COMPLETE = 'complete'
const OBSOLETE = 'obsolete'
const COPY = 'copy'

export async function cleanNeemOutDir(outDir: string): Promise<void> {
  await Promise.all(
    OUTPUT_ENTRIES.map((entry) =>
      rm(resolve(outDir, entry), { recursive: true, force: true }),
    ),
  )
}

/**
 * Runs `build` against an output directory cleared of Neem's files. The
 * previous output is set aside meanwhile and put back when the build fails.
 *
 * The build writes to its final place instead of a staging directory, because
 * plugins and source maps record paths relative to it.
 */
export async function replaceNeemOutput<T>(
  outDir: string,
  build: () => Promise<T>,
): Promise<T> {
  const previous = resolve(outDir, PREVIOUS_DIR)
  const complete = resolve(previous, COMPLETE)
  if (existsSync(resolve(previous, OBSOLETE))) {
    await discard(previous)
  } else if (existsSync(previous) && !existsSync(complete)) {
    await putBack(previous, outDir)
    await discard(previous)
  }
  if (!existsSync(complete)) {
    try {
      await setAside(outDir, previous)
    } catch (error) {
      await putBack(previous, outDir)
      await discard(previous)
      throw error
    }
  }
  await cleanNeemOutDir(outDir)
  let result: T
  try {
    result = await build()
  } catch (error) {
    await cleanNeemOutDir(outDir)
    await rm(complete)
    await putBack(previous, outDir)
    await discard(previous)
    throw error
  }
  await discard(previous)
  return result
}

async function setAside(outDir: string, previous: string): Promise<void> {
  await mkdir(previous, { recursive: true })
  for (const entry of OUTPUT_ENTRIES) {
    const from = resolve(outDir, entry)
    const to = resolve(previous, entry)
    if (!existsSync(from) || (await tryRename(from, to))) continue
    // Copied under another name first, so an entry in here is always whole.
    const copy = resolve(previous, COPY)
    await cp(from, copy, { recursive: true, verbatimSymlinks: true })
    await rename(copy, to)
    await rm(from, { recursive: true, force: true })
  }
  await writeFile(resolve(previous, COMPLETE), '')
}

async function putBack(previous: string, outDir: string): Promise<void> {
  for (const entry of OUTPUT_ENTRIES) {
    const from = resolve(previous, entry)
    const to = resolve(outDir, entry)
    if (!existsSync(from)) continue
    await rm(to, { recursive: true, force: true })
    // A copied entry stays in here as well until all of them are discarded.
    if (await tryRename(from, to)) continue
    await cp(from, to, { recursive: true, verbatimSymlinks: true })
  }
}

async function discard(previous: string): Promise<void> {
  await writeFile(resolve(previous, OBSOLETE), '')
  for (const entry of [...OUTPUT_ENTRIES, COPY, COMPLETE]) {
    await rm(resolve(previous, entry), { recursive: true, force: true })
  }
  await rm(previous, { recursive: true, force: true })
}

/**
 * False when only a copy can move it: Docker's file system cannot rename a
 * directory that comes from an earlier image layer, as an output copied into
 * the image does.
 */
async function tryRename(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    return false
  }
}
