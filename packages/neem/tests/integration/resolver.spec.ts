import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { NeemRolldownOptions } from '../../src/shared/types.ts'
import { resolveEntry } from '../../src/internal/build/resolver.ts'
import { createTempDir } from '../support/temp.ts'

// `null` is an empty module.
async function createProject(files: Record<string, unknown>) {
  const root = await realpath(await createTempDir('neem-resolver-'))
  for (const [path, content] of Object.entries(files)) {
    const file = resolve(root, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content === null ? '' : JSON.stringify(content))
  }
  return root
}

const pkg = 'node_modules/@demo/worker'

describe('resolveEntry', () => {
  it('finds a relative entry with or without its extension', async () => {
    const root = await createProject({ 'api.worker.ts': null })
    const importer = resolve(root, 'neem.runtime.ts')

    for (const entry of ['./api.worker.ts', './api.worker']) {
      expect(await resolveEntry(entry, importer)).toBe(
        resolve(root, 'api.worker.ts'),
      )
    }
  })

  it('takes a file URL and refuses any other', async () => {
    const root = await createProject({ 'my worker.ts': null })
    const file = resolve(root, 'my worker.ts')

    expect(
      await resolveEntry(pathToFileURL(file), resolve(root, 'neem.runtime.ts')),
    ).toBe(file)
    await expect(
      resolveEntry(
        new URL('https://example.com/worker.ts'),
        resolve(root, 'neem.runtime.ts'),
      ),
    ).rejects.toThrow('only file: URLs are supported')
  })

  it('names a symlinked entry by its real path, as Rolldown does', async () => {
    const root = await createProject({ 'real/worker.ts': null })
    await symlink(
      resolve(root, 'real'),
      resolve(root, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const linked = resolve(root, 'linked/worker.ts')

    for (const entry of [linked, pathToFileURL(linked)]) {
      expect(await resolveEntry(entry, resolve(root, 'neem.runtime.ts'))).toBe(
        resolve(root, 'real/worker.ts'),
      )
    }
  })

  it('resolves as an import of the file that declares the entry', async () => {
    const root = await createProject({
      'tsconfig.json': {
        include: ['src/**/*.ts'],
        compilerOptions: { paths: { '@demo/worker': ['./src/local.ts'] } },
      },
      [`${pkg}/package.json`]: { exports: './index.js' },
      [`${pkg}/index.js`]: null,
      'src/local.ts': null,
      'src/neem.runtime.ts': null,
      'neem.runtime.ts': null,
    })

    // The root file is outside the tsconfig, so its paths do not apply.
    expect(
      await resolveEntry('@demo/worker', resolve(root, 'neem.runtime.ts')),
    ).toBe(resolve(root, pkg, 'index.js'))
    expect(
      await resolveEntry('@demo/worker', resolve(root, 'src/neem.runtime.ts')),
    ).toBe(resolve(root, 'src/local.ts'))
  })

  it('applies the resolve and tsconfig options of the build', async () => {
    const root = await createProject({
      'tsconfig.json': {
        include: ['*.ts'],
        compilerOptions: { customConditions: ['development'] },
      },
      [`${pkg}/package.json`]: {
        exports: {
          custom: './custom.js',
          development: './dev.js',
          default: './index.js',
        },
      },
      [`${pkg}/custom.js`]: null,
      [`${pkg}/dev.js`]: null,
      [`${pkg}/index.js`]: null,
      'neem.runtime.ts': null,
    })
    const importer = resolve(root, 'neem.runtime.ts')
    const pick = (options?: Parameters<typeof resolveEntry>[2]) =>
      resolveEntry('@demo/worker', importer, options)

    expect(await pick()).toBe(resolve(root, pkg, 'dev.js'))
    expect(await pick({ tsconfig: false })).toBe(resolve(root, pkg, 'index.js'))
    expect(await pick({ resolve: { conditionNames: ['custom'] } })).toBe(
      resolve(root, pkg, 'custom.js'),
    )
  })

  it('leaves the plugins and externals of the build out of it', async () => {
    const root = await createProject({
      [`${pkg}/package.json`]: { exports: './index.js' },
      [`${pkg}/index.js`]: null,
    })
    const options: NeemRolldownOptions = {
      external: ['@demo/worker'],
      plugins: {
        name: 'test:externalize',
        resolveId: (id) => ({ id, external: true }),
      },
    }

    expect(
      await resolveEntry(
        '@demo/worker',
        resolve(root, 'neem.runtime.ts'),
        options,
      ),
    ).toBe(resolve(root, pkg, 'index.js'))
  })

  it('falls back to the extensions Rolldown leaves out, unless the build sets its own', async () => {
    const root = await createProject({
      'tsconfig.json': {
        include: ['*.ts'],
        compilerOptions: { paths: { '@demo/worker': ['./local'] } },
      },
      'local.mts': null,
      'data.json': {},
      'neem.runtime.ts': null,
    })
    const importer = resolve(root, 'neem.runtime.ts')

    expect(await resolveEntry('@demo/worker', importer)).toBe(
      resolve(root, 'local.mts'),
    )
    expect(await resolveEntry('./data', importer)).toBe(
      resolve(root, 'data.json'),
    )
    await expect(
      resolveEntry('@demo/worker', importer, {
        resolve: { extensions: ['.ts'] },
      }),
    ).rejects.toThrow(
      `Failed to resolve entry [@demo/worker] from [${importer}]`,
    )
  })

  it('says why an entry names no file', async () => {
    const root = await createProject({
      [`${pkg}/package.json`]: { exports: './index.js' },
      [`${pkg}/index.js`]: null,
    })
    const importer = resolve(root, 'neem.runtime.ts')

    await expect(resolveEntry('@demo/worker/sub', importer)).rejects.toThrow(
      'is not defined by "exports"',
    )
    await expect(
      resolveEntry('@demo/worker', importer, { tsconfig: './missing.json' }),
    ).rejects.toThrow('Tsconfig not found')
    await expect(
      resolveEntry('@demo/worker', importer, {
        resolve: { alias: { '@demo/worker': false } },
      }),
    ).rejects.toThrow('The build ignores it')
  })
})
