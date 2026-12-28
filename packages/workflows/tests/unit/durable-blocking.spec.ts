import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import {
  Activity,
  Client,
  DynamicWorkflow,
  StaticWorkflow,
  Task,
  Worker,
} from '../../src/index.ts'
import { elapse, idle } from '../support.ts'
import { coordinate, deployment, serve } from '../typed-support.ts'

const records = (runId: string) =>
  Effect.map(Client.get(runId), (found) => found!)

/** A task that fails until it is told the provider is back. */
function provider() {
  const state = { healthy: false, keys: [] as string[] }
  const Call = Task.make('blocking.call', {
    revision: 'v1',
    pool: 'default',
    input: Schema.String,
    output: Schema.String,
  })
  const CallImplementation = Call.implement((subject, attempt) =>
    Effect.suspend(() => {
      state.keys.push(attempt.idempotencyKey)
      return state.healthy
        ? Effect.succeed(`done ${subject}`)
        : Effect.fail(new Error('provider down'))
    }),
  )
  return { state, Call, CallImplementation }
}

const Echo = Task.make('blocking.echo', {
  revision: 'v1',
  pool: 'default',
  input: Schema.String,
  output: Schema.String,
})

const EchoImplementation = Echo.implement((text) => Effect.succeed(text))

describe('blocking durable runs', () => {
  it.effect('blocks on failed work, goes on elsewhere, and resumes it', () => {
    const { state, Call, CallImplementation } = provider()
    const Flow = DynamicWorkflow.make('blocking.flow', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Array(Schema.String),
      uses: { call: Call, echo: Echo },
    })
    const FlowImplementation = Flow.implement((_, d) =>
      Effect.all(
        [
          // The default `block`: the catch below never sees the failure.
          d
            .call('a')
            .pipe(
              Effect.catchTag('OperationFailed', () =>
                Effect.succeed('caught'),
              ),
            ),
          d.echo('b'),
        ],
        { concurrency: 'unbounded' },
      ),
    )
    const served = {
      workflows: [Flow],
      implementations: [
        FlowImplementation,
        CallImplementation,
        EchoImplementation,
      ],
    }
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Flow, undefined)
        yield* serve(served)

        const blocked = yield* records(run.id)
        expect(blocked.run.status).toBe('blocked')
        const call = blocked.nodes.find(({ name }) => name === 'call')!
        expect(call.operation?.blocked).toBe(true)
        // The other branch went on.
        expect(blocked.nodes.find(({ name }) => name === 'echo')?.status).toBe(
          'completed',
        )

        state.healthy = true
        const resumed = yield* Client.resume(run.id, {
          expectedVersion: blocked.run.version,
        })
        expect(resumed.status).toBe('waiting')
        yield* serve(served)

        const { run: done, children } = yield* records(run.id)
        expect(done.status).toBe('completed')
        expect(done.output).toEqual(['done a', 'b'])
        // The same task run again, under one idempotency key throughout.
        const callChild = children.find(({ nodeName }) => nodeName === 'call')!
        expect(callChild.childRunId).toBe(
          blocked.children.find(({ nodeName }) => nodeName === 'call')!
            .childRunId,
        )
        expect(new Set(state.keys).size).toBe(1)
        expect(state.keys.length).toBe(2)
      }),
    )
  })

  it.effect('gives the failure to a body that handles it', () => {
    const { Call, CallImplementation } = provider()
    const Handled = DynamicWorkflow.make('blocking.handled', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
      uses: { call: Call },
    })
    const HandledImplementation = Handled.implement((_, d) =>
      d
        .call('a', { onFailure: 'fail' })
        .pipe(
          Effect.catchTag('OperationFailed', () => Effect.succeed('caught')),
        ),
    )
    const Failing = DynamicWorkflow.make('blocking.failing', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
      uses: { call: Call },
      onFailure: 'fail',
    })
    const FailingImplementation = Failing.implement((_, d) => d.call('a'))
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const handled = yield* Client.start(Handled, undefined)
        const failing = yield* Client.start(Failing, undefined)
        yield* serve({
          workflows: [Handled, Failing],
          implementations: [
            HandledImplementation,
            FailingImplementation,
            CallImplementation,
          ],
        })
        expect((yield* records(handled.id)).run.output).toBe('caught')
        expect((yield* records(failing.id)).run.status).toBe('failed')
      }),
    )
  })

  it.effect(
    'refuses to block on a durable child, whose failure is final',
    () => {
      const Child = DynamicWorkflow.make('blocking.child', {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.Void,
      })
      const ChildImplementation = Child.implement(() =>
        Effect.fail(new Error('child decided')),
      )
      const Parent = DynamicWorkflow.make('blocking.parent', {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.String,
        uses: { child: Child },
      })
      const ParentImplementation = Parent.implement((_, d) =>
        Effect.gen(function* () {
          // Its default: the failure reaches the body.
          const caught = yield* d.child(undefined).pipe(
            Effect.as('ran'),
            Effect.catchTag('OperationFailed', () => Effect.succeed('caught')),
          )
          yield* d.child(undefined, { name: 'again', onFailure: 'block' })
          return caught
        }),
      )
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const run = yield* Client.start(Parent, undefined)
          yield* serve({
            workflows: [Parent],
            implementations: [ParentImplementation, ChildImplementation],
          })
          const { run: done } = yield* records(run.id)
          expect(done.status).toBe('failed')
          expect(done.error?.message).toContain(
            "a dynamic child's failure is final",
          )
        }),
      )
    },
  )

  it.effect('resumes a failed static child workflow as itself', () => {
    const { state, Call, CallImplementation } = provider()
    const Static = StaticWorkflow.make(
      'blocking.static',
      {
        revision: 'v1',
        pool: 'default',
        input: Schema.String,
        output: Schema.String,
        uses: { call: Call },
      },
      function* (w) {
        return yield* w.call({ input: w.input })
      },
    )
    const Parent = DynamicWorkflow.make('blocking.static-parent', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
      uses: { child: Static },
    })
    const ParentImplementation = Parent.implement((_, d) => d.child('x'))
    const served = {
      workflows: [Parent],
      implementations: [ParentImplementation, CallImplementation],
    }
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Parent, undefined)
        yield* serve(served)
        expect((yield* records(run.id)).run.status).toBe('blocked')
        state.healthy = true
        yield* Client.resume(run.id)
        yield* serve(served)
        expect((yield* records(run.id)).run.output).toBe('done x')
      }),
    )
  })

  it.effect('refuses a resume decided on another view of the run', () => {
    const { state, Call, CallImplementation } = provider()
    const Two = DynamicWorkflow.make('blocking.two', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
      uses: { call: Call },
    })
    const TwoImplementation = Two.implement((_, d) =>
      Effect.asVoid(
        Effect.all([d.call('a', { name: 'a' }), d.call('b', { name: 'b' })], {
          concurrency: 'unbounded',
        }),
      ),
    )
    const served = {
      workflows: [Two],
      implementations: [TwoImplementation, CallImplementation],
    }
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Two, undefined)
        const notYet = yield* Effect.flip(Client.resume(run.id))
        expect(notYet._tag).toBe('RunNotBlocked')
        yield* serve(served)

        const { run: blocked } = yield* records(run.id)
        expect(blocked.status).toBe('blocked')
        const stale = yield* Effect.flip(
          Client.resume(run.id, { expectedVersion: blocked.version - 1 }),
        )
        expect(stale._tag).toBe('StaleRunVersion')
        const unknown = yield* Effect.flip(
          Client.resume(run.id, { blockers: ['a', 'c'] }),
        )
        expect(unknown).toMatchObject({
          _tag: 'BlockerNotResumable',
          reason: 'not-blocked',
        })

        // One of the two: the run stays blocked on the other.
        state.healthy = true
        const partly = yield* Client.resume(run.id, { blockers: ['a', 'a'] })
        expect(partly.status).toBe('blocked')
        const child = (yield* records(run.id)).children.find(
          ({ nodeName }) => nodeName === 'a',
        )!
        expect(
          (yield* records(child.childRunId!)).attempts.map(
            ({ status }) => status,
          ),
        ).toEqual(['failed', 'started'])
        yield* serve(served)
        expect((yield* records(run.id)).run.status).toBe('blocked')
        yield* Client.resume(run.id, { blockers: ['b'] })
        yield* serve(served)
        expect((yield* records(run.id)).run.status).toBe('completed')
      }),
    )
  })

  it.effect(
    'blocks on a replay mismatch until resumed with code that matches',
    () => {
      const Mismatch = DynamicWorkflow.make('blocking.mismatch', {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.String,
        uses: { echo: Echo },
      })
      const Before = Mismatch.implement((_, d) => d.echo('old'))
      const Broken = Mismatch.implement((_, d) => d.echo('new'))
      const deployed = (body: typeof Before) => ({
        workflows: [Mismatch],
        implementations: [body, EchoImplementation],
      })
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const run = yield* Client.start(Mismatch, undefined)
          yield* coordinate({
            workflows: [Mismatch],
            implementations: [Before],
          })
          // Code that asks otherwise is deployed under the same revision.
          yield* serve(deployed(Broken))
          const blocked = yield* records(run.id)
          expect(blocked.run.status).toBe('blocked')
          expect(blocked.run.error?.name).toBe('ReplayMismatch')

          // Resumed under the broken code: blocked again.
          yield* Client.resume(run.id)
          yield* serve(deployed(Broken))
          expect((yield* records(run.id)).run.status).toBe('blocked')

          // The fix deployed, and resumed: it goes on as it was.
          yield* Client.resume(run.id)
          yield* serve(deployed(Before))
          const { run: done } = yield* records(run.id)
          expect(done.status).toBe('completed')
          expect(done.output).toBe('old')
          expect(done.error).toBeUndefined()
        }),
      )
    },
  )

  it.effect('is cancelled while blocked', () => {
    const { Call, CallImplementation } = provider()
    const Stuck = DynamicWorkflow.make('blocking.cancel', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
      uses: { call: Call },
    })
    const StuckImplementation = Stuck.implement((_, d) => d.call('a'))
    const served = {
      workflows: [Stuck],
      implementations: [StuckImplementation, CallImplementation],
    }
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Stuck, undefined)
        yield* serve(served)
        expect((yield* records(run.id)).run.status).toBe('blocked')
        yield* Client.cancel(run.id)
        yield* serve(served)
        expect((yield* records(run.id)).run.status).toBe('cancelled')
      }),
    )
  })

  it.effect('times out a blocked run', () => {
    const { Call, CallImplementation } = provider()
    const Deadline = DynamicWorkflow.make('blocking.deadline', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
      uses: { call: Call },
      timeout: '2m',
    })
    const DeadlineImplementation = Deadline.implement((_, d) => d.call('a'))
    const served = {
      workflows: [Deadline],
      implementations: [DeadlineImplementation, CallImplementation],
    }
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Deadline, undefined)
        yield* serve(served)
        expect((yield* records(run.id)).run.status).toBe('blocked')
        yield* serve(served, 4 * 60_000)
        const { run: done } = yield* records(run.id)
        expect(done.status).toBe('failed')
        expect(done.error?.name).toBe('RunTimeout')
      }),
    )
  })

  it.effect('lets go of a block the body no longer waits on', () => {
    const { Call, CallImplementation } = provider()
    const Fallback = DynamicWorkflow.make('blocking.fallback', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
      uses: { call: Call },
      inputs: { override: Schema.String, next: Schema.String },
    })
    const FallbackImplementation = Fallback.implement((_, d) =>
      Effect.gen(function* () {
        // Whichever comes first: the work, or an answer given by hand.
        const first = yield* Effect.raceFirst(
          d.call('a'),
          d.input('override', 'a'),
        )
        const next = yield* d.input('next', 'b')
        return `${first} ${next}`
      }),
    )
    const served = {
      workflows: [Fallback],
      implementations: [FallbackImplementation, CallImplementation],
    }
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Fallback, undefined)
        yield* serve(served)
        expect((yield* records(run.id)).run.status).toBe('blocked')

        yield* Client.send(Fallback, run.id, 'override', 'a', 'by hand')
        yield* serve(served)
        const { run: waiting, nodes } = yield* records(run.id)
        expect(waiting.status).toBe('waiting')
        expect(
          nodes.find(({ name }) => name === 'call')?.operation?.blocked,
        ).toBeUndefined()
        const refused = yield* Effect.flip(Client.resume(run.id))
        expect(refused._tag).toBe('RunNotBlocked')
      }),
    )
  })

  it.effect('refuses to resume work a handler of which is still ending', () => {
    // Only the first attempt is slow to stop, so the test's own end is not.
    let slow = true
    const Stuck = StaticWorkflow.make(
      'blocking.stuck',
      {
        revision: 'v1',
        pool: 'default',
        input: Schema.Void,
        output: Schema.Void,
        // Fails the run from outside its work, which goes on ending.
        timeout: '30s',
        activities: {
          hang: Activity.make({ input: Schema.Void, output: Schema.Void }),
        },
      },
      function* (w) {
        return yield* w.hang({ input: w.input })
      },
    )
    const StuckImplementation = Stuck.implement({
      // Slow to stop: its cleanup outlasts the run it was for.
      hang: () =>
        Effect.onInterrupt(Effect.never, () =>
          slow ? Effect.sleep('5 seconds') : Effect.void,
        ),
    })
    const Parent = DynamicWorkflow.make('blocking.stuck-parent', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.Void,
      uses: { child: Stuck },
    })
    const ParentImplementation = Parent.implement((_, d) => d.child(undefined))
    const { provide } = deployment()
    return provide(
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* Client.start(Parent, undefined)
          const served = {
            workflows: [Parent],
            implementations: [ParentImplementation, StuckImplementation],
          }
          yield* Effect.forkScoped(
            Worker.coordinator({ ...served, pollMs: 1_000 }),
          )
          yield* Effect.forkScoped(
            Worker.execution({ ...served, pollMs: 1_000 }),
          )
          yield* idle
          // Just past the sweep that times the child out, its handler still
          // cleaning up.
          yield* elapse(62_000)

          expect((yield* records(started.id)).run.status).toBe('blocked')
          // The activity's handler still runs, under its worker's claim.
          const busy = yield* Effect.flip(Client.resume(started.id))
          expect(busy._tag).toBe('RunBusy')
          // Once it has stopped, the work runs again.
          yield* elapse(30_000)
          slow = false
          const resumed = yield* Client.resume(started.id)
          expect(resumed.status).toBe('waiting')
        }),
      ),
    )
  })
})
