import { readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { SpawnedNeem } from './support/e2e.ts'
import {
  createNeemFixture,
  editWorkerFile,
  getFreePort,
  runNeem,
  getDistinctFreePorts,
  readRuntimeEvents,
  spawnNeem,
  updateFileAtomically,
  waitFor,
  waitForPatchableRuntime,
} from './support/e2e.ts'

describe('Neem recovery health and proxy behavior', () => {
  it('refreshes proxy routing after a recovered worker binds a new upstream port', async () => {
    const fixture = await createNeemFixture({ config: 'recovery-proxy' })
    const [proxyPort, firstPort, secondPort] = await getDistinctFreePorts(3)
    const markerFile = resolve(fixture.dir, 'recovery-proxy-marker')
    const releaseFile = resolve(fixture.dir, 'recovery-proxy-release')
    await rm(markerFile, { force: true })
    await rm(releaseFile, { force: true })

    const neem = spawnNeem(
      ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
      {
        env: {
          NEEM_SERVER_PORT: String(proxyPort),
          NEEM_RECOVERY_PROXY_FIRST_PORT: String(firstPort),
          NEEM_RECOVERY_PROXY_SECOND_PORT: String(secondPort),
          NEEM_RECOVERY_PROXY_MARKER: markerFile,
          NEEM_RECOVERY_PROXY_RELEASE: releaseFile,
          NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile,
        },
      },
    )

    await neem.waitForEvent((event) => event.event === 'runtime:ready', 35_000)

    const initial = await waitForJson(
      `http://127.0.0.1:${proxyPort}/api/proxy-check`,
      (response) =>
        response.status === 200 &&
        response.body.attempt === 1 &&
        response.body.port === firstPort,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(initial.body).toMatchObject({
      attempt: 1,
      port: firstPort,
      runtime: 'api',
      thread: 'api:0',
    })
    // The proxy serves the probe itself, with no internal detail in the body.
    const initialReady = await fetchJson(`http://127.0.0.1:${proxyPort}/ready`)
    expect(initialReady).toEqual({
      status: 200,
      body: { ok: true, healthy: true, ready: true },
    })

    const crash = await fetchJson(`http://127.0.0.1:${proxyPort}/api/crash`)
    expect(crash?.status).toBe(200)
    expect(crash?.body).toMatchObject({ crashing: true, attempt: 1 })

    await waitForMatchingEventCount(
      fixture.eventsFile,
      (event) => event.event === 'recovery-proxy-delay' && event.attempt === 2,
      1,
    )

    // The crashed worker is detached while its replacement starts.
    const restarting = await fetch(
      `http://127.0.0.1:${proxyPort}/api/proxy-check`,
    )
    expect(restarting.status).toBe(503)
    expect(restarting.headers.get('retry-after')).toBe('1')
    expect(await restarting.text()).toBe('No upstream available\n')
    expect(await fetchJson(`http://127.0.0.1:${proxyPort}/ready`)).toEqual({
      status: 503,
      body: { ok: false, healthy: true, ready: false },
    })
    expect(
      (await fetchJson(`http://127.0.0.1:${proxyPort}/health`))?.status,
    ).toBe(200)
    await writeFile(releaseFile, '')

    await waitForMatchingEventCount(
      fixture.eventsFile,
      (event) => event.event === 'recovery-proxy-start' && event.attempt === 2,
      1,
    )

    const directRecovered = await waitForJson(
      `http://127.0.0.1:${secondPort}/direct-check`,
      (response) =>
        response.status === 200 &&
        response.body.attempt === 2 &&
        response.body.port === secondPort,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(directRecovered.body).toMatchObject({
      attempt: 2,
      port: secondPort,
      runtime: 'api',
      thread: 'api:0',
    })

    const proxiedRecovered = await waitForJson(
      `http://127.0.0.1:${proxyPort}/api/proxy-check`,
      (response) =>
        response.status === 200 &&
        response.body.attempt === 2 &&
        response.body.port === secondPort,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(proxiedRecovered.body).toMatchObject({
      attempt: 2,
      port: secondPort,
      runtime: 'api',
      thread: 'api:0',
    })
    await waitForJson(
      `http://127.0.0.1:${proxyPort}/ready`,
      (response) => response.status === 200 && response.body.ready === true,
      30_000,
      () => formatSpawnedOutput(neem),
    )

    await neem.stop()
  }, 60_000)

  it('keeps serving and ready in production while a crashed worker is replaced', async () => {
    const fixture = await createNeemFixture({ config: 'replace-worker' })
    const args = ['--config', fixture.configFile, '--outDir', fixture.outDir]
    await runNeem(['build', ...args])
    const port = await getFreePort()
    const neem = spawnNeem(['start', '--outDir', fixture.outDir], {
      env: {
        NEEM_SERVER_PORT: String(port),
        NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile,
      },
    })
    await neem.waitForEvent((event) => event.event === 'runtime:ready', 35_000)
    const starts = async () =>
      (await readRuntimeEvents(fixture.eventsFile))
        .filter((event) => event.event === 'replace-worker-start')
        .map((event) => event.name)
        .toSorted()
    expect(await starts()).toEqual(['api:0', 'api:1'])

    const origin = `http://127.0.0.1:${port}`
    const crashed = await (await fetch(`${origin}/crash`)).text()
    const statuses = new Set<number>()
    // Each worker answers with its name, so this ends once the proxy routes to
    // the replacement.
    await waitFor(
      async () => {
        const ready = await fetch(`${origin}/ready`)
        const response = await fetch(origin)
        statuses.add(ready.status).add(response.status)
        return (
          (await response.text()) === crashed && (await starts()).length === 3
        )
      },
      30_000,
      () => formatSpawnedOutput(neem),
    )
    // A request the dying worker still accepted may fail with 502. 503 is what
    // the proxy answers without an upstream, and /ready while not ready.
    expect(statuses).toContain(200)
    expect(statuses).not.toContain(503)
    expect(await starts()).toEqual(['api:0', 'api:1', crashed].toSorted())

    await neem.stop()
  }, 60_000)

  it('reports /ready as unavailable during worker recovery and ready after recovery', async () => {
    const fixture = await createNeemFixture({ config: 'recovery-health' })
    const [serverPort, firstPort, secondPort] = await getDistinctFreePorts(3)
    const markerFile = resolve(fixture.dir, 'recovery-health-marker')
    const releaseFile = resolve(fixture.dir, 'recovery-health-release')
    await rm(markerFile, { force: true })
    await rm(releaseFile, { force: true })

    const neem = spawnNeem(
      ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
      {
        env: {
          NEEM_SERVER_PORT: String(serverPort),
          NEEM_RECOVERY_HEALTH_FIRST_PORT: String(firstPort),
          NEEM_RECOVERY_HEALTH_SECOND_PORT: String(secondPort),
          NEEM_RECOVERY_HEALTH_MARKER: markerFile,
          NEEM_RECOVERY_HEALTH_RELEASE: releaseFile,
          NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile,
        },
      },
    )

    await neem.waitForEvent((event) => event.event === 'runtime:ready', 35_000)
    const initialReady = await waitForJson(
      `http://127.0.0.1:${serverPort}/ready`,
      (response) => response.status === 200 && response.body.ok === true,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(initialReady.body).toEqual({ ok: true, healthy: true, ready: true })

    const crash = await fetchJson(`http://127.0.0.1:${firstPort}/crash`)
    expect(crash?.status).toBe(200)
    expect(crash?.body).toMatchObject({ crashing: true, attempt: 1 })

    await waitForMatchingEventCount(
      fixture.eventsFile,
      (event) => event.event === 'recovery-health-delay' && event.attempt === 2,
      1,
    )

    // The recovery delay event above proves the worker is mid-restart, and it
    // stays there until released; the host itself stays healthy meanwhile.
    expect(await fetchJson(`http://127.0.0.1:${serverPort}/ready`)).toEqual({
      status: 503,
      body: { ok: false, healthy: true, ready: false },
    })
    await writeFile(releaseFile, '')

    const recoveredReady = await waitForJson(
      `http://127.0.0.1:${serverPort}/ready`,
      (response) => response.status === 200 && response.body.ok === true,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(recoveredReady.body).toEqual({
      ok: true,
      healthy: true,
      ready: true,
    })

    const recoveredUpstream = await waitForJson(
      `http://127.0.0.1:${secondPort}/health-check`,
      (response) =>
        response.status === 200 &&
        response.body.attempt === 2 &&
        response.body.port === secondPort,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(recoveredUpstream.body).toMatchObject({
      attempt: 2,
      port: secondPort,
      runtime: 'api',
      thread: 'api:0',
    })

    await neem.stop()
  }, 60_000)

  it('keeps health and proxy safe when a worker reload fails during start and recovers after a fix', async () => {
    const fixture = await createNeemFixture({ config: 'reload-start-failure' })
    const [serverPort, upstreamPort] = await getDistinctFreePorts(2)
    const logsFile = resolve(fixture.dir, 'reload-start-failure-logs.jsonl')
    const workerFile = resolve(
      fixture.fixtureDir,
      'cases/reload-start-failure/reload-start-failure.worker.ts',
    )
    const originalWorker = await readFile(workerFile, 'utf8')
    const badWorker = originalWorker
      .replace(
        "const RESPONSE_VERSION = 'good-v1'",
        "const RESPONSE_VERSION = 'bad-partial'",
      )
      .replace('const FAIL_ON_START = false', 'const FAIL_ON_START = true')
    const fixedWorker = originalWorker.replace(
      "const RESPONSE_VERSION = 'good-v1'",
      "const RESPONSE_VERSION = 'good-v2'",
    )
    expect(badWorker).not.toBe(originalWorker)
    expect(fixedWorker).not.toBe(originalWorker)

    const neem = spawnNeem(
      ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
      {
        env: {
          NEEM_SERVER_PORT: String(serverPort),
          NEEM_RELOAD_START_FAILURE_UPSTREAM_PORT: String(upstreamPort),
          NEEM_RELOAD_START_FAILURE_DELAY_MS: '2000',
          NEEM_LOG_EVENTS_FILE: logsFile,
          NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile,
        },
      },
    )

    await neem.waitForEvent((event) => event.event === 'runtime:ready', 35_000)
    const initial = await waitForJson(
      `http://127.0.0.1:${serverPort}/api/proxy-check`,
      (response) =>
        response.status === 200 && response.body.version === 'good-v1',
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(initial.body).toMatchObject({
      runtime: 'api',
      thread: 'api:0',
      version: 'good-v1',
    })

    await editWorkerFile(neem, workerFile, () => badWorker)
    await neem.waitForEvent(
      (event) => event.event === 'runtime:patch-fallback',
      30_000,
    )
    await waitForMatchingEventCount(
      fixture.eventsFile,
      (event) =>
        event.event === 'reload-start-failure-listening' &&
        event.version === 'bad-partial',
      1,
    )

    const reloadingReady = await fetchJson(
      `http://127.0.0.1:${serverPort}/ready`,
    )
    expect(reloadingReady).toMatchObject({
      status: 503,
      body: { ok: false, ready: false },
    })

    const reloadingProxy = await fetchJson(
      `http://127.0.0.1:${serverPort}/api/proxy-check`,
    )
    expect(reloadingProxy?.body.version).not.toBe('bad-partial')

    await waitForJson(
      `http://127.0.0.1:${serverPort}/health`,
      (response) => response.status === 503,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(await fetchJson(`http://127.0.0.1:${serverPort}/ready`)).toEqual({
      status: 503,
      body: { ok: false, healthy: false, ready: false },
    })
    // Probe bodies carry no error detail, so the log proves which failure took
    // the server down.
    const failureLog = await waitFor(
      async () =>
        (await readLogEvents(logsFile)).find(
          (event) => event.msg === 'Failed to reload Neem runtime api',
        ) ?? false,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(failureLog.err).toMatchObject({
      message: expect.stringContaining('bad-partial'),
    })

    const failedProxy = await fetch(
      `http://127.0.0.1:${serverPort}/api/proxy-check`,
    )
    expect(failedProxy.status).toBe(503)
    expect(failedProxy.headers.get('retry-after')).toBe('1')
    expect(await failedProxy.text()).toBe('No upstream available\n')

    await editWorkerFile(neem, workerFile, () => fixedWorker)
    await waitForProbeEventCount(neem, 'runtime:patch-fallback', 2)
    await waitForMatchingEventCount(
      fixture.eventsFile,
      (event) =>
        event.event === 'reload-start-failure-listening' &&
        event.version === 'good-v2',
      1,
    )

    const recoveredReady = await waitForJson(
      `http://127.0.0.1:${serverPort}/ready`,
      (response) => response.status === 200 && response.body.ok === true,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(recoveredReady.body).toEqual({
      ok: true,
      healthy: true,
      ready: true,
    })

    const recoveredProxy = await waitForJson(
      `http://127.0.0.1:${serverPort}/api/proxy-check`,
      (response) =>
        response.status === 200 && response.body.version === 'good-v2',
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(recoveredProxy.body).toMatchObject({
      runtime: 'api',
      thread: 'api:0',
      version: 'good-v2',
    })

    await neem.stop()
  }, 90_000)
})

describe('Neem readiness during worker patches', () => {
  it('reports /ready as unavailable while a patch replaces the runtime instance', async () => {
    const fixture = await createNeemFixture({ config: 'runtime-restart' })
    const caseDir = resolve(fixture.fixtureDir, 'cases/runtime-restart')
    const holdFile = resolve(fixture.dir, 'restart-hold')
    await updateFileAtomically(fixture.configFile, (content) =>
      content.replace(
        'defineConfig({',
        "defineConfig({ server: { hostname: '127.0.0.1' },",
      ),
    )
    const [serverPort] = await getDistinctFreePorts(1)
    const readyUrl = `http://127.0.0.1:${serverPort}/ready`

    const neem = spawnNeem(
      ['dev', '--config', fixture.configFile, '--outDir', fixture.outDir],
      {
        env: {
          NEEM_SERVER_PORT: String(serverPort),
          NEEM_RESTART_HOLD_FILE: holdFile,
          NEEM_RUNTIME_EVENTS_FILE: fixture.eventsFile,
        },
      },
    )
    await waitForPatchableRuntime(neem, { threads: 2, runtimeName: 'api' })
    await waitForJson(
      readyUrl,
      (response) => response.status === 200,
      30_000,
      () => formatSpawnedOutput(neem),
    )

    await editWorkerFile(neem, resolve(caseDir, 'definition.ts'), (content) =>
      content.replace("marker: 'v1'", "marker: 'v2'"),
    )
    // Both threads closed their first instance; the replacements are held.
    await waitForMatchingEventCount(
      fixture.eventsFile,
      (event) =>
        event.event === 'worker-instance-start' &&
        event.marker === 'v2' &&
        event.instance === 2,
      2,
    )
    const patching = await waitForJson(
      readyUrl,
      (response) => response.status === 503,
      10_000,
      () => formatSpawnedOutput(neem),
    )
    expect(patching.body).toEqual({ ok: false, healthy: true, ready: false })

    await writeFile(holdFile, '')
    await waitForProbeEventCount(neem, 'runtime:patch-applied', 1)
    await waitForJson(
      readyUrl,
      (response) => response.status === 200 && response.body.ready === true,
      30_000,
      () => formatSpawnedOutput(neem),
    )
    expect(
      neem.events().filter((event) => event.event === 'runtime:thread-stopped'),
    ).toHaveLength(0)

    await neem.stop()
  }, 60_000)
})

async function waitForMatchingEventCount(
  file: string,
  predicate: (
    event: Awaited<ReturnType<typeof readRuntimeEvents>>[number],
  ) => boolean,
  count: number,
): Promise<void> {
  let lastEvents: Awaited<ReturnType<typeof readRuntimeEvents>> = []
  await waitFor(
    async () => {
      const events = await readRuntimeEvents(file)
      lastEvents = events
      return events.filter(predicate).length >= count
    },
    30_000,
    () =>
      `Waiting for matching event x${count}\n${JSON.stringify(lastEvents, null, 2)}`,
  )
}

async function waitForProbeEventCount(
  neem: SpawnedNeem,
  eventName: string,
  count: number,
): Promise<void> {
  await waitFor(
    () =>
      neem.events().filter((event) => event.event === eventName).length >=
      count,
    30_000,
    () => formatSpawnedOutput(neem),
  )
}

async function readLogEvents(
  file: string,
): Promise<Array<Record<string, any>>> {
  const content = await readFile(file, 'utf8').catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  })
  return content
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>)
}

type JsonResponse = { status: number; body: Record<string, any> }

async function waitForJson(
  url: string,
  predicate: (response: JsonResponse) => boolean,
  timeoutMs: number,
  getDetails: () => string,
): Promise<JsonResponse> {
  let lastResponse: JsonResponse | undefined
  return await waitFor(
    async () => {
      const response = await fetchJson(url)
      if (response) lastResponse = response
      return response && predicate(response) ? response : false
    },
    timeoutMs,
    () =>
      [
        `url: ${url}`,
        `lastResponse: ${JSON.stringify(lastResponse)}`,
        getDetails(),
      ].join('\n'),
  )
}

async function fetchJson(url: string): Promise<JsonResponse | undefined> {
  const response = await fetch(url).catch(() => undefined)
  if (!response) return undefined
  const text = await response.text()
  return { status: response.status, body: parseJsonObject(text) }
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
