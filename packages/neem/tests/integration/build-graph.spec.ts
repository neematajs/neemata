import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { NeemResolvedConfig } from '../../src/shared/types.ts'
import { createBuildGraph } from '../../src/internal/build/graph.ts'
import { definePlugin, defineRuntime } from '../../src/public/config.ts'
import { createTempDir } from '../support/temp.ts'

const configFile = '/workspace/app/neem.config.ts'
const outDir = '/workspace/app/dist'

describe('createBuildGraph', () => {
  it('bundles host infrastructure while retaining the application entries', () => {
    const graph = createBuildGraph({
      configFile,
      outDir,
      config: resolvedConfig({
        runtimes: {
          api: runtimeDeclaration('api', {
            planner: './planner.ts',
            worker: { entry: './worker.ts' },
          }),
        },
      }),
    })
    expect(String(graph.workerEntry.artifact.entry)).toMatch(
      /internal\/worker\/entry\.(ts|js)$/,
    )
    expect(String(graph.hostRunnerEntry.artifact.entry)).toMatch(
      /internal\/host\/runner-entry\.(ts|js)$/,
    )
    expect(String(graph.startEntry.artifact.entry)).toMatch(
      /internal\/standalone\/entry\.(ts|js)$/,
    )
    expect(graph.runtimes[0].worker?.artifact.entry).toBe(
      '/workspace/app/api/worker.ts',
    )
    expect(graph.runtimes[0].worker?.bundleDependencies).toBeUndefined()
    expect(graph.startEntry.bundleDependencies).toBe(true)
  })

  it('creates start, logger, plugin, worker, host, and planner targets', () => {
    const pluginRolldown = { name: 'plugin-rolldown' }
    const runtimeRolldown = { name: 'runtime-rolldown' }

    const graph = createBuildGraph({
      configFile,
      outDir,
      config: resolvedConfig({
        logger: './logger.ts',
        plugins: [
          definePlugin({
            name: '@scope/plugin one',
            entry: './plugin.ts',
            build: { rolldown: { plugins: pluginRolldown } },
            options: { fixture: true },
          }),
        ],
        runtimes: {
          api: runtimeDeclaration('api', {
            worker: {
              entry: './api.ts',
              build: { rolldown: { plugins: [runtimeRolldown] } },
            },
            host: { entry: './api.host.ts' },
            planner: './neem.planner.ts',
          }),
          scheduler: runtimeDeclaration('scheduler', {
            host: { entry: './scheduler.host.ts' },
            planner: './scheduler.planner.ts',
          }),
        },
      }),
    })

    expect(graph.startEntry.key).toBe('runtime:start-entry')
    expect(graph.workerEntry.key).toBe('runtime:worker-entry')
    expect(graph.hostRunnerEntry.key).toBe('runtime:host-runner-entry')
    expect(graph.logger?.artifact.entry).toBe('/workspace/app/logger.ts')
    expect(graph.plugins).toHaveLength(1)
    expect(graph.plugins[0]).toMatchObject({
      key: '000-scope-plugin-one',
      name: '@scope/plugin one',
      options: { fixture: true },
    })

    const api = graph.runtimes.find((runtime) => runtime.name === 'api')
    expect(api?.worker?.artifact.entry).toBe('/workspace/app/api/api.ts')
    expect(api?.worker?.artifact.rolldown?.plugins).toEqual([
      pluginRolldown,
      runtimeRolldown,
    ])
    expect(api?.host?.artifact.entry).toBe('/workspace/app/api/api.host.ts')
    expect(api?.planner.artifact.entry).toBe(
      '/workspace/app/api/neem.planner.ts',
    )

    const scheduler = graph.runtimes.find(
      (runtime) => runtime.name === 'scheduler',
    )
    expect(scheduler?.worker).toBeUndefined()
    expect(scheduler?.host?.artifact.entry).toBe(
      '/workspace/app/scheduler/scheduler.host.ts',
    )
    expect(scheduler?.planner.artifact.entry).toBe(
      '/workspace/app/scheduler/scheduler.planner.ts',
    )
    expect(graph.targets.map((target) => target.key)).toEqual([
      'runtime:start-entry',
      'runtime:worker-entry',
      'runtime:host-runner-entry',
      'config:logger',
      'runtime:api:worker',
      'runtime:api:host',
      'runtime:api:planner',
      'runtime:scheduler:host',
      'runtime:scheduler:planner',
      'plugin:000-scope-plugin-one',
    ])
    expect(graph.buildGroups.map((group) => group.key)).toEqual([
      'runtime:infra',
      'config:logger',
      'runtime:api:worker',
      'runtime:api:host',
      'runtime:api:planner',
      'runtime:scheduler:host',
      'runtime:scheduler:planner',
      'plugin:000-scope-plugin-one',
    ])
    expect(graph.buildGroups[0]).toMatchObject({
      key: 'runtime:infra',
      kind: 'infra',
    })
    expect(graph.buildGroups[0]?.targets.map((target) => target.kind)).toEqual([
      'start-entry',
      'worker-entry',
      'host-runner-entry',
    ])
  })

  it('filters selected runtimes before target creation', () => {
    const graph = createBuildGraph({
      configFile,
      outDir,
      runtimes: [' scheduler '],
      config: resolvedConfig({
        runtimes: {
          api: runtimeDeclaration('api', {
            worker: { entry: './api.ts' },
            planner: './api.planner.ts',
          }),
          scheduler: runtimeDeclaration('scheduler', {
            host: { entry: './scheduler.host.ts' },
            planner: './scheduler.planner.ts',
          }),
        },
      }),
    })

    expect(graph.runtimes.map((runtime) => runtime.name)).toEqual(['scheduler'])
    expect(graph.targets.map((target) => target.key)).toEqual([
      'runtime:start-entry',
      'runtime:worker-entry',
      'runtime:host-runner-entry',
      'runtime:scheduler:host',
      'runtime:scheduler:planner',
    ])
  })

  it('strips user rolldown topology options from graph targets', () => {
    const runtimePlugin = { name: 'runtime-plugin' }
    const graph = createBuildGraph({
      configFile,
      outDir,
      config: resolvedConfig({
        plugins: [
          definePlugin({
            name: 'plugin',
            build: {
              rolldown: {
                input: './plugin-input.ts',
                output: { entryFileNames: 'plugin-entry.js' },
                cwd: '/plugin',
                watch: { buildDelay: 100 },
                experimental: { chunkOptimization: true },
                plugins: [{ name: 'plugin-build' }],
              } as any,
            },
          }),
        ],
        runtimes: {
          api: runtimeDeclaration('api', {
            worker: {
              entry: './api.ts',
              build: {
                rolldown: {
                  output: { entryFileNames: 'worker.js' },
                  platform: 'browser',
                  plugins: [runtimePlugin],
                } as any,
              },
            },
            planner: './api.planner.ts',
          }),
        },
      }),
    })

    const api = graph.runtimes.find((runtime) => runtime.name === 'api')
    expect(api?.worker?.artifact.rolldown?.plugins).toEqual([
      { name: 'plugin-build' },
      runtimePlugin,
    ])
    expect(api?.worker?.artifact.rolldown).not.toHaveProperty('input')
    expect(api?.worker?.artifact.rolldown).not.toHaveProperty('output')
    expect(api?.worker?.artifact.rolldown).not.toHaveProperty('cwd')
    expect(api?.worker?.artifact.rolldown).not.toHaveProperty('watch')
    expect(api?.worker?.artifact.rolldown).not.toHaveProperty('experimental')
    expect(api?.worker?.artifact.rolldown).not.toHaveProperty('platform')
  })

  it('applies root build options to generated targets', () => {
    const graph = createBuildGraph({
      configFile,
      outDir,
      config: resolvedConfig({
        build: {
          define: {
            __NEEM_ROOT__: JSON.stringify('root'),
            __NEEM_SHARED__: JSON.stringify('root'),
          },
          minify: 'dce-only',
          sourcemap: 'hidden',
          sourcemapSources: 'exclude',
          sourcemapDependencies: 'include',
        },
        runtimes: {
          api: runtimeDeclaration('api', {
            worker: {
              entry: './api.ts',
              build: {
                rolldown: {
                  transform: {
                    define: { __NEEM_SHARED__: JSON.stringify('worker') },
                  },
                  output: { charset: 'ascii' },
                },
              },
            },
            planner: './api.planner.ts',
          }),
        },
      }),
    })

    const api = graph.runtimes.find((runtime) => runtime.name === 'api')
    expect(graph.startEntry.artifact.rolldown?.output).toMatchObject({
      entryFileNames: 'start.js',
      sourcemap: 'hidden',
      sourcemapExcludeSources: true,
    })
    expect(graph.startEntry.artifact.rolldown?.output).not.toHaveProperty(
      'minify',
    )
    expect(graph.startEntry.artifact.rolldown?.transform).toBeUndefined()
    expect(api?.worker?.artifact.rolldown?.transform?.define).toEqual({
      __NEEM_ROOT__: '"root"',
      __NEEM_SHARED__: '"worker"',
    })
    expect(api?.worker?.artifact.rolldown?.output).toMatchObject({
      minify: 'dce-only',
      sourcemap: 'hidden',
      sourcemapExcludeSources: true,
      charset: 'ascii',
    })
    // A runtime's output options are its own artifacts'.
    expect(graph.startEntry.artifact.rolldown?.output).not.toHaveProperty(
      'charset',
    )
    expect(api?.planner.artifact.rolldown?.output).not.toHaveProperty('charset')
    for (const target of graph.targets) {
      expect(target.artifact.sourcemapDependencies).toBe('include')
    }
  })

  it('gives every runtime its own output directory', () => {
    const graph = createBuildGraph({
      configFile,
      outDir,
      config: resolvedConfig({
        runtimes: Object.fromEntries(
          ['api', 'a/b', 'a-b'].map((name) => [
            name,
            runtimeDeclaration(name, {
              worker: { entry: './worker.ts' },
              planner: './neem.planner.ts',
            }),
          ]),
        ),
      }),
    })

    // Without a declared host there is no host artifact to build.
    expect(graph.runtimes.map((runtime) => runtime.host)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    const dirs = graph.runtimes.map((runtime) => runtime.planner.outDir)
    expect(dirs[0]).toBe(`${outDir}/runtime/api/planner`)
    expect(new Set(dirs).size).toBe(3)
    for (const runtime of graph.runtimes) {
      expect(runtime.worker?.outDir.startsWith(`${outDir}/runtime/`)).toBe(true)
    }
  })

  it('fails before building when selected runtimes are unknown', () => {
    expect(() =>
      createBuildGraph({
        configFile,
        outDir,
        runtimes: ['missing'],
        config: resolvedConfig({
          runtimes: {
            api: runtimeDeclaration('api', {
              worker: { entry: './api.ts' },
              planner: './api.planner.ts',
            }),
          },
        }),
      }),
    ).toThrow('Unknown Neem runtime(s): missing')
  })

  it('resolves each runtime entry with its own build resolve options', async () => {
    const root = await realpath(await createTempDir('neem-graph-'))
    const pkg = resolve(root, 'node_modules/@demo/pkg')
    await mkdir(pkg, { recursive: true })
    await writeFile(
      resolve(pkg, 'package.json'),
      JSON.stringify({
        name: '@demo/pkg',
        exports: {
          worker: './worker.js',
          host: './host.js',
          default: './index.js',
        },
      }),
    )
    for (const file of ['worker.js', 'host.js', 'index.js']) {
      await writeFile(resolve(pkg, file), '')
    }

    const graph = createBuildGraph({
      configFile: resolve(root, 'neem.config.ts'),
      outDir: resolve(root, 'dist'),
      config: resolvedConfig({
        runtimes: {
          api: {
            name: 'api',
            file: resolve(root, 'neem.runtime.ts'),
            directory: root,
            planner: resolve(root, 'neem.planner.ts'),
            declaration: defineRuntime({
              name: 'api',
              worker: {
                entry: '@demo/pkg',
                build: {
                  rolldown: { resolve: { conditionNames: ['worker'] } },
                },
              },
              host: {
                entry: '@demo/pkg',
                build: { rolldown: { resolve: { conditionNames: ['host'] } } },
              },
            }),
          },
        },
      }),
    })

    expect(graph.runtimes[0].worker?.artifact.entry).toBe(
      resolve(pkg, 'worker.js'),
    )
    expect(graph.runtimes[0].host?.artifact.entry).toBe(resolve(pkg, 'host.js'))
  })
})

function resolvedConfig(
  config: Partial<NeemResolvedConfig> & {
    runtimes: NeemResolvedConfig['runtimes']
  },
): NeemResolvedConfig {
  return {
    runtimes: config.runtimes,
    build: config.build,
    logger: config.logger,
    plugins: config.plugins,
  }
}

function runtimeDeclaration(
  name: string,
  input: Parameters<typeof defineRuntime>[0],
): NeemResolvedConfig['runtimes'][string] {
  return {
    name,
    file: `/workspace/app/${name}/neem.runtime.ts`,
    directory: `/workspace/app/${name}`,
    planner: input.planner ?? './neem.planner.ts',
    declaration: defineRuntime({ name, ...input }),
  }
}
