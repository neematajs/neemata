import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { NeemBuildConfig } from '../../src/shared/types.ts'
import { createBuildGraph } from '../../src/internal/build/graph.ts'
import {
  PREBUILT_INFRA_META_FILE,
  transformInfraSourceMapPath,
  tryMaterializePrebuiltInfra,
  type PrebuiltInfraMeta,
} from '../../src/internal/build/infra.ts'
import { NEEM_MANIFEST_SCHEMA_VERSION } from '../../src/internal/schemas/version.ts'
import { defineRuntime } from '../../src/public/config.ts'
import { createTempDir } from '../support/temp.ts'

describe('prebuilt runtime infrastructure', () => {
  it('normalizes Neem, workspace, and versioned node_modules source-map paths', () => {
    const fakeMapPath = resolve(
      import.meta.dirname,
      '../../dist/infra/worker-entry.js.map',
    )
    expect(
      transformInfraSourceMapPath('../internal/worker/entry.js', fakeMapPath),
    ).toBe('@nmtjs/neem/internal/worker/entry.js')
    expect(
      transformInfraSourceMapPath('../../../common/dist/error.js', fakeMapPath),
    ).toMatch(/^node_modules\/@nmtjs\/common@[^/]+\/dist\/error\.js$/)
    expect(
      transformInfraSourceMapPath(
        '../../../../node_modules/.pnpm/effect@4.1.4/node_modules/effect/dist/Effect.js',
      ),
    ).toBe('node_modules/effect/dist/Effect.js')
  })

  it('copies prebuilt files and adapts sourcemap modes without running Rolldown', async () => {
    const root = await createTempDir('neem-prebuilt-infra-')
    const prebuiltDir = resolve(root, 'prebuilt')
    const deps = { effect: '4.1.4', pino: '10.4.0' }
    await writeFakePrebuiltInfra(prebuiltDir, deps)

    const defaultOut = resolve(root, 'out-default')
    const defaultTargets = createInfraTargets(defaultOut)
    const defaultResult = await tryMaterializePrebuiltInfra(defaultTargets, {
      prebuiltDir,
      dependencyVersions: deps,
      allowSourceEntries: true,
    })
    expect(defaultResult?.map((item) => item.artifact.file)).toEqual([
      resolve(defaultOut, 'runtime/start.js'),
      resolve(defaultOut, 'runtime/worker-entry.js'),
      resolve(defaultOut, 'runtime/runner-entry.js'),
    ])
    expect(
      await readFile(resolve(defaultOut, 'runtime/worker-entry.js'), 'utf8'),
    ).toContain('//# sourceMappingURL=worker-entry.js.map')
    expect((await readdir(resolve(defaultOut, 'runtime'))).sort()).toEqual([
      'runner-entry.js',
      'runner-entry.js.map',
      'shared-abc.js',
      'shared-abc.js.map',
      'start.js',
      'start.js.map',
      'worker-entry.js',
      'worker-entry.js.map',
    ])

    const noMapOut = resolve(root, 'out-no-map')
    const noMapResult = await tryMaterializePrebuiltInfra(
      createInfraTargets(noMapOut, { sourcemap: false }),
      {
        prebuiltDir,
        dependencyVersions: deps,
        allowSourceEntries: true,
      },
    )
    expect(noMapResult).toHaveLength(3)
    expect((await readdir(resolve(noMapOut, 'runtime'))).sort()).toEqual([
      'runner-entry.js',
      'shared-abc.js',
      'start.js',
      'worker-entry.js',
    ])
    expect(
      await readFile(resolve(noMapOut, 'runtime/worker-entry.js'), 'utf8'),
    ).not.toContain('sourceMappingURL')

    const hiddenOut = resolve(root, 'out-hidden')
    const hiddenResult = await tryMaterializePrebuiltInfra(
      createInfraTargets(hiddenOut, { sourcemap: 'hidden' }),
      {
        prebuiltDir,
        dependencyVersions: deps,
        allowSourceEntries: true,
      },
    )
    expect(hiddenResult).toHaveLength(3)
    expect((await readdir(resolve(hiddenOut, 'runtime'))).sort()).toEqual([
      'runner-entry.js',
      'runner-entry.js.map',
      'shared-abc.js',
      'shared-abc.js.map',
      'start.js',
      'start.js.map',
      'worker-entry.js',
      'worker-entry.js.map',
    ])
    expect(
      await readFile(resolve(hiddenOut, 'runtime/worker-entry.js'), 'utf8'),
    ).not.toContain('sourceMappingURL')
  })

  it('reports every file it could not copy', async () => {
    const root = await createTempDir('neem-prebuilt-missing-')
    const prebuiltDir = resolve(root, 'prebuilt')
    const deps = { effect: '4.1.4' }
    await writeFakePrebuiltInfra(prebuiltDir, deps)
    const missing = ['start.js', 'worker-entry.js']
    for (const file of missing) await rm(resolve(prebuiltDir, file))

    // Failing on the first would leave the others writing to the output.
    const copying = tryMaterializePrebuiltInfra(
      createInfraTargets(resolve(root, 'out')),
      { prebuiltDir, dependencyVersions: deps, allowSourceEntries: true },
    )
    const error = await copying.catch((error: Error) => error)
    for (const file of missing) {
      expect(error).toMatchObject({ message: expect.stringContaining(file) })
    }
  })

  it('falls back to Rolldown on incompatible options, dependency skew, invalid meta, or opt-out', async () => {
    const root = await createTempDir('neem-prebuilt-fallback-')
    const prebuiltDir = resolve(root, 'prebuilt')
    const deps = { effect: '4.1.4', pino: '10.4.0' }
    await writeFakePrebuiltInfra(prebuiltDir, deps)

    // Inline maps, embedded sources and mapped dependencies require Rolldown.
    expect(
      await tryMaterializePrebuiltInfra(
        createInfraTargets(resolve(root, 'inline'), { sourcemap: 'inline' }),
        { prebuiltDir, dependencyVersions: deps, allowSourceEntries: true },
      ),
    ).toBeUndefined()
    expect(
      await tryMaterializePrebuiltInfra(
        createInfraTargets(resolve(root, 'include-sources'), {
          sourcemapSources: 'include',
        }),
        { prebuiltDir, dependencyVersions: deps, allowSourceEntries: true },
      ),
    ).toBeUndefined()
    expect(
      await tryMaterializePrebuiltInfra(
        createInfraTargets(resolve(root, 'include-dependencies'), {
          sourcemapDependencies: 'include',
        }),
        { prebuiltDir, dependencyVersions: deps, allowSourceEntries: true },
      ),
    ).toBeUndefined()

    // Overridden dependency version or key mismatch triggers fallback.
    expect(
      await tryMaterializePrebuiltInfra(
        createInfraTargets(resolve(root, 'dep-skew')),
        {
          prebuiltDir,
          dependencyVersions: { effect: '4.1.5', pino: '10.4.0' },
          allowSourceEntries: true,
        },
      ),
    ).toBeUndefined()
    expect(
      await tryMaterializePrebuiltInfra(
        createInfraTargets(resolve(root, 'dep-extra')),
        {
          prebuiltDir,
          dependencyVersions: { ...deps, extra: '1.0.0' },
          allowSourceEntries: true,
        },
      ),
    ).toBeUndefined()

    // Explicit env opt-out triggers fallback.
    const previous = process.env.NEEM_REBUILD_INFRA
    process.env.NEEM_REBUILD_INFRA = '1'
    try {
      expect(
        await tryMaterializePrebuiltInfra(
          createInfraTargets(resolve(root, 'opt-out')),
          { prebuiltDir, dependencyVersions: deps, allowSourceEntries: true },
        ),
      ).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env.NEEM_REBUILD_INFRA
      else process.env.NEEM_REBUILD_INFRA = previous
    }

    // Schema mismatch, missing entry in files, and path traversal are rejected.
    const badSchemaDir = resolve(root, 'bad-schema')
    await writeFakePrebuiltInfra(badSchemaDir, deps, {
      schemaVersion: NEEM_MANIFEST_SCHEMA_VERSION - 1,
    })
    expect(
      await tryMaterializePrebuiltInfra(
        createInfraTargets(resolve(root, 'out-bad-schema')),
        {
          prebuiltDir: badSchemaDir,
          dependencyVersions: deps,
          allowSourceEntries: true,
        },
      ),
    ).toBeUndefined()

    const missingEntryDir = resolve(root, 'missing-entry')
    await writeFakePrebuiltInfra(missingEntryDir, deps, {
      files: ['start.js', 'worker-entry.js'],
    })
    expect(
      await tryMaterializePrebuiltInfra(
        createInfraTargets(resolve(root, 'out-missing-entry')),
        {
          prebuiltDir: missingEntryDir,
          dependencyVersions: deps,
          allowSourceEntries: true,
        },
      ),
    ).toBeUndefined()

    const badPathDir = resolve(root, 'bad-path')
    await writeFakePrebuiltInfra(badPathDir, deps, {
      files: ['../escape.js'],
    })
    expect(
      await tryMaterializePrebuiltInfra(
        createInfraTargets(resolve(root, 'out-bad-path')),
        {
          prebuiltDir: badPathDir,
          dependencyVersions: deps,
          allowSourceEntries: true,
        },
      ),
    ).toBeUndefined()
  })
})

function createInfraTargets(outDir: string, build?: NeemBuildConfig) {
  const graph = createBuildGraph({
    configFile: resolve(outDir, '../neem.config.ts'),
    outDir,
    config: {
      build,
      runtimes: {
        api: {
          name: 'api',
          file: resolve(outDir, '../api/neem.runtime.ts'),
          directory: resolve(outDir, '../api'),
          planner: './planner.ts',
          declaration: defineRuntime({
            name: 'api',
            worker: { entry: './worker.ts' },
            planner: './planner.ts',
          }),
        },
      },
    },
  })
  return [graph.startEntry, graph.workerEntry, graph.hostRunnerEntry] as const
}

async function writeFakePrebuiltInfra(
  dir: string,
  dependencies: Record<string, string>,
  overrides: Partial<PrebuiltInfraMeta> = {},
): Promise<void> {
  await mkdir(dir, { recursive: true })
  const files = [
    'start.js',
    'start.js.map',
    'worker-entry.js',
    'worker-entry.js.map',
    'runner-entry.js',
    'runner-entry.js.map',
    'shared-abc.js',
    'shared-abc.js.map',
  ]
  for (const file of files) {
    if (file.endsWith('.js')) {
      await writeFile(
        resolve(dir, file),
        `export const file = ${JSON.stringify(file)}\n//# sourceMappingURL=${file}.map\n`,
      )
    } else {
      await writeFile(resolve(dir, file), '{"version":3,"sources":[]}\n')
    }
  }
  const meta: PrebuiltInfraMeta = {
    schemaVersion: NEEM_MANIFEST_SCHEMA_VERSION,
    entries: {
      start: 'start.js',
      worker: 'worker-entry.js',
      runner: 'runner-entry.js',
    },
    files,
    dependencies,
    ...overrides,
  }
  await writeFile(
    resolve(dir, PREBUILT_INFRA_META_FILE),
    `${JSON.stringify(meta, null, 2)}\n`,
  )
}
