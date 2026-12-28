import { existsSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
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
const PREVIOUS_DIR = '.neem-previous'
const DISCARDED_DIR = '.neem-discarded'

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
  const discarded = resolve(outDir, DISCARDED_DIR)
  const restore = async () => {
    await moveOutput(previous, outDir)
    await rm(previous, { recursive: true, force: true })
  }
  // A build that was killed leaves the output it set aside, and what is beside
  // it is partial.
  if (!existsSync(previous)) {
    try {
      await moveOutput(outDir, previous)
    } catch (error) {
      await restore()
      throw error
    }
  }
  await cleanNeemOutDir(outDir)
  let result: T
  try {
    result = await build()
  } catch (error) {
    await cleanNeemOutDir(outDir)
    await restore()
    throw error
  }
  // Renamed first, so a build killed while it deletes leaves nothing that
  // looks like an output set aside.
  await rm(discarded, { recursive: true, force: true })
  await rename(previous, discarded)
  await rm(discarded, { recursive: true, force: true })
  return result
}

async function moveOutput(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true })
  for (const entry of OUTPUT_ENTRIES) {
    if (!existsSync(resolve(from, entry))) continue
    await rename(resolve(from, entry), resolve(to, entry))
  }
}
