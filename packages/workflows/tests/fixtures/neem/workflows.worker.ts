import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { threadId } from 'node:worker_threads'

import { Client } from '@nmtjs/workflows'
import { defineWorkflowsWorker } from '@nmtjs/workflows/neem/worker'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

import {
  Greeter,
  Greeting,
  GreetingImplementation,
  Orphaned,
  Shout,
  ShoutImplementation,
  Unplanned,
  UnplannedImplementation,
  Whisper,
  WhisperImplementation,
} from './app.ts'
import { store } from './store.ts'

const version = 'version-1'
// Chosen when the worker starts, so one build serves every registry; without
// a choice the registry is valid.
const invalid = process.env.WORKFLOWS_REGISTRY

const record = (event: string, fields: Record<string, unknown>) =>
  appendFileSync(
    process.env.WORKFLOWS_EVENTS_FILE!,
    `${JSON.stringify({ event, version, thread: threadId, ...fields })}\n`,
  )

// The thread named in the file ends as one with an uncaught error does.
const crashOnRequest = (name: string) => {
  const file = process.env.WORKFLOWS_CRASH_FILE
  if (!file) return
  setInterval(() => {
    try {
      if (readFileSync(file, 'utf8') !== name) return
    } catch {
      return
    }
    rmSync(file)
    throw new Error('crash requested')
  }, 20).unref()
}

// Application code reaches runs through the store its worker was given. A
// thread's own store is all the test of the in-memory store has: the thread
// starts a run of what it serves and reports how that run ended.
const selfStarted = (name: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const { id } = yield* Client.start(Shout, 'hello')
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          for (;;) {
            const records = yield* Client.get(id)
            if (records?.run.status === 'completed') {
              return record('completed', { name, output: records.run.output })
            }
            yield* Effect.sleep('20 millis')
          }
        }),
      )
    }),
  )

export default defineWorkflowsWorker({
  workflows: [Greeting, ...(invalid === 'incomplete' ? [Orphaned] : [])],
  // Shout is a root too: a thread starts runs of it on its own.
  tasks: [
    Shout,
    Whisper,
    ...(invalid === 'undeclared-pool' ? [Unplanned] : []),
  ],
  implementations: [
    GreetingImplementation,
    ShoutImplementation,
    WhisperImplementation,
    ...(invalid === 'undeclared-pool' ? [UnplannedImplementation] : []),
  ],
  // Every thread records the life of its store, the coordinators' too.
  store: ({ name, data }) =>
    Layer.merge(
      store,
      Layer.effectDiscard(
        Effect.acquireRelease(
          Effect.sync(() => {
            record('acquired', { name, role: data.role })
            crashOnRequest(name)
          }),
          () => Effect.sync(() => record('released', { name })),
        ),
      ),
    ),
  layer: ({ name, data }) =>
    Layer.merge(
      Layer.succeed(Greeter, {
        greet: (name) => Effect.succeed(`Hello, ${name}`),
      }),
      process.env.WORKFLOWS_SELF_START &&
        data.role === 'execution' &&
        data.serves.some(({ pool }) => pool === Shout.pool)
        ? selfStarted(name)
        : Layer.empty,
    ),
})
