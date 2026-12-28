import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MessageChannel } from 'node:worker_threads'

import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Scheduler from 'effect/Scheduler'
import { afterEach, expect, it } from 'vitest'

import { Deadline, Lifetime } from '../../../src/internal/lifetime.ts'
import { spawnWorker, WorkerRegistry } from '../../../src/internal/transport.ts'
import { createTempDir } from '../../support/temp.ts'
import { TestRpcs } from './fixtures/transport-protocol.ts'

const lifetimes: Lifetime[] = []
afterEach(async () => {
  await Promise.all(
    lifetimes
      .splice(0)
      .map((lifetime) =>
        Effect.runPromise(lifetime.close(Deadline.after(2_000))),
      ),
  )
})

async function worker(
  data: { mode?: string; delay?: number } = {},
  entry?: string,
) {
  const lifetime = Lifetime.make(2_000)
  lifetimes.push(lifetime)
  const failures: Error[] = []
  const registry = new WorkerRegistry()
  const spawned = await Effect.runPromise(
    spawnWorker(lifetime, {
      entry:
        entry ??
        fileURLToPath(
          new URL('./fixtures/transport.worker.ts', import.meta.url),
        ),
      workerData: data,
      env: process.env,
      group: TestRpcs,
      registry,
      label: 'Test worker',
      describeFatal: (fatal) => new Error(fatal.message),
      onFailure: (error) => failures.push(error),
      requestExit: (client, exitBy) =>
        client.stop({ exitBy }, { discard: true }),
    }),
  )
  return { ...spawned, lifetime, failures, registry }
}

it('delivers buffered RPC and transferred ports after a delayed ready handshake', async () => {
  const { client, registry, lifetime } = await worker({ delay: 250 })
  const channel = new MessageChannel()
  try {
    const received = new Promise((resolve) =>
      channel.port1.once('message', resolve),
    )
    await Effect.runPromise(client.port({ port: channel.port2 }))
    expect(await received).toBe('transferred')
    expect(await Effect.runPromise(client.ping())).toBe('pong')
    expect(
      await Effect.runPromise(lifetime.close(Deadline.after(2_000))),
    ).toEqual([])
    expect(registry.size).toBe(0)
  } finally {
    channel.port1.close()
    channel.port2.close()
  }
})

it('reports a nonzero exit during graceful shutdown without a fatal frame', async () => {
  const { client, lifetime } = await worker({ mode: 'bad-stop' })
  await Effect.runPromise(client.ping())
  const errors = await Effect.runPromise(lifetime.close(Deadline.after(2000)))
  expect(errors.map((error) => error.message)).toEqual([
    'Test worker exited with code [7] during shutdown',
  ])
})

it('does not report the exit of a worker the host terminated itself', async () => {
  const { client, lifetime, terminate } = await worker()
  await Effect.runPromise(client.ping())
  // Closed before the thread is gone, as a blocked worker's replacement does.
  terminate()
  expect(
    await Effect.runPromise(lifetime.close(Deadline.after(2_000))),
  ).toEqual([])
})

it('delivers a stop queued before readiness instead of interrupting its receive loop first', async () => {
  const { lifetime, registry, failures, exited } = await worker({ delay: 250 })
  expect(
    await Effect.runPromise(lifetime.close(Deadline.after(2_000))),
  ).toEqual([])
  expect(await Effect.runPromise(Deferred.await(exited))).toBe(0)
  expect(failures).toEqual([])
  expect(registry.size).toBe(0)
})

it.each(['exit-before-ready', 'fatal-before-ready'])(
  'fails a request when the worker has %s without respawning',
  async (mode) => {
    const { client, lifetime, failures, registry } = await worker({ mode })
    await expect(Effect.runPromise(client.ping())).rejects.toThrow()
    await expect(Effect.runPromise(client.ping())).rejects.toThrow()
    expect(failures).toHaveLength(1)
    expect(failures[0]?.message).toBe(
      mode === 'fatal-before-ready'
        ? 'fatal before exit'
        : 'Test worker exited with code [7]',
    )
    expect(
      await Effect.runPromise(lifetime.close(Deadline.after(2_000))),
    ).toEqual([])
    expect(registry.size).toBe(0)
  },
)

it('fails in-flight and subsequent requests when a serving worker exits', async () => {
  const { client, lifetime, failures, registry } = await worker()
  expect(await Effect.runPromise(client.ping())).toBe('pong')
  await expect(Effect.runPromise(client.crash())).rejects.toThrow()
  await expect(Effect.runPromise(client.ping())).rejects.toThrow()
  expect(failures).toHaveLength(1)
  expect(
    await Effect.runPromise(lifetime.close(Deadline.after(2_000))),
  ).toEqual([])
  expect(registry.size).toBe(0)
})

it('does not wait forever when the Node constructor rejects the entry', async () => {
  const { client, lifetime, failures, registry } = await worker(
    {},
    'not-an-absolute-worker-path',
  )
  await expect(Effect.runPromise(client.ping())).rejects.toThrow()
  expect(failures).toHaveLength(1)
  expect(
    await Effect.runPromise(lifetime.close(Deadline.after(2_000))),
  ).toEqual([])
  expect(registry.size).toBe(0)
})

async function writeFastWorker(name: string, body: string): Promise<string> {
  const dir = await createTempDir('transport-')
  const file = resolve(dir, `${name}.mjs`)
  await writeFile(file, body)
  return file
}

it('buffers ready handshakes that arrive across fiber yields', async () => {
  const fastWorker = await writeFastWorker(
    'fast-ready',
    [
      "import { parentPort } from 'node:worker_threads'",
      "parentPort.on('message', (msg) => {",
      "  if (Array.isArray(msg) && msg[0] === 0 && msg[1]?._tag === 'Request') {",
      "    if (msg[1].tag === 'stop') process.exit(0)",
      "    parentPort.postMessage([1, { _tag: 'Exit', requestId: msg[1].id, exit: { _tag: 'Success', value: 'pong' } }])",
      '  }',
      '})',
      'parentPort.postMessage([0])',
    ].join('\n'),
  )

  const lifetime = Lifetime.make(2_000)
  lifetimes.push(lifetime)
  const registry = new WorkerRegistry()
  const scheduler = new Scheduler.MixedScheduler('async', (task) => {
    const timer = setTimeout(task, 25)
    return () => clearTimeout(timer)
  })

  const reply = await Effect.runPromise(
    Effect.gen(function* () {
      const { client } = yield* spawnWorker(lifetime, {
        entry: fastWorker,
        workerData: {},
        env: process.env,
        group: TestRpcs,
        registry,
        label: 'Test worker',
        describeFatal: (fatal) => new Error(fatal.message),
        onFailure: () => {},
        requestExit: (client, exitBy) =>
          client.stop({ exitBy }, { discard: true }),
      })
      return yield* client.ping().pipe(
        Effect.timeoutOrElse({
          duration: 2_000,
          orElse: () =>
            Effect.fail(new Error('Early ready handshake was lost')),
        }),
      )
    }).pipe(
      Effect.provideService(Scheduler.Scheduler, scheduler),
      Effect.provideService(Scheduler.MaxOpsBeforeYield, 16),
    ),
  )

  expect(reply).toBe('pong')
  expect(
    await Effect.runPromise(lifetime.close(Deadline.after(2_000))),
  ).toEqual([])
  expect(registry.size).toBe(0)
})

it('buffers an RPC reply that arrives before protocol.run registers clientId', async () => {
  const fastWorker = await writeFastWorker(
    'fast-reply',
    [
      "import { parentPort, workerData } from 'node:worker_threads'",
      "parentPort.on('message', (msg) => {",
      "  if (Array.isArray(msg) && msg[0] === 0 && msg[1]?._tag === 'Request') {",
      "    if (msg[1].tag === 'stop') process.exit(0)",
      "    parentPort.postMessage([1, { _tag: 'Exit', requestId: msg[1].id, exit: { _tag: 'Success', value: 'pong' } }])",
      "    workerData.signalPort.postMessage('replied')",
      '  }',
      '})',
      'parentPort.postMessage([0])',
    ].join('\n'),
  )

  const lifetime = Lifetime.make(2_000)
  lifetimes.push(lifetime)
  const registry = new WorkerRegistry()
  const signalChannel = new MessageChannel()
  let releaseProtocolRun: (() => void) | undefined
  let replied = false
  signalChannel.port1.once('message', () => {
    replied = true
    // Yield once so parentPort's Exit frame reaches the main thread first.
    setImmediate(() => releaseProtocolRun?.())
  })
  // Hold only the first scheduled task (RpcClient.make's forked protocol.run)
  // until the worker has posted its Exit reply, so clientIds is still empty
  // when the transport receives the reply regardless of runner speed.
  let scheduled = 0
  const heldScheduler: Scheduler.Scheduler = {
    executionMode: 'async',
    shouldYield: () => false,
    makeDispatcher() {
      const immediate = new Scheduler.MixedScheduler('async').makeDispatcher()
      return {
        scheduleTask(task, priority) {
          if (++scheduled === 1) {
            if (replied) setImmediate(task)
            else releaseProtocolRun = task
            return
          }
          immediate.scheduleTask(task, priority)
        },
        flush() {
          immediate.flush()
        },
      }
    },
  }

  try {
    const reply = await Effect.runPromise(
      Effect.gen(function* () {
        const { client } = yield* spawnWorker(lifetime, {
          entry: fastWorker,
          workerData: { signalPort: signalChannel.port2 },
          transferList: [signalChannel.port2],
          env: process.env,
          group: TestRpcs,
          registry,
          label: 'Test worker',
          describeFatal: (fatal) => new Error(fatal.message),
          onFailure: () => {},
          requestExit: (client, exitBy) =>
            client.stop({ exitBy }, { discard: true }),
        })
        return yield* client.ping().pipe(
          Effect.timeoutOrElse({
            duration: 2_000,
            orElse: () => Effect.fail(new Error('Early RPC reply was dropped')),
          }),
        )
      }).pipe(Effect.provideService(Scheduler.Scheduler, heldScheduler)),
    )

    expect(reply).toBe('pong')
    expect(
      await Effect.runPromise(lifetime.close(Deadline.after(2_000))),
    ).toEqual([])
    expect(registry.size).toBe(0)
  } finally {
    signalChannel.port1.close()
    signalChannel.port2.close()
  }
})

it('captures an immediate worker exit across constructor-to-setup yields', async () => {
  const fastExit = await writeFastWorker('fast-exit', 'process.exit(7)\n')
  const lifetime = Lifetime.make(2_000)
  lifetimes.push(lifetime)
  const failures: Error[] = []
  const registry = new WorkerRegistry()
  const scheduler = new Scheduler.MixedScheduler('async', (task) => {
    const timer = setTimeout(task, 25)
    return () => clearTimeout(timer)
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      const { client } = yield* spawnWorker(lifetime, {
        entry: fastExit,
        workerData: {},
        env: process.env,
        group: TestRpcs,
        registry,
        label: 'Test worker',
        describeFatal: (fatal) => new Error(fatal.message),
        onFailure: (error) => failures.push(error),
        requestExit: (client, exitBy) =>
          client.stop({ exitBy }, { discard: true }),
      })
      const exit = yield* Effect.exit(client.ping()).pipe(
        Effect.timeoutOrElse({
          duration: 2_000,
          orElse: () => Effect.fail(new Error('Missed immediate exit')),
        }),
      )
      expect(exit._tag).toBe('Failure')
    }).pipe(
      Effect.provideService(Scheduler.Scheduler, scheduler),
      Effect.provideService(Scheduler.MaxOpsBeforeYield, 8),
    ),
  )

  expect(failures).toHaveLength(1)
  expect(failures[0]?.message).toBe('Test worker exited with code [7]')
  expect(
    await Effect.runPromise(lifetime.close(Deadline.after(2_000))),
  ).toEqual([])
  expect(registry.size).toBe(0)
})

it('terminates a worker that ignores stop within the close deadline', async () => {
  const stubborn = await writeFastWorker(
    'ignore-stop',
    [
      "import { parentPort } from 'node:worker_threads'",
      "parentPort.on('message', (msg) => {",
      "  if (Array.isArray(msg) && msg[0] === 0 && msg[1]?._tag === 'Request') {",
      "    if (msg[1].tag === 'stop') return",
      "    parentPort.postMessage([1, { _tag: 'Exit', requestId: msg[1].id, exit: { _tag: 'Success', value: 'pong' } }])",
      '  }',
      '})',
      'parentPort.postMessage([0])',
    ].join('\n'),
  )
  const { client, lifetime, registry } = await worker({}, stubborn)
  expect(await Effect.runPromise(client.ping())).toBe('pong')

  const started = Date.now()
  const errors = await Effect.runPromise(lifetime.close(Deadline.after(300)))
  expect(Date.now() - started).toBeLessThan(2_000)
  expect(errors.map((error) => error.message)).toEqual([
    expect.stringContaining('did not stop within'),
  ])
  expect(registry.size).toBe(0)
})
