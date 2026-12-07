import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  resolveNeemRuntimeDeclarations,
  resolveRuntimeProjectFiles,
} from '../../src/internal/build/declarations.ts'
import { createTempDir } from '../support/temp.ts'

describe('resolveRuntimeProjectFiles', () => {
  it('excludes negated globs without requiring declarations in matched folders', async () => {
    const dir = await createProject([
      'src/runtimes/api/neem.runtime.ts',
      'src/runtimes/experimental/draft/neem.runtime.ts',
      'src/runtimes/experimental/notes/readme.md',
    ])

    const matches = resolveRuntimeProjectFiles(resolve(dir, 'neem.config.ts'), [
      './src/runtimes/**/neem.runtime.ts',
      '!./src/runtimes/experimental/**',
    ])

    expect(matches.map((match) => match.file)).toEqual([
      resolve(dir, 'src/runtimes/api/neem.runtime.ts'),
    ])
  })

  it('excludes a folder and its declaration file from file and folder matches', async () => {
    const dir = await createProject([
      'runtimes/api/neem.runtime.ts',
      'runtimes/legacy/neem.runtime.ts',
    ])
    const configFile = resolve(dir, 'neem.config.ts')

    for (const include of ['./runtimes/*', './runtimes/*/neem.runtime.ts']) {
      const matches = resolveRuntimeProjectFiles(configFile, [
        include,
        '!./runtimes/legacy',
      ])
      expect(matches.map((match) => match.file)).toEqual([
        resolve(dir, 'runtimes/api/neem.runtime.ts'),
      ])
    }
  })
})

describe('resolveNeemRuntimeDeclarations', () => {
  it('resolves a package planner with the host build resolve options', async () => {
    const dir = await createTempDir('neem-declarations-')
    const config = new URL('../../src/public/config.ts', import.meta.url)
    const files = {
      'node_modules/@demo/pkg/package.json': JSON.stringify({
        name: '@demo/pkg',
        exports: { planner: './planner.js', default: './index.js' },
      }),
      'node_modules/@demo/pkg/planner.js': '',
      'node_modules/@demo/pkg/index.js': '',
      'api/neem.runtime.ts': [
        `import { defineRuntime } from ${JSON.stringify(config.pathname)}`,
        'export default defineRuntime({',
        "  name: 'api',",
        "  planner: '@demo/pkg',",
        "  worker: { entry: './worker.ts' },",
        "  host: { build: { rolldown: { resolve: { conditionNames: ['planner'] } } } },",
        '})',
      ].join('\n'),
    }
    for (const [file, content] of Object.entries(files)) {
      await mkdir(resolve(dir, file, '..'), { recursive: true })
      await writeFile(resolve(dir, file), content)
    }

    const resolved = await resolveNeemRuntimeDeclarations(
      resolve(dir, 'neem.config.ts'),
      { runtimes: ['./api'] },
    )

    expect(resolved.runtimes.api.planner).toBe(
      resolve(await realpath(dir), 'node_modules/@demo/pkg/planner.js'),
    )
  })
})

async function createProject(files: readonly string[]): Promise<string> {
  const dir = await createTempDir('neem-declarations-')
  for (const file of files) {
    await mkdir(resolve(dir, file, '..'), { recursive: true })
    await writeFile(resolve(dir, file), '')
  }
  return dir
}
