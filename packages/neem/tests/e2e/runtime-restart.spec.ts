import { readdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { SpawnedNeem } from './support/e2e.ts'
import {
  createNeemFixture,
  dropEntryExtensions,
  editWorkerFile,
  getDistinctFreePorts,
  readRuntimeEvents,
  spawnNeem,
  updateFileAtomically,
  waitFor,
  waitForPatchableRuntime,
  writeFileAtomically,
} from './support/e2e.ts'

describe('Neem runtime restart', () => {
  it('patches both threads in place after a leaf edit', async () => {
    const fixture = await createFixture()
    const neem = await startPatchable(fixture)
    const initial = await instances(fixture, neem, 'v1', 1)

    await editMarker(fixture, neem, 'v1', 'v2')
    const updated = await instances(fixture, neem, 'v2', 2)
    await applied(neem, 1)

    expect(new Set(updated.map((event) => event.threadId))).toEqual(
      new Set(initial.map((event) => event.threadId)),
    )
    expect(
      neem.events().filter((event) => event.event === 'runtime:thread-stopped'),
    ).toHaveLength(0)
    const events = await readRuntimeEvents(fixture.eventsFile)
    for (const next of updated) {
      const stopped = events.findIndex(
        (event) =>
          event.event === 'worker-instance-stop' &&
          event.threadId === next.threadId &&
          event.instance === 1,
      )
      expect(stopped).toBeGreaterThanOrEqual(0)
      expect(stopped).toBeLessThan(
        events.findIndex(
          (event) =>
            event.event === 'worker-instance-start' &&
            event.threadId === next.threadId &&
            event.instance === 2,
        ),
      )
    }
  }, 60_000)

  it('replaces the instance of a worker entry that accepts its own updates', async () => {
    const fixture = await createFixture()
    const worker = resolve(fixture.caseDir, 'api.worker.ts')
    await writeFileAtomically(
      worker,
      `${await readFile(worker, 'utf8')}\nimport.meta.hot?.accept()\n`,
    )
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)

    await editMarker(fixture, neem, 'v1', 'v2')
    await instances(fixture, neem, 'v2', 2)
    await applied(neem, 1)
  }, 60_000)

  it('keeps both threads running after an edit that changes no code', async () => {
    const fixture = await createFixture()
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)

    // A comment-only edit reaches the threads as an update with no patch file.
    await replaceInFile(
      fixture.valueFile,
      "marker: 'v1'",
      "marker: 'v1' /* unchanged */",
      neem,
    )
    const outcome = await neem.waitForEvent(
      (event) =>
        event.event === 'runtime:patch-applied' ||
        event.event === 'runtime:patch-fallback',
      30_000,
    )
    expect(outcome).toMatchObject({ event: 'runtime:patch-applied' })
    expect(
      neem.events().filter((event) => event.event === 'runtime:thread-stopped'),
    ).toHaveLength(0)
  }, 60_000)

  it('routes to the ports a patched instance bound, without restarting its threads', async () => {
    const fixture = await createFixture()
    const [serverPort] = await getDistinctFreePorts(1)
    await replaceInFile(fixture.valueFile, 'upstream: false', 'upstream: true')
    await replaceInFile(
      resolve(fixture.caseDir, 'api.runtime.ts'),
      "name: 'api',",
      "name: 'api',\n  proxy: { routing: { type: 'default' } },",
    )
    await writeFileAtomically(
      fixture.configFile,
      `import { defineConfig, definePlugin } from '@nmtjs/neem'

export default defineConfig({
  server: { hostname: '127.0.0.1', upstreamChecks: { interval: 50 } },
  plugins: [
    definePlugin({
      name: 'hooks',
      entry: '../../shared/support/plugin-hooks.ts',
    }),
  ],
  runtimes: ['./api.runtime.ts'],
})
`,
    )
    const neem = await startPatchable(fixture, {
      NEEM_SERVER_PORT: String(serverPort),
    })
    const url = `http://127.0.0.1:${serverPort}/value`
    const first = await routedPorts(fixture, neem, url, 'v1')
    const reloads = async () =>
      (await readRuntimeEvents(fixture.eventsFile)).filter(
        (event) => event.event === 'plugin-runtime-reload',
      )
    const reloaded = (await reloads()).length
    const edited = neem.events().length

    await editMarker(fixture, neem, 'v1', 'v2')
    await applied(neem, 1)
    const second = await routedPorts(fixture, neem, url, 'v2')
    expect(second).not.toEqual(first)

    expect(
      neem
        .events()
        .filter(
          (event) =>
            event.sequence > edited && event.event === 'runtime:thread-stopped',
        ),
    ).toHaveLength(0)
    // Hooks that track a runtime's upstreams hear about the move, once.
    const moved = (await reloads()).slice(reloaded)
    expect(moved).toHaveLength(1)
    expect(
      new Set(
        (moved[0]!.upstreams as string[]).map((upstream) =>
          Number(new URL(upstream).port),
        ),
      ),
    ).toEqual(second)
  }, 60_000)

  it('starts the patched marker after a planner-only reload', async () => {
    const fixture = await createFixture()
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)
    await editMarker(fixture, neem, 'v1', 'v2')
    await instances(fixture, neem, 'v2', 2)
    await applied(neem, 1)

    await replaceInFile(fixture.plannerFile, "label: 'one'", "label: 'changed'")
    await instances(fixture, neem, 'v2', 1)
    expect(
      neem.events().filter((event) => event.event === 'runtime:thread-stopped'),
    ).toHaveLength(2)
  }, 60_000)

  it('restarts on the third edit when the patch budget is two', async () => {
    const fixture = await createFixture()
    await replaceInFile(
      fixture.configFile,
      'defineConfig({',
      'defineConfig({ build: { updates: { maxPatches: 2 } },',
    )
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)

    for (let patch = 1; patch <= 2; patch++) {
      await editMarker(fixture, neem, `v${patch}`, `v${patch + 1}`)
      await instances(fixture, neem, `v${patch + 1}`, patch + 1)
      await applied(neem, patch)
    }
    expect(
      neem.events().filter((event) => event.event === 'runtime:thread-stopped'),
    ).toHaveLength(0)

    await editMarker(fixture, neem, 'v3', 'v4')
    const fallback = await neem.waitForEvent(
      (event) => event.event === 'runtime:patch-fallback',
      30_000,
    )
    expect(fallback.reason).toContain('patch budget')
    const retired = await patchFiles(fixture)
    expect(retired.length).toBeGreaterThan(0)
    await instances(fixture, neem, 'v4', 1)
    expect(
      neem.events().filter((event) => event.event === 'runtime:thread-stopped'),
    ).toHaveLength(2)

    // The first patch the new threads pull retires the old threads' files.
    await editMarker(fixture, neem, 'v4', 'v5')
    await instances(fixture, neem, 'v5', 2)
    await waitFor(async () => {
      const files = await patchFiles(fixture)
      return files.length > 0 && !files.some((file) => retired.includes(file))
    })
  }, 60_000)

  it('refreshes a stale bundle after host-internal crash recovery', async () => {
    const fixture = await createFixture()
    const crashFile = resolve(fixture.dir, 'crash')
    const neem = await startPatchable(fixture, {
      NEEM_RESTART_CRASH_FILE: crashFile,
    })
    await instances(fixture, neem, 'v1', 1)
    await editMarker(fixture, neem, 'v1', 'v2')
    await instances(fixture, neem, 'v2', 2)
    await applied(neem, 1)

    const crashed = neem.events().length
    await writeFile(crashFile, '')
    await instances(fixture, neem, 'v2', 1)
    // Recovery-created threads must accept patches too.
    await patchable(neem, crashed)
    await editMarker(fixture, neem, 'v2', 'v3')
    await instances(fixture, neem, 'v3', 2)
    await applied(neem, 2)
  }, 60_000)

  it('recovers a crashed runtime from output that includes accepted patches', async () => {
    const fixture = await createFixture()
    const crashFile = resolve(fixture.dir, 'crash')
    const retiredFile = resolve(fixture.dir, 'retired')
    const neem = await startPatchable(fixture, {
      NEEM_RESTART_CRASH_FILE: crashFile,
      NEEM_RESTART_RETIRED_FILE: retiredFile,
    })
    await instances(fixture, neem, 'v1', 1)
    await editMarker(fixture, neem, 'v1', 'v2')
    await instances(fixture, neem, 'v2', 2)
    await applied(neem, 1)

    // Pre-patch output would fail before readiness and exhaust recovery.
    await writeFile(retiredFile, '')
    await writeFile(crashFile, '')
    await instances(fixture, neem, 'v2', 1)
  }, 60_000)

  it('loads an edit to a lazily imported module that has not run yet', async () => {
    const fixture = await createFixture()
    const lazyFile = resolve(fixture.dir, 'lazy')
    const neem = await startPatchable(fixture, {
      NEEM_RESTART_LAZY_FILE: lazyFile,
    })
    await instances(fixture, neem, 'v1', 1)
    await replaceInFile(
      resolve(fixture.caseDir, 'lazy-value.ts'),
      "lazyValue = 'l1'",
      "lazyValue = 'l2'",
      neem,
    )
    // Its chunk on disk predates the edit, so the runtime restarts from
    // refreshed output instead of accepting a patch it cannot apply.
    const fallback = await neem.waitForEvent(
      (event) => event.event === 'runtime:patch-fallback',
      30_000,
    )
    expect(fallback.reason).toContain('not run yet')
    await instances(fixture, neem, 'v1', 1, 4)

    await writeFile(lazyFile, '')
    const loaded = await waitFor(async () => {
      const events = (await readRuntimeEvents(fixture.eventsFile)).filter(
        (event) => event.event === 'lazy-loaded',
      )
      return events.length >= 2 ? events : undefined
    }, 30_000)
    expect(loaded.map((event) => event.value)).toEqual(['l2', 'l2'])
  }, 60_000)

  it('applies a runtime change that waited behind a worker output refresh', async () => {
    const fixture = await createFixture()
    await replaceInFile(
      fixture.configFile,
      "runtimes: ['./api.runtime.ts']",
      "runtimes: ['./api.runtime.ts', './aux.runtime.ts']",
    )
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)
    await auxStarted(fixture, 'one')

    // The replacement starts slowly and then fails, so the aux planner change
    // queues behind the output refresh of the restart that follows.
    await editWorkerFile(neem, fixture.valueFile, (content) => {
      const definition = "marker: 'v1', upstream: false, startDelayMs: 0"
      const failStart = "failStart: string = 'never'"
      expect(content).toContain(definition)
      expect(content).toContain(failStart)
      return content
        .replace(
          definition,
          "marker: 'v2', upstream: false, startDelayMs: 2000",
        )
        .replace(failStart, "failStart: string = 'patched'")
    })
    await instances(fixture, neem, 'v2', 2)
    await replaceInFile(
      resolve(fixture.caseDir, 'aux.planner.ts'),
      "label: 'one'",
      "label: 'two'",
    )
    await neem.waitForEvent(
      (event) =>
        event.event === 'watcher:runtime-changed' &&
        event.runtimeName === 'aux',
      30_000,
    )
    await auxStarted(fixture, 'two')
  }, 60_000)

  it('runs dispose callbacks of replaced modules with their hot data', async () => {
    const fixture = await createFixture()
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)
    await editMarker(fixture, neem, 'v1', 'v2')
    await instances(fixture, neem, 'v2', 2)
    await editMarker(fixture, neem, 'v2', 'v3')
    await instances(fixture, neem, 'v3', 3)

    const disposed = (await readRuntimeEvents(fixture.eventsFile))
      .filter((event) => event.event === 'definition-dispose')
      .map((event) => [event.marker, event.previous])
    expect(disposed).toHaveLength(4)
    expect(disposed).toEqual(
      expect.arrayContaining([
        ['v1', undefined],
        ['v2', 'v1'],
      ]),
    )
  }, 60_000)

  it('refreshes full output for threads that start after an update reached none', async () => {
    const fixture = await createFixture()
    await replaceInFile(
      fixture.plannerFile,
      "workers: [{ label: 'one' }, { label: 'two' }]",
      'workers: []',
    )
    const neem = start(fixture)
    await neem.waitForEvent((event) => event.event === 'runtime:ready', 35_000)

    await editMarker(fixture, neem, 'v1', 'v2')
    // Applied to no thread, the update exists only in source and the patch
    // channel; the next start loads refreshed output.
    await neem.waitForEvent(
      (event) =>
        event.event === 'runtime:patch-applied' && event.runtimeName === 'api',
      30_000,
    )
    await replaceInFile(
      fixture.plannerFile,
      'workers: []',
      "workers: [{ label: 'one' }]",
    )
    await instances(fixture, neem, 'v2', 1, 1)
  }, 60_000)

  it('keeps the last instance on a syntax error and patches after repair', async () => {
    const fixture = await createFixture()
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)
    await replaceInFile(fixture.valueFile, "marker: 'v1'", 'marker: !!!', neem)
    await neem.waitForEvent(
      (event) => event.event === 'watcher:worker-patch-failed',
      30_000,
    )
    expect(
      neem.events().filter((event) => event.event === 'runtime:thread-stopped'),
    ).toHaveLength(0)

    await replaceInFile(fixture.valueFile, 'marker: !!!', "marker: 'v2'", neem)
    await instances(fixture, neem, 'v2', 2)
    await applied(neem, 1)
  }, 60_000)

  it('recovers from failed rebuilds of entries declared without extensions', async () => {
    const fixture = await createFixture()
    await dropEntryExtensions(fixture.caseDir)
    const worker = resolve(fixture.caseDir, 'api.worker.ts')
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)

    await replaceInFile(worker, '  definition,', '  definition: !!!,', neem)
    await neem.waitForEvent(
      (event) => event.event === 'watcher:worker-patch-failed',
      30_000,
    )
    await replaceInFile(fixture.valueFile, "marker: 'v1'", "marker: 'v2'")
    await replaceInFile(worker, '  definition: !!!,', '  definition,', neem)
    await instances(fixture, neem, 'v2', 2)

    // A planner change restarts the threads from the rebuilt entry files.
    await replaceInFile(fixture.plannerFile, "label: 'one'", "label: 'changed'")
    await instances(fixture, neem, 'v2', 1)
  }, 60_000)

  it('defers a restart while the worker source fails to build', async () => {
    const fixture = await createFixture()
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)
    await editMarker(fixture, neem, 'v1', 'v2')
    await instances(fixture, neem, 'v2', 2)
    await applied(neem, 1)

    await replaceInFile(fixture.valueFile, "marker: 'v2'", 'marker: !!!', neem)
    await neem.waitForEvent(
      (event) => event.event === 'watcher:worker-patch-failed',
      30_000,
    )
    await replaceInFile(fixture.plannerFile, "label: 'one'", "label: 'changed'")
    await neem.waitForEvent(
      (event) =>
        event.event === 'runtime:restart-deferred' &&
        event.runtimeName === 'api',
      30_000,
    )
    expect(
      neem.events().filter((event) => event.event === 'runtime:thread-stopped'),
    ).toHaveLength(0)

    await replaceInFile(fixture.valueFile, 'marker: !!!', "marker: 'v3'", neem)
    await instances(fixture, neem, 'v3', 1)
    const v1Starts = (await readRuntimeEvents(fixture.eventsFile)).filter(
      (event) =>
        event.event === 'worker-instance-start' && event.marker === 'v1',
    )
    expect(v1Starts).toHaveLength(2)
  }, 60_000)

  it('restarts from current output when a patch retires the instance', async () => {
    const fixture = await createFixture()
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)

    const retired = neem.events().length
    await editDefinition(fixture, neem, ['v1', 'v2'], ['never', 'patched'])
    const unavailable = await neem.waitForEvent(
      (event) => event.event === 'runtime:patch-unavailable',
      30_000,
    )
    expect(unavailable.reason).toContain('Worker start failed for v2')
    // Recovery starts fresh threads from output that includes the edit.
    await instances(fixture, neem, 'v2', 1)
    expect(
      neem.events().filter((event) => event.event === 'runtime:thread-stopped'),
    ).toHaveLength(2)

    // The recovered threads accept patches again.
    await patchable(neem, retired)
    await editDefinition(fixture, neem, ['v2', 'v3'], ['patched', 'never'])
    await instances(fixture, neem, 'v3', 2)
    await applied(neem, 1)
  }, 60_000)

  it('waits for the next successful build when the restarted output also fails', async () => {
    const fixture = await createFixture()
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)

    await editDefinition(fixture, neem, ['v1', 'v2'], ['never', 'always'])
    await neem.waitForEvent(
      (event) => event.event === 'runtime:patch-unavailable',
      30_000,
    )
    // Recovery restarts from the same failing definition and gives up; the
    // dev session keeps running with the runtime failed.
    await neem.waitForEvent(
      (event) => event.event === 'runtime:error' && event.runtimeName === 'api',
      30_000,
    )
    await instances(fixture, neem, 'v2', 1)

    await editDefinition(fixture, neem, ['v2', 'v3'], ['always', 'never'])
    await instances(fixture, neem, 'v3', 1)
  }, 60_000)

  it('restarts a crashed watcher and applies patches afterwards', async () => {
    const fixture = await createFixture()
    const crashFile = resolve(fixture.dir, 'watcher-crash')
    const neem = await startPatchable(fixture, {
      NEEM_TEST_WATCHER_CRASH_FILE: crashFile,
    })
    await instances(fixture, neem, 'v1', 1)

    const crashed = neem.events().length
    await writeFile(crashFile, '')
    await neem.waitForEvent(
      (event) => event.event === 'watcher:restarted',
      30_000,
    )
    // The new watcher's build restarts the runtime, whose threads then pull
    // patches from it.
    await instances(fixture, neem, 'v1', 1, 4)
    await patchable(neem, crashed)

    await editMarker(fixture, neem, 'v1', 'v2')
    await instances(fixture, neem, 'v2', 2)
    await applied(neem, 1)
  }, 60_000)

  it('honors thread reload on the next worker definition', async () => {
    const fixture = await createFixture()
    const neem = await startPatchable(fixture)
    await instances(fixture, neem, 'v1', 1)
    await replaceInFile(
      resolve(fixture.caseDir, 'api.worker.ts'),
      '  definition,',
      "  definition,\n  reload: 'thread',",
      neem,
    )
    const fallback = await neem.waitForEvent(
      (event) => event.event === 'runtime:patch-fallback',
      30_000,
    )
    expect(fallback.reason).toContain("reload: 'thread'")
    // Only the re-executed definition declares it, after the running
    // instance was disposed, so recovery restarts the runtime.
    expect(
      neem
        .events()
        .some((event) => event.event === 'runtime:patch-unavailable'),
    ).toBe(true)
    await waitFor(
      () =>
        neem
          .events()
          .filter((event) => event.event === 'runtime:thread-started')
          .length === 4,
      30_000,
    )
  }, 60_000)
})

async function createFixture() {
  const fixture = await createNeemFixture({ config: 'runtime-restart' })
  const caseDir = resolve(fixture.fixtureDir, 'cases/runtime-restart')
  const valueFile = resolve(caseDir, 'definition.ts')
  const plannerFile = resolve(caseDir, 'api.planner.ts')
  return { ...fixture, caseDir, valueFile, plannerFile }
}

function start(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  env: NodeJS.ProcessEnv = {},
) {
  return spawnNeem(
    ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
    {
      env: { NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile, ...env },
    },
  )
}

// Edits made before the runtime is ready fall back to a restart, so tests
// that expect patches start from threads of a ready runtime.
async function startPatchable(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  env: NodeJS.ProcessEnv = {},
) {
  const neem = start(fixture, env)
  await patchable(neem)
  return neem
}

function patchable(neem: SpawnedNeem, since?: number) {
  return waitForPatchableRuntime(neem, {
    threads: 2,
    runtimeName: 'api',
    since,
  })
}

async function patchFiles(fixture: { outDir: string }): Promise<string[]> {
  const files = await readdir(fixture.outDir, { recursive: true })
  return files.filter((file) => file.includes('__neem_patch_'))
}

function editMarker(
  fixture: { valueFile: string },
  neem: SpawnedNeem,
  previous: string,
  next: string,
) {
  return replaceInFile(
    fixture.valueFile,
    `marker: '${previous}'`,
    `marker: '${next}'`,
    neem,
  )
}

// Change both fields together so the watcher cannot build a partial definition.
function editDefinition(
  fixture: { valueFile: string },
  neem: SpawnedNeem,
  [previousMarker, nextMarker]: [string, string],
  [previousFailStart, nextFailStart]: [string, string],
) {
  return editWorkerFile(neem, fixture.valueFile, (content) => {
    const marker = `marker: '${previousMarker}'`
    const failStart = `failStart: string = '${previousFailStart}'`
    expect(content).toContain(marker)
    expect(content).toContain(failStart)
    return content
      .replace(marker, `marker: '${nextMarker}'`)
      .replace(failStart, `failStart: string = '${nextFailStart}'`)
  })
}

async function replaceInFile(
  file: string,
  search: string,
  replacement: string,
  neem?: SpawnedNeem,
): Promise<void> {
  function update(content: string) {
    expect(content).toContain(search)
    return content.replace(search, replacement)
  }

  if (neem) {
    await editWorkerFile(neem, file, update)
  } else {
    await updateFileAtomically(file, update)
  }
}

async function instances(
  fixture: { eventsFile: string },
  neem: SpawnedNeem,
  marker: string,
  instance: number,
  count = 2,
) {
  return waitFor(
    async () => {
      const events = (await readRuntimeEvents(fixture.eventsFile)).filter(
        (event) =>
          event.event === 'worker-instance-start' &&
          event.marker === marker &&
          event.instance === instance,
      )
      return events.length >= count ? events : undefined
    },
    30_000,
    () => JSON.stringify(neem.events()) + '\n' + neem.stderr(),
  )
}

// Resolves with the ports the two threads serving `marker` listen on, once
// the proxy reached both. Reads the newest two: a restart binds new ones.
async function routedPorts(
  fixture: { eventsFile: string },
  neem: SpawnedNeem,
  url: string,
  marker: string,
) {
  const reached = new Set<number>()
  let ports: number[] = []
  let last = ''
  await waitFor(
    async () => {
      ports = (await readRuntimeEvents(fixture.eventsFile))
        .filter(
          (event) => event.event === 'worker-bound' && event.marker === marker,
        )
        .slice(-2)
        .map((event) => event.port as number)
      const response = await fetch(url).catch(() => undefined)
      if (!response) return false
      const text = await response.text()
      last = `${response.status} ${text}`
      if (response.status !== 200) return false
      const body = JSON.parse(text) as { marker: string; port: number }
      if (body.marker === marker) reached.add(body.port)
      return ports.length === 2 && ports.every((port) => reached.has(port))
    },
    30_000,
    () =>
      `reached ${[...reached].join()} of ${ports.join()} for ${marker} at ${url}\nlast: ${last}\n${JSON.stringify(neem.events())}\n${neem.stderr()}`,
  )
  return new Set(ports)
}

async function auxStarted(fixture: { eventsFile: string }, label: string) {
  await waitFor(
    async () =>
      (await readRuntimeEvents(fixture.eventsFile)).some(
        (event) => event.event === 'aux-start' && event.label === label,
      ),
    30_000,
  )
}

async function applied(neem: SpawnedNeem, count: number) {
  await waitFor(
    () =>
      neem.events().filter((event) => event.event === 'runtime:patch-applied')
        .length >= count,
    30_000,
    () => JSON.stringify(neem.events()) + '\n' + neem.stderr(),
  )
}
