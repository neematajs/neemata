import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'

import { rolldown } from 'rolldown'
import { describe, expect, it } from 'vitest'

import type { BuildEntryResolveOptions } from '../../src/internal/build/resolver.ts'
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

// Each case resolves `@demo/worker` with Neem and bundles an import of it with
// Rolldown under the same options; both must pick the same file. Every file a
// case can pick exports its own path.
describe('resolveBuildEntry matches Rolldown', () => {
  const cases: {
    name: string
    options?: BuildEntryResolveOptions
    files: Record<string, unknown>
  }[] = [
    {
      name: 'module export condition',
      files: {
        'node_modules/@demo/worker/package.json': {
          exports: { module: './esm.js', default: './cjs.js' },
        },
      },
    },
    {
      name: 'module field without main',
      files: {
        'node_modules/@demo/worker/package.json': { module: './esm.js' },
      },
    },
    {
      name: 'conditionNames override',
      options: { resolve: { conditionNames: ['worker', 'default'] } },
      files: {
        'node_modules/@demo/worker/package.json': {
          exports: { worker: './worker.js', default: './index.js' },
        },
      },
    },
    {
      name: 'mainFields override',
      options: { resolve: { mainFields: ['module', 'main'] } },
      files: {
        'node_modules/@demo/worker/package.json': {
          main: './index.js',
          module: './esm.js',
        },
      },
    },
    {
      name: 'alias',
      options: { resolve: { alias: { '@demo/worker': '<root>/local.js' } } },
      files: {
        'node_modules/@demo/worker/package.json': { main: './index.js' },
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
        'node_modules/@demo/worker/package.json': { main: './index.js' },
      },
    },
  ]

  for (const { name, options, files } of cases) {
    it(name, async () => {
      const root = await realpath(await createTempDir('neem-resolver-'))
      const candidates = [
        'node_modules/@demo/worker/index.js',
        'node_modules/@demo/worker/esm.js',
        'node_modules/@demo/worker/cjs.js',
        'node_modules/@demo/worker/worker.js',
        'local.js',
      ]
      await writeFiles(root, {
        ...Object.fromEntries(
          candidates.map((file) => [
            file,
            `export default ${JSON.stringify(file)}\n`,
          ]),
        ),
        ...files,
        'entry.ts': 'import file from "@demo/worker"\nconsole.log(file)\n',
      })
      const resolved: BuildEntryResolveOptions | undefined = options
        ? JSON.parse(JSON.stringify(options).replaceAll('<root>', root))
        : undefined

      const entry = resolveBuildEntry(
        resolve(root, 'entry.ts'),
        '@demo/worker',
        resolved,
      )
      const bundle = await rolldown({
        input: resolve(root, 'entry.ts'),
        cwd: root,
        platform: 'node',
        logLevel: 'silent',
        ...resolved,
      })
      const { output } = await bundle.generate({ format: 'esm' })
      await bundle.close()
      const bundled = candidates.filter((file) =>
        output[0].code.includes(JSON.stringify(file)),
      )

      expect(bundled).toEqual([relative(root, String(entry))])
    })
  }
})
