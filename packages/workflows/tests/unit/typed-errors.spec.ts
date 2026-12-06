import { describe, expect, expectTypeOf, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'

import type {
  RunCancelled,
  RunFailed,
  RunNotFound,
  StorageError,
  WrongRun,
} from '../../src/index.ts'
import {
  Activity,
  Client,
  Durable,
  DynamicWorkflow,
  StaticWorkflow,
  Task,
} from '../../src/index.ts'
import { deployment, serve } from '../typed-support.ts'

class CardDeclined extends Schema.TaggedError<CardDeclined>()('CardDeclined', {
  reason: Schema.String,
}) {}

class CardExpired extends Schema.TaggedError<CardExpired>()('CardExpired', {
  month: Schema.Number,
}) {}

const Charge = Task.make('errors.charge', {
  revision: 'v1',
  pool: 'default',
  input: Schema.String,
  output: Schema.String,
  retry: { attempts: 3 },
  error: Schema.Union([CardDeclined, CardExpired]),
  tags: (card) => ({ card }),
})

const charges: string[] = []
const ChargeLive = Charge.toLayer((card) =>
  Effect.suspend(() => {
    charges.push(card)
    switch (card) {
      case 'declined':
        return Effect.fail(new CardDeclined({ reason: 'insufficient funds' }))
      case 'expired':
        return Effect.fail(new CardExpired({ month: 11 }))
      case 'flaky':
        return Effect.fail(new Error('gateway down'))
      default:
        return Effect.succeed(`charged ${card}`)
    }
  }),
)

describe('declared failures', () => {
  it.effect('end the work at once and reach the caller typed', () => {
    const { provide } = deployment()
    charges.length = 0
    return provide(
      Effect.gen(function* () {
        const run = yield* Charge.start('declined')
        yield* serve({ tasks: [Charge], implementations: [ChargeLive] })
        const records = (yield* Client.get(run.id))!
        // One attempt: retrying would only come to the same outcome.
        expect(records.attempts).toHaveLength(1)
        expect(records.run.error).toMatchObject({
          declared: { _tag: 'CardDeclined', reason: 'insufficient funds' },
        })

        const waited = yield* Effect.flip(Charge.wait(run.id))
        expect(waited).toBeInstanceOf(CardDeclined)
        expectTypeOf(waited).toEqualTypeOf<
          | CardDeclined
          | CardExpired
          | RunFailed
          | RunCancelled
          | RunNotFound
          | WrongRun
          | StorageError
        >()
      }),
    )
  })

  it.effect('leave an undeclared failure to the retry policy', () => {
    const { provide } = deployment()
    charges.length = 0
    return provide(
      Effect.gen(function* () {
        const run = yield* Charge.start('flaky')
        yield* serve({ tasks: [Charge], implementations: [ChargeLive] })
        expect((yield* Client.get(run.id))!.attempts).toHaveLength(3)
        const waited = yield* Effect.flip(Charge.wait(run.id))
        expect(waited._tag).toBe('RunFailed')
      }),
    )
  })

  it.effect('reach a dynamic body typed, even under block', () => {
    const Assess = DynamicWorkflow.make('errors.assess', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
      uses: { charge: Charge },
      activities: {
        review: Activity.make({
          input: Schema.String,
          output: Schema.String,
          error: CardDeclined,
          retry: { attempts: 5 },
          tags: (card) => ({ reviewed: card }),
        }),
      },
    })
    let reviews = 0
    const AssessLive = Assess.toLayer(
      {
        review: (card) =>
          Effect.suspend(() => {
            reviews += 1
            return reviews === 1
              ? Effect.fail(new CardDeclined({ reason: `first ${card}` }))
              : Effect.succeed(`reviewed ${card}`)
          }),
      },
      Assess.body(function* (card, d) {
        // Retried once under a name of its own, as a new operation.
        const review = yield* d
          .review(card)
          .pipe(
            Effect.catchTag('CardDeclined', () =>
              d.review(card, { name: 'review-again' }),
            ),
          )
        const charged = yield* d.charge(card).pipe(
          Effect.catchTags({
            CardDeclined: ({ reason }) => Effect.succeed(`declined: ${reason}`),
            CardExpired: ({ month }) => Effect.succeed(`expired in ${month}`),
          }),
        )
        return `${review}; ${charged}`
      }),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Assess.start('declined')
        yield* serve({
          workflows: [Assess],
          implementations: [AssessLive, ChargeLive],
        })
        expect(yield* Assess.wait(run.id)).toBe(
          'reviewed declined; declined: insufficient funds',
        )
        expect(reviews).toBe(2)

        // Child runs carry the tags their contracts build.
        const { runs } = yield* Client.list({ parentRunId: run.id })
        expect(
          runs
            .map(({ name, tags }) => [name, tags] as const)
            .toSorted(([a], [b]) => a.localeCompare(b)),
        ).toStrictEqual([
          ['errors.assess#review', { reviewed: 'declined' }],
          ['errors.assess#review', { reviewed: 'declined' }],
          ['errors.charge', { card: 'declined' }],
        ])
      }),
    )
  })
})

describe('child run tags', () => {
  it.effect('are built by the target contract for a static step', () => {
    const Flow = StaticWorkflow.make(
      'errors.flow',
      {
        revision: 'v1',
        pool: 'default',
        input: Schema.String,
        output: Schema.String,
        uses: { charge: Charge },
      },
      function* (w) {
        return yield* w.charge({ input: w.input })
      },
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Flow.start('ok')
        yield* serve({ workflows: [Flow], implementations: [ChargeLive] })
        expect(yield* Flow.wait(run.id)).toBe('charged ok')
        const { runs } = yield* Client.list({ tags: { card: 'ok' } })
        expect(runs.map(({ name }) => name)).toStrictEqual(['errors.charge'])
      }),
    )
  })
})

describe('Durable.sleepUntil', () => {
  it.effect('waits until the time it is given', () => {
    const Wake = DynamicWorkflow.make('errors.wake', {
      revision: 'v1',
      pool: 'default',
      input: Schema.Number,
      output: Schema.Number,
    })
    const WakeLive = Wake.toLayer((at) =>
      Effect.gen(function* () {
        yield* Durable.sleepUntil('wake', at)
        return yield* Durable.now('woken')
      }),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const at = 3 * 60 * 60_000
        const run = yield* Wake.start(at)
        const served = { workflows: [Wake], implementations: [WakeLive] }
        yield* serve(served, 60 * 60_000)
        expect((yield* Wake.get(run.id))!.status).toBe('waiting')
        yield* serve(served, 3 * 60 * 60_000)
        expect(yield* Wake.wait(run.id)).toBeGreaterThanOrEqual(at)
        // A time already past ends the sleep at once.
        yield* TestClock.adjust('1 hour')
        const late = yield* Wake.start(0)
        yield* serve(served)
        expect((yield* Wake.get(late.id))!.status).toBe('completed')
      }),
    )
  })
})
