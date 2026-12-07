import { expect, expectTypeOf, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {
  ImplementationServices,
  InputOf,
  OutputOf,
  Ref,
} from '../../src/dsl/index.ts'
import type { PoolServices } from '../../src/worker/serve.ts'
import { StaticWorkflow, Task } from '../../src/dsl/index.ts'
import { serve } from '../dsl-support.ts'
import {
  Billing,
  BillingImplementations,
  Payments,
} from '../fixtures/billing.ts'

type Doubled = { readonly value: number }

const Double = Task.make('double', {
  pool: 'test',
  input: Schema.NumberFromString,
  output: Schema.Struct({ value: Schema.Number }),
})

// The handler is typed by the task's schemas alone.
Double.implement((input) => {
  expectTypeOf(input).toEqualTypeOf<number>()
  return Effect.succeed({ value: input * 2 })
})

const Label = StaticWorkflow.make(
  'label',
  {
    pool: 'test',
    input: Schema.Number,
    output: Schema.String,
    uses: { double: Double },
  },
  function* (w) {
    const doubled = yield* w.double({ input: w.input })
    return Effect.map(doubled, ({ value }) => String(value))
  },
)

it('types handlers, references and declarations from the schemas alone', () => {
  const Flow = StaticWorkflow.make(
    'flow',
    {
      pool: 'test',
      input: Schema.NumberFromString,
      output: Schema.String,
      uses: { double: Double },
    },
    function* (w) {
      expectTypeOf(w.input).toEqualTypeOf<Ref<number>>()
      const doubled = yield* w.double({ input: w.input })
      expectTypeOf(doubled).toEqualTypeOf<Ref<Doubled>>()
      // @ts-expect-error A reference is not the value it will refer to.
      void doubled.value

      return Effect.gen(function* () {
        const value = yield* doubled
        expectTypeOf(value).toEqualTypeOf<Doubled>()
        return String(value.value)
      })
    },
  )

  expectTypeOf(Double.name).toEqualTypeOf<'double'>()
  expectTypeOf<InputOf<typeof Double>>().toEqualTypeOf<number>()
  expectTypeOf<OutputOf<typeof Double>>().toEqualTypeOf<Doubled>()
  expectTypeOf(Flow.name).toEqualTypeOf<'flow'>()
  expectTypeOf<InputOf<typeof Flow>>().toEqualTypeOf<number>()
  expectTypeOf<OutputOf<typeof Flow>>().toEqualTypeOf<string>()
  // A caller crosses to stored values and back through the same types.
  expectTypeOf(Flow.input.encode).parameter(0).toEqualTypeOf<number>()
  expectTypeOf(Flow.output.decode).returns.toEqualTypeOf<string>()
})

it('rejects handlers, step inputs and results that do not fit the schemas', () => {
  Task.make('wrong-output', {
    pool: 'test',
    input: Schema.Number,
    output: Schema.Number,
  }).implement(
    // @ts-expect-error The handler must produce the output schema's type.
    (input) => Effect.succeed(String(input)),
  )

  StaticWorkflow.make(
    'wrong',
    {
      pool: 'test',
      input: Schema.String,
      output: Schema.String,
      uses: { double: Double, label: Label },
    },
    function* (w) {
      // @ts-expect-error A string reference cannot be a number input.
      yield* w.double({ name: 'direct', input: w.input })
      yield* w.double({
        name: 'derived',
        // @ts-expect-error A computed input must produce the task's input.
        input: Effect.map(w.input, (text) => text.trim()),
      })
      // @ts-expect-error A child workflow's input is checked the same way.
      yield* w.label({ name: 'child', input: w.input })

      return w.input
    },
  )

  const wrong = {
    pool: 'test',
    input: Schema.NumberFromString,
    output: Schema.String,
    uses: { double: Double },
  }
  StaticWorkflow.make(
    'result',
    wrong,
    // @ts-expect-error The result must be the workflow's output type.
    function* (w) {
      return yield* w.double({ input: w.input })
    },
  )
  StaticWorkflow.make(
    'derived',
    wrong,
    // @ts-expect-error A computed result is checked the same way.
    function* (w) {
      const doubled = yield* w.double({ input: w.input })
      return Effect.map(doubled, ({ value }) => value)
    },
  )
})

it('checks selector keys against the cases and unions their outputs', () => {
  StaticWorkflow.make(
    'branches',
    {
      pool: 'test',
      input: Schema.Number,
      output: Schema.Union([
        Schema.String,
        Schema.Struct({ value: Schema.Number }),
      ]),
      uses: { double: Double, label: Label },
    },
    function* (w) {
      const chosen = yield* w.branch('choice', {
        select: Effect.map(w.input, (value) =>
          value > 0 ? 'task' : 'workflow',
        ),
        cases: (p) => ({
          task: p.double({ input: w.input }),
          workflow: p.label({ input: w.input }),
        }),
      })
      expectTypeOf(chosen).toEqualTypeOf<Ref<Doubled | string>>()

      yield* w.branch('ordered', {
        cases: (p) => ({ only: p.double({ input: w.input }) }),
        // @ts-expect-error The selector must produce one of the case keys.
        select: Effect.succeed('other' as const),
      })
      yield* w.branch('unknown', {
        // @ts-expect-error The selector must produce one of the case keys.
        select: Effect.map(w.input, (value) =>
          value > 0 ? 'task' : 'missing',
        ),
        cases: (p) => ({ task: p.double({ input: w.input }) }),
      })
      yield* w.branch('cases', {
        select: Effect.succeed('workflow' as const),
        cases: (p) => ({
          workflow: p.label({
            // @ts-expect-error A case input is checked like a step input.
            input: Effect.map(w.input, (value) => `${value}`),
          }),
        }),
      })
      yield* w.branch('detached', {
        select: Effect.succeed('task' as const),
        cases: (p) => {
          const detached = p.double({ input: w.input })
          // @ts-expect-error A case plan is not iterable, so not yieldable.
          void (() => [...detached])
          return { task: detached }
        },
      })

      return chosen
    },
  )
})

class Clock extends Context.Service<
  Clock,
  { readonly now: Effect.Effect<number> }
>()('types/Clock') {}

class Negative extends Error {}

const positive = (value: number) =>
  value > 0 ? Effect.succeed(value) : Effect.fail(new Negative())

it('rejects computed values that need a service or can fail', () => {
  const numeric = {
    pool: 'test',
    input: Schema.Number,
    output: Schema.Number,
    uses: { double: Double },
  }

  // The coordinator computes these with a run and nothing else: a service a
  // worker provides and a failure nobody handles are both type errors.
  StaticWorkflow.make(
    'computed',
    { ...numeric, uses: { double: Double, label: Label } },
    function* (w) {
      yield* w.branch('service', {
        // @ts-expect-error A selector cannot require a service.
        select: Effect.as(Clock, 'only' as const),
        cases: (p) => ({ only: p.double({ input: w.input }) }),
      })
      yield* w.branch('failing', {
        // @ts-expect-error A selector cannot fail.
        select: Effect.as(Effect.flatMap(w.input, positive), 'only' as const),
        cases: (p) => ({ only: p.double({ input: w.input }) }),
      })
      yield* w.double({
        name: 'clocked',
        // @ts-expect-error An input cannot require a service.
        input: Effect.flatMap(Clock, (clock) => clock.now),
      })
      yield* w.double({
        name: 'checked',
        // @ts-expect-error An input cannot fail.
        input: Effect.flatMap(w.input, positive),
      })
      yield* w.label({
        name: 'failed',
        // @ts-expect-error A failure has no value to be the input.
        input: Effect.fail(new Negative()),
      })

      return w.input
    },
  )

  StaticWorkflow.make(
    'clocked',
    numeric,
    // @ts-expect-error The result cannot require a service.
    function* (w) {
      yield* w.double({ input: w.input })
      return Effect.flatMap(Clock, (clock) => clock.now)
    },
  )
  StaticWorkflow.make(
    'checked',
    numeric,
    // @ts-expect-error The result cannot fail.
    function* (w) {
      yield* w.double({ input: w.input })
      return Effect.flatMap(w.input, positive)
    },
  )
})

it('reads a reference inside an Effect, never by yielding it in the body', () => {
  const text = {
    pool: 'test',
    input: Schema.Number,
    output: Schema.String,
    uses: { double: Double },
  }

  // Never built: the body yields something that is not a plan.
  void (() =>
    StaticWorkflow.make(
      'unwrapped',
      text,
      // @ts-expect-error Only plans can be yielded; a reference is not one.
      function* (w) {
        const doubled = yield* w.double({ input: w.input })
        const { value } = yield* doubled
        return Effect.succeed(String(value))
      },
    ))

  StaticWorkflow.make('wrapped', text, function* (w) {
    const doubled = yield* w.double({ input: w.input })
    return Effect.gen(function* () {
      const { value } = yield* doubled
      return String(value)
    })
  })
})

it('requires the worker to provide the services of every reachable task', () => {
  const payments = { charge: () => Effect.succeed('card') }

  expectTypeOf<
    ImplementationServices<(typeof BillingImplementations)[number]>
  >().toEqualTypeOf<Payments>()
  // No workflow of the example has an activity of its own.
  const billing = Billing.implement({})
  expectTypeOf<ImplementationServices<typeof billing>>().toEqualTypeOf<never>()
  expectTypeOf<
    PoolServices<(typeof BillingImplementations)[number], string>
  >().toEqualTypeOf<Payments>()

  const served = {
    workflows: [Billing],
    implementations: BillingImplementations,
  }
  expect(serve(served, Context.make(Payments, payments))).toBeDefined()
  // @ts-expect-error The context must provide Payments for ChargeCard.
  void (() => serve(served, Context.empty()))
})
