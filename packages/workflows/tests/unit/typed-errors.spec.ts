import { describe, expect, expectTypeOf, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'

import type {
  OperationFailed,
  RunCancelled,
  Store,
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
const ChargeImplementation = Charge.implement((card) =>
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
        yield* serve({
          tasks: [Charge],
          implementations: [ChargeImplementation],
        })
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

  it.effect(
    'are read only from runs of the contract that declares them',
    () => {
      // Both hold one key, so the second's start joins the first's run.
      const unique = {
        key: () => ['shared'],
        scope: 'all',
        behavior: 'join',
      } as const
      const io = {
        pool: 'default',
        input: Schema.String,
        output: Schema.String,
      }
      const First = Task.make('errors.first', {
        ...io,
        unique,
        error: Schema.Literal('first'),
      })
      const Second = Task.make('errors.second', {
        ...io,
        unique,
        error: Schema.Literal('second'),
      })
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          yield* First.start('x')
          yield* serve({
            tasks: [First],
            implementations: [
              First.implement(() => Effect.fail('first' as const)),
            ],
          })
          const failed = yield* Effect.flip(Second.run('x'))
          expect(failed).toMatchObject({ _tag: 'RunFailed' })
        }),
      )
    },
  )

  it.effect('leave an undeclared failure to the retry policy', () => {
    const { provide } = deployment()
    charges.length = 0
    return provide(
      Effect.gen(function* () {
        const run = yield* Charge.start('flaky')
        yield* serve({
          tasks: [Charge],
          implementations: [ChargeImplementation],
        })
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
    const AssessImplementation = Assess.implement(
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
          implementations: [AssessImplementation, ChargeImplementation],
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

  it.effect('keep their fields when a body lets a plain one through', () => {
    const Reject = Task.make('errors.reject', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
      error: Schema.TaggedStruct('Rejected', { reason: Schema.String }),
    })
    const Plain = DynamicWorkflow.make('errors.plain', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
      uses: { reject: Reject },
    })
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Plain.start('x')
        yield* serve({
          workflows: [Plain],
          implementations: [
            Plain.implement((input, d) => d.reject(input)),
            Reject.implement((reason) =>
              Effect.fail({ _tag: 'Rejected' as const, reason }),
            ),
          ],
        })
        const failed = yield* Effect.flip(Plain.wait(run.id))
        expect((failed as RunFailed).error.message).toContain('Rejected')
      }),
    )
  })

  it.effect.each([
    [
      'a getter that throws',
      {
        reason: 'odd',
        get details(): string {
          throw new Error('no details')
        },
      },
    ],
    [
      'a message that throws',
      {
        reason: 'odd',
        get message(): string {
          throw new Error('no message')
        },
      },
    ],
    [
      'a cause that cannot be read',
      new Error('odd', {
        cause: {
          toString: () => {
            throw new Error('no cause')
          },
        },
      }),
    ],
  ] as const)('fail a task whose failure has %s', ([, failure]) => {
    const Odd = Task.make('errors.odd-task', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
    })
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Odd.start('x')
        yield* serve({
          tasks: [Odd],
          implementations: [Odd.implement(() => Effect.fail(failure))],
        })
        // Not left running: a failure that cannot be stored would have the
        // command delivered again, forever.
        const failed = yield* Effect.flip(Odd.wait(run.id))
        expect((failed as RunFailed).error.message).toContain('odd')
      }),
    )
  })

  it.effect(
    'fail a task whose unreadable failure came with the defect of a finalizer',
    () => {
      const Odd = Task.make('errors.odd-pair', {
        revision: 'v1',
        pool: 'default',
        input: Schema.String,
        output: Schema.String,
      })
      // Two failures are stored as the rendering of both, which reads them.
      // Not a getter that throws: joining the two reads it, and has the
      // error it threw in place of this failure.
      class Unreadable {
        toJSON(): never {
          throw new Error('no json')
        }
      }
      const failure = new Unreadable()
      const { provide } = deployment()
      return provide(
        Effect.gen(function* () {
          const run = yield* Odd.start('x')
          yield* serve({
            tasks: [Odd],
            implementations: [
              Odd.implement(() =>
                Effect.ensuring(Effect.fail(failure), Effect.die('finalizer')),
              ),
            ],
          })
          const failed = yield* Effect.flip(Odd.wait(run.id))
          expect(failed).toMatchObject({ _tag: 'RunFailed' })
        }),
      )
    },
  )

  it.effect('fail the run even when the failure cannot be serialized', () => {
    const Odd = DynamicWorkflow.make('errors.odd', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
    })
    const failure = {
      reason: 'odd',
      get details(): string {
        throw new Error('no details')
      },
    }
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Odd.start('x')
        yield* serve({
          workflows: [Odd],
          implementations: [Odd.implement(() => Effect.fail(failure))],
        })
        const failed = yield* Effect.flip(Odd.wait(run.id))
        expect((failed as RunFailed).error.message).toContain('odd')
      }),
    )
  })

  it.effect('keep their fields when a body lets one through', () => {
    const Through = DynamicWorkflow.make('errors.through', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
      uses: { charge: Charge },
    })
    const ThroughImplementation = Through.implement((card, d) => d.charge(card))
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Through.start('declined')
        yield* serve({
          workflows: [Through],
          implementations: [ThroughImplementation, ChargeImplementation],
        })
        const failed = yield* Effect.flip(Through.wait(run.id))
        expect(failed).toMatchObject({ _tag: 'RunFailed' })
        expect((failed as RunFailed).error.message).toContain(
          'insufficient funds',
        )
      }),
    )
  })
})

it('types a call of an inline contract that declares no failure', () => {
  // Inline, its `Error` has no source but the contract list's `any`.
  const Inline = DynamicWorkflow.make('errors.inline', {
    revision: 'v1',
    pool: 'default',
    input: Schema.String,
    output: Schema.Number,
    activities: {
      measure: Activity.make({ input: Schema.String, output: Schema.Number }),
    },
    uses: {
      count: Task.make('errors.count', {
        revision: 'v1',
        pool: 'default',
        input: Schema.String,
        output: Schema.Number,
      }),
    },
  })
  Inline.body(function* (input, d) {
    expectTypeOf(d.measure(input)).toEqualTypeOf<
      Effect.Effect<number, OperationFailed, Durable>
    >()
    expectTypeOf(d.count(input)).toEqualTypeOf<
      Effect.Effect<number, OperationFailed, Durable>
    >()
    return yield* d.count(input)
  })
  // Its own methods too, not only the body's handles.
  expectTypeOf(Effect.flip(Inline.targets.count.wait('id'))).toEqualTypeOf<
    Effect.Effect<
      RunFailed | RunCancelled | RunNotFound | WrongRun | StorageError,
      number,
      Store
    >
  >()
  // An error declared as `any` stays declared: any failure may be one.
  const Loose = Task.make('errors.loose', {
    revision: 'v1',
    pool: 'default',
    input: Schema.String,
    output: Schema.Number,
    error: Schema.Any,
  })
  expectTypeOf(Effect.flip(Loose.wait('id'))).toEqualTypeOf<
    Effect.Effect<any, number, Store>
  >()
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
        yield* serve({
          workflows: [Flow],
          implementations: [ChargeImplementation],
        })
        expect(yield* Flow.wait(run.id)).toBe('charged ok')
        const { runs } = yield* Client.list({ tags: { card: 'ok' } })
        expect(runs.map(({ name }) => name)).toStrictEqual(['errors.charge'])
      }),
    )
  })

  it.effect('fail the operation whose tags throw, so the body goes on', () => {
    const Tagged = Task.make('errors.tagged', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
      tags: () => {
        throw new Error('no tags')
      },
    })
    const Caller = DynamicWorkflow.make('errors.caller', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
      uses: { tagged: Tagged },
    })
    // Under the default `block` too: no run exists to resume.
    const CallerImplementation = Caller.implement((input, d) =>
      d
        .tagged(input)
        .pipe(
          Effect.catchTag('OperationFailed', ({ error }) =>
            Effect.succeed(`failed: ${error.message}`),
          ),
        ),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Caller.start('x')
        yield* serve({
          workflows: [Caller],
          implementations: [
            CallerImplementation,
            Tagged.implement(Effect.succeed),
          ],
        })
        expect(yield* Caller.wait(run.id)).toBe('failed: no tags')
      }),
    )
  })

  it.effect('fail the operation whose tags throw what cannot be read', () => {
    const Tagged = Task.make('errors.tagged-oddly', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
      tags: () => {
        throw new Error('no tags', {
          cause: {
            toString: () => {
              throw new Error('no cause')
            },
          },
        })
      },
    })
    const Caller = DynamicWorkflow.make('errors.caller-oddly', {
      revision: 'v1',
      pool: 'default',
      input: Schema.String,
      output: Schema.String,
      uses: { tagged: Tagged },
    })
    const CallerImplementation = Caller.implement((input, d) =>
      d
        .tagged(input)
        .pipe(
          Effect.catchTag('OperationFailed', ({ error }) =>
            Effect.succeed(`failed: ${error.message}`),
          ),
        ),
    )
    const { provide } = deployment()
    return provide(
      Effect.gen(function* () {
        const run = yield* Caller.start('x')
        yield* serve({
          workflows: [Caller],
          implementations: [
            CallerImplementation,
            Tagged.implement(Effect.succeed),
          ],
        })
        // Not left queued: a failure the coordinator cannot record is a pass
        // it makes again, forever.
        expect(yield* Caller.wait(run.id)).toBe('failed: no tags')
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
    const WakeImplementation = Wake.implement((at) =>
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
        const served = {
          workflows: [Wake],
          implementations: [WakeImplementation],
        }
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
