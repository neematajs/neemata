import { describe, expect, expectTypeOf, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {
  AnyImplementation,
  Implementation,
  Store,
} from '../../src/index.ts'
import {
  Activity,
  Client,
  Durable,
  DynamicWorkflow,
  projectStructure,
  StaticWorkflow,
  Task,
  Worker,
} from '../../src/index.ts'
import { deployment, serve } from '../typed-support.ts'

class Greeter extends Context.Service<
  Greeter,
  { readonly greet: (name: string) => string }
>()('contracts.spec/Greeter') {}

const Greet = Task.make('contracts.greet', {
  revision: 'v1',
  pool: 'default',
  input: Schema.String,
  output: Schema.String,
  idempotency: (name) => ['greet', name],
})

const GreetImplementation = Greet.implement((name) =>
  Effect.map(Greeter, (greeter) => greeter.greet(name)),
)

const Welcome = DynamicWorkflow.make('contracts.welcome', {
  revision: 'v1',
  pool: 'default',
  input: Schema.Struct({ names: Schema.Array(Schema.String) }),
  output: Schema.Array(Schema.String),
  activities: {
    measure: Activity.make({ input: Schema.String, output: Schema.Number }),
  },
  uses: { greet: Greet },
  inputs: { go: Schema.Boolean },
})

const welcomeBody = Welcome.body(function* ({ names }, d) {
  const greetings: string[] = []
  for (const name of names) {
    const greeting = yield* d.greet(name, { name: `greet:${name}` })
    const length = yield* d.measure(greeting, { name: `measure:${name}` })
    greetings.push(`${greeting} (${length})`)
  }
  yield* Durable.sleep('pause', '1s')
  const go = yield* d.input('go', 'now', { timeout: '1m' })
  if (go._tag === 'TimedOut') greetings.push('timed out')
  return greetings
})

// A body is replayed by the coordinator, which has no service of the app's.
// @ts-expect-error What it yields may need `Durable` only.
Welcome.body(function* () {
  yield* Greeter
  return []
})

const WelcomeImplementation = Welcome.implement(
  Welcome.of({ measure: (text) => Effect.succeed(text.length) }),
  welcomeBody,
)

const Fanout = StaticWorkflow.make(
  'contracts.fanout',
  {
    pool: 'default',
    input: Schema.Struct({ names: Schema.Array(Schema.String) }),
    output: Schema.Struct({
      first: Schema.String,
      all: Schema.Array(Schema.String),
    }),
    activities: {
      pick: Activity.make({
        title: 'Pick the first name',
        input: Schema.Array(Schema.String),
        output: Schema.String,
      }),
    },
    uses: { greet: Greet },
  },
  function* (w) {
    const first = yield* w.pick({
      input: Effect.map(w.input, ({ names }) => names),
    })
    const all = yield* w.greet.map({
      name: 'all',
      item: Schema.String,
      items: Effect.map(w.input, ({ names }) => names),
      input: (name) => Effect.succeed(name),
    })
    return Effect.gen(function* () {
      return {
        first: yield* first,
        all: (yield* all).items.map(({ output }) => output),
      }
    })
  },
)

const FanoutImplementation = Fanout.implement({
  pick: (names) => Effect.succeed(names[0] ?? ''),
})

const greeter = { greet: (name: string) => `Hello, ${name}` }

type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never

describe('contracts', () => {
  it('lists what a root can start, activity tasks included', () => {
    expect(Welcome.tasks.map(({ name }) => name)).toEqual([
      'contracts.greet',
      'contracts.welcome#measure',
    ])
    expect(Worker.closure({ workflows: [Welcome, Fanout] }).tasks).toHaveLength(
      2,
    )
    expect(Greet.idempotencyKey('Ada')).toEqual(['greet', 'Ada'])
  })

  it('lists its targets, then its activities, as its definition uses', () => {
    // The structure a revision saves: a dynamic workflow without activities
    // saves what it did when its targets were listed as tasks then
    // workflows, so runs in flight keep their definition.
    expect(projectStructure(Welcome)).toStrictEqual({
      formatVersion: 1,
      kind: 'workflow',
      name: 'contracts.welcome',
      nodes: [],
      mode: 'durable',
      uses: [
        { kind: 'task', name: 'contracts.greet' },
        { kind: 'task', name: 'contracts.welcome#measure' },
      ],
      inputs: ['go'],
    })
  })

  it('carries what handlers require to the worker that runs them', () => {
    const served = Worker.serve({
      workflows: [Welcome],
      implementations: [WelcomeImplementation, GreetImplementation],
    })
    expectTypeOf<Requires<typeof served>>().toEqualTypeOf<Store | Greeter>()

    const billing = Worker.execution({
      tasks: [Greet],
      implementations: [GreetImplementation],
      pool: 'other',
    })
    // A pool none of its contracts names runs none of their handlers.
    expectTypeOf<Requires<typeof billing>>().toEqualTypeOf<Store>()

    // @ts-expect-error: an annotation may not drop a handler's service.
    const dropped: Implementation<typeof Greet, never> = GreetImplementation
    void dropped
    // Nor by way of the type that erases them.
    const erased: AnyImplementation = GreetImplementation
    // @ts-expect-error: what is erased is not known to be nothing.
    const none: Implementation<typeof Greet, never> = erased
    void none
  })

  it('refuses a deployment without an implementation', () => {
    expect(() =>
      Worker.verify({
        workflows: [Welcome],
        implementations: [WelcomeImplementation],
      }),
    ).toThrow(/contracts\.greet@v1\]\] have no implementation/)
    expect(() =>
      Worker.verify({
        workflows: [Welcome],
        implementations: [
          WelcomeImplementation,
          GreetImplementation,
          GreetImplementation,
        ],
      }),
    ).toThrow(/more than once/)
    Worker.verify({
      workflows: [Welcome, Fanout],
      implementations: [
        WelcomeImplementation,
        GreetImplementation,
        FanoutImplementation,
      ],
    })
  })

  it('refuses a task name with the activity separator', () => {
    expect(() =>
      Task.make('a#b', {
        pool: 'default',
        input: Schema.String,
        output: Schema.String,
      }),
    ).toThrow(/reserved for activities/)
  })

  it.effect('runs a dynamic workflow with activities, uses and inputs', () => {
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Welcome.start({ names: ['Ada', 'Bob'] })
        yield* Welcome.send(run.id, 'go', 'now', true)
        yield* serve({
          workflows: [Welcome],
          implementations: [WelcomeImplementation, GreetImplementation],
        })
        const done = yield* Welcome.get(run.id)
        expect(done?.status).toBe('completed')
        expect(done?.output).toEqual(['Hello, Ada (10)', 'Hello, Bob (10)'])
        expect(yield* Welcome.wait(run.id)).toEqual(done?.output)
        const { runs } = yield* Welcome.list()
        expect(runs.map(({ id }) => id)).toEqual([run.id])
        const wrong = yield* Effect.flip(Fanout.get(run.id))
        expect(wrong._tag).toBe('WrongRun')
      }).pipe(Effect.provideService(Greeter, greeter)),
    )
  })

  it.effect('runs a static workflow with activities and a map', () => {
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Fanout.start({ names: ['Ada', 'Bob'] })
        yield* serve({
          workflows: [Fanout],
          implementations: [FanoutImplementation, GreetImplementation],
        })
        const done = yield* Fanout.get(run.id)
        expect(done?.output).toEqual({
          first: 'Ada',
          all: ['Hello, Ada', 'Hello, Bob'],
        })
        const records = yield* Client.get(run.id)
        expect(records?.nodes.map(({ name }) => name).sort()).toEqual([
          'all',
          'pick',
        ])
      }).pipe(Effect.provideService(Greeter, greeter)),
    )
  })
})
