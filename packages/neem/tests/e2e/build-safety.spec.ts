import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createNeemFixture, spawnNeem } from './support/e2e.ts'

describe('Neem build output safety', () => {
  it('preserves existing output when runtime declaration resolution fails', async () => {
    const fixture = await createNeemFixture()
    await mkdir(fixture.outDir, { recursive: true })
    const previousStart = resolve(fixture.outDir, 'start.js')
    await writeFile(previousStart, 'previous deploy output\n')
    await writeFile(
      fixture.configFile,
      [
        "import { defineConfig } from '@nmtjs/neem'",
        '',
        'export default defineConfig({',
        "  runtimes: ['./missing/*.runtime.ts'],",
        '})',
        '',
      ].join('\n'),
    )

    const neem = spawnNeem([
      'build',
      '--config',
      fixture.configFile,
      '--outDir',
      fixture.outDir,
    ])
    const exit = await neem.waitForExit()

    expect(exit.code).not.toBe(0)
    expect(neem.stderr()).toContain('matched no files or folders')
    await expect(readFile(previousStart, 'utf8')).resolves.toBe(
      'previous deploy output\n',
    )
  }, 60_000)

  it('keeps the previous build when compiling the next one fails, also after a killed build', async () => {
    const fixture = await createNeemFixture({ config: 'selection' })
    const plannerFile = resolve(
      fixture.fixtureDir,
      'cases/selection/jobs.planner.ts',
    )
    const build = async () => {
      const args = ['--config', fixture.configFile, '--outDir', fixture.outDir]
      return (await spawnNeem(['build', ...args]).waitForExit()).code
    }
    const output = async () =>
      (await readdir(fixture.outDir, { recursive: true })).toSorted()

    expect(await build()).toBe(0)
    const previous = await output()
    const planner = await readFile(plannerFile, 'utf8')
    await writeFile(plannerFile, 'const broken = {{{')

    expect(await build()).not.toBe(0)
    expect(await output()).toEqual(previous)

    // What a build killed while it compiled leaves behind.
    const entries = await readdir(fixture.outDir)
    const aside = resolve(fixture.outDir, '.neem-previous')
    await mkdir(aside)
    for (const entry of entries) {
      await rename(resolve(fixture.outDir, entry), resolve(aside, entry))
    }
    await writeFile(resolve(aside, 'complete'), '')
    await writeFile(resolve(fixture.outDir, 'start.js'), 'partial')

    expect(await build()).not.toBe(0)
    expect(await output()).toEqual(previous)

    await writeFile(plannerFile, planner)
    expect(await build()).toBe(0)
    expect(await output()).toEqual(previous)
  }, 60_000)

  it.each(['build', 'dev'])(
    'preserves existing output when an entry names no file in %s',
    async (command) => {
      const fixture = await createNeemFixture()
      await mkdir(fixture.outDir, { recursive: true })
      const previousStart = resolve(fixture.outDir, 'start.js')
      await writeFile(previousStart, 'previous deploy output\n')
      const configDir = dirname(fixture.configFile)
      await writeFile(
        fixture.configFile,
        "import { defineConfig } from '@nmtjs/neem'\nexport default defineConfig({ runtimes: ['./entry.runtime.ts'] })\n",
      )
      await writeFile(
        resolve(configDir, 'entry.runtime.ts'),
        `import { defineRuntime } from '@nmtjs/neem'\nexport default defineRuntime({ name: 'api', planner: './entry.runtime.ts', worker: { entry: './missing.ts' } })\n`,
      )

      const neem = spawnNeem([
        command,
        '--config',
        fixture.configFile,
        '--outDir',
        fixture.outDir,
      ])
      const exit = await neem.waitForExit()

      expect(exit.code).not.toBe(0)
      expect(neem.stderr()).toContain('Failed to resolve entry [./missing.ts]')
      await expect(readFile(previousStart, 'utf8')).resolves.toBe(
        'previous deploy output\n',
      )
    },
    60_000,
  )

  it('writes selected runtime names into both manifest runtime maps', async () => {
    const fixture = await createNeemFixture({ config: 'selection' })

    const neem = spawnNeem([
      'build',
      'jobs',
      '--config',
      fixture.configFile,
      '--outDir',
      fixture.outDir,
    ])
    const exit = await neem.waitForExit()

    expect(exit.code).toBe(0)
    const manifest = JSON.parse(
      await readFile(resolve(fixture.outDir, 'neem.manifest.json'), 'utf8'),
    ) as {
      runtimes: Record<string, unknown>
      config: { runtimes: Record<string, unknown> }
    }
    expect(Object.keys(manifest.runtimes)).toEqual(['jobs'])
    expect(Object.keys(manifest.config.runtimes)).toEqual(['jobs'])
  }, 60_000)

  it('rejects writing build output into the config directory', async () => {
    const fixture = await createNeemFixture()
    const cwd = resolve(fixture.fixtureDir, 'cases/runtime')
    const sentinel = resolve(cwd, 'sentinel.txt')
    await writeFile(sentinel, 'source tree data\n')

    const neem = spawnNeem(
      ['build', '--config', 'neem.config.ts', '--outDir', '.'],
      { cwd },
    )
    const exit = await neem.waitForExit()

    expect(exit.code).not.toBe(0)
    expect(neem.stderr()).toContain(
      'Neem output directory must not be the config directory',
    )
    await expect(readFile(sentinel, 'utf8')).resolves.toBe('source tree data\n')
  }, 60_000)
})
