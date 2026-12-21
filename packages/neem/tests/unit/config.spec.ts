import { describe, expect, expectTypeOf, it } from 'vitest'

import type {
  NeemPluginInput,
  NeemRuntimeBuildConfig,
  NeemRuntimeDeclaration,
  NeemRuntimePlanner,
  NeemRuntimePlannerContext,
  NeemRuntimeProxyConfig,
} from '../../src/shared/types.ts'
import {
  createRuntime,
  defineConfig,
  definePlugin,
  defineRuntime,
  isNeemRuntimeDeclaration,
} from '../../src/public/config.ts'
import {
  defineRuntimeHost,
  defineRuntimePlanner,
  isNeemRuntimeHostFactory,
  isNeemRuntimePlanner,
} from '../../src/public/runtime.ts'
import {
  defineRuntimeWorker,
  isNeemRuntimeWorker,
} from '../../src/public/worker.ts'

describe('Neem public runtime API', () => {
  it('keeps root runtimes as project entries', () => {
    const config = defineConfig({
      build: {
        define: { __NEEM_ROOT__: JSON.stringify('root') },
        minify: 'dce-only',
        sourcemap: 'hidden',
        sourcemapSources: 'exclude',
      },
      env: { NODE_ENV: 'production', REDIS_HOST: 'redis' },
      plugins: [
        definePlugin({
          name: 'fixture',
          entry: './plugin.ts',
          options: { enabled: true },
        }),
      ],
      runtimes: ['apps/*', 'packages/*/neem.runtime.ts', '!apps/legacy'],
    })

    expect(config.runtimes).toEqual([
      'apps/*',
      'packages/*/neem.runtime.ts',
      '!apps/legacy',
    ])
    expect(config.env).toEqual({ NODE_ENV: 'production', REDIS_HOST: 'redis' })
    expect(config.build).toEqual({
      define: { __NEEM_ROOT__: '"root"' },
      minify: 'dce-only',
      sourcemap: 'hidden',
      sourcemapSources: 'exclude',
    })
    expect(Object.isFrozen(config.env)).toBe(true)
    expect(config.plugins?.[0]?.name).toBe('fixture')
  })

  it('brands runtime declarations, planners, hosts, and workers', () => {
    const runtimeInput = {
      name: 'api',
      planner: './neem.planner.ts',
      env: { REDIS_DB: '2' },
      proxy: { routing: { type: 'default' }, sni: 'api.localhost' },
      worker: { entry: './worker.ts' },
    } satisfies NeemRuntimeDeclaration
    const declaration = defineRuntime(runtimeInput)
    const planner = defineRuntimePlanner(() => ({ workers: [{ id: 1 }] }))
    const host = defineRuntimeHost(() => ({}))
    const worker = defineRuntimeWorker({
      definition: {},
      createRuntime() {
        return { start() {}, stop() {} }
      },
    })

    expect(isNeemRuntimeDeclaration(declaration)).toBe(true)
    expect(declaration.env).toEqual({ REDIS_DB: '2' })
    expect(declaration.proxy).toEqual({
      routing: { type: 'default' },
      sni: 'api.localhost',
    })
    expect(Object.isFrozen(declaration.env)).toBe(true)
    expect(isNeemRuntimePlanner(planner)).toBe(true)
    expect(isNeemRuntimeHostFactory(host)).toBe(true)
    expect(isNeemRuntimeWorker(worker)).toBe(true)
  })

  it('types default proxy routing as a routing mode', () => {
    const defaultRoute = {
      routing: { type: 'default' },
    } satisfies NeemRuntimeProxyConfig

    expect(defaultRoute.routing.type).toBe('default')
    expectTypeOf<NonNullable<NeemRuntimeProxyConfig['routing']>>().toExtend<{
      type: string
    }>()
    expectTypeOf<
      NonNullable<NeemRuntimeProxyConfig['routing']>
    >().not.toHaveProperty('default')
  })

  it('types runtime planner helper by options and worker data', () => {
    type PlannerOptions = { factory: () => string }
    type WorkerData = { poolName: string }

    const planner = defineRuntimePlanner<PlannerOptions, WorkerData>(
      (ctx: NeemRuntimePlannerContext) => {
        expect(ctx.mode).toBeTypeOf('string')
        return {
          workers: [{ poolName: 'default' }],
          options: { factory: () => ctx.name },
        }
      },
    )

    const inferredPlanner = defineRuntimePlanner<PlannerOptions, WorkerData>(
      () => ({
        workers: [{ poolName: 'default' }],
        options: { factory: () => 'value' },
      }),
    )

    expectTypeOf(planner).toEqualTypeOf<
      NeemRuntimePlanner<PlannerOptions, WorkerData>
    >()
    expectTypeOf(inferredPlanner).toEqualTypeOf<
      NeemRuntimePlanner<PlannerOptions, WorkerData>
    >()
  })

  it('limits public rolldown build options to compile-time customization', () => {
    const pluginBuild = {
      rolldown: {
        external: ['react'],
        resolve: {
          alias: { '@runtime': './runtime.ts' },
          conditionNames: ['node', 'import'],
          extensionAlias: { '.js': ['.ts', '.js'] },
          exportsFields: [['exports']],
          extensions: ['.ts', '.js'],
          mainFields: ['module', 'main'],
          mainFiles: ['index'],
          modules: ['node_modules'],
          symlinks: true,
        },
        moduleTypes: { '.txt': 'text' },
        transform: {
          define: { __NEEM_TEST__: JSON.stringify(true) },
          inject: { Buffer: ['node:buffer', 'Buffer'] },
          dropLabels: ['DEV_ONLY'],
          jsx: 'react-jsx',
        },
        checks: { circularDependency: true },
        tsconfig: false,
        output: { charset: 'ascii', comments: false },
      },
    } satisfies NonNullable<NeemPluginInput['build']>

    const runtimeBuild = pluginBuild satisfies NeemRuntimeBuildConfig
    expect(runtimeBuild.rolldown.resolve?.alias).toEqual({
      '@runtime': './runtime.ts',
    })

    type RuntimeRolldownConfig = NonNullable<NeemRuntimeBuildConfig['rolldown']>
    expectTypeOf<RuntimeRolldownConfig>().not.toHaveProperty('input')
    // Of output, how its text is written and nothing of where it goes.
    type RuntimeOutputConfig = NonNullable<RuntimeRolldownConfig['output']>
    expectTypeOf<RuntimeOutputConfig>().not.toHaveProperty('dir')
    expectTypeOf<RuntimeOutputConfig>().not.toHaveProperty('entryFileNames')
    expectTypeOf<RuntimeOutputConfig>().not.toHaveProperty('sourcemap')
    expectTypeOf<RuntimeRolldownConfig>().not.toHaveProperty('cwd')
    expectTypeOf<RuntimeRolldownConfig>().not.toHaveProperty('watch')
    expectTypeOf<RuntimeRolldownConfig>().not.toHaveProperty('experimental')
  })

  it('creates runtime factories with merged worker and host build options', () => {
    const commonWorkerPlugin = { name: 'common-worker' }
    const userWorkerPlugin = { name: 'user-worker' }
    const commonHostPlugin = { name: 'common-host' }
    const userHostPlugin = { name: 'user-host' }
    const commonChunkGroup = { name: 'common', test: /common/ }
    const userChunkGroup = { name: 'user', test: /user/ }
    const runtime = createRuntime({
      env: { RUNTIME_ROOT: 'common', RUNTIME_LAYERED: 'common' },
      worker: {
        entry: './worker.ts',
        build: {
          chunks: { groups: [commonChunkGroup] },
          rolldown: {
            plugins: [commonWorkerPlugin],
            transform: { define: { COMMON_FLAG: JSON.stringify(true) } },
          },
        },
      },
      host: {
        entry: './host.ts',
        build: { rolldown: { plugins: [commonHostPlugin] } },
      },
    })({
      name: 'api',
      planner: './planner.ts',
      env: { RUNTIME_LAYERED: 'user', RUNTIME_USER: 'user' },
      worker: {
        build: {
          chunks: { groups: [userChunkGroup] },
          rolldown: {
            plugins: [userWorkerPlugin],
            transform: { define: { USER_FLAG: JSON.stringify(true) } },
          },
        },
      },
      host: { build: { rolldown: { plugins: [userHostPlugin] } } },
    })

    expect(isNeemRuntimeDeclaration(runtime)).toBe(true)
    expect(runtime.env).toEqual({
      RUNTIME_ROOT: 'common',
      RUNTIME_LAYERED: 'user',
      RUNTIME_USER: 'user',
    })
    expect(Object.isFrozen(runtime.env)).toBe(true)
    expect(runtime.worker?.entry).toBe('./worker.ts')
    expect(runtime.worker?.build?.rolldown?.plugins).toEqual([
      commonWorkerPlugin,
      userWorkerPlugin,
    ])
    expect(runtime.worker?.build?.chunks).toEqual({ groups: [userChunkGroup] })
    expect(runtime.worker?.build?.rolldown).not.toHaveProperty('output')
    expect(runtime.worker?.build?.rolldown?.transform?.define).toEqual({
      COMMON_FLAG: 'true',
      USER_FLAG: 'true',
    })
    expect(runtime.host?.entry).toBe('./host.ts')
    expect(runtime.host?.build?.rolldown?.plugins).toEqual([
      commonHostPlugin,
      userHostPlugin,
    ])
  })

  it('creates runtime factories with merged proxy options', () => {
    const runtime = createRuntime({
      proxy: { routing: { type: 'path', name: 'api' } },
    })({
      name: 'api',
      proxy: { sni: 'api.localhost' },
      worker: { entry: './worker.ts' },
    })

    expect(runtime.proxy).toEqual({
      routing: { type: 'path', name: 'api' },
      sni: 'api.localhost',
    })
  })

  it('inherits, replaces or disables a preset’s dev externalization policy', () => {
    const preset = createRuntime({
      worker: {
        entry: './worker.ts',
        build: { dev: { externalize: 'installed' } },
      },
    })
    const inherited = preset({ worker: { build: { chunks: false } } })
    expect(inherited.worker?.build?.dev?.externalize).toBe('installed')
    const policy = {
      include: 'installed',
      exclude: ['@app/transformed'],
    } as const
    const custom = preset({
      worker: { build: { dev: { externalize: policy } } },
    })
    expect(custom.worker?.build?.dev?.externalize).toEqual(policy)
    const disabled = preset({
      worker: { build: { dev: { externalize: false } } },
    })
    expect(disabled.worker?.build?.dev?.externalize).toBe(false)
  })
})
