import { randomUUID } from 'node:crypto'
import { cp, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { stripVTControlCharacters } from 'node:util'

import { PgClient } from '@effect/sql-pg'
// The fixture is built against the package's exports, so the test reads its
// runs with the same build of the engine.
import { Client, decodeRun } from '@nmtjs/workflows'
import * as Postgres from '@nmtjs/workflows/postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as SqlClient from 'effect/sql/SqlClient'
import { describe, expect, it } from 'vitest'

import type { SpawnedNeem } from '../../../neem/tests/e2e/support/e2e.ts'
import {
  editWorkerFile,
  runNeem,
  spawnNeem,
  spawnNode,
  waitFor,
  waitForPatchableRuntime,
} from '../../../neem/tests/e2e/support/e2e.ts'
import { createTempDir } from '../../../neem/tests/support/temp.ts'
import { Greeting, Whisper } from '../fixtures/neem/app.ts'

const serverReady = 'NEEM_SERVER_READY\n'
const modes = ['production', 'development'] as const
type Mode = (typeof modes)[number]

/** What the planner of the fixture lays out, as Neem names its threads. */
const threads = [
  'workflows:coordinator:0',
  // The two of the `heavy` pool.
  'workflows:execution:0',
  'workflows:execution:1',
  // The one the `io` and `quiet` pools share, named after their group.
  'workflows:light:0',
]

type Recorded = {
  readonly event: string
  readonly version: string
  readonly thread: number
  readonly name?: string
  readonly role?: string
  readonly output?: unknown
}

async function createFixture(store?: 'postgres') {
  // Inside the package, so that the fixture resolves workspace packages.
  const dir = await createTempDir(
    'case-',
    resolve(import.meta.dirname, '../.neem'),
  )
  const fixtureDir = resolve(dir, 'fixture')
  await cp(resolve(import.meta.dirname, '../fixtures/neem'), fixtureDir, {
    recursive: true,
  })
  if (store) {
    await cp(
      resolve(fixtureDir, `store.${store}.ts`),
      resolve(fixtureDir, 'store.ts'),
    )
  }
  const eventsFile = resolve(dir, 'events.jsonl')
  return {
    fixtureDir,
    configFile: resolve(fixtureDir, 'neem.config.ts'),
    outDir: resolve(dir, 'out'),
    env: { WORKFLOWS_EVENTS_FILE: eventsFile },
    async events(): Promise<Recorded[]> {
      const text = await readFile(eventsFile, 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    },
  }
}

type Fixture = Awaited<ReturnType<typeof createFixture>>

async function boot(fixture: Fixture, mode: Mode, env: NodeJS.ProcessEnv = {}) {
  const { configFile, outDir } = fixture
  const args = ['--config', configFile, '--outDir', outDir]
  if (mode === 'development') {
    return spawnNeem(['dev', ...args], { env: { ...fixture.env, ...env } })
  }
  await runNeem(['build', ...args])
  return spawnNode([resolve(outDir, 'start.js')], {
    env: { ...fixture.env, ...env },
  })
}

const output = (neem: SpawnedNeem) =>
  `stdout:\n${neem.stdout()}\nstderr:\n${neem.stderr()}`

const ready = (neem: SpawnedNeem) =>
  waitFor(
    () => neem.stdout().includes(serverReady),
    30_000,
    () => output(neem),
  )

/** Stops within Neem's own budget: a kill would not be a clean exit. */
async function stop(neem: SpawnedNeem) {
  const exit = await neem.stop({ killAfterMs: 15_000 })
  expect(exit, output(neem)).toEqual({ code: 0, signal: null })
}

const sorted = <A extends string | number>(values: readonly A[]) =>
  values.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))

/** The threads that recorded an event, by the names Neem gave them. */
const named = (events: readonly Recorded[], event: string) =>
  sorted(
    events
      .filter((recorded) => recorded.event === event)
      .map(({ name }) => name!),
  )

describe.each(modes)('Neem hosting the workflow workers in %s', (mode) => {
  it('plans the threads, runs what each serves and stops them cleanly', async () => {
    const fixture = await createFixture()
    const neem = await boot(fixture, mode, {
      WORKFLOWS_SELF_START: '1',
      // Neem's default logger is silent under `test`.
      NODE_ENV: 'production',
    })
    await ready(neem)

    // Each thread of the `heavy` pool has a store of its own, started a run
    // of the task it serves and ran it to its end.
    const events = await waitFor(
      async () => {
        const events = await fixture.events()
        return named(events, 'completed').length === 2 ? events : undefined
      },
      30_000,
      () => output(neem),
    )
    expect(named(events, 'acquired')).toStrictEqual(threads)
    const acquired = events.filter(({ event }) => event === 'acquired')
    const completed = events.filter(({ event }) => event === 'completed')
    const heavy = acquired
      .filter(({ name }) => /execution:[01]$/.test(name!))
      .map(({ thread }) => thread)
    expect(
      completed.map(({ thread, output }) => ({ thread, output })),
    ).toStrictEqual(
      completed.map(({ thread }) => ({
        thread,
        output: { text: 'HELLO', thread },
      })),
    )
    expect(sorted(completed.map(({ thread }) => thread))).toStrictEqual(
      sorted(heavy),
    )
    // Handlers log through the logger Neem gave each worker, and nowhere
    // else: every line is one that logger wrote, under its thread's label.
    const logged = stripVTControlCharacters(neem.stdout())
      .split('\n')
      .filter((line) => line.includes('shouting hello'))
    expect(logged).toHaveLength(2)
    for (const line of logged) {
      // Production logs JSON, development text for a person.
      const text =
        mode === 'production'
          ? `[${JSON.parse(line).$label}] ${JSON.parse(line).msg}`
          : line
      expect(text).toMatch(
        /\[runtime:workflows:execution:[01]\] shouting hello$/,
      )
    }

    await stop(neem)
    expect(named(await fixture.events(), 'released')).toStrictEqual(threads)
  }, 90_000)

  it.each([
    {
      registry: 'undeclared-pool',
      error: 'Execution pools [unplanned] named by contracts are not declared',
    },
    {
      registry: 'incomplete',
      error: 'Contracts [task [neem.unregistered]] have no implementation',
    },
  ])(
    'refuses to boot the $registry registry',
    async ({ registry, error }) => {
      const fixture = await createFixture()
      const neem = await boot(fixture, mode, { WORKFLOWS_REGISTRY: registry })

      const exit = await neem.waitForExit()
      // A child can exit before its piped output has been read.
      await Promise.all([
        finished(neem.child.stdout!),
        finished(neem.child.stderr!),
      ])
      expect(exit.signal, output(neem)).toBeNull()
      expect(exit.code, output(neem)).not.toBe(0)
      expect(neem.stderr(), output(neem)).toContain(error)
      expect(neem.stdout(), output(neem)).not.toContain(serverReady)
      // Refused before any thread acquired its store.
      expect(await fixture.events()).toStrictEqual([])
    },
    90_000,
  )
})

it('replaces the workers of an edited worker in development, stopping the old ones cleanly', async () => {
  const fixture = await createFixture()
  const neem = await boot(fixture, 'development', {
    WORKFLOWS_SELF_START: '1',
  })
  await ready(neem)
  await waitFor(
    async () => named(await fixture.events(), 'completed').length === 2,
    30_000,
    () => output(neem),
  )
  // An edit before the runtime is ready restarts it instead.
  await waitForPatchableRuntime(neem, { threads: threads.length })

  await editWorkerFile(
    neem,
    resolve(fixture.fixtureDir, 'workflows.worker.ts'),
    (source) => source.replace('version-1', 'version-2'),
  )
  // Each thread answers the patch once it released the old runtime instance and
  // acquired the new one. The heavy threads can complete their runs before
  // another thread acquires, so their runs alone do not show the replacement.
  const outcome = await neem.waitForEvent(
    (event) =>
      event.event === 'runtime:patch-applied' ||
      event.event === 'runtime:patch-fallback',
    30_000,
  )
  expect(outcome, output(neem)).toMatchObject({
    event: 'runtime:patch-applied',
  })

  const events = await waitFor(
    async () => {
      const events = await fixture.events()
      const next = events.filter(({ version }) => version === 'version-2')
      return named(next, 'completed').length === 2 ? events : undefined
    },
    60_000,
    () => output(neem),
  )
  const of = (events: readonly Recorded[], version: string) =>
    events.filter((recorded) => recorded.version === version)
  // Every worker of the old version released what it held, and the new
  // ones serve in its place.
  expect(named(of(events, 'version-1'), 'released')).toStrictEqual(threads)
  expect(named(of(events, 'version-2'), 'acquired')).toStrictEqual(threads)

  await stop(neem)
  expect(
    named(of(await fixture.events(), 'version-2'), 'released'),
  ).toStrictEqual(threads)
}, 120_000)

it('is not ready while a pool has no thread, and stays ready while it has another', async () => {
  const fixture = await createFixture()
  const crashFile = resolve(fixture.outDir, '../crash')
  const neem = await boot(fixture, 'production', {
    WORKFLOWS_OWN_THREADS: '1',
    WORKFLOWS_CRASH_FILE: crashFile,
  })
  await ready(neem)
  // In the order the pools are declared: `io`, `quiet`, and two of `heavy`.
  const failed = async (thread: string) => {
    await writeFile(crashFile, thread)
    const line = new RegExp(`NEEM_WORKER_FAILED ${thread} (true|false)`)
    const match = await waitFor(
      () => neem.stdout().match(line),
      30_000,
      () => output(neem),
    )
    // Replaced before the next one fails.
    await waitFor(
      async () =>
        named(await fixture.events(), 'acquired').filter(
          (name) => name === thread,
        ).length === 2,
      30_000,
      () => output(neem),
    )
    return match![1]
  }

  expect(await failed('workflows:execution:1')).toBe('false')
  expect(await failed('workflows:execution:3')).toBe('true')
  await stop(neem)
}, 90_000)

const url = process.env.POSTGRES_URL

it.skipIf(!url)(
  'completes a workflow across the planned threads on PostgreSQL',
  async () => {
    const schema = `workflows_neem_${randomUUID().replaceAll('-', '')}`
    // A schema of its own, dropped when the test ends: the database is
    // shared and is left as it was found.
    const database = Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* Effect.acquireRelease(
          sql.unsafe(`CREATE SCHEMA ${schema}`),
          () => Effect.orDie(sql.unsafe(`DROP SCHEMA ${schema} CASCADE`)),
        )
        yield* Postgres.install
      }),
    ).pipe(
      Layer.provideMerge(
        PgClient.layer({
          url: Redacted.make(url!),
          startupParameters: { search_path: schema },
          maxConnections: 2,
        }),
      ),
    )
    const store = Postgres.layer({ channel: `hints_${schema}` }).pipe(
      Layer.provide(database),
    )

    const fixture = await createFixture('postgres')
    await runNeem([
      'build',
      '--config',
      fixture.configFile,
      '--outDir',
      fixture.outDir,
    ])

    await Effect.runPromise(
      Effect.gen(function* () {
        const neem = spawnNode([resolve(fixture.outDir, 'start.js')], {
          env: { ...fixture.env, WORKFLOWS_SCHEMA: schema },
        })
        yield* Effect.promise(() => ready(neem))

        const completed = (id: string) =>
          Effect.gen(function* () {
            for (;;) {
              const records = yield* Client.get(id)
              if (records?.run.status === 'completed') return records.run
              yield* Effect.sleep('50 millis')
            }
          }).pipe(
            Effect.timeout('30 seconds'),
            Effect.tapError(() =>
              Effect.sync(() => console.error(output(neem))),
            ),
          )
        const started = yield* Client.start(Greeting, 'Ada')
        const run = yield* completed(started.id)
        const { greeted, shouted } = decodeRun(Greeting, run).output!
        expect(greeted.text).toBe('Hello, Ada')
        expect(shouted.text).toBe('HELLO, ADA')

        // The activity ran on the thread of its workflow's pool, the task on
        // one of the two of its own: no step ran where the run was advanced.
        const acquired = (yield* Effect.promise(() => fixture.events())).filter(
          ({ event }) => event === 'acquired',
        )
        const threadOf = (name: string) =>
          acquired.find((recorded) => recorded.name === name)!.thread
        expect(greeted.thread).toBe(threadOf('workflows:light:0'))
        expect([
          threadOf('workflows:execution:0'),
          threadOf('workflows:execution:1'),
        ]).toContain(shouted.thread)

        // A task of the pool that shares that thread ran on it too.
        const whispering = yield* Client.start(Whisper, 'Ada')
        const whispered = yield* completed(whispering.id)
        expect(decodeRun(Whisper, whispered).output).toStrictEqual({
          text: 'ada',
          thread: threadOf('workflows:light:0'),
        })

        yield* Effect.promise(() => stop(neem))
        expect(
          named(yield* Effect.promise(() => fixture.events()), 'released'),
        ).toStrictEqual(threads)
      }).pipe(Effect.provide(store)),
    )
  },
  120_000,
)
