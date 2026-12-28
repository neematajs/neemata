import { access, readFile, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import type {
  NeemProbeEvent,
  RuntimeEvent,
  SpawnedNeem,
} from './support/e2e.ts'
import {
  createNeemFixture,
  editWorkerFile,
  getFreePort,
  readRuntimeEvents,
  spawnNeem,
  updateFileAtomically,
  waitFor,
  writeFileAtomically,
} from './support/e2e.ts'

describe('Neem watcher dev reload', () => {
  it('reports broken config, stops runtime, then restarts after the config is fixed', async () => {
    const fixture = await createNeemFixture({ config: 'proxy' })
    const proxyPort = await getFreePort()
    const upstreamPort = await getFreePort()
    const originalConfig = await readFile(fixture.configFile, 'utf8')
    const neem = spawnNeem(
      ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
      {
        env: {
          NEEM_SERVER_PORT: String(proxyPort),
          NEEM_PROXY_UPSTREAM_PORT: String(upstreamPort),
          NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile,
        },
      },
    )

    await waitForProxy(proxyPort, neem)
    await waitForRuntimeEventCount(fixture.eventsFile, 'http-runtime-start', 1)

    await writeFileAtomically(
      fixture.configFile,
      "import { defineConfig } from '@nmtjs/neem'\n\nexport default defineConfig({\n",
    )

    const error = await neem.waitForEvent(
      (event) =>
        event.event === 'watcher:error' && isSerializedError(event.error),
      30_000,
    )
    expect(error.error).toMatchObject({ message: expect.any(String) })
    expect(
      neem.events().some((event) => event.event === 'runtime:stopped'),
    ).toBe(true)
    // Rolldown reports the unchanged broken config on every fresh watcher,
    // which must not count as another edit.
    const invalidations = () =>
      neem
        .events()
        .filter((event) => event.event === 'watcher:config-invalidated').length
    const reported = invalidations()
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(invalidations()).toBe(reported)

    await writeFileAtomically(
      fixture.configFile,
      `${originalConfig}\nexport const fixedReloadMarker = true\n`,
    )

    await waitForProbeEventCount(neem, 'watcher:config-invalidated', 1)
    await waitForProbeEventCount(neem, 'runtime:ready', 2)
    await waitForRuntimeEventCount(fixture.eventsFile, 'http-runtime-stop', 1)
    await waitForRuntimeEventCount(fixture.eventsFile, 'http-runtime-start', 2)
    await waitForProxy(proxyPort, neem)

    await neem.stop()
  }, 60_000)

  it('removes stale runtime artifacts when a runtime is removed from config', async () => {
    const fixture = await createNeemFixture({ config: 'generic-runtime' })
    const originalConfig = await readFile(fixture.configFile, 'utf8')
    const jobsStartFile = resolve(fixture.outDir, 'runtimes/jobs/start.js')
    const manifestFile = resolve(fixture.outDir, 'neem.manifest.json')
    const neem = spawnNeem(
      ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
      { env: { NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile } },
    )

    await waitForProbeEventCount(neem, 'runtime:ready', 1)
    await waitForFile(jobsStartFile)
    await expectManifestRuntimes(manifestFile, ['api', 'jobs'])

    await writeFileAtomically(
      fixture.configFile,
      originalConfig.replace(", './jobs.runtime.ts'", ''),
    )

    await waitForProbeEventCount(neem, 'watcher:config-invalidated', 1)
    await waitForProbeEventCount(neem, 'runtime:ready', 2)
    await waitForMissingFile(jobsStartFile)
    await expectManifestRuntimes(manifestFile, ['api'])

    await neem.stop()
  }, 60_000)

  it('restarts watcher and runtime after a runtime declaration changes', async () => {
    const fixture = await createNeemFixture({ config: 'generic-runtime' })
    const runtimeFile = resolve(
      fixture.fixtureDir,
      'cases/generic-runtime/api.runtime.ts',
    )
    const neem = spawnNeem(
      ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
      { env: { NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile } },
    )

    await waitForProbeEventCount(neem, 'runtime:ready', 1)

    await replaceInFile(
      runtimeFile,
      "  name: 'api',",
      "  name: 'api',\n  env: { NEEM_ENV_RUNTIME_ONLY: 'runtime-declaration-v2' },",
    )

    await waitForProbeEventCount(neem, 'watcher:config-invalidated', 1)
    await waitForProbeEventCount(neem, 'runtime:ready', 2)
    await waitForRuntimeEvent(
      fixture.eventsFile,
      (event) =>
        event.event === 'runtime-create' &&
        event.name?.startsWith('api:') === true &&
        (event.env as Record<string, unknown> | undefined)?.runtimeOnly ===
          'runtime-declaration-v2',
    )

    await neem.stop()
  }, 60_000)

  it('applies a config edit saved while the previous one is being built', async () => {
    const fixture = await createNeemFixture({ config: 'generic-runtime' })
    const buildFile = resolve(fixture.dir, 'worker-build')
    const holdFile = resolve(fixture.dir, 'hold-build')
    // Reports every worker build and holds it while the hold file exists, so
    // the second edit lands after the replacement loaded the first one.
    await replaceInFile(
      resolve(fixture.fixtureDir, 'cases/generic-runtime/api.runtime.ts'),
      "worker: { entry: '../../shared/workers/generic-runtime.ts' },",
      `worker: {
    entry: '../../shared/workers/generic-runtime.ts',
    build: {
      rolldown: {
        plugins: [
          {
            name: 'test:hold-build',
            async buildStart() {
              const { existsSync, writeFileSync } = await import('node:fs')
              if (!existsSync(${JSON.stringify(holdFile)})) return
              writeFileSync(${JSON.stringify(buildFile)}, '')
              while (existsSync(${JSON.stringify(holdFile)})) {
                await new Promise((resolve) => setTimeout(resolve, 10))
              }
            },
          },
        ],
      },
    },
  },`,
    )
    const neem = spawnNeem(
      ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
      { env: { NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile } },
    )
    await waitForProbeEventCount(neem, 'runtime:ready', 1)

    await writeFileAtomically(holdFile, '')
    await replaceInFile(
      fixture.configFile,
      "NEEM_ENV_ROOT_ONLY: 'root'",
      "NEEM_ENV_ROOT_ONLY: 'config-v2'",
    )
    await waitForFile(buildFile)
    await replaceInFile(fixture.configFile, 'config-v2', 'config-v3')
    await rm(holdFile)

    await waitForRuntimeEvent(
      fixture.eventsFile,
      (event) =>
        event.event === 'runtime-create' &&
        (event.env as Record<string, unknown> | undefined)?.rootOnly ===
          'config-v3',
    )

    await neem.stop()
  }, 60_000)

  it('converges rapid worker, logger, and plugin edits to the latest manifest', async () => {
    const fixture = await createNeemFixture({ config: 'plugin' })
    const manifestFile = resolve(fixture.outDir, 'neem.manifest.json')
    const workerFile = resolve(
      fixture.fixtureDir,
      'shared/workers/generic-runtime.ts',
    )
    const loggerFile = resolve(fixture.fixtureDir, 'shared/support/logger.ts')
    // The plugin entry imports it; the edit must reach the restarted host.
    const pluginFile = resolve(
      fixture.fixtureDir,
      'shared/support/plugin-marker.ts',
    )
    const neem = spawnNeem(
      ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
      { env: { NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile } },
    )

    const ready = await neem.waitForEvent(
      (event) => event.event === 'watcher:ready',
      30_000,
    )
    expectManifestEventIdentity(ready)
    await waitForRuntimeEventCount(fixture.eventsFile, 'runtime-start', 1)
    await waitForRuntimeEventCount(
      fixture.eventsFile,
      'plugin-runtime-ready',
      1,
    )

    await Promise.all([
      editWorkerFile(neem, workerFile, (content) => {
        const search = "record({ event: 'runtime-start', name: ctx.name })"
        expect(content).toContain(search)
        return content.replace(
          search,
          "record({ event: 'runtime-start', name: ctx.name, marker: 'worker-v2' })",
        )
      }),
      replaceInFile(loggerFile, "'Fixture'", "'Fixture logger-v2'"),
      replaceInFile(pluginFile, "'plugin-v1'", "'plugin-v2'"),
    ])

    const changeEvents = await waitForWatcherEventTypes(neem, [
      'watcher:worker-patch',
      'watcher:logger-changed',
      'watcher:plugin-changed',
    ])
    const manifestEvents = [
      ready,
      ...changeEvents.filter((event) => event.event !== 'watcher:worker-patch'),
    ]
    for (const event of manifestEvents) expectManifestEventIdentity(event)
    expectStrictlyIncreasingManifestRevisions(manifestEvents)

    await waitForRuntimeEvent(
      fixture.eventsFile,
      (event) =>
        event.event === 'runtime-start' && event.marker === 'worker-v2',
    )
    await waitForRuntimeEvent(
      fixture.eventsFile,
      (event) =>
        event.event === 'plugin-runtime-ready' && event.marker === 'plugin-v2',
    )
    await expectManifestArtifactsContainMarkers(manifestFile, {
      logger: 'logger-v2',
      plugin: 'plugin-v2',
    })

    await neem.stop()
  }, 60_000)
})

async function waitForProbeEventCount(
  neem: SpawnedNeem,
  eventName: string,
  count: number,
): Promise<void> {
  await waitFor(
    () =>
      neem.events().filter((event) => event.event === eventName).length >=
      count,
    35_000,
    () => formatSpawnedOutput(neem),
  )
}

async function waitForRuntimeEventCount(
  file: string,
  eventName: string,
  count: number,
): Promise<void> {
  let lastEvents: RuntimeEvent[] = []
  await waitFor(
    async () => {
      const events = await readRuntimeEvents(file)
      lastEvents = events
      return events.filter((event) => event.event === eventName).length >= count
    },
    30_000,
    () => JSON.stringify(lastEvents, null, 2),
  )
}

async function waitForRuntimeEvent(
  file: string,
  predicate: (event: RuntimeEvent) => boolean,
): Promise<RuntimeEvent> {
  let lastEvents: RuntimeEvent[] = []
  return await waitFor(
    async () => {
      const events = await readRuntimeEvents(file)
      lastEvents = events
      return events.find(predicate)
    },
    30_000,
    () => JSON.stringify(lastEvents, null, 2),
  )
}

async function waitForWatcherEventTypes(
  neem: SpawnedNeem,
  eventNames: readonly string[],
): Promise<NeemProbeEvent[]> {
  const required = new Set(eventNames)
  let lastEvents: readonly NeemProbeEvent[] = []
  return await waitFor(
    () => {
      const events = neem.events().filter((event) => required.has(event.event))
      lastEvents = events
      const seen = new Set(events.map((event) => event.event))
      return [...required].every((event) => seen.has(event)) ? events : false
    },
    30_000,
    () =>
      [JSON.stringify(lastEvents, null, 2), formatSpawnedOutput(neem)].join(
        '\n',
      ),
  )
}

async function waitForProxy(
  port: number,
  neem: SpawnedNeem,
): Promise<Record<string, any>> {
  return await waitFor(
    async () => {
      const response = await fetchJson(
        `http://127.0.0.1:${port}/api/proxy-check`,
      )
      return response?.status === 200 && response.body.runtime === 'api'
        ? response.body
        : false
    },
    30_000,
    () => formatSpawnedOutput(neem),
  )
}

async function expectManifestRuntimes(
  manifestFile: string,
  runtimes: string[],
): Promise<void> {
  await waitFor(async () => {
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as {
      runtimes?: Record<string, unknown>
    }
    expect(Object.keys(manifest.runtimes ?? {}).sort()).toEqual(runtimes)
    return true
  })
}

async function expectManifestArtifactsContainMarkers(
  manifestFile: string,
  markers: { logger: string; plugin: string },
): Promise<void> {
  await waitFor(async () => {
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as {
      config?: { logger?: { file?: string } }
      plugins?: Array<{ entry?: { file?: string } }>
    }

    const files = {
      logger: manifest.config?.logger?.file,
      plugin: manifest.plugins?.[0]?.entry?.file,
    }

    for (const [kind, file] of Object.entries(files)) {
      expect(file).toEqual(expect.any(String))
      const content = await readArtifactGraph(
        resolve(resolve(manifestFile, '..'), file as string),
      )
      expect(content).toContain(markers[kind as keyof typeof markers])
    }

    return true
  })
}

// Dev builds of plugin entries and the logger are code-split, so the marker
// may live in a chunk the entry imports, statically or lazily.
async function readArtifactGraph(entryFile: string): Promise<string> {
  const seen = new Set<string>()
  const contents: string[] = []
  const queue = [entryFile]
  while (queue.length) {
    const file = queue.shift() as string
    if (seen.has(file)) continue
    seen.add(file)
    const content = await readFile(file, 'utf8')
    contents.push(content)
    for (const match of content.matchAll(
      /(?:from\s+|import\()\s*"(\.\.?\/[^"]+)"/g,
    )) {
      queue.push(resolve(dirname(file), match[1] as string))
    }
  }
  return contents.join('\n')
}

async function waitForFile(path: string): Promise<void> {
  await waitFor(async () => {
    await access(path)
    return true
  })
}

async function waitForMissingFile(path: string): Promise<void> {
  await waitFor(async () => {
    try {
      await access(path)
      return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw error
    }
  })
}

async function replaceInFile(
  path: string,
  search: string,
  replacement: string,
): Promise<void> {
  await updateFileAtomically(path, (content) => {
    expect(content).toContain(search)
    return content.replace(search, replacement)
  })
}

async function fetchJson(
  url: string,
): Promise<{ status: number; body: Record<string, any> } | undefined> {
  const response = await fetch(url).catch(() => undefined)
  if (!response) return undefined
  const text = await response.text()
  const body = parseJsonObject(text)
  return { status: response.status, body }
}

function expectManifestEventIdentity(event: NeemProbeEvent): void {
  expect(event).toMatchObject({
    manifestFile: expect.stringMatching(/neem\.manifest\.json$/),
    manifestRevision: expect.any(Number),
    manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
}

function expectStrictlyIncreasingManifestRevisions(
  events: readonly NeemProbeEvent[],
): void {
  const revisions = events.map((event) => event.manifestRevision)
  expect(revisions).toEqual(
    revisions
      .filter((revision): revision is number => typeof revision === 'number')
      .sort((left, right) => left - right),
  )
  expect(new Set(revisions).size).toBe(revisions.length)
}

function isSerializedError(
  value: unknown,
): value is { message: string; name?: string; stack?: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { message?: unknown }).message === 'string'
  )
}

function parseJsonObject(text: string): Record<string, any> {
  try {
    const value = JSON.parse(text) as unknown
    return typeof value === 'object' && value !== null
      ? (value as Record<string, any>)
      : {}
  } catch {
    return {}
  }
}

function formatSpawnedOutput(neem: SpawnedNeem): string {
  return [`stdout:\n${neem.stdout()}`, `stderr:\n${neem.stderr()}`].join('\n')
}
