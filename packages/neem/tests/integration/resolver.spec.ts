import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { rolldown } from 'rolldown'
import { describe, expect, it } from 'vitest'

import type { BuildEntryResolveOptions } from '../../src/internal/build/resolver.ts'
import type { NeemRolldownOptions } from '../../src/shared/types.ts'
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
  it('applies tsconfig customConditions', async () => {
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
    ).toBe(resolve(root, 'node_modules/@demo/worker/dev.js'))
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

  it('still finds entries through the extensions it used before', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, {
      'node_modules/@demo/worker/package.json': { main: './worker' },
      'node_modules/@demo/worker/worker.mts': '',
      'neem.runtime.ts': '',
    })

    expect(
      resolveBuildEntry(resolve(root, 'neem.runtime.ts'), '@demo/worker'),
    ).toBe(resolve(root, 'node_modules/@demo/worker/worker.mts'))
  })

  it('does not retry an ignored entry with the earlier extensions', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, {
      'tsconfig.json': {
        include: ['*.ts'],
        compilerOptions: { paths: { '@demo/worker': ['./local'] } },
      },
      'local.mts': '',
      'neem.runtime.ts': '',
    })

    expect(() =>
      resolveBuildEntry(resolve(root, 'neem.runtime.ts'), '@demo/worker', {
        resolve: { alias: { '@demo/worker': false } },
      }),
    ).toThrow('Path is ignored')
  })

  it('reads tsconfig changes made between resolutions', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    const tsconfig = (target: string) => ({
      include: ['*.ts'],
      compilerOptions: { paths: { '@demo/worker': [target] } },
    })
    await writeFiles(root, {
      'tsconfig.json': tsconfig('./first.ts'),
      'first.ts': '',
      'second.ts': '',
      'neem.runtime.ts': '',
    })
    const importer = resolve(root, 'neem.runtime.ts')

    expect(resolveBuildEntry(importer, '@demo/worker')).toBe(
      resolve(root, 'first.ts'),
    )
    await writeFiles(root, { 'tsconfig.json': tsconfig('./second.ts') })
    expect(resolveBuildEntry(importer, '@demo/worker')).toBe(
      resolve(root, 'second.ts'),
    )
  })

  it('finds a relative or absolute entry with or without its extension', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, { 'api.worker.ts': '' })
    const file = resolve(root, 'api.worker.ts')

    for (const entry of [
      './api.worker.ts',
      './api.worker',
      file,
      resolve(root, 'api.worker'),
    ]) {
      expect(resolveBuildEntry(resolve(root, 'neem.runtime.ts'), entry)).toBe(
        file,
      )
    }
  })

  it('takes a file URL and refuses any other', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, { 'my worker.ts': '' })
    const importer = resolve(root, 'neem.runtime.ts')
    const file = resolve(root, 'my worker.ts')

    expect(resolveBuildEntry(importer, pathToFileURL(file))).toBe(file)
    expect(() =>
      resolveBuildEntry(importer, new URL('https://example.com/worker.ts')),
    ).toThrow('only file: URLs are supported')
  })

  it('names a symlinked entry by its real path, unless the build keeps symlinks', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, { 'real/worker.ts': '' })
    await symlink(
      resolve(root, 'real'),
      resolve(root, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const importer = resolve(root, 'neem.runtime.ts')
    const linked = resolve(root, 'linked/worker.ts')

    for (const entry of ['./linked/worker.ts', linked, pathToFileURL(linked)]) {
      expect(resolveBuildEntry(importer, entry)).toBe(
        resolve(root, 'real/worker.ts'),
      )
      expect(
        resolveBuildEntry(importer, entry, { resolve: { symlinks: false } }),
      ).toBe(linked)
    }
  })

  it('applies the resolve and tsconfig options of the build', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    const pkg = 'node_modules/@demo/worker'
    await writeFiles(root, {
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
      [`${pkg}/custom.js`]: '',
      [`${pkg}/dev.js`]: '',
      [`${pkg}/index.js`]: '',
      'neem.runtime.ts': '',
    })
    const pick = (options?: BuildEntryResolveOptions) =>
      resolveBuildEntry(
        resolve(root, 'neem.runtime.ts'),
        '@demo/worker',
        options,
      )

    expect(pick()).toBe(resolve(root, pkg, 'dev.js'))
    expect(pick({ tsconfig: false })).toBe(resolve(root, pkg, 'index.js'))
    expect(pick({ resolve: { conditionNames: ['custom'] } })).toBe(
      resolve(root, pkg, 'custom.js'),
    )
  })

  it('leaves the plugins and externals of the build out of it', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, {
      'node_modules/@demo/worker/package.json': { exports: './index.js' },
      'node_modules/@demo/worker/index.js': '',
    })
    const options: NeemRolldownOptions = {
      external: ['@demo/worker'],
      plugins: {
        name: 'test:externalize',
        resolveId: (id) => ({ id, external: true }),
      },
    }

    expect(
      resolveBuildEntry(
        resolve(root, 'neem.runtime.ts'),
        '@demo/worker',
        options,
      ),
    ).toBe(resolve(root, 'node_modules/@demo/worker/index.js'))
  })

  it('falls back to the earlier extensions unless the build sets its own', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, { 'local.mts': '', 'data.node': '' })
    const importer = resolve(root, 'neem.runtime.ts')

    expect(resolveBuildEntry(importer, './local')).toBe(
      resolve(root, 'local.mts'),
    )
    expect(resolveBuildEntry(importer, './data')).toBe(
      resolve(root, 'data.node'),
    )
    expect(() =>
      resolveBuildEntry(importer, './local', {
        resolve: { extensions: ['.ts'] },
      }),
    ).toThrow(`Failed to resolve entry [./local] from [${importer}]`)
  })

  it('says why an entry names no file', async () => {
    const root = await realpath(await createTempDir('neem-resolver-'))
    await writeFiles(root, {
      'node_modules/@demo/worker/package.json': { exports: './index.js' },
      'node_modules/@demo/worker/index.js': '',
    })
    const importer = resolve(root, 'neem.runtime.ts')

    expect(() => resolveBuildEntry(importer, './missing.ts')).toThrow(
      `Failed to resolve entry [./missing.ts] from [${importer}]: Cannot find module`,
    )
    expect(() => resolveBuildEntry(importer, '@demo/worker/sub')).toThrow(
      '"./sub" is not exported under the conditions',
    )
    expect(() =>
      resolveBuildEntry(importer, '@demo/worker', {
        tsconfig: './missing.json',
      }),
    ).toThrow('Tsconfig not found')
  })
})

// Each case resolves `@demo/worker` with Neem and bundles an import of it with
// Rolldown under the same options; both must pick the same file. Files listed
// as `null` are modules that export their own path.
describe('resolveBuildEntry matches Rolldown', () => {
  const pkg = 'node_modules/@demo/worker'
  const cases: {
    name: string
    options?: BuildEntryResolveOptions
    files: Record<string, unknown>
  }[] = [
    {
      name: 'module export condition',
      files: {
        [`${pkg}/package.json`]: {
          exports: { module: './esm.js', default: './cjs.js' },
        },
        [`${pkg}/esm.js`]: null,
        [`${pkg}/cjs.js`]: null,
      },
    },
    {
      name: 'module field without main',
      files: {
        [`${pkg}/package.json`]: { module: './esm.js' },
        [`${pkg}/esm.js`]: null,
        [`${pkg}/index.js`]: null,
      },
    },
    {
      name: 'conditionNames override',
      options: { resolve: { conditionNames: ['worker'] } },
      files: {
        [`${pkg}/package.json`]: {
          exports: { worker: './worker.js', module: './esm.js' },
        },
        [`${pkg}/worker.js`]: null,
        [`${pkg}/esm.js`]: null,
      },
    },
    {
      name: 'conditionNames override keeps import',
      options: { resolve: { conditionNames: ['worker'] } },
      files: {
        [`${pkg}/package.json`]: {
          exports: { import: './esm.js', worker: './worker.js' },
        },
        [`${pkg}/worker.js`]: null,
        [`${pkg}/esm.js`]: null,
      },
    },
    {
      name: 'mainFields override',
      options: { resolve: { mainFields: ['module', 'main'] } },
      files: {
        [`${pkg}/package.json`]: { main: './index.js', module: './esm.js' },
        [`${pkg}/index.js`]: null,
        [`${pkg}/esm.js`]: null,
      },
    },
    {
      name: '.mjs main with only a .mts source',
      files: {
        [`${pkg}/package.json`]: { main: './index.mjs' },
        [`${pkg}/index.mts`]: null,
      },
    },
    {
      name: 'alias',
      options: { resolve: { alias: { '@demo/worker': '<root>/local.js' } } },
      files: {
        [`${pkg}/package.json`]: { main: './index.js' },
        [`${pkg}/index.js`]: null,
        'local.js': null,
      },
    },
    {
      name: 'wildcard alias',
      options: { resolve: { alias: { '@demo/*': '<root>/local/*' } } },
      files: {
        [`${pkg}/package.json`]: { main: './index.js' },
        [`${pkg}/index.js`]: null,
        'local/worker.js': null,
      },
    },
    {
      name: 'chained aliases',
      options: {
        resolve: {
          alias: {
            '@demo/worker': '@demo/other',
            '@demo/other': '<root>/second.js',
          },
        },
      },
      files: {
        [`${pkg}/package.json`]: { main: './index.js' },
        [`${pkg}/index.js`]: null,
        'node_modules/@demo/other/package.json': { main: './index.js' },
        'node_modules/@demo/other/index.js': null,
        'second.js': null,
      },
    },
    {
      name: 'extension alias key without a dot',
      options: { resolve: { extensionAlias: { js: ['.mts'] } } },
      files: {
        [`${pkg}/package.json`]: { main: './index.js' },
        [`${pkg}/index.js`]: null,
        [`${pkg}/index.mts`]: null,
      },
    },
    {
      name: 'extension alias keys with and without a dot',
      options: {
        resolve: { extensionAlias: { js: ['.mts'], '.js': ['.ts'] } },
      },
      files: {
        [`${pkg}/package.json`]: { main: './index.js' },
        [`${pkg}/index.js`]: null,
        [`${pkg}/index.mts`]: null,
        [`${pkg}/index.ts`]: null,
      },
    },
    {
      name: 'tsconfig disabled',
      options: { tsconfig: false },
      files: {
        'tsconfig.json': {
          include: ['*.ts'],
          compilerOptions: { paths: { '@demo/worker': ['./local.js'] } },
        },
        [`${pkg}/package.json`]: { main: './index.js' },
        [`${pkg}/index.js`]: null,
        'local.js': null,
      },
    },
    {
      name: 'tsconfig path with project references',
      options: { tsconfig: '<root>/tsconfig.json' },
      files: {
        'tsconfig.json': { files: [], references: [{ path: './src' }] },
        'src/tsconfig.json': {
          include: ['*.ts'],
          compilerOptions: { paths: { '@demo/worker': ['./local.js'] } },
        },
        [`${pkg}/package.json`]: { main: './index.js' },
        [`${pkg}/index.js`]: null,
        'src/local.js': null,
      },
    },
  ]

  for (const { name, options, files } of cases) {
    it(name, async () => {
      const root = await realpath(await createTempDir('neem-resolver-'))
      const modules = Object.keys(files).filter((file) => files[file] === null)
      const entryDir =
        'tsconfig.json' in files && 'src/tsconfig.json' in files ? 'src' : '.'
      const entryFile = resolve(root, entryDir, 'entry.ts')
      await writeFiles(root, {
        ...files,
        ...Object.fromEntries(
          modules.map((file) => [
            file,
            `export default ${JSON.stringify(file)}\n`,
          ]),
        ),
      })
      await writeFiles(root, {
        [relative(root, entryFile)]:
          'import file from "@demo/worker"\nconsole.log(file)\n',
      })
      const resolved: BuildEntryResolveOptions | undefined = options
        ? JSON.parse(JSON.stringify(options).replaceAll('<root>', root))
        : undefined

      const entry = resolveBuildEntry(entryFile, '@demo/worker', resolved)
      const bundle = await rolldown({
        input: entryFile,
        cwd: root,
        platform: 'node',
        logLevel: 'silent',
        ...resolved,
      })
      const { output } = await bundle.generate({ format: 'esm' })
      await bundle.close()
      const bundled = modules.filter((file) =>
        output[0].code.includes(JSON.stringify(file)),
      )

      expect(bundled).toEqual([relative(root, String(entry))])
    })
  }
})
