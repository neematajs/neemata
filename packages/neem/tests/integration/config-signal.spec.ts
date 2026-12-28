import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import {
  configChanged,
  watchConfigSignal,
} from '../../src/internal/services/config-signal.ts'
import { createTempDir } from '../support/temp.ts'

describe('Neem config signal contents', () => {
  it('tells edited config modules from ones rewritten unchanged', async () => {
    const root = await createTempDir('neem-config-signal-')
    const configFile = resolve(root, 'neem.config.ts')
    const importedFile = resolve(root, 'env.ts')
    const addedFile = resolve(root, 'added.runtime.ts')
    await writeFile(
      configFile,
      "import { env } from './env.ts'\nexport default { env }\n",
    )
    await writeFile(importedFile, "export const env = 'v1'\n")
    await writeFile(addedFile, 'export default {}\n')
    const read = async (...files: string[]) => {
      const watcher = await watchConfigSignal({
        files,
        tolerateInitialError: true,
        onInvalidated: () => {},
      })
      onTestFinished(() => watcher.close())
      return watcher.contents()
    }
    const loaded = await read(configFile)

    await writeFile(importedFile, "export const env = 'v1'\n")
    expect(configChanged(loaded, await read(configFile))).toBe(false)
    // An added declaration may have been edited after the config was loaded; a
    // removed one no longer matters.
    const extended = await read(configFile, addedFile)
    expect(configChanged(loaded, extended)).toBe(true)
    expect(configChanged(extended, loaded)).toBe(false)

    await writeFile(importedFile, "export const env = 'v2'\n")
    expect(configChanged(loaded, await read(configFile))).toBe(true)

    await writeFile(configFile, 'export default {{{\n')
    const broken = await read(configFile)
    expect(configChanged(loaded, broken)).toBe(true)
    expect(configChanged(broken, await read(configFile))).toBe(false)
  })
})
