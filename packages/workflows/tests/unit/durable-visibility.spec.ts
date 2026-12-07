import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import { Client, Durable, DynamicWorkflow, Task } from '../../src/index.ts'
import { durableView } from '../../src/inspector.ts'
import { Fix, Review as Steps } from '../fixtures/review.ts'
import { coordinate, deployment, serve } from '../typed-support.ts'

const Publish = Task.make('visibility.publish', {
  revision: 'v1',
  pool: 'default',
  input: Schema.String,
  output: Schema.String,
  retry: { attempts: 2 },
})

const PublishImplementation = Publish.implement((step) =>
  Effect.succeed(`published ${step}`),
)

const Verdict = Schema.Struct({ approved: Schema.Boolean })

const Review = DynamicWorkflow.make('visibility.review', {
  revision: 'v1',
  pool: 'default',
  input: Schema.Void,
  output: Schema.Void,
  uses: { publish: Publish },
  inputs: { verdict: Verdict },
})

const ReviewImplementation = Review.implement((_, d) =>
  Effect.gen(function* () {
    yield* d.publish('a', { name: 'publish:a' })
    yield* d.input('verdict', 'a')
    yield* Durable.sleep('cool-off', '1h')
    yield* d.input('verdict', 'b', { timeout: '1d' })
  }),
)

const reviews = {
  workflows: [Review],
  implementations: [ReviewImplementation, PublishImplementation],
}

/**
 * A task that always fails, a dynamic child that blocks on it, and a parent
 * that waits on both, all under one prefix.
 */
function blocking(prefix: string) {
  const Failing = Task.make(`${prefix}.failing`, {
    revision: 'v1',
    pool: 'default',
    input: Schema.Void,
    output: Schema.Void,
  })
  const FailingImplementation = Failing.implement(() =>
    Effect.fail(new Error('provider down')),
  )
  const Child = DynamicWorkflow.make(`${prefix}.child`, {
    revision: 'v1',
    pool: 'default',
    input: Schema.Void,
    output: Schema.Void,
    uses: { call: Failing },
  })
  const ChildImplementation = Child.implement((_, d) => d.call(undefined))
  const Parent = DynamicWorkflow.make(`${prefix}.parent`, {
    revision: 'v1',
    pool: 'default',
    input: Schema.Void,
    output: Schema.Void,
    uses: { call: Failing, child: Child },
  })
  const ParentImplementation = Parent.implement((_, d) =>
    Effect.asVoid(
      Effect.all([d.call(undefined), d.child(undefined)], {
        concurrency: 'unbounded',
      }),
    ),
  )
  return {
    Parent,
    served: {
      workflows: [Parent],
      implementations: [
        ParentImplementation,
        ChildImplementation,
        FailingImplementation,
      ],
    },
  }
}

const view = (runId: string) =>
  Effect.map(Client.inspect(runId, { children: true }), (inspection) =>
    durableView(inspection!),
  )

describe('a view of a durable run', () => {
  it.effect('shows operations in the order the run took them', () => {
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Review, undefined)
        // Sent before the run comes to it: kept, not yet read.
        yield* Client.send(Review, run.id, 'verdict', 'b', { approved: true })
        yield* serve(reviews)

        const waiting = (yield* view(run.id))!
        expect(waiting.blockers).toEqual([])
        expect(
          waiting.operations.map((operation) => [
            operation.name,
            operation.kind,
            'state' in operation ? operation.state : operation.status,
          ]),
        ).toEqual([
          // The early input was admitted first, when it was sent.
          ['@verdict:b', 'input', 'buffered'],
          ['publish:a', 'task', 'completed'],
          ['@verdict:a', 'input', 'waiting'],
        ])
        const publish = waiting.operations[1]!
        expect(publish).toMatchObject({
          kind: 'task',
          target: { name: Publish.name, revision: 'v1' },
          childRun: { status: 'completed' },
          blocked: false,
        })
        expect(publish.kind === 'task' && publish.attempts?.length).toBe(1)

        yield* Client.send(Review, run.id, 'verdict', 'a', { approved: true })
        yield* serve(reviews, 2 * 60 * 60_000)
        const done = (yield* view(run.id))!
        expect(done.run.status).toBe('completed')
        const inputs = done.operations.flatMap((operation) =>
          operation.kind === 'input' ? [[operation.key, operation.state]] : [],
        )
        expect(inputs).toEqual([
          ['b', 'received'],
          ['a', 'received'],
        ])
      }),
    )
  })

  it.effect('shows what blocks a run, and what may unblock it', () => {
    const { Parent, served } = blocking('visibility')
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Parent, undefined)
        yield* serve(served)

        const { run: blocked, blockers } = (yield* view(run.id))!
        expect(blocked.status).toBe('blocked')
        const child = blockers.find(({ kind }) => kind === 'child')
        expect(blockers).toEqual([
          {
            kind: 'operation',
            operation: 'call',
            error: expect.objectContaining({ message: 'provider down' }),
            actions: ['resume', 'cancel'],
          },
          {
            kind: 'child',
            operation: 'child',
            childRunId: expect.any(String),
            actions: ['resume'],
          },
        ])
        // The child is found blocked where it is: by status, in the family.
        const { runs } = yield* Client.list({
          rootRunId: run.id,
          status: ['blocked'],
        })
        expect(runs.map(({ id }) => id).sort()).toEqual(
          [run.id, child?.kind === 'child' ? child.childRunId : ''].sort(),
        )
      }),
    )
  })

  it.effect('shows a replay that no longer matches', () => {
    const Mismatch = DynamicWorkflow.make('visibility.mismatch', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Void,
      output: Schema.String,
      uses: { publish: Publish },
    })
    const Before = Mismatch.implement((_, d) => d.publish('old'))
    // The same revision deployed again with a body that asks otherwise.
    const After = Mismatch.implement((_, d) => d.publish('new'))
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Mismatch, undefined)
        yield* coordinate({ workflows: [Mismatch], implementations: [Before] })
        yield* serve({
          workflows: [Mismatch],
          implementations: [After, PublishImplementation],
        })
        const { blockers } = (yield* view(run.id))!
        expect(blockers).toMatchObject([
          { kind: 'mismatch', error: { name: 'ReplayMismatch' } },
        ])
      }),
    )
  })

  it.effect(
    'tells a durable run from one with steps before either has run',
    () => {
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const durableRun = yield* Client.start(Steps, { steps: [] })
          const staticRun = yield* Client.start(Fix, 'a')
          expect(yield* view(durableRun.id)).toMatchObject({
            operations: [],
            blockers: [],
          })
          expect(yield* view(staticRun.id)).toBeUndefined()
        }),
      )
    },
  )

  it.effect('shows no blockers once a blocked run is cancelled', () => {
    const { Parent, served } = blocking('visibility.cancelled')
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Client.start(Parent, undefined)
        yield* serve(served)
        expect((yield* view(run.id))!.blockers).toHaveLength(2)

        yield* Client.cancel(run.id)
        yield* serve(served)
        const { run: cancelled, operations, blockers } = (yield* view(run.id))!
        expect(cancelled.status).toBe('cancelled')
        expect(blockers).toEqual([])
        // What it did stays shown as it was.
        expect(operations.map(({ name }) => name)).toEqual(['call', 'child'])
      }),
    )
  })
})
