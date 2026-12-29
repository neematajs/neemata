import { EventEmitter } from 'node:events'
import {
  link,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { basename, resolve } from 'node:path'

import type { BuildOptions, RolldownOptions } from 'rolldown'
import { createFuture } from '@nmtjs/common'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { BuildTarget } from '../../src/internal/build/graph.ts'
import type {
  NeemBuildConfig,
  NeemBuildContext,
  NeemRolldownPlugin,
} from '../../src/shared/types.ts'
import {
  compileGraph,
  compileTargets,
  watchGraph,
  watchTargets,
} from '../../src/internal/build/compiler.ts'
import { createBuildGraph } from '../../src/internal/build/graph.ts'
import { DEFAULT_PROD_MINIFY } from '../../src/internal/build/infra.ts'
import { resolveGraphEntries } from '../../src/internal/build/resolver.ts'
import { raceWithTimeout } from '../../src/internal/utils.ts'
import { defineRuntime } from '../../src/public/config.ts'
import { createTempDir } from '../support/temp.ts'

// Builds are real; the spy records the options Neem hands Rolldown. Watchers
// are replaced, so a test decides when they report.
const rolldownMock = vi.hoisted(() => ({ build: vi.fn(), watch: vi.fn() }))
// The DevEngine stays real; the spy records the options Neem hands it.
const devSpy = vi.hoisted(() => ({ dev: vi.fn() }))

vi.mock('rolldown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('rolldown')>()
  rolldownMock.build.mockImplementation(actual.build)
  return { ...actual, ...rolldownMock }
})
vi.mock('rolldown/experimental', async (importOriginal) => {
  const actual = await importOriginal<typeof import('rolldown/experimental')>()
  devSpy.dev.mockImplementation(actual.dev)
  return { ...actual, dev: devSpy.dev }
})

beforeEach(() => {
  rolldownMock.build.mockClear()
  rolldownMock.watch.mockReset()
  devSpy.dev.mockClear()
})

// On macOS, Rolldown (1.2.11) restarts its FSEvents stream after every rebuild,
// even when no watched path changed, and a write landing in that gap is never
// reported. Its poll watcher (1.2.14) has a gap too: `run()` resolves once the
// files are registered, but each poll thread reads their first state only on
// its next scan, and a write before that scan becomes the state it compares
// against. Write until the engine reports so these cases test Neem, not those
// races.
async function editUntilReported(
  file: string,
  content: string,
  reported: () => Promise<unknown>,
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    await writeFile(file, `${content}${'\n'.repeat(attempt)}`)
    const result = await raceWithTimeout(reported(), 1_500)
    if (!result.timedOut) return result.value
    if (attempt >= 8) throw new Error(`DevEngine never reported ${file}`)
  }
}

// These drive a real DevEngine through file-system events, whose latency
// under a loaded machine exceeds the default test timeout.
const DEV_ENGINE_TEST_TIMEOUT_MS = 20_000

describe('Neem compiler', () => {
  it('bundles host infrastructure even when application externals include its runtime', async () => {
    const target = await createTarget()
    target.bundleDependencies = true
    target.artifact.rolldown = { external: () => true }
    await compileTargets([target])

    const options = rolldownMock.build.mock.calls[0]?.[0] as BuildOptions
    expect(isExternal(options.external, 'effect/Effect')).toBe(false)
    expect(isExternal(options.external, '@nmtjs/neem/host')).toBe(false)
  })

  it('matches runtime builtins and declarative application externals', async () => {
    const target = await createTarget()
    target.artifact.rolldown = { external: ['pg', /^@aws-sdk\//] }
    await compileTargets([target])

    const options = rolldownMock.build.mock.calls[0]?.[0] as BuildOptions
    expect(isExternal(options.external, 'node:fs')).toBe(true)
    expect(isExternal(options.external, 'fs')).toBe(true)
    expect(isExternal(options.external, 'pg')).toBe(true)
    expect(isExternal(options.external, '@aws-sdk/client-s3')).toBe(true)
    expect(isExternal(options.external, 'effect/Effect')).toBe(false)
  })

  it('keeps an application external function and short-circuits builtins before calling it', async () => {
    const target = await createTarget()
    const matcher = vi.fn((id: string) => id === 'pg')
    target.artifact.rolldown = { external: matcher }
    await compileTargets([target])
    // The build itself asks about the resolved entry.
    matcher.mockClear()

    const options = rolldownMock.build.mock.calls[0]?.[0] as BuildOptions
    expect(isExternal(options.external, 'node:fs')).toBe(true)
    expect(isExternal(options.external, 'fs')).toBe(true)
    expect(matcher).not.toHaveBeenCalled()
    expect(isExternal(options.external, 'pg')).toBe(true)
    expect(isExternal(options.external, 'effect/Effect')).toBe(false)
    expect(matcher).toHaveBeenCalledTimes(2)
  })

  it('filters the native addon loader to .node modules', async () => {
    const target = await createTarget()
    await compileTargets([target])

    const options = rolldownMock.build.mock.calls[0]?.[0] as BuildOptions
    const plugin = normalizePluginOptions(options.plugins).find(
      (plugin) => isRecord(plugin) && plugin.name === 'neem:native-addon',
    )
    const load = isRecord(plugin) ? plugin.load : undefined
    if (!isRecord(load)) throw new Error('Missing filtered load hook')
    const filter = load.filter as { id: RegExp }
    expect(filter.id.test('/app/node_modules/pkg/addon.node')).toBe(true)
    expect(filter.id.test('/app/src/index.ts')).toBe(false)
  })

  it('leaves dependency code out of maps unless it is included, or there is no map file', async () => {
    const unmapped = async (edit: (target: BuildTarget) => void) => {
      const target = await createTarget()
      edit(target)
      await compileTargets([target])
      const options = rolldownMock.build.mock.lastCall?.[0] as BuildOptions
      return normalizePluginOptions(options.plugins).some(
        (plugin) =>
          isRecord(plugin) && plugin.name === 'neem:unmapped-dependencies',
      )
    }

    expect(await unmapped(() => {})).toBe(true)
    expect(
      await unmapped((target) => {
        target.artifact.sourcemapDependencies = 'include'
      }),
    ).toBe(false)
    for (const sourcemap of [false, 'inline'] as const) {
      expect(
        await unmapped((target) => {
          target.artifact.rolldown = { output: { sourcemap } }
        }),
      ).toBe(false)
    }
  })

  it('fails only once no other bundle still writes', async () => {
    const root = await createTempDir('neem-compiler-')
    await writeRuntimeFiles(root)
    const graph = await createCompilerGraph(root)
    const writing = createFuture<void>()
    let written = 0
    const build = rolldownMock.build.getMockImplementation()!
    onTestFinished(() => void rolldownMock.build.mockImplementation(build))
    rolldownMock.build.mockImplementation(async ({ input }: BuildOptions) => {
      if (input === graph.runtimes[0].planner.artifact.entry) {
        throw new Error('planner is broken')
      }
      await writing.promise
      written++
      throw new Error('late')
    })
    const compiling = compileGraph(graph)
    const settled = vi.fn()
    compiling.then(settled, settled)

    await vi.waitUntil(() => rolldownMock.build.mock.calls.length === 4)
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).not.toHaveBeenCalled()

    writing.resolve()
    await expect(compiling).rejects.toThrow('planner is broken')
    expect(written).toBe(3)
  })

  it('builds each runtime entry with the resolve options of its own artifact', async () => {
    const root = await createTempDir('neem-compiler-')
    const pkg = resolve(root, 'node_modules/demo')
    await mkdir(pkg, { recursive: true })
    await writeFile(
      resolve(pkg, 'package.json'),
      JSON.stringify({
        type: 'module',
        exports: { worker: './worker.js', host: './host.js' },
      }),
    )
    for (const name of ['worker', 'host']) {
      await writeFile(resolve(pkg, `${name}.js`), `export default '${name}'\n`)
    }
    const conditions = (name: string) => ({
      entry: 'demo',
      build: { rolldown: { resolve: { conditionNames: [name] } } },
    })
    const graph = await resolveGraphEntries(
      createBuildGraph({
        configFile: resolve(root, 'neem.config.ts'),
        outDir: resolve(root, 'dist'),
        config: {
          runtimes: {
            api: {
              name: 'api',
              file: resolve(root, 'neem.runtime.ts'),
              directory: root,
              planner: 'demo',
              declaration: defineRuntime({
                name: 'api',
                worker: conditions('worker'),
                host: conditions('host'),
              }),
            },
          },
        },
      }),
    )

    const [runtime] = (await compileGraph(graph)).runtimes
    const built = async (file: string) => (await import(file)).default

    expect(await built(runtime!.worker!.artifact.file)).toBe('worker')
    expect(await built(runtime!.host!.artifact.file)).toBe('host')
    // The planner builds with the host's options.
    expect(await built(runtime!.planner.artifact.file)).toBe('host')
  })

  it('reports an entry under the name a plugin gave its file', async () => {
    const target = await createTarget()
    target.artifact.rolldown = {
      plugins: {
        name: 'test:rename',
        generateBundle: {
          order: 'post',
          handler(_options, bundle) {
            for (const chunk of Object.values(bundle)) {
              if (chunk.type === 'chunk') chunk.fileName = 'renamed.js'
            }
          },
        },
      },
    }

    const [compiled] = await compileTargets([target])

    expect(compiled?.artifact.file).toBe(resolve(target.outDir, 'renamed.js'))
  })

  it('compiles infra targets with one multi-entry rolldown build', async () => {
    const root = await createTempDir('neem-compiler-')
    await writeRuntimeFiles(root)
    const graph = await createCompilerGraph(root)
    const compiled = await compileGraph(graph)

    expect(rolldownMock.build).toHaveBeenCalledTimes(4)
    const infraOptions = findInfraOptions(rolldownMock.build.mock.calls)
    expect(Object.keys(infraOptions.input ?? {})).toEqual([
      'start',
      'worker-entry',
      'runner-entry',
    ])
    expect(infraOptions.output).toMatchObject({
      dir: resolve(root, 'dist/runtime'),
      entryFileNames: '[name].js',
      minify: DEFAULT_PROD_MINIFY,
    })
    expect(infraOptions.treeshake).toBeUndefined()
    // Infra relies on Rolldown's natural chunking rather than a catch-all
    // node_modules group so host-only code stays out of worker/runner threads.
    expect(getCodeSplittingGroups(infraOptions)).toEqual([])
    expect(compiled.targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: graph.startEntry,
          artifact: expect.objectContaining({
            file: resolve(root, 'dist/runtime/start.js'),
          }),
        }),
        expect.objectContaining({
          target: graph.workerEntry,
          artifact: expect.objectContaining({
            file: resolve(root, 'dist/runtime/worker-entry.js'),
          }),
        }),
        expect.objectContaining({
          target: graph.hostRunnerEntry,
          artifact: expect.objectContaining({
            file: resolve(root, 'dist/runtime/runner-entry.js'),
          }),
        }),
      ]),
    )
  })

  it('minifies an artifact by default', async () => {
    const target = await createTarget()

    await compileTargets([target])
    const options = rolldownMock.build.mock.calls[0]?.[0] as BuildOptions

    expect(options.treeshake).toBeUndefined()
    expect(options.output).toMatchObject({ minify: DEFAULT_PROD_MINIFY })
  })

  it('defaults user targets to unminified in watch mode and honors explicit minify overrides', async () => {
    const target = await createTarget()
    rolldownMock.watch.mockReturnValue(createWatcher())

    watchTargets([target])
    const watchOptions = rolldownMock.watch.mock.calls[0]?.[0] as BuildOptions
    expect(watchOptions.output).toMatchObject({ minify: false })

    target.artifact.rolldown = { output: { minify: false } }
    await compileTargets([target])
    const buildOptions = rolldownMock.build.mock.calls[0]?.[0] as BuildOptions
    expect(buildOptions.output).toMatchObject({ minify: false })
  })

  it('appends default deps chunk group after user chunk groups', async () => {
    const target = await createTarget()
    const localGroup = { name: 'local', test: /perf-large-ts-modules/ }
    target.artifact.chunks = { groups: [localGroup] }

    await compileTargets([target])

    const options = rolldownMock.build.mock.calls[0]?.[0] as BuildOptions
    expect(options.output).toMatchObject({
      codeSplitting: {
        groups: [
          localGroup,
          { name: 'deps', test: /node_modules/, entriesAware: true },
        ],
      },
    })
  })

  it('lets a user deps chunk group replace the default deps group', async () => {
    const target = await createTarget()
    const depsGroup = { name: 'deps', test: /node_modules\/zod/ }
    target.artifact.chunks = { groups: [depsGroup] }

    await compileTargets([target])

    const options = rolldownMock.build.mock.calls[0]?.[0] as BuildOptions
    expect(options.output).toMatchObject({
      codeSplitting: { groups: [depsGroup] },
    })
  })

  it('disables code splitting when chunks is false', async () => {
    const target = await createTarget()
    target.artifact.chunks = false

    await compileTargets([target])

    const options = rolldownMock.build.mock.calls[0]?.[0] as BuildOptions
    expect((options.output as { codeSplitting?: unknown }).codeSplitting).toBe(
      undefined,
    )
  })

  it.each(['plugin-entry', 'logger'] as const)(
    'emits a watched %s target under hashed names and keeps splitting it',
    async (kind) => {
      const target = { ...(await createTarget()), kind }
      rolldownMock.watch.mockReturnValue(createWatcher())

      watchTargets([target])

      const watched = rolldownMock.watch.mock.calls[0]?.[0] as BuildOptions
      // The dev host imports these in-process; a changed build needs a new path.
      expect(watched.output).toMatchObject({
        entryFileNames: '[name]-[hash].js',
        chunkFileNames: '[name]-[hash].js',
        codeSplitting: { groups: [{ name: 'deps', test: /node_modules/ }] },
      })
    },
  )

  it('keeps stable names for watched targets that start in a fresh thread', async () => {
    const target = await createTarget()
    rolldownMock.watch.mockReturnValue(createWatcher())

    watchTargets([target])

    const watched = rolldownMock.watch.mock.calls[0]?.[0] as BuildOptions
    expect(watched.output).toMatchObject({
      entryFileNames: '[name].js',
      chunkFileNames: '[name].js',
    })
  })

  it('keeps splitting watched targets that each start in a fresh thread', async () => {
    const target = await createTarget()
    rolldownMock.watch.mockReturnValue(createWatcher())

    watchTargets([target])

    const watched = rolldownMock.watch.mock.calls[0]?.[0] as BuildOptions
    expect(watched.output).toMatchObject({
      codeSplitting: { groups: [{ name: 'deps', test: /node_modules/ }] },
    })
  })

  it('uses the watcher initial build as ready output', async () => {
    const target = await createTarget()
    const watcher = createWatcher()
    rolldownMock.watch.mockReturnValue(watcher)

    const targetWatcher = watchTargets([target])
    const watchOptions = rolldownMock.watch.mock.calls[0]?.[0] as BuildOptions
    await buildWatched(watchOptions)

    const initialResult = { close: vi.fn(async () => {}) }
    watcher.emit('event', { code: 'BUNDLE_END', result: initialResult })
    watcher.emit('event', { code: 'END' })

    const [compiled] = await targetWatcher.ready

    expect(rolldownMock.build).not.toHaveBeenCalled()
    expect(compiled?.artifact.file).toBe(resolve(target.outDir, 'worker.js'))
    expect(initialResult.close).toHaveBeenCalledTimes(1)
  })

  it('reports a failed first watch build once', async () => {
    const watcher = createWatcher()
    rolldownMock.watch.mockReturnValue(watcher)
    // Also when reporting it fails.
    const onError = vi.fn(() => {
      throw new Error('reporter failed')
    })
    const { ready } = watchTargets([await createTarget()], { onError })
    const failure = new Error('broken source')

    // Rolldown ends a failed build too.
    watcher.emit('event', { code: 'ERROR', error: failure })
    watcher.emit('event', { code: 'END' })

    await expect(ready).rejects.toBe(failure)
    expect(onError.mock.calls).toEqual([[failure]])
  })

  it('fails a watch build whose entry was not written', async () => {
    const watcher = createWatcher()
    rolldownMock.watch.mockReturnValue(watcher)
    const onError = vi.fn()
    const { ready } = watchTargets([await createTarget()], { onError })

    watcher.emit('event', { code: 'END' })

    await expect(ready).rejects.toThrow('emitted no entry')
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it(
    'reports a rebuild that writes no entry, and recovers with the next edit',
    async () => {
      const { watch } =
        await vi.importActual<typeof import('rolldown')>('rolldown')
      rolldownMock.watch.mockImplementation(watch)
      const target = await createTarget()
      const entry = String(target.artifact.entry)
      await writeFile(entry, "export default 'first'\n")
      target.artifact.rolldown = {
        plugins: [
          {
            name: 'test:drop-entry',
            generateBundle(_options, bundle) {
              for (const [name, chunk] of Object.entries(bundle)) {
                if (chunk.type === 'chunk' && chunk.code.includes('dropped')) {
                  delete bundle[name]
                }
              }
            },
          },
        ],
      }
      let reported = createFuture<string>()
      const watcher = watchTargets([target], {
        onRebuild: async ({ compiled }) =>
          reported.resolve(await readFile(compiled[0]!.artifact.file, 'utf8')),
        onError: (error) => reported.resolve(error.message),
      })
      const edit = (value: string) => {
        reported = createFuture<string>()
        return editUntilReported(
          entry,
          `export default '${value}'`,
          () => reported.promise,
        )
      }
      try {
        const [first] = await watcher.ready
        expect(await readFile(first!.artifact.file, 'utf8')).toContain('first')
        expect(await edit('dropped')).toContain('emitted no entry')
        expect(await edit('third')).toContain('third')
      } finally {
        await watcher.close()
      }
    },
    DEV_ENGINE_TEST_TIMEOUT_MS,
  )

  it('does not set a default watcher build delay', async () => {
    const target = await createTarget()
    rolldownMock.watch.mockReturnValue(createWatcher())

    watchTargets([target])

    const options = rolldownMock.watch.mock.calls[0]?.[0] as BuildOptions
    expect(options.watch).toMatchObject({
      clearScreen: false,
      watcher: { debounceDelay: 10, useDebounce: true },
    })
    expect(options.watch).not.toHaveProperty('buildDelay')
  })

  it('gives each plugin the build context before any Rolldown build', async () => {
    const root = await createTempDir('neem-compiler-')
    await writeRuntimeFiles(root)
    const calls: string[] = []
    const plugin = (name: string): NeemRolldownPlugin => ({
      name,
      configureNeemBuild: ({ command, mode, sourcemap }) =>
        calls.push(`${name}:${command}:${mode}:${sourcemap}`),
    })
    // The planner shares the host's build, so both targets carry the plugins.
    const graph = await createPluginGraph(root, [
      plugin('shared'),
      Promise.resolve([plugin('nested'), false]),
    ])
    const build = rolldownMock.build.getMockImplementation()!
    rolldownMock.build.mockImplementation((options: BuildOptions) => {
      calls.push('build')
      return build(options)
    })

    try {
      await compileGraph(graph, 'preview')
    } finally {
      rolldownMock.build.mockImplementation(build)
    }
    expect(calls.slice(0, 3)).toEqual([
      'shared:preview:production:true',
      'nested:preview:production:true',
      'build',
    ])
    expect(calls.filter((call) => call !== 'build')).toHaveLength(2)

    calls.length = 0
    rolldownMock.watch.mockImplementation(() => createWatcher())
    await watchGraph(await createPluginGraph(root, [plugin('watched')]))
    expect(calls).toEqual(['watched:dev:development:true'])
  })

  it('resolves the build context source maps from the config, else the command', async () => {
    const root = await createTempDir('neem-compiler-')
    await writeRuntimeFiles(root)
    const contexts: NeemBuildContext[] = []
    const plugin: NeemRolldownPlugin = {
      name: 'record',
      configureNeemBuild: (context) => contexts.push(context),
    }
    let graph = await createPluginGraph(root, [plugin])
    rolldownMock.watch.mockImplementation(() => createWatcher())

    // Frameworks keep their production defaults in a regular build.
    await compileGraph(graph, 'build')
    graph = await createPluginGraph(root, [plugin], { sourcemap: 'hidden' })
    await compileGraph(graph, 'preview')
    graph = await createPluginGraph(root, [plugin], { sourcemap: false })
    await watchGraph(graph)
    expect(
      contexts.map(({ command, sourcemap }) => [command, sourcemap]),
    ).toEqual([
      ['build', undefined],
      ['preview', 'hidden'],
      ['dev', false],
    ])
  })

  it('uses root watch config for build delay and debounce', async () => {
    const root = await createTempDir('neem-compiler-')
    await writeRuntimeFiles(root)
    const graph = await createCompilerGraph(
      root,
      {
        watch: { buildDelay: 125, debounceDelay: 25 },
      },
      false,
    )
    rolldownMock.watch.mockImplementation(() => createWatcher())

    await watchGraph(graph)

    for (const [options] of rolldownMock.watch.mock.calls) {
      const watch = (options as BuildOptions).watch
      if (!watch) throw new Error('watch options missing')
      expect(watch).toMatchObject({
        buildDelay: 125,
        clearScreen: false,
        watcher: { debounceDelay: 25, useDebounce: true },
      })
      const exclude = watch.exclude
      expect(exclude).toBeInstanceOf(RegExp)
      expect(
        (exclude as RegExp).test('/app/node_modules/.pnpm/pkg/index.js'),
      ).toBe(true)
      expect(
        (exclude as RegExp).test('C:\\app\\node_modules\\.pnpm\\pkg\\index.js'),
      ).toBe(true)
      expect((exclude as RegExp).test('/app/node_modules/pkg/index.js')).toBe(
        false,
      )
      expect((exclude as RegExp).test('/app/src/node_modules_helper.ts')).toBe(
        false,
      )
    }
  })

  it('passes polling options to the bundle watcher only when enabled', async () => {
    const root = await createTempDir('neem-compiler-')
    await writeRuntimeFiles(root)
    rolldownMock.watch.mockImplementation(() => createWatcher())

    await watchGraph(
      await createCompilerGraph(root, { watch: { pollInterval: 25 } }, false),
    )
    for (const [options] of rolldownMock.watch.mock.calls) {
      const watcher = fileWatcherOptions(options as BuildOptions)
      expect(watcher).not.toHaveProperty('usePolling')
      expect(watcher).not.toHaveProperty('pollInterval')
    }

    rolldownMock.watch.mockClear()
    await watchGraph(
      await createCompilerGraph(
        root,
        { watch: { usePolling: true, pollInterval: 25 } },
        false,
      ),
    )
    for (const [options] of rolldownMock.watch.mock.calls) {
      expect(fileWatcherOptions(options as BuildOptions)).toMatchObject({
        usePolling: true,
        pollInterval: 25,
      })
    }
  })

  it(
    'ignores pnpm virtual-store hardlink updates while still patching worker sources',
    async () => {
      const root = await createTempDir('neem-compiler-')
      const valueFile = resolve(root, 'api/value.ts')
      const storeFile = resolve(root, 'pnpm-store-dep.js')
      const storePkgDir = resolve(
        root,
        'node_modules/.pnpm/dep/node_modules/dep',
      )
      const depFile = resolve(storePkgDir, 'index.js')
      const linkCopy = resolve(root, 'dep-hardlink.js')
      await writeRuntimeFiles(root)
      await mkdir(storePkgDir, { recursive: true })
      // Seed nlink >= 2 before watcher startup to mirror a pnpm store file:
      // on Linux, Rolldown installs a direct file-level inotify watch on
      // hard-linked files, so creating/removing another hard link emits
      // IN_ATTRIB even without writing file contents.
      await writeFile(storeFile, "export const dep = 'v1'\n")
      await link(storeFile, depFile)
      await symlink(
        storePkgDir,
        resolve(root, 'node_modules/dep'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      await writeFile(
        resolve(root, 'api/worker.ts'),
        "import { dep } from 'dep'\nimport { value } from './value.ts'\nexport default `${dep}:${value}`\n",
      )
      await writeFile(valueFile, "export const value = 'v1'\n")
      const graph = await createCompilerGraph(root)
      const workerGraph = {
        ...graph,
        runtimes: [],
        buildGroups: graph.buildGroups.filter(
          (group) => group.targets[0]?.kind === 'runtime-worker',
        ),
      }
      const received: unknown[] = []
      let settled = createFuture<unknown>()
      const watcher = await watchGraph(workerGraph, {
        onUpdates: (_runtimeName, update) => {
          received.push(update)
          settled.resolve(update)
        },
        onUpdateError: (_runtimeName, error) => {
          received.push(error)
          settled.resolve(error)
        },
      })
      try {
        // Metadata-only hardlink link/unlink reproduces concurrent pnpm
        // install + cleanup touching the shared store inode.
        await link(storeFile, linkCopy)
        await unlink(linkCopy)
        const spurious = await raceWithTimeout(settled.promise, 150)
        expect(spurious.timedOut).toBe(true)
        expect(received).toHaveLength(0)

        settled = createFuture<unknown>()
        expect(
          await editUntilReported(
            valueFile,
            "export const value = 'v2'\n",
            () => settled.promise,
          ),
        ).toEqual(
          expect.objectContaining({
            type: 'Changed',
            changedIds: [expect.stringMatching(/value\.ts$/)],
          }),
        )
        expect(received).toHaveLength(1)
      } finally {
        await watcher.close()
      }
    },
    DEV_ENGINE_TEST_TIMEOUT_MS,
  )

  it(
    'polls the worker sources when the watch config asks for it',
    async () => {
      const root = await createTempDir('neem-compiler-')
      const valueFile = resolve(root, 'api/value.ts')
      await writeRuntimeFiles(root)
      await writeFile(
        resolve(root, 'api/worker.ts'),
        "export { value as default } from './value.ts'\n",
      )
      await writeFile(valueFile, "export const value = 'v1'\n")
      const graph = await createCompilerGraph(root, {
        watch: { usePolling: true, pollInterval: 25 },
      })
      const workerGraph = {
        ...graph,
        runtimes: [],
        buildGroups: graph.buildGroups.filter(
          (group) => group.targets[0]?.kind === 'runtime-worker',
        ),
      }
      const settled = createFuture<unknown>()
      const watcher = await watchGraph(workerGraph, {
        onUpdates: (_runtimeName, update) => settled.resolve(update),
        onUpdateError: (_runtimeName, error) => settled.resolve(error),
      })
      try {
        expect(devSpy.dev).toHaveBeenCalledTimes(1)
        expect(devSpy.dev.mock.calls[0]?.[2]?.watch).toMatchObject({
          watcher: { usePolling: true, pollInterval: 25 },
        })
        expect(
          await editUntilReported(
            valueFile,
            "export const value = 'v2'\n",
            () => settled.promise,
          ),
        ).toEqual(expect.objectContaining({ type: 'Changed' }))
      } finally {
        await watcher.close()
      }
    },
    DEV_ENGINE_TEST_TIMEOUT_MS,
  )

  it(
    'refuses to refresh worker output while the latest source fails to build',
    async () => {
      const root = await createTempDir('neem-compiler-')
      const valueFile = resolve(root, 'api/value.ts')
      await writeRuntimeFiles(root)
      await writeFile(
        resolve(root, 'api/worker.ts'),
        "export { value as default } from './value.ts'\n",
      )
      await writeFile(valueFile, "export const value = 'v1'\n")
      const graph = await createCompilerGraph(root)
      // DevEngine is real here; only the worker group is watched.
      const workerGraph = {
        ...graph,
        runtimes: [],
        buildGroups: graph.buildGroups.filter(
          (group) => group.targets[0]?.kind === 'runtime-worker',
        ),
      }
      let settled = createFuture<unknown>()
      const watcher = await watchGraph(workerGraph, {
        onUpdates: (_runtimeName, update) => settled.resolve(update),
        onUpdateError: (_runtimeName, error) => settled.resolve(error),
      })
      try {
        expect(
          await editUntilReported(
            valueFile,
            "export const value = 'v2'\n",
            () => settled.promise,
          ),
        ).toEqual(expect.objectContaining({ type: 'Changed' }))

        settled = createFuture<unknown>()
        expect(
          await editUntilReported(
            valueFile,
            'export const value = !!!\n',
            () => settled.promise,
          ),
        ).toBeInstanceOf(Error)

        await expect(watcher.ensureWorkerOutput('api')).rejects.toThrow(
          'source has build errors',
        )
      } finally {
        await watcher.close()
      }
    },
    DEV_ENGINE_TEST_TIMEOUT_MS,
  )

  it(
    'fails only the update whose assets could not be written',
    async () => {
      const root = await createTempDir('neem-compiler-')
      const valueFile = resolve(root, 'api/value.ts')
      await writeRuntimeFiles(root)
      await writeFile(
        resolve(root, 'api/worker.ts'),
        "export { value as default } from './value.ts'\n",
      )
      await writeFile(valueFile, "export const value = 'v1'\n")
      const graph = await createCompilerGraph(root)
      const workerGraph = {
        ...graph,
        runtimes: [],
        buildGroups: graph.buildGroups.filter(
          (group) => group.targets[0]?.kind === 'runtime-worker',
        ),
      }
      const worker = graph.targets.find(
        (target) => target.kind === 'runtime-worker',
      )!
      // Stands for a module that brings a file along, as a native addon does.
      worker.artifact.rolldown = {
        plugins: [
          {
            name: 'test:value-asset',
            transform(code, id) {
              if (!id.endsWith('value.ts')) return null
              this.emitFile({
                type: 'asset',
                fileName: 'value.txt',
                source: code,
              })
              return null
            },
          },
        ],
      }
      const assetFile = resolve(worker.outDir, 'value.txt')
      let settled = createFuture<unknown>()
      const errors: Error[] = []
      const watcher = await watchGraph(workerGraph, {
        onError: (error) => {
          errors.push(error)
        },
        onUpdates: (_runtimeName, update) => settled.resolve(update),
        onUpdateError: (_runtimeName, error) => settled.resolve(error),
      })
      try {
        // A directory in its place makes the asset write fail.
        await rm(assetFile, { force: true })
        await mkdir(assetFile)
        const failed = await editUntilReported(
          valueFile,
          "export const value = 'v2'\n",
          () => settled.promise,
        )
        expect(failed).toBeInstanceOf(Error)
        expect((failed as Error).message).toContain('assets were not written')
        expect(errors).toHaveLength(1)

        await rm(assetFile, { recursive: true })
        settled = createFuture<unknown>()
        expect(
          await editUntilReported(
            valueFile,
            "export const value = 'v3'\n",
            () => settled.promise,
          ),
        ).toEqual(expect.objectContaining({ type: 'Changed' }))
        expect(await readFile(assetFile, 'utf8')).toContain('v3')
      } finally {
        await watcher.close()
      }
    },
    DEV_ENGINE_TEST_TIMEOUT_MS,
  )

  it(
    'keeps the patch files of the latest runtime run only',
    async () => {
      const root = await createTempDir('neem-compiler-')
      await writeRuntimeFiles(root)
      const graph = await createCompilerGraph(root)
      const worker = graph.targets.find(
        (target) => target.kind === 'runtime-worker',
      )!
      const { dev } = await vi.importActual<
        typeof import('rolldown/experimental')
      >('rolldown/experimental')
      // Only a thread's runtime can build a real query, so the payload is
      // whatever the pull names.
      devSpy.dev.mockImplementationOnce(async (...args) => {
        const engine = await dev(...(args as Parameters<typeof dev>))
        engine.renderPatch = async (query) =>
          query === 'reload'
            ? { type: 'Reload', reason: query }
            : { type: 'Patch', code: `// ${query}\n`, sourcemap: '{}' }
        return engine
      })
      const watcher = await watchGraph({
        ...graph,
        runtimes: [],
        buildGroups: graph.buildGroups.filter(
          ({ targets }) => targets[0] === worker,
        ),
      })
      const pull = async (run: number, query: string) => {
        const patch = await watcher.renderPatch({
          runtimeName: 'api',
          run,
          query,
        })
        if (patch.type !== 'Patch') throw new Error(patch.reason)
        // What the thread does with the reply.
        expect(await readFile(patch.file, 'utf8')).toContain(query)
        return basename(patch.file)
      }
      const onDisk = async () =>
        (await readdir(worker.outDir))
          .filter((name) => name.startsWith('__neem_patch_'))
          .sort()
      const withMaps = (names: string[]) =>
        names.flatMap((name) => [name, `${name}.map`]).sort()
      try {
        const first = await pull(1, 'first')
        const second = await pull(1, 'second')
        const shared = await pull(1, 'shared')
        expect(await onDisk()).toEqual(withMaps([first, second, shared]))

        // A patch of an earlier run is written anew for a later one.
        const again = await Promise.all([pull(2, 'shared'), pull(2, 'second')])
        await vi.waitFor(async () =>
          expect(await onDisk()).toEqual(withMaps(again)),
        )

        const third = await pull(3, 'third')
        await vi.waitFor(async () =>
          expect(await onDisk()).toEqual(withMaps([third])),
        )

        // A pull answered with a reload is from a later run all the same.
        await watcher.renderPatch({
          runtimeName: 'api',
          run: 4,
          query: 'reload',
        })
        await vi.waitFor(async () => expect(await onDisk()).toEqual([]))
      } finally {
        await watcher.close()
      }
    },
    DEV_ENGINE_TEST_TIMEOUT_MS,
  )

  it('watches infra targets with one watcher and reports one rebuild for all infra metadata', async () => {
    const root = await createTempDir('neem-compiler-')
    await writeRuntimeFiles(root)
    const graph = await createCompilerGraph(root, undefined, false)
    const watchers: Array<EventEmitter & { close: () => Promise<void> }> = []
    rolldownMock.watch.mockImplementation(() => {
      const watcher = createWatcher()
      watchers.push(watcher)
      return watcher
    })
    const onChange = vi.fn()

    const graphWatcher = await watchGraph(graph, { onChange })
    const watchOptions = findInfraOptions(rolldownMock.watch.mock.calls)
    const infraWatcherIndex = rolldownMock.watch.mock.calls.findIndex(
      ([options]) => options === watchOptions,
    )
    const infraWatcher = watchers[infraWatcherIndex]
    if (!infraWatcher) throw new Error('Expected infra watcher')
    for (const [index, watcher] of watchers.entries()) {
      await buildWatched(
        rolldownMock.watch.mock.calls[index]?.[0] as BuildOptions,
      )
      watcher.emit('event', { code: 'BUNDLE_END', result: { close: vi.fn() } })
      watcher.emit('event', { code: 'END' })
    }

    const ready = await graphWatcher.ready

    expect(rolldownMock.watch).toHaveBeenCalledTimes(3)
    expect(ready.targets.map((target) => target.artifact.file)).toEqual([
      resolve(root, 'dist/runtime/start.js'),
      resolve(root, 'dist/runtime/worker-entry.js'),
      resolve(root, 'dist/runtime/runner-entry.js'),
      resolve(root, 'dist/runtime/api/host/host.js'),
      resolve(root, 'dist/runtime/api/planner/planner.js'),
    ])

    const rebuiltResult = { close: vi.fn(async () => {}) }
    infraWatcher.emit('event', { code: 'BUNDLE_END', result: rebuiltResult })
    infraWatcher.emit('event', { code: 'END' })
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))

    const change = onChange.mock.calls[0]?.[0]
    expect(change.target).toBe(graph.startEntry)
    expect(change.compiled.map((target) => target.artifact.file)).toEqual([
      resolve(root, 'dist/runtime/start.js'),
      resolve(root, 'dist/runtime/worker-entry.js'),
      resolve(root, 'dist/runtime/runner-entry.js'),
    ])
    expect(
      graphWatcher
        .snapshot()
        .targets.slice(0, 3)
        .map((target) => target.artifact.file),
    ).toEqual([
      resolve(root, 'dist/runtime/start.js'),
      resolve(root, 'dist/runtime/worker-entry.js'),
      resolve(root, 'dist/runtime/runner-entry.js'),
    ])
    await vi.waitFor(() => expect(rebuiltResult.close).toHaveBeenCalledTimes(1))
  })
})

async function createTarget(): Promise<BuildTarget> {
  // An entry is a real path once resolved; macOS links its temp directory.
  const root = await realpath(await createTempDir('neem-compiler-'))
  await writeFile(resolve(root, 'worker.ts'), 'export default {}\n')
  return {
    key: 'runtime:api:worker',
    kind: 'runtime-worker',
    artifact: {
      id: 'worker',
      kind: 'worker',
      entry: resolve(root, 'worker.ts'),
    },
    owner: { type: 'runtime', name: 'api' },
    outDir: resolve(root, 'dist'),
  }
}

async function writeRuntimeFiles(root: string): Promise<void> {
  await mkdir(resolve(root, 'api'), { recursive: true })
  for (const file of ['worker.ts', 'host.ts', 'planner.ts']) {
    await writeFile(resolve(root, 'api', file), 'export default {}\n')
  }
}

async function createCompilerGraph(
  root: string,
  build?: NeemBuildConfig,
  worker = true,
) {
  return resolveGraphEntries(
    createBuildGraph({
      configFile: resolve(root, 'neem.config.ts'),
      outDir: resolve(root, 'dist'),
      config: {
        build,
        runtimes: {
          api: {
            name: 'api',
            file: resolve(root, 'api/neem.runtime.ts'),
            directory: resolve(root, 'api'),
            planner: './planner.ts',
            declaration: defineRuntime({
              name: 'api',
              worker: worker ? { entry: './worker.ts' } : undefined,
              host: { entry: './host.ts' },
              planner: './planner.ts',
            }),
          },
        },
      },
    }),
  )
}

function fileWatcherOptions(options: BuildOptions) {
  const watch = options.watch
  if (!watch) throw new Error('watch options missing')
  return watch.watcher
}

async function createPluginGraph(
  root: string,
  plugins: NonNullable<RolldownOptions['plugins']>,
  build?: NeemBuildConfig,
) {
  return resolveGraphEntries(
    createBuildGraph({
      configFile: resolve(root, 'neem.config.ts'),
      outDir: resolve(root, 'dist'),
      config: {
        build,
        runtimes: {
          api: {
            name: 'api',
            file: resolve(root, 'api/neem.runtime.ts'),
            directory: resolve(root, 'api'),
            planner: './planner.ts',
            declaration: defineRuntime({
              name: 'api',
              host: { entry: './host.ts', build: { rolldown: { plugins } } },
              planner: './planner.ts',
            }),
          },
        },
      },
    }),
  )
}

function createWatcher(): EventEmitter & { close: () => Promise<void> } {
  const watcher = new EventEmitter() as EventEmitter & {
    close: () => Promise<void>
  }
  watcher.close = vi.fn(async () => {})
  return watcher
}

// Builds what a replaced watcher was given, as its first bundle.
async function buildWatched(options: BuildOptions): Promise<void> {
  const { build } = await vi.importActual<typeof import('rolldown')>('rolldown')
  await build({ ...options, watch: undefined })
}

// How Rolldown applies an `external` option to an unresolved id.
function isExternal(external: BuildOptions['external'], id: string): boolean {
  if (typeof external === 'function') return !!external(id, undefined, false)
  return [external ?? []]
    .flat()
    .some((pattern) =>
      typeof pattern === 'string' ? pattern === id : pattern.test(id),
    )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function findInfraOptions(calls: unknown[][]): BuildOptions {
  const options = calls.find(([options]) =>
    Object.hasOwn(
      Object((options as BuildOptions | undefined)?.input),
      'start',
    ),
  )?.[0] as BuildOptions | undefined
  if (!options) throw new Error('Expected infra build options')
  return options
}

function getCodeSplittingGroups(options: BuildOptions): readonly unknown[] {
  const output = options.output as {
    codeSplitting?: { groups?: readonly unknown[] }
  }
  return output.codeSplitting?.groups ?? []
}

function normalizePluginOptions(
  plugins: BuildOptions['plugins'] | undefined,
): unknown[] {
  if (!plugins) return []
  return Array.isArray(plugins) ? plugins : [plugins]
}
