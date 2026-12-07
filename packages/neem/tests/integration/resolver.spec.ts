import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { resolveBuildEntry } from '../../src/internal/build/resolver.ts'
import { createTempDir } from '../support/temp.ts'

async function writeFiles(root: string, files: Record<string, unknown>) {
  for (const [path, content] of Object.entries(files)) {
    const file = resolve(root, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(
      file,
      typeof content === 'string' ? content : JSON.stringify(content),
    )
  }
}

// Entries follow Rolldown's tsconfig handling, not standalone oxc-resolver 11.25.
describe('resolveBuildEntry', () => {
  it('ignores tsconfig customConditions', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, {
      'tsconfig.json': {
        include: ['*.ts'],
        compilerOptions: { customConditions: ['development'] },
      },
      'node_modules/@demo/worker/package.json': {
        name: '@demo/worker',
        type: 'module',
        exports: { development: './dev.js', default: './index.js' },
      },
      'node_modules/@demo/worker/index.js': '',
      'node_modules/@demo/worker/dev.js': '',
      'neem.runtime.ts': '',
    })

    expect(
      resolveBuildEntry(resolve(root, 'neem.runtime.ts'), '@demo/worker'),
    ).toBe(resolve(root, 'node_modules/@demo/worker/index.js'))
  })

  it('applies tsconfig paths only to files the tsconfig includes', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, {
      'tsconfig.json': {
        include: ['src/**/*.ts'],
        compilerOptions: {
          paths: { '@demo/worker': ['./src/local-worker.ts'] },
        },
      },
      'node_modules/@demo/worker/package.json': {
        name: '@demo/worker',
        type: 'module',
        exports: './index.js',
      },
      'node_modules/@demo/worker/index.js': '',
      'src/local-worker.ts': '',
      'src/neem.runtime.ts': '',
      'neem.runtime.ts': '',
    })

    expect(
      resolveBuildEntry(resolve(root, 'neem.runtime.ts'), '@demo/worker'),
    ).toBe(resolve(root, 'node_modules/@demo/worker/index.js'))
    expect(
      resolveBuildEntry(resolve(root, 'src/neem.runtime.ts'), '@demo/worker'),
    ).toBe(resolve(root, 'src/local-worker.ts'))
  })
})
