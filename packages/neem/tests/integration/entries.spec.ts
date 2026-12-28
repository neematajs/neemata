import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import type {
  NeemEntryInput,
  NeemRolldownOptions,
} from '../../src/shared/types.ts'
import {
  compileGraph,
  compileTargets,
  watchGraph,
} from '../../src/internal/build/compiler.ts'
import { createBuildGraph } from '../../src/internal/build/graph.ts'
import { defineRuntime } from '../../src/public/config.ts'
import { createTempDir } from '../support/temp.ts'

type Files = Record<string, unknown>

// `null` is a module that exports its own path, which tells what was built.
async function createProject(files: Files): Promise<string> {
  const root = await createTempDir('neem-entries-')
  for (const [path, content] of Object.entries(files)) {
    const file = resolve(root, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(
      file,
      content === null
        ? `export default ${JSON.stringify(path)}\n`
        : JSON.stringify(content),
    )
  }
  return root
}

function createGraph(
  root: string,
  entry: NeemEntryInput,
  rolldown?: NeemRolldownOptions,
  importer = 'neem.runtime.ts',
) {
  return createBuildGraph({
    configFile: resolve(root, 'neem.config.ts'),
    outDir: resolve(root, 'dist'),
    config: {
      runtimes: {
        api: {
          name: 'api',
          file: resolve(root, importer),
          directory: root,
          planner: './planner.ts',
          declaration: defineRuntime({
            name: 'api',
            worker: { entry, build: { rolldown } },
          }),
        },
      },
    },
  })
}

async function builtFile(file: string | undefined): Promise<string> {
  const module = await import(pathToFileURL(file!).href)
  return module.default
}

async function build(...args: Parameters<typeof createGraph>) {
  const worker = createGraph(...args).runtimes[0]!.worker!
  const [compiled] = await compileTargets([worker])
  return builtFile(compiled?.artifact.file)
}

// All code of the worker that `neem dev` starts from. It runs only with the
// patch client, so it is read instead of imported.
async function devCode(...args: Parameters<typeof createGraph>) {
  const graph = createGraph(...args)
  const { outDir } = graph.runtimes[0]!.worker!
  // Not what an earlier build in the test left there.
  await rm(outDir, { recursive: true, force: true })
  const watcher = await watchGraph({
    ...graph,
    runtimes: [],
    buildGroups: graph.buildGroups.filter(
      ({ targets }) => targets[0]?.kind === 'runtime-worker',
    ),
  })
  await watcher.close()
  const files = (await readdir(outDir)).filter((file) => file.endsWith('.js'))
  const code = files.map((file) => readFile(resolve(outDir, file), 'utf8'))
  return (await Promise.all(code)).join('\n')
}

const pkg = 'node_modules/@demo/worker'

describe('build entries', () => {
  it('finds a relative entry with or without its extension', async () => {
    const root = await createProject({ 'a.worker.ts': null, 'b.mts': null })

    expect(await build(root, './a.worker.ts')).toBe('a.worker.ts')
    expect(await build(root, './a.worker')).toBe('a.worker.ts')
    // Rolldown's own extensions leave `.mts` out.
    expect(await build(root, './b')).toBe('b.mts')
  })

  it('takes a file URL and refuses any other', async () => {
    const root = await createProject({ 'my app/worker.ts': null })

    expect(
      await build(root, pathToFileURL(resolve(root, 'my app/worker.ts'))),
    ).toBe('my app/worker.ts')
    await expect(
      build(root, new URL('https://example.com/worker.ts')),
    ).rejects.toThrow('only file: URLs are supported')
  })

  it('names the entry and the file that declares it when nothing is found', async () => {
    const root = await createProject({})

    await expect(build(root, '@demo/worker')).rejects.toThrow(
      `Failed to resolve entry [@demo/worker] from [${resolve(root, 'neem.runtime.ts')}]`,
    )
  })

  it('resolves from the file that declares the entry', async () => {
    const root = await createProject({
      'tsconfig.json': {
        include: ['src/**/*.ts'],
        compilerOptions: { paths: { '@demo/worker': ['./src/local.ts'] } },
      },
      [`${pkg}/package.json`]: { type: 'module', exports: './index.js' },
      [`${pkg}/index.js`]: null,
      'src/local.ts': null,
    })

    expect(await build(root, '@demo/worker')).toBe(`${pkg}/index.js`)
    expect(
      await build(root, '@demo/worker', undefined, 'src/neem.runtime.ts'),
    ).toBe('src/local.ts')
  })

  it('resolves with the Rolldown options and plugins of its own build', async () => {
    const root = await createProject({
      [`${pkg}/package.json`]: {
        type: 'module',
        exports: { custom: './custom.js', default: './index.js' },
      },
      [`${pkg}/custom.js`]: null,
      [`${pkg}/index.js`]: null,
      'local.ts': null,
    })
    const local = resolve(root, 'local.ts')

    expect(await build(root, '@demo/worker')).toBe(`${pkg}/index.js`)
    expect(
      await build(root, '@demo/worker', {
        resolve: { conditionNames: ['custom'] },
      }),
    ).toBe(`${pkg}/custom.js`)
    expect(
      await build(root, '@demo/worker', {
        resolve: { alias: { '@demo/worker': local } },
      }),
    ).toBe('local.ts')
    expect(
      await build(root, 'virtual-name', {
        plugins: [
          {
            name: 'test:resolve',
            resolveId: (id) => (id === 'virtual-name' ? local : null),
          },
        ],
      }),
    ).toBe('local.ts')
  })

  it('builds an entry that its own externals match', async () => {
    const root = await createProject({
      [`${pkg}/package.json`]: { type: 'module', exports: './index.js' },
      [`${pkg}/index.js`]: null,
    })
    // By specifier, and by resolved path.
    for (const external of [/^@demo\/worker/, /node_modules/]) {
      const args = [root, '@demo/worker', { external }] as const
      expect(await build(...args)).toBe(`${pkg}/index.js`)
      expect(await devCode(...args)).toContain(`"${pkg}/index.js"`)
    }
  })

  it('keeps the externals of a declaring file that the entry imports', async () => {
    const root = await createProject({
      [`${pkg}/package.json`]: { type: 'module', exports: './index.js' },
      [`${pkg}/index.js`]: null,
    })
    await writeFile(
      resolve(root, 'worker.ts'),
      "export { shared as default } from './neem.runtime.ts'\n",
    )
    await writeFile(
      resolve(root, 'neem.runtime.ts'),
      "export { default as shared } from '@demo/worker'\n",
    )
    const { worker } = createGraph(root, './worker.ts', {
      external: ['@demo/worker'],
    }).runtimes[0]!

    const [compiled] = await compileTargets([worker!])
    expect(await readFile(compiled!.artifact.file, 'utf8')).toContain(
      'from "@demo/worker"',
    )
  })

  it('builds and develops an entry that a plugin provides', async () => {
    const root = await createProject({})
    const plugin = {
      name: 'test:virtual',
      resolveId: (id: string) => (id === 'virtual:worker' ? 'provided' : null),
      load: (id: string) =>
        id === 'provided' ? "export default 'virtual'" : null,
    }

    const args = [root, 'virtual:worker', { plugins: plugin }] as const
    expect(await build(...args)).toBe('virtual')
    expect(await devCode(...args)).toContain('= "virtual"')
  })

  it('resolves a package planner with the host build options', async () => {
    const root = await createProject({
      [`${pkg}/package.json`]: {
        type: 'module',
        exports: { planner: './planner.js', default: './index.js' },
      },
      [`${pkg}/planner.js`]: null,
      [`${pkg}/index.js`]: null,
      'host.ts': null,
    })
    const graph = createBuildGraph({
      configFile: resolve(root, 'neem.config.ts'),
      outDir: resolve(root, 'dist'),
      config: {
        runtimes: {
          api: {
            name: 'api',
            file: resolve(root, 'neem.runtime.ts'),
            directory: root,
            planner: '@demo/worker',
            declaration: defineRuntime({
              name: 'api',
              host: {
                entry: './host.ts',
                build: {
                  rolldown: { resolve: { conditionNames: ['planner'] } },
                },
              },
            }),
          },
        },
      },
    })

    const { runtimes } = await compileGraph(graph)
    expect(await builtFile(runtimes[0]?.planner.artifact.file)).toBe(
      `${pkg}/planner.js`,
    )
  })
})
