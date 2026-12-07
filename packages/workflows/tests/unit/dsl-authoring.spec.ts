import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type { InputOf, OutputOf, Ref } from '../../src/dsl/index.ts'
import { Activity, StaticWorkflow, Task } from '../../src/dsl/index.ts'
import { serializeWorkflowGraph } from '../../src/graph/index.ts'
import { serving } from '../../src/worker/serve.ts'
import { programOf, serve, shape } from '../dsl-support.ts'
import {
  Billing,
  BillingImplementations,
  Payments,
} from '../fixtures/billing.ts'

const Order = Schema.Struct({
  id: Schema.String,
  mode: Schema.Literals(['manual', 'automatic']),
  cents: Schema.NumberFromString,
})
const Invoice = Schema.Struct({ id: Schema.String, cents: Schema.Number })
const Approval = Schema.Struct({ id: Schema.String, approver: Schema.String })
const Receipt = Schema.Struct({ id: Schema.String, paidBy: Schema.String })
const Notice = Schema.Struct({ to: Schema.String, paidBy: Schema.String })
const Summary = Schema.Struct({ invoice: Schema.String, sent: Schema.String })

/** Authors billing once, logging every handler call and computed value. */
function author() {
  const log: [step: string, input?: unknown][] = []

  function logged<Input, Output>(
    step: string,
    run: (input: Input) => Output,
  ): (input: Input) => Effect.Effect<Output> {
    return (input) =>
      Effect.sync(() => {
        log.push([step, input])
        return run(input)
      })
  }

  const CreateInvoice = Task.make('invoice.create', {
    pool: 'billing',
    input: Order,
    output: Invoice,
  })
  const CreateInvoiceImplementation = CreateInvoice.implement(
    logged<InputOf<typeof CreateInvoice>, OutputOf<typeof CreateInvoice>>(
      'invoice',
      ({ id, cents }) => ({ id: `inv-${id}`, cents }),
    ),
  )
  const ChargeCard = Task.make('card.charge', {
    pool: 'payments',
    input: Invoice,
    output: Receipt,
    retry: { attempts: 3 },
    timeout: '30s',
  })
  const ChargeCardImplementation = ChargeCard.implement(
    logged<InputOf<typeof ChargeCard>, OutputOf<typeof ChargeCard>>(
      'charge',
      ({ id }) => ({ id, paidBy: 'card' }),
    ),
  )
  const RequestApproval = Task.make('approval.request', {
    pool: 'billing',
    input: Invoice,
    output: Approval,
  })
  const RequestApprovalImplementation = RequestApproval.implement(
    logged<InputOf<typeof RequestApproval>, OutputOf<typeof RequestApproval>>(
      'approval',
      ({ id }) => ({ id, approver: 'finance' }),
    ),
  )
  const RecordPayment = Task.make('payment.record', {
    pool: 'billing',
    input: Approval,
    output: Receipt,
  })
  const RecordPaymentImplementation = RecordPayment.implement(
    logged<InputOf<typeof RecordPayment>, OutputOf<typeof RecordPayment>>(
      'record',
      ({ id, approver }) => ({ id, paidBy: approver }),
    ),
  )
  const Notify = Task.make('customer.notify', {
    pool: 'billing',
    input: Notice,
    output: Schema.String,
  })
  const NotifyImplementation = Notify.implement(
    logged<InputOf<typeof Notify>, OutputOf<typeof Notify>>(
      'notify',
      ({ to, paidBy }) => `${to}:${paidBy}`,
    ),
  )

  const Manual = StaticWorkflow.make(
    'billing.manual',
    {
      pool: 'billing',
      input: Invoice,
      output: Receipt,
      uses: { approval: RequestApproval, record: RecordPayment },
    },
    function* (w) {
      const approval = yield* w.approval({ input: w.input })
      return yield* w.record({ input: approval })
    },
  )

  const Root = StaticWorkflow.make(
    'billing',
    {
      title: 'Billing',
      pool: 'billing',
      input: Order,
      output: Summary,
      timeout: '1h',
      tags: (order) => ({ order: order.id }),
      uses: {
        invoice: CreateInvoice,
        manual: Manual,
        charge: ChargeCard,
        notify: Notify,
      },
    },
    function* (w) {
      const invoice = yield* w.invoice({
        input: w.input,
        description: 'Prices the order',
      })
      const receipt = yield* w.branch('payment', {
        title: 'Payment',
        select: Effect.map(w.input, (order) => {
          log.push(['select'])
          return order.mode
        }),
        cases: (p) => ({
          manual: p.manual({
            input: invoice,
            cancellation: 'detach',
          }),
          automatic: p.charge({
            input: Effect.tap(invoice, () =>
              Effect.sync(() => log.push(['automatic input'])),
            ),
            retry: { attempts: 5 },
            timeout: '10s',
          }),
        }),
      })
      const sent = yield* w.notify({
        input: Effect.all({ order: w.input, receipt }).pipe(
          Effect.map(({ order, receipt }) => ({
            to: order.id,
            paidBy: receipt.paidBy,
          })),
        ),
      })

      return Effect.gen(function* () {
        log.push(['result'])
        return { invoice: (yield* invoice).id, sent: yield* sent }
      })
    },
  )

  return {
    log,
    Root,
    Manual,
    ChargeCard,
    ChargeCardImplementation,
    // In the order `Root.tasks` lists their contracts.
    tasks: [
      CreateInvoiceImplementation,
      RequestApprovalImplementation,
      RecordPaymentImplementation,
      ChargeCardImplementation,
      NotifyImplementation,
    ],
  }
}

describe('workflow authoring', () => {
  it('builds every step and both cases without calling a handler or computing a value', () => {
    const { log, Root, Manual, tasks } = author()

    expect(log).toEqual([])
    expect(serializeWorkflowGraph(Root)).toEqual({
      name: 'billing',
      title: 'Billing',
      nodes: [
        {
          name: 'invoice',
          kind: 'task',
          description: 'Prices the order',
          target: { kind: 'task', name: 'invoice.create' },
        },
        {
          name: 'payment',
          kind: 'branch',
          title: 'Payment',
          cases: [
            {
              key: 'manual',
              kind: 'workflow',
              target: { kind: 'workflow', name: 'billing.manual' },
            },
            {
              key: 'automatic',
              kind: 'task',
              target: { kind: 'task', name: 'card.charge' },
            },
          ],
        },
        {
          name: 'notify',
          kind: 'task',
          target: { kind: 'task', name: 'customer.notify' },
        },
      ],
    })
    expect(serializeWorkflowGraph(Manual).nodes).toEqual([
      {
        name: 'approval',
        kind: 'task',
        target: { kind: 'task', name: 'approval.request' },
      },
      {
        name: 'record',
        kind: 'task',
        target: { kind: 'task', name: 'payment.record' },
      },
    ])
    expect(Root.workflows.map(({ name }) => name)).toEqual([
      'billing',
      'billing.manual',
    ])
    expect(Root.tasks.map(({ name }) => name)).toEqual([
      'invoice.create',
      'approval.request',
      'payment.record',
      'card.charge',
      'customer.notify',
    ])
    // Everything a worker must serve, each once: the workflows, then the tasks.
    const served = serving({ workflows: [Root], implementations: tasks })
    expect([
      ...served.workflows.map((route) => served.workflow(route)),
      ...served.tasks.map((route) => served.task(route)),
    ]).toEqual([programOf(Root), programOf(Manual), ...tasks.map(programOf)])
    expect(log).toEqual([])
  })

  it('builds the program the engine runs, with every policy where the engine reads it', () => {
    const { Root, Manual, ChargeCard, ChargeCardImplementation } = author()

    expect(shape(programOf(Root))).toEqual({
      kind: 'workflow',
      name: 'billing',
      timeout: '1h',
      steps: [
        {
          name: 'invoice',
          kind: 'task',
          task: { name: 'invoice.create' },
          input: 'function',
        },
        {
          name: 'payment',
          kind: 'branch',
          select: 'function',
          cases: {
            manual: {
              kind: 'workflow',
              workflow: { name: 'billing.manual' },
              cancellation: 'detach',
              input: 'function',
            },
            automatic: {
              kind: 'task',
              task: { name: 'card.charge' },
              retry: { attempts: 5 },
              timeout: '10s',
              input: 'function',
            },
          },
        },
        {
          name: 'notify',
          kind: 'task',
          task: { name: 'customer.notify' },
          input: 'function',
        },
      ],
      result: 'function',
    })
    expect(shape(programOf(Manual))).toEqual({
      kind: 'workflow',
      name: 'billing.manual',
      steps: [
        {
          name: 'approval',
          kind: 'task',
          task: { name: 'approval.request' },
          input: 'function',
        },
        {
          name: 'record',
          kind: 'task',
          task: { name: 'payment.record' },
          input: 'function',
        },
      ],
      result: 'function',
    })
    // A task's own limits are its program's; a step's replace them per run.
    expect(shape(programOf(ChargeCardImplementation))).toEqual({
      kind: 'task',
      name: 'card.charge',
      retry: { attempts: 3 },
      timeout: '30s',
      execute: 'function',
    })
    // What is applied when a run starts is carried as it was declared.
    expect(Root).toMatchObject({
      kind: 'workflow',
      name: 'billing',
      title: 'Billing',
      pool: 'billing',
      timeout: '1h',
    })
    expect(Root.tags?.({ id: 'o-1', mode: 'manual', cents: 1 })).toEqual({
      order: 'o-1',
    })
    expect(ChargeCard).toMatchObject({ kind: 'task', pool: 'payments' })
  })

  it.effect.each([
    {
      mode: 'automatic' as const,
      steps: [
        'invoice',
        'select',
        'automatic input',
        'charge',
        'notify',
        'result',
      ],
      sent: 'o-1:card',
    },
    {
      mode: 'manual' as const,
      steps: ['invoice', 'select', 'approval', 'record', 'notify', 'result'],
      sent: 'o-1:finance',
    },
  ])('runs only the $mode case and wires its result onward', (expected) =>
    Effect.gen(function* () {
      const { log, Root, tasks } = author()

      const records = yield* serve({
        workflows: [Root],
        implementations: tasks,
      }).run(Root, {
        id: 'o-1',
        mode: expected.mode,
        cents: 1250,
      })

      expect(records.run).toMatchObject({
        status: 'completed',
        // Stored values are the schemas' encodings; handlers saw decoded ones.
        input: { id: 'o-1', mode: expected.mode, cents: '1250' },
        output: { invoice: 'inv-o-1', sent: expected.sent },
      })
      expect(log.map(([step]) => step)).toEqual(expected.steps)
      expect(
        records.nodes.map(({ name, status, selectedCase }) => ({
          name,
          status,
          selectedCase,
        })),
      ).toEqual([
        { name: 'invoice', status: 'completed', selectedCase: undefined },
        { name: 'payment', status: 'completed', selectedCase: expected.mode },
        { name: 'notify', status: 'completed', selectedCase: undefined },
      ])

      const inputs = Object.fromEntries(log)
      const invoice = { id: 'inv-o-1', cents: 1250 }
      expect(inputs.invoice).toEqual({
        id: 'o-1',
        mode: expected.mode,
        cents: 1250,
      })
      if (expected.mode === 'automatic') {
        expect(inputs.charge).toEqual(invoice)
        expect(inputs.notify).toEqual({ to: 'o-1', paidBy: 'card' })
      } else {
        // The child workflow's second step receives its first step's output.
        expect(inputs.approval).toEqual(invoice)
        expect(inputs.record).toEqual({ id: 'inv-o-1', approver: 'finance' })
        expect(inputs.notify).toEqual({ to: 'o-1', paidBy: 'finance' })
      }
    }),
  )

  it.effect('computes values with ordinary Effect combinators', () =>
    Effect.gen(function* () {
      const Pair = Schema.Struct({
        left: Schema.String,
        right: Schema.NumberFromString,
      })
      const Shout = Task.make('shout', {
        pool: 'test',
        input: Schema.String,
        output: Schema.String,
      })
      const ShoutImplementation = Shout.implement((input) =>
        Effect.succeed(input.toUpperCase()),
      )
      const Join = Task.make('join', {
        pool: 'test',
        input: Pair,
        output: Schema.String,
      })
      const JoinImplementation = Join.implement(({ left, right }) =>
        Effect.succeed(`${left}${right}`),
      )
      const Flow = StaticWorkflow.make(
        'combined',
        {
          pool: 'test',
          input: Pair,
          output: Schema.String,
          uses: { left: Shout, join: Join },
        },
        function* (w) {
          const left = yield* w.left({
            input: Effect.map(w.input, (pair) => pair.left),
          })
          const joined = yield* w.join({
            input: Effect.all({
              left,
              right: Effect.map(w.input, (pair) => pair.right * 2),
            }),
          })

          return Effect.gen(function* () {
            const pair = yield* w.input
            return `${pair.left}:${yield* joined}`
          })
        },
      )

      const records = yield* serve({
        workflows: [Flow],
        implementations: [ShoutImplementation, JoinImplementation],
      }).run(Flow, {
        left: 'a',
        right: 2,
      })

      // `map` shouts the left, `all` joins it to the doubled right, `gen` reads
      // the input again beside the last step.
      expect(records.run).toMatchObject({ status: 'completed', output: 'a:A4' })
    }),
  )

  it.effect('runs the documented billing example for both payment modes', () =>
    Effect.gen(function* () {
      const context = Context.make(Payments, {
        charge: (invoice, cents) => Effect.succeed(`card:${invoice}:${cents}`),
      })
      const outputs: unknown[] = []

      for (const mode of ['manual', 'automatic'] as const) {
        const records = yield* serve(
          { workflows: [Billing], implementations: BillingImplementations },
          context,
        ).run(Billing, {
          id: 'o-1',
          mode,
          cents: 1250,
        })
        outputs.push(records.run.output)
      }

      expect(outputs).toEqual([
        { order: 'o-1', invoice: 'inv-o-1', paidBy: 'finance' },
        { order: 'o-1', invoice: 'inv-o-1', paidBy: 'card:inv-o-1:1250' },
      ])
    }),
  )
})

describe('step policies and failures', () => {
  const Flaky = Task.make('flaky', {
    pool: 'test',
    input: Schema.String,
    output: Schema.String,
  })
  const flaky = (attempts: { count: number }, failures: number) =>
    Flaky.implement((input) =>
      Effect.suspend(() =>
        ++attempts.count <= failures
          ? Effect.fail(new Error(`attempt ${attempts.count} failed`))
          : Effect.succeed(input.toUpperCase()),
      ),
    )

  function flow(
    StepImplementation: ReturnType<typeof flaky>,
    retry?: { attempts: number },
  ) {
    const after = { count: 0 }
    const After = Task.make('after', {
      pool: 'test',
      input: Schema.String,
      output: Schema.String,
    })
    const AfterImplementation = After.implement((input) =>
      Effect.sync(() => {
        after.count++
        return input
      }),
    )
    const Flow = StaticWorkflow.make(
      'flow',
      {
        pool: 'test',
        input: Schema.String,
        output: Schema.String,
        uses: { step: Flaky, after: After },
      },
      function* (w) {
        const first = yield* w.branch('first', {
          select: Effect.succeed('only' as const),
          cases: (p) => ({ only: p.step({ input: w.input, retry }) }),
        })
        return yield* w.after({ input: first })
      },
    )
    const engine = serve({
      workflows: [Flow],
      implementations: [StepImplementation, AfterImplementation],
    })
    return { Flow, after, engine }
  }

  it.effect('retries a case under the retry policy its step declares', () =>
    Effect.gen(function* () {
      const attempts = { count: 0 }
      const { Flow, after, engine } = flow(flaky(attempts, 2), {
        attempts: 3,
      })

      const records = yield* engine.run(Flow, 'paid')

      expect(records.run).toMatchObject({ status: 'completed', output: 'PAID' })
      expect(attempts.count).toBe(3)
      expect(after.count).toBe(1)
    }),
  )

  it.effect(
    'fails the run and skips later steps once a step exhausts its attempts',
    () =>
      Effect.gen(function* () {
        const attempts = { count: 0 }
        const { Flow, after, engine } = flow(flaky(attempts, 1))

        const records = yield* engine.run(Flow, 'paid')

        expect(records.run).toMatchObject({
          status: 'failed',
          error: { message: 'attempt 1 failed' },
        })
        expect(records.nodes.map(({ name, status }) => [name, status])).toEqual(
          [['first', 'failed']],
        )
        expect(attempts.count).toBe(1)
        expect(after.count).toBe(0)
      }),
  )

  it.effect('serves a task once however many steps use it', () =>
    Effect.gen(function* () {
      const Echo = Task.make('echo', {
        pool: 'test',
        input: Schema.String,
        output: Schema.String,
      })
      const EchoImplementation = Echo.implement((input) =>
        Effect.succeed(`${input}!`),
      )
      const Twice = StaticWorkflow.make(
        'twice',
        {
          pool: 'test',
          input: Schema.String,
          output: Schema.String,
          uses: { echo: Echo },
        },
        function* (w) {
          const once = yield* w.echo({ name: 'once', input: w.input })
          return yield* w.echo({ name: 'again', input: once })
        },
      )

      expect(Twice.tasks).toEqual([Echo])
      const served = serving({
        workflows: [Twice],
        implementations: [EchoImplementation],
      })
      expect([
        ...served.workflows.map((route) => served.workflow(route)),
        ...served.tasks.map((route) => served.task(route)),
      ]).toEqual([programOf(Twice), programOf(EchoImplementation)])
      const records = yield* serve({
        workflows: [Twice],
        implementations: [EchoImplementation],
      }).run(Twice, 'hi')
      expect(records.run.output).toBe('hi!!')
    }),
  )
})

describe('authoring misuse', () => {
  const Echo = Task.make('echo', {
    pool: 'test',
    input: Schema.String,
    output: Schema.String,
  })
  const EchoImplementation = Echo.implement((input) => Effect.succeed(input))
  const options = {
    pool: 'test',
    input: Schema.String,
    output: Schema.String,
  }
  const echoing = { ...options, uses: { echo: Echo } }

  it('rejects a step name the workflow already uses', () => {
    expect(() =>
      StaticWorkflow.make('duplicate', echoing, function* (w) {
        yield* w.echo({ name: 'step', input: w.input })
        return yield* w.echo({ name: 'step', input: w.input })
      }),
    ).toThrow('Duplicate workflow node name: step')
  })

  it('rejects step names and case keys the engine reserves', () => {
    expect(() =>
      StaticWorkflow.make('reserved', echoing, function* (w) {
        return yield* w.echo({ name: 'input', input: w.input })
      }),
    ).toThrow('Workflow node name cannot be "input"')
    expect(() =>
      StaticWorkflow.make('reserved', echoing, function* (w) {
        return yield* w.branch('choice', {
          select: Effect.succeed('constructor' as const),
          cases: (p) => ({ constructor: p.echo({ input: w.input }) }),
        })
      }),
    ).toThrow('Workflow branch case key cannot be "constructor": choice')
  })

  it('rejects a computed `__proto__` case key without calling its handler', () => {
    let calls = 0

    // Only a computed key makes `__proto__` an own property of the literal.
    expect(() =>
      StaticWorkflow.make(
        'reserved',
        {
          ...options,
          activities: {
            echo: Activity.make({
              input: Schema.String,
              output: Schema.String,
            }),
          },
        },
        function* (w) {
          return yield* w.branch('choice', {
            select: Effect.succeed('__proto__' as const),
            cases: (p) => ({ ['__proto__']: p.echo({ input: w.input }) }),
          })
        },
      ).implement({
        echo: (input) => Effect.sync(() => `${input}:${++calls}`),
      }),
    ).toThrow('Workflow branch case key cannot be "__proto__": choice')
    expect(calls).toBe(0)
  })

  it('rejects a plan yielded twice', () => {
    expect(() =>
      StaticWorkflow.make('reused', echoing, function* (w) {
        const plan = w.echo({ name: 'step', input: w.input })
        yield* plan
        return yield* plan
      }),
    ).toThrow('Plan [reused.step] was already yielded')
  })

  it('rejects a plan that was created and never yielded', () => {
    expect(() =>
      StaticWorkflow.make('dropped', echoing, function* (w) {
        w.echo({ name: 'forgotten', input: w.input })
        return yield* w.echo({ name: 'step', input: w.input })
      }),
    ).toThrow('Workflow [dropped] never yielded its plans: forgotten')
  })

  it('rejects a plan yielded without delegation, which returns no reference', () => {
    expect(() =>
      StaticWorkflow.make('bare', echoing, function* (w) {
        yield w.echo({ name: 'step', input: w.input })
        return w.input
      }),
    ).toThrow('Plan [bare.step] must be yielded with yield*')
  })

  it('rejects anything yielded that is not one of its plans', () => {
    expect(() =>
      // @ts-expect-error Only plans can be yielded.
      StaticWorkflow.make('foreign', options, function* (w) {
        yield Effect.succeed(1)
        return w.input
      }),
    ).toThrow('Workflow [foreign] can only yield plans created by its builder')
  })

  it('rejects a reference yielded in the body, where no run has a value for it', () => {
    expect(() =>
      // @ts-expect-error A reference is read inside an Effect, not in the body.
      StaticWorkflow.make('unwrapped', echoing, function* (w) {
        const first = yield* w.echo({ name: 'first', input: w.input })
        const value = yield* first
        return Effect.succeed(value)
      }),
    ).toThrow(
      'Workflow [unwrapped] can only yield plans created by its builder',
    )
  })

  it('rejects plans and references that belong to another workflow', () => {
    expect(() =>
      StaticWorkflow.make('outer', echoing, function* (outer) {
        const first = yield* outer.echo({ name: 'first', input: outer.input })
        StaticWorkflow.make('inner', echoing, function* (inner) {
          return yield* inner.echo({ name: 'step', input: first })
        })
        return first
      }),
    ).toThrow(
      'Reference [outer.first] belongs to another workflow and cannot be read in [inner.step]',
    )
    expect(() =>
      StaticWorkflow.make('outer', echoing, function* (outer) {
        const step = outer.echo({ name: 'step', input: outer.input })
        StaticWorkflow.make('inner', options, function* (inner) {
          yield* step
          return inner.input
        })
        return yield* step
      }),
    ).toThrow(
      'Plan [outer.step] belongs to another workflow and cannot be yielded in [inner]',
    )
    expect(() =>
      StaticWorkflow.make('outer', echoing, function* (outer) {
        const first = yield* outer.echo({ name: 'first', input: outer.input })
        StaticWorkflow.make('inner', echoing, function* (inner) {
          yield* inner.echo({ name: 'step', input: inner.input })
          return first
        })
        return first
      }),
    ).toThrow(
      'Reference [outer.first] belongs to another workflow and cannot be read in [inner result]',
    )
  })

  it('rejects a step without an input and a workflow without a result', () => {
    expect(() =>
      StaticWorkflow.make(
        'inputless',
        { ...options, uses: { step: Echo } },
        function* (w) {
          // @ts-expect-error Every step declares its input.
          return yield* w.step({})
        },
      ),
    ).toThrow(
      '[inputless.step] needs a reference or an Effect computed from references, received undefined',
    )
    expect(() =>
      // @ts-expect-error A workflow returns its result.
      StaticWorkflow.make('resultless', echoing, function* (w) {
        yield* w.echo({ name: 'step', input: w.input })
      }),
    ).toThrow(
      '[resultless result] needs a reference or an Effect computed from references, received undefined',
    )
  })

  it('rejects a branch case that was not built by the cases builder', () => {
    expect(() =>
      StaticWorkflow.make('rooted', echoing, function* (w) {
        yield* w.branch('choice', {
          select: Effect.succeed('only' as const),
          // @ts-expect-error A step plan is not a case plan.
          cases: () => ({ only: w.echo({ name: 'step', input: w.input }) }),
        })
        return w.input
      }),
    ).toThrow(
      'Branch case [rooted.choice.only] must be built with the cases builder',
    )
  })

  it('keeps case plans out of the sequence unless a branch holds them', () => {
    const Cased = StaticWorkflow.make('cased', echoing, function* (w) {
      return yield* w.branch('choice', {
        select: Effect.succeed('left' as const),
        cases: (p) => {
          const shared = p.echo({ input: w.input })
          return { left: shared, right: shared }
        },
      })
    })

    expect(Cased.steps.map(({ name }) => name)).toEqual(['choice'])
    expect(Cased.tasks).toEqual([Echo])
  })

  it.effect.each([
    {
      name: 'a later step',
      message:
        'Reference [late.second] is produced after [late.first] and cannot be read there',
      build: () =>
        StaticWorkflow.make('late', echoing, function* (w) {
          // Built before `second` exists, so only a run can tell.
          yield* w.echo({
            name: 'first',
            input: Effect.suspend(() => second),
          })
          const second = yield* w.echo({ name: 'second', input: w.input })
          return second
        }),
    },
    {
      name: 'another workflow',
      message:
        'Reference [parent.first] belongs to another workflow and cannot be read in [child.step]',
      build: () => {
        // The child is declared before its parent uses it, so it reads the
        // parent's reference once the parent's body has made it.
        let first: Ref<string> | undefined
        const Child = StaticWorkflow.make('child', echoing, function* (c) {
          return yield* c.echo({
            name: 'step',
            input: Effect.suspend(() => Effect.map(first!, (value) => value)),
          })
        })
        return StaticWorkflow.make(
          'parent',
          { ...options, uses: { echo: Echo, child: Child } },
          function* (w) {
            first = yield* w.echo({ name: 'first', input: w.input })
            return yield* w.child({ input: first })
          },
        )
      },
    },
  ])(
    'fails the run when a computed value reads a reference of $name',
    ({ build, message }) =>
      Effect.gen(function* () {
        const Flow = build()
        const engine = serve({
          workflows: [Flow],
          implementations: [EchoImplementation],
        })

        const records = yield* engine.run(Flow, 'x')

        expect(records.run).toMatchObject({
          status: 'failed',
          error: { message },
        })
      }),
  )

  it.effect.each([
    {
      name: 'a selector that sleeps',
      label: 'waiting.choice',
      build: () =>
        StaticWorkflow.make('waiting', echoing, function* (w) {
          return yield* w.branch('choice', {
            select: Effect.as(Effect.sleep('1 millis'), 'only' as const),
            cases: (p) => ({ only: p.echo({ input: w.input }) }),
          })
        }),
    },
    {
      name: 'an input that awaits a promise',
      label: 'waiting.step',
      build: () =>
        StaticWorkflow.make('waiting', echoing, function* (w) {
          return yield* w.echo({
            name: 'step',
            input: Effect.promise(() => Promise.resolve('late')),
          })
        }),
    },
  ])('fails the run on $name: the coordinator cannot wait', (waiting) =>
    Effect.gen(function* () {
      // Nothing here is a type error: an Effect does not say whether it waits.
      const Flow = waiting.build()

      const records = yield* serve({
        workflows: [Flow],
        implementations: [EchoImplementation],
      }).run(Flow, 'x')

      expect(records.run).toMatchObject({
        status: 'failed',
        error: {
          message: `[${waiting.label}] is computed in the coordinator and cannot wait: asynchronous work belongs in a task or an activity`,
        },
      })
    }),
  )

  it.effect('stops the computation it refused for waiting', () =>
    Effect.gen(function* () {
      let stopped = false
      const Flow = StaticWorkflow.make('waiting', echoing, function* (w) {
        return yield* w.echo({
          name: 'step',
          input: Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                stopped = true
              }),
            ),
          ),
        })
      })

      const records = yield* serve({
        workflows: [Flow],
        implementations: [EchoImplementation],
      }).run(Flow, 'x')

      expect(records.run.status).toBe('failed')
      // Left alone it would wait on, and go on, beside the run it failed.
      expect(stopped).toBe(true)
    }),
  )
})
