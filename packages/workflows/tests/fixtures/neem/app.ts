import { threadId } from 'node:worker_threads'

import { Activity, StaticWorkflow, Task } from '@nmtjs/workflows'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

/** What the worker's layer provides to the handlers. */
export class Greeter extends Context.Service<
  Greeter,
  { readonly greet: (name: string) => Effect.Effect<string> }
>()('neem/Greeter') {}

// Each step reports the thread it ran on, which is how a test tells the
// pools apart.
const Step = Schema.Struct({ text: Schema.String, thread: Schema.Number })
const text = { input: Schema.String, output: Schema.String }

export const Shout = Task.make('neem.shout', {
  pool: 'heavy',
  input: Schema.String,
  output: Step,
})

export const ShoutImplementation = Shout.implement((text) =>
  Effect.as(Effect.logInfo(`shouting ${text}`), {
    text: text.toUpperCase(),
    thread: threadId,
  }),
)

/** Of a pool that shares the thread of `io`: see the planner. */
export const Whisper = Task.make('neem.whisper', {
  pool: 'quiet',
  input: Schema.String,
  output: Step,
})

export const WhisperImplementation = Whisper.implement((text) =>
  Effect.succeed({ text: text.toLowerCase(), thread: threadId }),
)

export const Greeting = StaticWorkflow.make(
  'neem.greeting',
  {
    pool: 'io',
    input: Schema.String,
    output: Schema.Struct({ greeted: Step, shouted: Step }),
    activities: {
      greet: Activity.make({ input: Schema.String, output: Step }),
    },
    uses: { shout: Shout },
  },
  function* (w) {
    const greeted = yield* w.greet({ input: w.input })
    const shouted = yield* w.shout({
      input: Effect.map(greeted, ({ text }) => text),
    })

    return Effect.gen(function* () {
      return { greeted: yield* greeted, shouted: yield* shouted }
    })
  },
)

export const GreetingImplementation = Greeting.implement({
  greet: (name) =>
    Effect.gen(function* () {
      const greeter = yield* Greeter
      return { text: yield* greeter.greet(name), thread: threadId }
    }),
})

/** Names a pool the planner does not declare. */
export const Unplanned = Task.make('neem.unplanned', {
  ...text,
  pool: 'unplanned',
})

export const UnplannedImplementation = Unplanned.implement((text) =>
  Effect.succeed(text),
)

/** Implemented nowhere. */
const Unregistered = Task.make('neem.unregistered', { ...text, pool: 'io' })

/** Starts a task that no worker is given an implementation of. */
export const Orphaned = StaticWorkflow.make(
  'neem.orphaned',
  { ...text, pool: 'io', uses: { work: Unregistered } },
  function* (w) {
    return yield* w.work({ input: w.input })
  },
)
