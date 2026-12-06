import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { access, cp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, dirname, resolve } from 'node:path'

import { onTestFinished } from 'vitest'

import { createTempDir } from '../../support/temp.ts'

export type NeemProbeEvent = {
  source: 'neem:test-probe'
  event: string
  pid: number | undefined
  sequence: number
  timestamp: string
  [key: string]: unknown
}

type RawNeemProbeEvent = {
  source: 'neem:test-probe'
  event: string
  [key: string]: unknown
}

export type SpawnedNeem = {
  child: ChildProcess
  stdout: () => string
  stderr: () => string
  events: () => readonly NeemProbeEvent[]
  waitForEvent: (
    predicate: (event: NeemProbeEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<NeemProbeEvent>
  waitForExit: () => Promise<{ code: number | null; signal: string | null }>
  stop: (
    options?: StopOptions,
  ) => Promise<{ code: number | null; signal: string | null }>
}

export type StopOptions = { killAfterMs?: number }

type ForceKillDetails = { killAfterMs: number; pid: number | undefined }

const defaultKillAfterMs = 2_000

const neemBin = resolve(import.meta.dirname, '../../../bin/neem.js')

export function spawnNeem(
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): SpawnedNeem {
  return spawnNode([neemBin, ...args], options)
}

export function spawnNode(
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): SpawnedNeem {
  const events: NeemProbeEvent[] = []
  let stdout = ''
  let stderr = ''
  let exitState: { code: number | null; signal: string | null } | undefined
  let forceKillDetails: ForceKillDetails | undefined

  const child = spawn(process.execPath, args, {
    cwd: options.cwd,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      NEEM_TEST_PROBE: '1',
      // Every neem host binds its server, and the default port would collide
      // across tests; tests that probe the server pass their own port.
      NEEM_SERVER_PORT: '0',
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })

  child.stdout?.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  child.on('message', (message) => {
    if (isRawProbeEvent(message)) {
      events.push({
        ...message,
        pid: child.pid,
        sequence: events.length + 1,
        timestamp: new Date().toISOString(),
      })
    }
  })

  const exit = new Promise<{ code: number | null; signal: string | null }>(
    (resolveExit, reject) => {
      child.once('error', reject)
      // Wait for `close` so piped stdout/stderr finish draining before callers
      // inspect them after `waitForExit()`.
      child.once('close', (code, signal) => {
        exitState = { code, signal }
        resolveExit(exitState)
      })
    },
  )

  const neem: SpawnedNeem = {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    events: () => events,
    async waitForEvent(predicate, timeoutMs = 10_000) {
      const started = Date.now()
      while (Date.now() - started < timeoutMs) {
        const event = events.find(predicate)
        if (event) return event

        if (exitState) {
          throw new Error(
            [
              `Process exited before expected event with code ${exitState.code} and signal ${exitState.signal}`,
              formatProcessDiagnostics(
                events,
                stdout,
                stderr,
                forceKillDetails,
              ),
            ].join('\n'),
          )
        }

        await wait(25)
      }

      throw new Error(
        [
          `Timed out after ${timeoutMs}ms`,
          formatProcessDiagnostics(events, stdout, stderr, forceKillDetails),
        ].join('\n'),
      )
    },
    waitForExit: () => exit,
    async stop(options = {}) {
      if (!isChildRunning(child, exitState)) return await exit

      const killAfterMs = options.killAfterMs ?? defaultKillAfterMs
      child.kill('SIGTERM')
      const timeout = setTimeout(() => {
        if (!isChildRunning(child, exitState)) return
        forceKillDetails = { killAfterMs, pid: child.pid }
        child.kill('SIGKILL')
      }, killAfterMs)

      try {
        return await exit
      } finally {
        clearTimeout(timeout)
      }
    },
  }

  // Own cleanup here so failed assertions and timed-out runNeem calls cannot
  // leave a child running merely because a caller forgot to track it.
  onTestFinished(async () => {
    await neem.stop()
  })
  return neem
}

export async function runNeem(
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<SpawnedNeem> {
  const neem = spawnNeem(args, options)
  const exit = await neem.waitForExit()
  if (exit.code !== 0) {
    throw new Error(
      `neem ${args.join(' ')} failed with code ${exit.code}\n${formatProcessOutput(
        neem.stdout(),
        neem.stderr(),
      )}`,
    )
  }
  return neem
}

export async function createNeemFixture(
  options: { config?: string } = {},
): Promise<{
  dir: string
  fixtureDir: string
  configFile: string
  appFile: string
  outDir: string
  eventsFile: string
}> {
  const tempRoot = resolve(import.meta.dirname, '../.tmp')
  // Keep fixtures inside the package so native ESM and Rolldown can resolve
  // workspace dependencies through the ancestor node_modules directories.
  const dir = await createTempDir('case-', tempRoot)
  const fixtureDir = resolve(dir, 'fixtures')
  await cp(resolve(import.meta.dirname, '../fixtures'), fixtureDir, {
    recursive: true,
  })

  return {
    dir,
    fixtureDir,
    configFile: resolve(
      fixtureDir,
      'cases',
      options.config ?? 'runtime',
      'neem.config.ts',
    ),
    appFile: resolve(fixtureDir, 'shared/workers/runtime-app.ts'),
    outDir: resolve(dir, 'dist'),
    eventsFile: resolve(dir, 'events.jsonl'),
  }
}

/**
 * Writes a `--import` module that fails any load of build or development
 * tooling. A preview build's child process inherits the flag and is exempt:
 * it is where that tooling belongs.
 */
export async function writeProductionImportGuard(path: string): Promise<void> {
  await writeFile(
    path,
    String.raw`
    const forbidden = /^(rolldown(?:\/|$)|oxc-resolver$)|\/dev\/session\./
    const reject = (specifier) => {
      throw new Error('Production loaded development tooling: ' + specifier)
    }
    if (/preview-build\.[jt]s$/.test(process.argv[1] ?? '')) {
      // Build process: the guard applies to the serving process only.
    } else if (process.versions.bun) {
      const { plugin } = await import('bun')
      plugin({ name: 'production-import-guard', setup(build) {
        build.onResolve({ filter: forbidden }, ({ path }) => reject(path))
      } })
    } else {
      const { registerHooks } = await import('node:module')
      registerHooks({ resolve(specifier, context, next) {
        if (forbidden.test(specifier)) reject(specifier)
        return next(specifier, context)
      } })
    }
  `,
  )
}

export async function readRuntimeEvents(file: string): Promise<RuntimeEvent[]> {
  const content = await readFile(file, 'utf8').catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  })
  return getCompleteJsonLines(content).map(
    (line) => JSON.parse(line) as RuntimeEvent,
  )
}

export async function expectFile(path: string): Promise<void> {
  await access(path)
}

export async function updateFileAtomically(
  path: string,
  update: (content: string) => string,
): Promise<void> {
  const content = await readFile(path, 'utf8')
  await writeFileAtomically(path, update(content))
}

export async function editWorkerFile(
  neem: SpawnedNeem,
  path: string,
  update: (content: string) => string,
): Promise<void> {
  const content = update(await readFile(path, 'utf8'))
  const sequence = neem.events().length

  function reported(event: NeemProbeEvent) {
    return (
      event.sequence > sequence &&
      (event.event === 'watcher:worker-patch' ||
        event.event === 'watcher:worker-patch-failed')
    )
  }

  // Rolldown restarts its macOS watcher after rebuilds and can miss a nearby edit.
  // Retry only until the watcher reports it; runtime failures must still fail the test.
  for (let attempt = 0; attempt < 9; attempt++) {
    if (neem.events().some(reported)) return
    await writeFileAtomically(path, `${content}${'\n'.repeat(attempt)}`)
    const deadline = Date.now() + 1_500
    while (Date.now() < deadline) {
      if (neem.events().some(reported)) return
      await wait(25)
    }
  }

  throw new Error(
    `Worker watcher never reported the edit to ${path}\n${formatProcessDiagnostics(
      neem.events(),
      neem.stdout(),
      neem.stderr(),
      undefined,
    )}`,
  )
}

/**
 * Waits until a runtime that (re)started after probe sequence `since` accepts
 * patches: `threads` of its threads are registered as patch clients, and the
 * host started or recovery restarted the runtime. Edits made earlier fall back
 * to replacing the threads instead of patching them.
 */
export async function waitForPatchClients(
  neem: SpawnedNeem,
  options: { threads: number; runtimeName?: string; since?: number },
): Promise<void> {
  const { threads, runtimeName, since = 0 } = options
  const ofRuntime = (event: NeemProbeEvent) =>
    !runtimeName || event.runtimeName === runtimeName
  await waitFor(
    () => {
      const events = neem.events().filter((event) => event.sequence > since)
      const registered = events.filter(
        (event) =>
          event.event === 'runtime:patch-client-registered' && ofRuntime(event),
      )
      const ready = events.some(
        (event) =>
          event.event === 'runtime:ready' ||
          (event.event === 'runtime:recovered' && ofRuntime(event)),
      )
      return ready && registered.length >= threads
    },
    35_000,
    () =>
      formatProcessDiagnostics(
        neem.events(),
        neem.stdout(),
        neem.stderr(),
        undefined,
      ),
  )
}

export async function writeFileAtomically(
  path: string,
  content: string,
): Promise<void> {
  const tempFile = resolve(
    dirname(path),
    `.${basename(path)}.${process.pid}.${Date.now()}.${Math.random()
      .toString(16)
      .slice(2)}.tmp`,
  )

  try {
    await writeFile(tempFile, content)
    await rename(tempFile, path)
  } catch (error) {
    await rm(tempFile, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function waitFor<T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 5_000,
  getDetails: () => string = () => '',
): Promise<T> {
  const started = Date.now()
  let lastError: unknown
  while (Date.now() - started < timeoutMs) {
    try {
      const result = await fn()
      if (result) return result
    } catch (error) {
      lastError = error
    }
    await wait(25)
  }
  const details = getDetails()
  if (lastError) {
    throw new Error(`Timed out after ${timeoutMs}ms\n${details}`, {
      cause: lastError,
    })
  }
  throw new Error(`Timed out after ${timeoutMs}ms\n${details}`)
}

// A port that listen(0) hands out comes from the ephemeral range, so once the
// probe releases it, any concurrent connect or listen(0) can take it before
// Neem binds it. Pick ports below the Linux (32768-60999) and macOS
// (49152-65535) ephemeral ranges, which only explicit binds can claim.
// Partition the range into disjoint per-worker strides so concurrent Vitest
// workers (and consecutive isolated test files) never probe the same port, and
// advance monotonically within each slot to avoid reusing recently closed ports.
const PROBED_PORTS = { min: 20_000, max: 32_000 }
const PORT_SLOTS = 128
const PORTS_PER_SLOT = Math.floor(
  (PROBED_PORTS.max - PROBED_PORTS.min) / PORT_SLOTS,
)
const slotCursors = new Map<number, number>()

function resolvePortSlot(): number {
  const raw = process.env.VITEST_WORKER_ID ?? process.env.VITEST_POOL_ID
  const parsed = raw !== undefined ? Number.parseInt(raw, 10) : Number.NaN
  const id = Number.isInteger(parsed) && parsed > 0 ? parsed - 1 : process.pid
  return ((id % PORT_SLOTS) + PORT_SLOTS) % PORT_SLOTS
}

export async function getFreePort(): Promise<number> {
  const slot = resolvePortSlot()
  for (let attempt = 0; attempt < PORTS_PER_SLOT; attempt++) {
    const offset = slotCursors.get(slot) ?? 0
    slotCursors.set(slot, (offset + 1) % PORTS_PER_SLOT)
    const port = PROBED_PORTS.min + slot + offset * PORT_SLOTS
    if (await canListen(port)) return port
  }
  throw new Error('Failed to find a free local TCP port')
}

function canListen(port: number): Promise<boolean> {
  return new Promise((resolveListen) => {
    const server = createServer()
    server.once('error', () => resolveListen(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolveListen(true))
    })
  })
}

export async function getDistinctFreePorts(count: number): Promise<number[]> {
  if (count > PORTS_PER_SLOT) {
    throw new RangeError(
      `Cannot allocate ${count} distinct ports from a ${PORTS_PER_SLOT}-port worker slot`,
    )
  }
  const ports = new Set<number>()
  for (
    let attempt = 0;
    attempt < PORTS_PER_SLOT && ports.size < count;
    attempt++
  ) {
    const port = await getFreePort()
    if (ports.has(port)) break
    ports.add(port)
  }
  if (ports.size < count) {
    throw new Error(
      `Failed to find ${count} distinct free local TCP ports in worker slot`,
    )
  }
  return [...ports]
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isRawProbeEvent(message: unknown): message is RawNeemProbeEvent {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as NeemProbeEvent).source === 'neem:test-probe' &&
    typeof (message as NeemProbeEvent).event === 'string'
  )
}

function formatProcessOutput(stdout: string, stderr: string): string {
  return [`stdout:\n${stdout}`, `stderr:\n${stderr}`].join('\n')
}

function formatProcessDiagnostics(
  events: readonly NeemProbeEvent[],
  stdout: string,
  stderr: string,
  forceKillDetails: ForceKillDetails | undefined,
): string {
  return [
    forceKillDetails
      ? `Process was force-killed after ${forceKillDetails.killAfterMs}ms with SIGKILL (pid ${forceKillDetails.pid ?? 'unknown'})`
      : undefined,
    `events:\n${JSON.stringify(events, null, 2)}`,
    formatProcessOutput(stdout, stderr),
  ]
    .filter(Boolean)
    .join('\n')
}

function isChildRunning(
  child: ChildProcess,
  exitState: { code: number | null; signal: string | null } | undefined,
): boolean {
  return !exitState && child.exitCode === null && child.signalCode === null
}

function getCompleteJsonLines(content: string): string[] {
  if (!content) return []
  const lines = content.split('\n')
  if (!content.endsWith('\n')) lines.pop()
  return lines.filter(Boolean)
}

export type RuntimeEvent = {
  event: string
  name?: string
  mode?: string
  data?: Record<string, unknown>
  definition?: { fixture?: string }
  [key: string]: unknown
}
