# @nmtjs/workflows

Durable workflows for Effect applications. You declare tasks and workflows
as **contracts**: names, schemas and policies, with no handler. Clients
import contracts to start and read runs; workers import their
**implementations**, which hold the handlers. The engine stores
every run, runs each step as an attempt with retries and timeouts, and
continues a run from what is stored after a crash, a deploy or a restart.

- A **task** is a handler with an input and an output schema. It runs as a
  run of its own.
- A **static workflow** is a fixed graph of steps, known before any run:
  tasks, child workflows, activities, branches, parallels and maps.
- A **dynamic workflow** is a body of ordinary Effect code, with loops and
  `if` on real values, that the coordinator replays against what the run
  has stored.
- An **activity** is a step private to one workflow, declared in its
  contract and implemented with it.
- **Workers** do the work: a coordinator advances workflow runs, execution
  workers run handlers.
- A **store** holds everything: in memory, PostgreSQL or Redis.

It needs `effect` 4. Handlers are Effects, schemas are `effect/Schema`, and
every operation is an Effect that requires the `Store` service.

Contents: [Quick start](#quick-start) · [Authoring](#authoring) ·
[Client](#client) · [Workers](#workers) · [Revisions](#revisions) ·
[Showing runs in a frontend](#showing-runs-in-a-frontend) ·
[Stores](#stores) · [Hosting in Neem](#hosting-in-neem) ·
[Guarantees and limits](#guarantees-and-limits) ·
[Upgrading](#upgrading)

The examples of this guide are run by
[`tests/integration/readme.spec.ts`](./tests/integration/readme.spec.ts). How the engine is built is
in [`ARCHITECTURE.md`](./ARCHITECTURE.md).

## Quick start

A task, a workflow of two steps, their implementations, both workers and one
run, on the in-memory store:

```ts
import {
  Activity,
  InMemory,
  StaticWorkflow,
  Task,
  Worker,
} from '@nmtjs/workflows'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const Greet = Task.make('greet', {
  pool: 'default',
  input: Schema.String,
  output: Schema.String,
})

const Welcome = StaticWorkflow.make(
  'welcome',
  {
    pool: 'default',
    input: Schema.Struct({ name: Schema.String }),
    output: Schema.Struct({ greeting: Schema.String, length: Schema.Number }),
    // What its steps start, and the steps of its own, by key.
    uses: { greet: Greet },
    activities: {
      measure: Activity.make({ input: Schema.String, output: Schema.Number }),
    },
  },
  function* (w) {
    // A step that starts a run of the task.
    const greeting = yield* w.greet({
      input: Effect.map(w.input, ({ name }) => name),
    })
    // A step of the workflow's own, run on its pool.
    const length = yield* w.measure({ input: greeting })
    return Effect.all({ greeting, length })
  },
)

// The handlers, apart from the contracts: only workers import these.
const GreetImplementation = Greet.implement((name) =>
  Effect.succeed(`Hello, ${name}`),
)
const WelcomeImplementation = Welcome.implement({
  measure: (text) => Effect.succeed(text.length),
})

const quickstart = Effect.gen(function* () {
  // Both workers, until interrupted: here, when the scope closes.
  yield* Effect.forkScoped(
    Worker.serve({
      workflows: [Welcome],
      implementations: [WelcomeImplementation, GreetImplementation],
    }),
  )
  // Starts a run and waits for its output.
  return yield* Welcome.run({ name: 'Ada' })
}).pipe(Effect.scoped, Effect.provide(InMemory.layer()))

// Effect.runPromise(quickstart) resolves to
// { greeting: 'Hello, Ada', length: 10 }
```

## Authoring

### Contracts and implementations

Every task and workflow is declared in two parts:

| Part           | Made with                                                  | Holds                                                                    | Imported by                       |
| -------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------- |
| contract       | `Task.make`, `StaticWorkflow.make`, `DynamicWorkflow.make` | name, revision, pool, schemas, policies, keys, a static workflow's graph | clients, workers, other contracts |
| implementation | the contract's `.implement(...)`                           | the task's handler; a workflow's activity handlers and dynamic body      | workers only                      |

A contract holds no handler, so a module that starts runs does not import
the services, clients and prompts its handlers need, and two contracts may
use each other without an import cycle through their handlers. An
implementation is a plain value, not a `Layer`: a worker reads what it
serves and checks it before it builds anything. The services its handlers
require are carried in its type, and a worker requires them where it runs
those handlers, on the contract's pool: you provide them to the worker, as
to any Effect (see [Workers](#workers)), or to one implementation with
[`Implementation.provide`](#services-of-a-handlers-own).

A static workflow without activities has nothing to implement: its graph is
the whole of it.

### Tasks

`Task.make(name, options)` declares a task: the pool whose workers run it,
its schemas and its policies. `.implement(handler)` implements it.

```ts
const Order = Schema.Struct({
  id: Schema.String,
  tenant: Schema.String,
  // Text where it is stored, a number wherever code sees it.
  cents: Schema.NumberFromString,
})
const Receipt = Schema.Struct({ id: Schema.String, reference: Schema.String })

/** The payment gateway; the worker supplies it. */
class Gateway extends Context.Service<
  Gateway,
  {
    readonly charge: (
      key: string,
      cents: number,
    ) => Effect.Effect<string, Error>
  }
>()('readme/Gateway') {}

const Charge = Task.make('charge', {
  pool: 'payments',
  input: Order,
  output: Receipt,
  retry: { attempts: 3, backoff: 'exponential', delay: '1s' },
  timeout: '30s',
  tags: (order) => ({ tenant: order.tenant }),
  idempotency: (order) => ['charge', order.id],
  unique: {
    key: (order) => ['tenant', order.tenant],
    scope: 'active',
    behavior: 'reject',
  },
})

const ChargeImplementation = Charge.implement((order, attempt) =>
  Effect.gen(function* () {
    const gateway = yield* Gateway
    // The same key for every attempt of this work, so the gateway charges
    // once however often the handler runs.
    const reference = yield* gateway.charge(attempt.idempotencyKey, order.cents)
    return { id: order.id, reference }
  }),
)
```

| Option                 | Means                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| `pool`                 | the execution pool whose workers run the handler; required, there is no default             |
| `input`, `output`      | `effect/Schema` schemas; they alone decide the handler's types                              |
| `retry`                | `{ attempts, backoff?, delay? }`, see [Policies](#policies); one attempt when omitted       |
| `error`                | an `effect/Schema` of the failures it declares, see [Declared failures](#declared-failures) |
| `timeout`              | limits one attempt, as `'30s'`, `'5m'` (units `ms`, `s`, `m`, `h`, `d`)                     |
| `revision`             | pins runs to this exact code, see [Revisions](#revisions)                                   |
| `tags`                 | `(input) => Record<string, string>`: tags of every run of the contract, a child run's too   |
| `idempotency`          | `(input) => unknown[]`: the idempotency key of every such run                               |
| `unique`               | `(input) => unknown[]`, or `{ key, scope?, behavior? }`: its unique key                     |
| `title`, `description` | labels, saved with each run for display                                                     |

A task's name is its route and may not contain `#`, which names the tasks
of a dynamic workflow's activities. Workflows take the same options but
`retry`; a workflow's `timeout` limits the whole run, not an attempt.
`idempotency` applies when a run is started by a client, `unique` when it is
started by a client or a schedule; see [Starting a run](#starting-a-run) and
[Schedules](#schedules). `tags` apply to every run: one a step or an
operation starts is tagged by its target's contract.

### Activities

`Activity.make({ input, output, error?, retry?, timeout?, tags?, title?,
description? })` declares a step private to one workflow. It is listed in the workflow's
contract under a key, `activities: { measure: Activity.make(...) }`, and its
handler is the workflow's implementation's, under the same key. It runs on
the workflow's pool. A step that is shared between workflows, or that needs
a pool of its own, is a task.

In a static workflow an activity runs as an attempt of the workflow's run;
in a dynamic one, as a run of a task of its own, named
`<workflow>#<key>` and pinned to the workflow's revision, which its `tags`
tag.

### Static workflows

`StaticWorkflow.make(name, options, body)` declares a workflow whose graph is
known before any run. Its options add `uses`, the tasks and workflows its
steps start, and `activities`, both by key. The body is a generator: `w`
has a handle per key, and calling one describes a step named after the key;
`yield*` places it as the next step and returns a reference to its output.
The body returns the workflow's result.

```ts
import { StaticWorkflow, Task } from '@nmtjs/workflows'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

/** The payment provider; the worker supplies it. */
export class Payments extends Context.Service<
  Payments,
  {
    readonly charge: (invoice: string, cents: number) => Effect.Effect<string>
  }
>()('billing/Payments') {}

const Order = Schema.Struct({
  id: Schema.String,
  mode: Schema.Literals(['manual', 'automatic']),
  cents: Schema.NumberFromString,
})
const Invoice = Schema.Struct({ id: Schema.String, cents: Schema.Number })
const Approval = Schema.Struct({ id: Schema.String, approver: Schema.String })
const Receipt = Schema.Struct({ id: Schema.String, paidBy: Schema.String })
const Summary = Schema.Struct({
  order: Schema.String,
  invoice: Schema.String,
  paidBy: Schema.String,
})

export const CreateInvoice = Task.make('billing.invoice', {
  pool: 'billing',
  input: Order,
  output: Invoice,
})

export const ChargeCard = Task.make('billing.charge', {
  pool: 'payments',
  input: Invoice,
  output: Receipt,
  retry: { attempts: 3 },
  timeout: '30s',
})

export const RequestApproval = Task.make('billing.approval', {
  pool: 'billing',
  input: Invoice,
  output: Approval,
})

export const RecordPayment = Task.make('billing.record', {
  pool: 'billing',
  input: Approval,
  output: Receipt,
})

/** The manual case takes two steps, so it is a workflow of its own. */
export const ManualBilling = StaticWorkflow.make(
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

export const Billing = StaticWorkflow.make(
  'billing',
  {
    pool: 'billing',
    input: Order,
    output: Summary,
    timeout: '1h',
    uses: { invoice: CreateInvoice, manual: ManualBilling, charge: ChargeCard },
  },
  function* (w) {
    const invoice = yield* w.invoice({ input: w.input })

    const receipt = yield* w.branch('payment', {
      select: Effect.map(w.input, (order) => order.mode),
      cases: (p) => ({
        manual: p.manual({ input: invoice }),
        automatic: p.charge({ input: invoice, retry: { attempts: 5 } }),
      }),
    })

    return Effect.gen(function* () {
      const order = yield* w.input
      return {
        order: order.id,
        invoice: (yield* invoice).id,
        paidBy: (yield* receipt).paidBy,
      }
    })
  },
)

// Billing has no activities: its tasks are what has handlers.
export const ChargeCardImplementation = ChargeCard.implement((invoice) =>
  Effect.gen(function* () {
    const payments = yield* Payments
    const paidBy = yield* payments.charge(invoice.id, invoice.cents)
    return { id: invoice.id, paidBy }
  }),
)
// ...CreateInvoiceImplementation, RequestApprovalImplementation and RecordPaymentImplementation alike.
```

This is [`tests/fixtures/billing.ts`](./tests/fixtures/billing.ts);
[`tests/fixtures/fulfillment.ts`](./tests/fixtures/fulfillment.ts) does the
same for activities, parallels and maps; its `Fulfillment` workflow is shown
under [Steps](#steps).

#### Steps

`w` is the builder the body receives; `p` is the one passed to `cases` and
`members`. `key` stands for a key of `activities` or `uses`.

| Call                        | Options                                                                                                          | Its reference holds                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `w.key(options)`            | `input`; `name?`; `retry?`, `timeout?` for an activity or task; `cancellation?` for a workflow                   | the activity's, task's or child workflow's output |
| `w.key.map(options)`        | `item` (schema), `items`, `input: (item, index) => targetInput`, `concurrency?`, `name?`, and the policies above | `{ items: { item, index, runId, output }[] }`     |
| `w.branch(name, options)`   | `select`, `cases: (p) => ({ case: p.key(...) })`                                                                 | the union of the cases' outputs                   |
| `w.parallel(name, options)` | `members: (p) => ({ member: p.key(...) })`                                                                       | `{ [member]: that member's output }`              |
| `p.key(options)`            | as `w.key`, without `name`                                                                                       |                                                   |

Every step and case also takes `title` and `description`; an activity's
own labels are its steps' unless the step gives others. `w.input` is the
reference to the workflow's input. A step is named after its key; a key
placed more than once takes `name` for its other steps. `input`, `branch`
and `parallel` are not keys a contract may use, and a key that no step
places is refused: it would be served and pinned for nothing.

- **Activity.** Runs on the execution workers of its workflow's `pool`.
  `retry` and `timeout` on the step replace the activity's own.
- **Task and workflow steps** start a run of the target and take its output.
  `retry` and `timeout` on a task step replace the task's own for that step.
- **Branch.** Every case is declared; `select` picks the one that runs, once
  per run, and the choice is stored. A case is one activity, task or child
  workflow.
- **Parallel.** Every member is started when the run reaches the step. The
  step completes when all have. A member that fails does not stop the others:
  the step fails once every member has settled. Members cannot read one
  another.
- **Maps** are of tasks and workflows. `items` is computed once, when the run
  reaches the step, and stored through the `item` schema. `input` is called
  once per item, when the engine starts it. `concurrency` bounds how many
  items run at once; all of them without it. The output lists the items in
  their order, whatever order they finished in. An empty list completes the
  step with `{ items: [] }`. A failed item does not stop the others: the step
  fails once every item has settled. `retry` and `timeout` on a map of a task
  apply to every item on its own.

```ts
export const Fulfillment = StaticWorkflow.make(
  'fulfillment',
  {
    pool: 'fulfillment',
    input: Order,
    output: Summary,
    activities: {
      units: Activity.make({ input: Lines, output: Schema.Number }),
      gift: Activity.make({ input: Schema.String, output: Schema.String }),
      plain: Activity.make({ input: Schema.Number, output: Schema.String }),
    },
    uses: { screen: Screen, reserve: Reserve, ship: Ship },
  },
  function* (w) {
    // Both members run; neither can read the other.
    const checks = yield* w.parallel('checks', {
      members: (p) => ({
        units: p.units({ input: Effect.map(w.input, (order) => order.lines) }),
        risk: p.screen({ input: Effect.map(w.input, (order) => order.id) }),
      }),
    })

    // One Reserve run per line, two at a time.
    const reserved = yield* w.reserve.map({
      item: Line,
      items: Effect.map(w.input, (order) => order.lines),
      input: (line) => Effect.succeed(line),
      concurrency: 2,
    })

    // One Ship child workflow per reserved line.
    const shipped = yield* w.ship.map({
      item: Reserved,
      items: Effect.map(reserved, ({ items }) =>
        items.map(({ output }) => output),
      ),
      input: ({ sku, bin }) =>
        Effect.map(w.input, (order) => ({ order: order.id, sku, bin })),
    })

    const note = yield* w.branch('wrap', {
      select: Effect.map(w.input, (order) => (order.gift ? 'gift' : 'plain')),
      cases: (p) => ({
        gift: p.gift({ input: Effect.map(w.input, (order) => order.id) }),
        plain: p.plain({ input: Effect.map(checks, ({ units }) => units) }),
      }),
    })

    return Effect.gen(function* () {
      const order = yield* w.input
      const { units, risk } = yield* checks
      const { items } = yield* shipped
      return {
        order: order.id,
        units,
        risk,
        tracking: items.map(({ output }) => output.tracking),
        note: yield* note,
      }
    })
  },
)

export const FulfillmentImplementation = Fulfillment.implement({
  units: (lines) =>
    Effect.succeed(lines.reduce((sum, line) => sum + line.quantity, 0)),
  gift: (order) => Effect.succeed(`gift receipt for ${order}`),
  plain: (units) => Effect.succeed(`${units} units`),
})
```

A case or member with several steps is a workflow: declare it with
`StaticWorkflow.make` and place it by key. It runs as a child run with its
own input and its own references, so pass what it needs through `input`.
Branches, parallels and maps do not nest in one another for the same reason.

A failed step fails the run. The steps after it do not run.

#### Build time and run time

| When                                 | What runs                                                                   |
| ------------------------------------ | --------------------------------------------------------------------------- |
| `StaticWorkflow.make(...)` is called | the generator body, once, start to end; the `cases` and `members` callbacks |
| a coordinator advances a run         | `select`, step inputs, `items`, and the result, when reached                |
| an execution worker runs             | task and activity handlers, with the worker's services                      |

The graph is therefore known before anything runs: both cases of a branch,
every member of a parallel and the one template of a map exist when
`StaticWorkflow.make` returns, whatever a run later selects. It is part of
the contract, so a client that starts a run saves the graph the run is
pinned to (see [Revisions](#revisions)).

The body is ordinary JavaScript and runs at module load. Nothing sandboxes
it: a statement that performs I/O performs it during the build. Keep the body
to step declarations.

#### References are Effects

`yield*` returns a `Ref<Output>`, and `w.input` is a `Ref<Input>`:

```ts
type Ref<A> = Effect.Effect<A, never, Run>
```

A reference is an Effect that needs a **run** to have a value. Building one
runs nothing, and there is nothing to read from it while the workflow is
built, because no run exists yet. `Run` is a service the engine provides when
it computes a value for a run, with the outputs that run has produced.

A value computed from references is ordinary Effect code:

```ts
Effect.map(w.input, (order) => order.mode)

Effect.all({ order: w.input, invoice })

Effect.gen(function* () {
  const order = yield* w.input
  return { order: order.id, invoice: (yield* invoice).id }
})

Effect.succeed('constant')
```

A step's `input`, a map's `items`, a branch's `select` and the workflow's
result each take such an Effect. A map's `input` is a function of the item
and its index that returns one.

These Effects run **in the coordinator**, between two steps of a run, and
must be pure and synchronous. The types hold part of that rule:

- The only requirement allowed is `Run`. A handler's services exist on
  execution workers, so `yield* Payments` in a selector is a type error.
- The failure type is `never`. A value that can fail must handle it, or the
  failure is a defect.
- They are run synchronously. One that waits (`Effect.sleep`,
  `Effect.promise`) passes the types and fails with
  `[...] is computed in the coordinator and cannot wait: asynchronous work belongs in a task or an activity`.
- They may run more than once for one step, so they must have no effect of
  their own.

A value that throws fails the step it was computed for, or the run when it is
the result. In a parallel or a map only that member or item fails.

A value reads only what exists when its step starts: the workflow input and
the outputs of earlier steps.

Do not branch on a reference in the body:

```ts
const invoice = yield* w.invoice({ input: w.input })
if (invoice) { ... } // always true: a Ref is an object
```

TypeScript cannot reject this, and it would describe a different graph per
build, not a decision per run. A decision that depends on a run's values is a
`w.branch`, or a [dynamic workflow](#dynamic-workflows).

### Dynamic workflows

`DynamicWorkflow.make(name, options)` declares a workflow whose steps are
decided as a run goes: its body is ordinary Effect code, with loops and `if`
on real values, that the coordinator **replays** from the start in every
pass, against what the run has stored. What persists is its **operations**,
each under a name: a replay that comes to one done gets its output at once,
and one that comes to one not done waits there, the run waiting without a
worker held.

The contract lists what the body may start, `uses`, and its `activities`,
both by key, and its `inputs`; `.implement(handlers, body)` gives the
activities' handlers and the body, or `.implement(body)` when it has no
activities. `.body(function* (input, d) { ... })` types a body from the
contract, so it needs no annotations.

```ts
const Section = Schema.Struct({ id: Schema.String, hard: Schema.Boolean })

const DraftSection = Task.make('docs.draft', {
  revision: 'v1',
  pool: 'docs',
  input: Section,
  output: Schema.Struct({ text: Schema.String, ok: Schema.Boolean }),
})

const Document = DynamicWorkflow.make('docs.document', {
  revision: 'v1',
  pool: 'docs',
  input: Schema.Struct({ sections: Schema.Array(Section) }),
  output: Schema.String,
  // Everything the body may start, by key, each with a revision of its own.
  uses: { draft: DraftSection },
  // Steps of its own, run as tasks pinned with it.
  activities: {
    assemble: Activity.make({
      input: Schema.Array(Schema.String),
      output: Schema.String,
    }),
  },
})

const DocumentImplementation = Document.implement(
  { assemble: (drafts) => Effect.succeed(drafts.join('\n')) },
  Document.body(function* ({ sections }, d) {
    const drafts: string[] = []
    // Steps from the run's input, one operation name per occurrence.
    for (const section of sections) {
      const draft = yield* d.draft(section, { name: `draft:${section.id}` })
      drafts.push(draft.text)
      // A decision on a real value: nothing like it is declared beforehand.
      if (!draft.ok) yield* Durable.sleep(`cool-off:${section.id}`, '1h')
    }
    // Called once, so named after its key: `assemble`.
    return yield* d.assemble(drafts)
  }),
)

const DraftSectionImplementation = DraftSection.implement(({ id, hard }) =>
  Effect.succeed({ text: `draft ${id}`, ok: !hard }),
)
```

`d` has a handle per key; each call is an operation:

| Operation                                  | What the run keeps under the name                                                               |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `d.key(input, opts?)` for an activity      | a run of the activity's task; its output, or it blocks or fails                                 |
| `d.key(input, opts?)` for a task of `uses` | a run of the task, as a step's                                                                  |
| `d.key(input, opts?)` for a workflow       | a child run of the workflow, static or dynamic                                                  |
| `d.input(family, key, opts?)`              | a value sent with `send`, see [Inputs](#inputs)                                                 |
| `Durable.sleep(name, duration)`            | a wait that ends `duration` after the run first came to it                                      |
| `Durable.sleepUntil(name, at)`             | a wait that ends at the `at` (a `Date` or Unix ms) the run first came to it with; past, at once |
| `Durable.now(name)`                        | the time the run first came to it, the same in every replay after it                            |

A call takes `name`, the operation's name, which is its key when omitted;
`onFailure` (see [Blocking and resuming](#blocking-and-resuming)); `retry`
and `timeout` for an activity or task, replacing its own; `cancellation` for
a workflow. `Durable.sleep` and `Durable.now` need nothing of a contract, so
a helper may call them without `d`. `input` is not a key a contract may use.

Concurrent branches are Effect's: `Effect.all` and `Effect.forEach` with a
`concurrency` open every operation they come to in one pass, and a bounded
`concurrency` bounds how many are open at once. An operation whose work
failed, its retries spent, **blocks** the run by default (see
[Blocking and resuming](#blocking-and-resuming)); with `onFailure: 'fail'` it
fails with `OperationFailed`, which the body may catch and go on from. A body
that ends while operations it let go of are still open, a
branch `Effect.all` abandoned when another failed, ends the run once they have
been stopped: until then the run keeps its unique key, as a cancelled one
does.

What a replay requires:

- **One name, one operation.** A name stands for one operation for the whole
  run: in a loop it takes the loop's position in it, as `draft:${section.id}`
  does. A key called twice without a name of its own asks for one name twice,
  which blocks the run with `ReplayMismatch`. The application chooses names,
  and they must stay the same for as long as runs of the revision are in
  flight: build them from ids the run holds, never from a timestamp, a random
  value or a list position that may move.
- **The same operation every time.** Each node keeps what it was opened with,
  its kind, target and input, and a replay that asks for something else
  under its name blocks the run with `ReplayMismatch`: what a node holds is
  never changed to fit other code. Only what a replay reaches is compared:
  a call the code no longer makes leaves its node unused, unnoticed.
- **A pure, synchronous body.** It may require nothing but `Durable`, so a
  handler's service is a type error. It must not read the clock or draw
  random numbers, which types cannot refuse: use `Durable.now`, and an
  activity for anything with effects. A body that waits on anything but its
  operations, a promise or `Effect.sleep`, fails the run.
- **A revision.** A run replays its body for as long as it lives, pinned to
  the code it started with, and everything it starts is pinned with it. The
  tasks its activities run as are part of its definition, so renaming or
  adding one is a new revision. A fix that keeps what runs in flight have
  stored ships under the same revision; anything else is a new one, served
  beside the old until its runs have ended.

The order of `uses` is the order of the saved definition: keep it as it is
for a revision with runs in flight.

#### Inputs

A dynamic workflow may wait for values sent from outside its run: an answer,
a decision, an event. It declares its input families with their schemas, and
`d.input(family, key)` waits for one input under the name `family:key`. The
sender calls the contract's `send`, by run id or by the unique key the run
holds, in its own transaction when it is in one.

```ts
const Publish = Task.make('docs.publish', {
  revision: 'v1',
  pool: 'docs',
  input: Schema.String,
  output: Schema.Void,
})

const Review = DynamicWorkflow.make('docs.review', {
  revision: 'v1',
  pool: 'docs',
  input: Schema.Struct({
    id: Schema.String,
    sections: Schema.Array(Schema.String),
  }),
  output: Schema.Array(Schema.String),
  uses: { publish: Publish },
  inputs: { verdict: Schema.Struct({ approved: Schema.Boolean }) },
  unique: { key: ({ id }) => ['review', id], behavior: 'join' },
})

const ReviewImplementation = Review.implement(({ sections }, d) =>
  Effect.forEach(sections, (section) =>
    Effect.gen(function* () {
      // Opened together: a verdict sent as soon as the section is out
      // finds the wait there, and one sent earlier is kept for it.
      const [, verdict] = yield* Effect.all(
        [
          d.publish(section, { name: `publish:${section}` }),
          d.input('verdict', section, { timeout: '7d' }),
        ],
        { concurrency: 'unbounded' },
      )
      if (verdict._tag === 'TimedOut') return `${section}: expired`
      return `${section}: ${verdict.value.approved ? 'approved' : 'rejected'}`
    }),
  ),
)

/** Sent with the reviewer's own writes, or not at all. */
const decide = (id: string, section: string, approved: boolean) =>
  Review.send({ unique: ['review', id] }, 'verdict', section, { approved })
```

- **Kept until read.** A value sent before the run comes to its input is
  stored for it; the run reads it when it gets there.
- **The first value is the input's.** The same value sent again is answered
  with its receipt, `duplicate` set; another is refused with `InputRefused`
  (`received`).
- **A receipt is storage, not reading.** It says the input is stored for the
  run, when, and whether this send repeated it; the run reads it when its
  body comes to it, if it does.
- **A timeout is a deadline.** With `timeout`, the wait ends that long after
  the run first comes to it, with `TimedOut`; a value sent after it is
  refused (`closed`), whether or not a pass has seen the time pass.
- **Refused otherwise:** `missing` when no run has the id or the key,
  `other` for a run of another workflow or revision (`found` says which),
  `ended` for one that has ended or is being cancelled.

**Sending across revisions.** A run is pinned to its revision, and only that
revision's schema may encode a value for it. A sender that may reach runs
started before a deploy gives every revision it holds, of one workflow:
`Client.send([ReviewV1, ReviewV2], to, 'verdict', section, value)`. The
value's type is one every revision given takes, and it is encoded in the
send's commit by the schema of the run's own revision. A run of a revision
not given is refused as `other`, with `found` naming it. A schema encodes in
that commit, which may be planned more than once, so it must be pure:
deterministic, and leaving the value as it found it.

An input is stored under `@family:key`, a name no operation of the body can
have: names starting with `@` are the engine's, so whatever key a sender
picks, it never lands on an operation. Authorizing a sender and validating
more than the schema does are the application's, before it sends.

#### Blocking and resuming

A run that waits days for people should not end because one call to a
provider failed. An operation whose work failed, its retries spent, blocks
the run instead: the body is never shown the failure, the run's status is
`blocked`, and its other branches go on. An operator, or the application on
someone's behalf, resumes it once the cause is fixed:

```ts
// The run as the operator saw it: a resume decided on an older view is refused.
const unblock = (runId: string, version: number) =>
  Client.resume(runId, { expectedVersion: version })
```

| `onFailure` | When the work fails, its retries spent                               |
| ----------- | -------------------------------------------------------------------- |
| `block`     | the run blocks; `Client.resume` runs the same work again             |
| `fail`      | the operation fails with `OperationFailed`, which the body may catch |

`onFailure` is the contract's, `block` when omitted, and a call's own option
overrides it. Set `fail` wherever the body handles a failure itself, a
fallback to another provider say: a blocking operation never reaches the
body's `catch`. A dynamic child's failure is one its body decided on, so a
call of a dynamic child always fails and may not block.

- **Resuming** runs the failed work again as the same run: its completed
  work kept, a fresh retry budget, the limits the operation gave it, and the
  same `attempt.idempotencyKey` for its handlers. `blockers` names the
  operations to resume, all of them when omitted.
- **A replay mismatch blocks too**, with `ReplayMismatch` as the run's
  error: nothing is opened until a resume replays it with the code deployed
  then, and it blocks again if that still does not match. Deploy code that
  replays the run as it was, under the same revision, then resume.
- **While blocked** the run keeps its unique key, takes inputs, and can be
  cancelled; a run timeout goes on counting, and `resume` resets none of it.
  `expectedVersion` covers what blocks the run, as every change to it writes
  the run; it does not cover every change in the runs under it.
- **Refused:** `RunNotBlocked`, `StaleRunVersion`, `BlockerNotResumable`
  for an operation that does not block the run, and `RunBusy` while anything
  under the work to reopen is still ending: a run failed by its timeout ends
  before its handlers have, and the work must not run twice.
- **What blocks is what the body waits on.** An operation it let go of, the
  loser of a race say, no longer blocks the run.
- **A declared failure never blocks.** It is the work's outcome, not a fault
  to fix: the body gets it typed, whatever `onFailure` says.

A blocked run is not failed, so `Client.retry` has nothing to do with it; a
durable run that did fail is not retried in place either, as its body may
have decided from what failed: `Client.retry` refuses it with
`RunNotRetryable`, and `Client.restart` starts it again.

Each pass replays every operation the run has done, so a run is meant for
tens or hundreds of them; a list of thousands is a map in a static workflow,
or a child workflow per item.

### Declared failures

A task or an activity may declare the failures that are outcomes of its
work, not faults: a card declined, an answer rejected. `error` takes an
`effect/Schema`, a union of tagged errors for several.

```ts
class CardDeclined extends Schema.TaggedError<CardDeclined>()('CardDeclined', {
  reason: Schema.String,
}) {}
class CardExpired extends Schema.TaggedError<CardExpired>()('CardExpired', {
  month: Schema.Number,
}) {}

const Pay = Task.make('pay', {
  revision: 'v1',
  pool: 'payments',
  input: Schema.String,
  output: Schema.String,
  retry: { attempts: 3, delay: '1s' },
  error: Schema.Union([CardDeclined, CardExpired]),
})

const Checkout = DynamicWorkflow.make('checkout', {
  revision: 'v1',
  pool: 'payments',
  input: Schema.String,
  output: Schema.String,
  uses: { pay: Pay },
})

const CheckoutImplementation = Checkout.implement((card, d) =>
  d.pay(card).pipe(
    // Typed: a failure Pay does not declare is not one of these.
    Effect.catchTags({
      CardDeclined: ({ reason }) => Effect.succeed(`declined: ${reason}`),
      CardExpired: ({ month }) => Effect.succeed(`expired in ${month}`),
    }),
  ),
)
```

A handler that fails with a value its `error` schema takes:

- **is not tried again**: another attempt would come to the same outcome.
  Any other failure goes on under the retry policy, and then fails or
  blocks as before.
- **is stored encoded**, as the attempt's and the run's error, under
  `declared`, beside its message.
- **reaches its caller typed**: a dynamic body's call fails with it, even
  under `onFailure: 'block'`, and `Pay.wait` and `Pay.run` fail with it.
  A static workflow's step that fails with one fails the run, as any
  failed step does, with the error stored.

A failure the schema cannot encode is stored as any other failure is.

### Handlers

A task or activity handler is `(input, attempt) => Effect<Output, unknown, R>`.
It receives the decoded input and returns the decoded output. It is given
to the contract's `.implement`, and `Effect.fn` works for it as it stands.

- **Services.** `R` is whatever the handler yields. The implementation
  carries it in its type, and a worker that runs the handler must provide
  it: the types of `Worker.execution` require it on the contract's pool. Each
  handler is also given a `Scope` that lasts for its attempt, so
  `Effect.acquireRelease` works as it stands. One implementation can be
  given services of its own: see
  [Services of a handler's own](#services-of-a-handlers-own).
- **Failure.** A failure and a defect both fail the attempt, which is then
  retried under its policy. The error is stored on the attempt, and on the
  run when it was the last.
- **Stopping.** Interruption is how a handler is told to stop: its run was
  cancelled, its attempt timed out, its worker is shutting down, or its claim
  was lost. There is no signal argument; use Effect's interruption, and
  `Effect.tryPromise` with its `AbortSignal` for Promise APIs.
  `attempt.stopReason` says which, from before the handler is interrupted:
  see [Why a handler was stopped](#why-a-handler-was-stopped).

`attempt` says which work the handler runs:

| Field            | Holds                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `kind`, `name`   | `task` and the task's name, or `activity` and its workflow's; a dynamic workflow's activity is the task `<workflow>#<key>` |
| `revision`       | the revision the run is pinned to, if any                                                                                  |
| `runId`          | the run the attempt belongs to; for a task, the task's own run                                                             |
| `nodeName`       | the step                                                                                                                   |
| `childKey`       | which child of the step: its only one, a branch's case, a parallel's member                                                |
| `attemptId`      | this attempt                                                                                                               |
| `attemptNumber`  | counts every attempt of the work, from 1                                                                                   |
| `deliveries`     | deliveries of this attempt, this one included: more after a worker crashed                                                 |
| `headers`        | what the run was started with (see [Instrumentation](#instrumentation)), `{}`                                              |
| `createdAt`      | when the attempt was queued, by the store's clock                                                                          |
| `availableAt`    | when it became due: later for a delayed retry or start                                                                     |
| `claimedAt`      | when this delivery claimed it; less `availableAt`, the wait for a worker                                                   |
| `idempotencyKey` | one opaque string for every attempt of this work, a manual retry's included                                                |
| `stopReason`     | an `Effect` of why the worker is stopping the handler; `undefined` until it is                                             |

Pass `idempotencyKey` to whatever must not happen twice. A handler can run
again after it succeeded, when its outcome could not be recorded, so this key
is what keeps a side effect from repeating.

#### Why a handler was stopped

`attempt.stopReason` is set before the worker interrupts the handler, so its
finalizers can read it:

| Reason      | The worker stopped it because                                     | The work                           |
| ----------- | ----------------------------------------------------------------- | ---------------------------------- |
| `cancelled` | the run is being cancelled, or ended without it (its own timeout) | ends; the attempt is `cancelled`   |
| `timedOut`  | the attempt ran past its `timeout`, a step's override included    | ends `timedOut`; retried by policy |
| `shutdown`  | the worker is stopping                                            | is delivered to another worker     |
| `claimLost` | its claim ended before it was renewed                             | may already be another delivery's  |

It is `undefined` while the handler runs, and when something other than its
worker interrupts it. It says why the worker stopped the handler, not who
runs the work next: on `cancelled` and `timedOut` the worker ends the attempt
once the handler has ended, on `shutdown` and `claimLost` it leaves the
attempt to another delivery. A handler that overruns `cleanupTimeoutMs` ends
nothing, and its attempt is delivered again whatever the reason, so a write
that must happen once still goes by `idempotencyKey`. Here a reply is shown
as ended only when the worker means to end its attempt:

```ts
/** Where readers watch a reply as it is written; the worker supplies it. */
class Replies extends Context.Service<
  Replies,
  {
    readonly write: (key: string, prompt: string) => Effect.Effect<string>
    readonly end: (
      key: string,
      reason: 'cancelled' | 'timedOut',
    ) => Effect.Effect<void>
  }
>()('readme/Replies') {}

const Reply = Task.make('reply', {
  pool: 'chat',
  input: Schema.String,
  output: Schema.String,
  timeout: '2m',
})

const ReplyImplementation = Reply.implement((prompt, attempt) =>
  Effect.flatMap(Replies, (replies) =>
    replies.write(attempt.idempotencyKey, prompt).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          const reason = yield* attempt.stopReason
          // Otherwise left open for the delivery that takes the work over.
          if (reason === 'cancelled' || reason === 'timedOut') {
            yield* replies.end(attempt.idempotencyKey, reason)
          }
        }),
      ),
    ),
  ),
)
```

#### Services of a handler's own

A handler uses the services its worker is given, as every handler of that
worker does. `Implementation.provide(layer)` gives the handlers of one
implementation services of their own:

```ts
class Db extends Context.Service<Db, { readonly host: string }>()('app/Db') {}

const tallied = {
  pool: 'default',
  input: Schema.String,
  output: Schema.String,
} as const
const Bill = Task.make('bill', tallied)
const Summarize = Task.make('summarize', tallied)
const on = (order: string) => Effect.map(Db, (db) => `${order} on ${db.host}`)

// Its handler uses the worker's Db, as every handler does.
const BillImplementation = Bill.implement(on)
// This one's is given a Db of its own, which it sees before the worker's.
const SummarizeImplementation = Summarize.implement(on).pipe(
  Implementation.provide(Layer.succeed(Db, { host: 'replica' })),
)

const tallying = Worker.serve({
  tasks: [Bill, Summarize],
  implementations: [BillImplementation, SummarizeImplementation],
}).pipe(Effect.provideService(Db, { host: 'primary' }))
```

It reads as `Effect.provide(layer)` around the handler would, but for when
the layer is built:

- **Once per worker, as it starts.** Each execution worker that runs the
  handler builds the layer once, shares it between the handler's attempts,
  and releases it when it has stopped, after its handlers. A layer that
  cannot be built fails that worker with the layer's error.
- **Only where the handler runs.** A coordinator runs no handler and builds
  none. An execution worker given `pool` builds those of the handlers of
  that pool. For a workflow, the layer is its activities': nothing is built
  for one without any.
- **The handler's own first.** A service the layer provides is the one the
  handler sees, though the worker has another. Whatever else the handler
  requires, and whatever the layer requires, is still the worker's to
  provide, and the worker's type says so. Two things stay the attempt's
  whatever the layer has: the `Scope` of the attempt, which closes before
  it is settled, and the span [instrumentation](#instrumentation) opened
  around the handler.
- **Shared as Effect shares layers.** One layer value given to several
  implementations is built once by a worker, and is the same instance as
  that layer given around the worker. A layer made twice by calling a
  function twice is two, and one Effect does not memoize (`Layer.fresh`,
  `Layer.fromBuild`) is built wherever it is given. Sharing goes by the
  layer and not by what it is fed: a `Db` layer given to two implementations
  with a configuration layer each is one `Db`, built from the first
  configuration. Give each a `Db` layer of its own, `Layer.fresh(Db)` say,
  when they are to differ. A handler that provides the layer again inside
  itself builds another, as it would of any layer its worker does not run
  in.
- **Given again**, the layer given first is the nearer one: its services
  come first, and what it requires may come from the next.

The result is another implementation, so the one without the layer stays
usable: export both when tests are to give the handler something else.

### Schemas and codecs

Schemas are `effect/Schema`. They must decode synchronously and require no
services.

Handlers, clients and computed values see a schema's `Type`; the store holds
its encoded form, which must be JSON. `Schema.NumberFromString` above is a
number in code and text in the store. The engine checks that what is encoded
is JSON and fails the attempt, or refuses the start, when it is not.

A stored value is decoded by the schema of the contract that wrote it: a
contract's `start`, `get`, `list` and `wait` answer with decoded values, and
`decodeRun(contract, run)` decodes a stored run for the contract it was
started from, and throws `WrongRun` for any other. `contract.input` and
`contract.output` hold `{ schema, encode, decode }` when you need a value on
the other side. `InputOf<C>` and `OutputOf<C>` give a contract's types.

### Policies

| Policy         | Where                                                     | Means                                                                                                                 |
| -------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `retry`        | task, activity, a step or call of either, a map of a task | `attempts` in total, the first included; `delay` between them; `backoff: 'exponential'` doubles it after each failure |
| `timeout`      | task, activity, a step or call of either, a map of a task | limits one attempt; a timed-out attempt is retried like a failed one                                                  |
| `timeout`      | workflow                                                  | limits the whole run; a run past it fails with `RunTimeout` and what it had in flight is cancelled                    |
| `cancellation` | a step or call of a workflow, a map of one                | `'propagate'` (default) cancels the child with its parent; `'detach'` lets it go on                                   |
| `concurrency`  | a map                                                     | at most this many items in flight; a positive integer                                                                 |

Without `retry` the work runs once. Without `delay` the next attempt is due
at once. A `retry` on a step or call replaces the task's or activity's
policy whole.

A workflow's `timeout` counts from when the run was created, or from its last
manual retry. Coordinators enforce it in a sweep (every 60 seconds by
default), so a run ends up to one sweep late. A run `cancelling` is not timed
out (see [Cancelling](#cancelling)).

### What is rejected, and when

While a contract is made, or `.implement` is called, as a thrown `Error`:

| Mistake                                                       | Error                                                                               |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| a `revision` that is not a non-empty string                   | `Invalid task revision [...]: expected a non-empty string`                          |
| a task name with `#`                                          | `Invalid task name [...]: [#] is reserved for activities`                           |
| a missing schema                                              | `Missing schema for ...`                                                            |
| an activity or `uses` key that is no identifier, or reserved  | `Workflow [...] has an invalid key [...]`, `... cannot use the key [...]`           |
| one key in `activities` and in `uses`                         | `Workflow [...] uses the key [...] for an activity and for a target`                |
| a key no step of a static workflow places                     | `Workflow [...] uses [...], which no step places`                                   |
| a step name that is no identifier                             | `Invalid workflow node name: ...`                                                   |
| a step named `input`, `__proto__`, `constructor`, `prototype` | `Workflow node name cannot be "..."`                                                |
| a step name used twice                                        | `Duplicate workflow node name: ...`                                                 |
| a case or member key `__proto__`, `constructor`, `prototype`  | `Workflow branch case key cannot be "..."`                                          |
| a plan created and never yielded (a missing `yield*`)         | `Workflow [...] never yielded its plans: ...`                                       |
| `yield plan` without `*`                                      | `Plan [...] must be yielded with yield*`                                            |
| a plan yielded twice                                          | `Plan [...] was already yielded`                                                    |
| anything else yielded, such as a reference                    | `Workflow [...] can only yield plans created by its builder`                        |
| another workflow's plan yielded                               | `Plan [...] belongs to another workflow ...`                                        |
| another workflow's reference handed to a step or returned     | `Reference [...] belongs to another workflow ...`                                   |
| a step plan used as a case or member                          | `Branch case [...] must be built with the cases builder`                            |
| a missing `input`, `items`, `select` or result                | `[...] needs a reference or an Effect computed from references`                     |
| `.implement` without a handler for an activity                | `Missing activity handler [...]`                                                    |
| `.implement` with a handler for no activity                   | `Workflow [...] has a handler for [...], which is no activity of it`                |
| a dynamic workflow without a revision                         | `Dynamic workflow [...] needs a revision`                                           |
| a map without its per-item `input` function                   | `[...] needs an input callback for its items`                                       |
| a map `concurrency` that is not a positive integer            | `Map node concurrency must be a positive integer`                                   |
| a versioned workflow using an unversioned task or workflow    | `... every task and child workflow of a versioned workflow must declare a revision` |

A reference handed to a step as it is, is checked during the build. An
Effect computed from references is not run during the build, so what it reads
is checked when it runs: reading a reference of another workflow, or of a
later step, throws there and fails the step.

At run time, as a failed step or run: a computed value that throws or waits,
a `select` that names no case (`Unknown branch case [...]`), and a value its
schema does not fit (`Invalid task input [...]`, `Invalid node output [...]`
and the like, with the schema's issues as the cause).

## Client

A contract carries the calls on its own runs, typed by it; `Client.*` holds
the calls by run id alone, as an operator makes them, and the generic forms
of the contract's own. All are Effects that require `Store`, so each takes
part in whatever transaction the store is in. None of them retries: a
storage failure is the caller's to see, so every operation below may also
fail with `StorageError`.

| On the contract                               | Does                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------ |
| `C.start(input, options?)`                    | starts a run, or answers with the run its keys name; as `Client.start(C, ...)` |
| `C.wait(runId, options?)`                     | waits for a run of `C` to end and has its output                               |
| `C.run(input, options?)`                      | `start`, then `wait`                                                           |
| `C.get(runId)`                                | the run, decoded; `undefined` when it does not exist                           |
| `C.list(filter?)`, `C.listSummaries(filter?)` | runs of `C`'s revision, as `Client.list` filters them                          |
| `C.restart(runId, options?)`                  | a new run with an ended run's input, tags and unique key; as `Client.restart`  |
| `C.send(to, family, key, value)`              | an input for a run of a dynamic workflow, see [Inputs](#inputs)                |
| `C.idempotencyKey(input)`                     | the key `C`'s `idempotency` builds, for a caller that derives its own from it  |

`get`, `wait` and `restart` fail with `WrongRun` for a run of another task,
workflow or revision: its values were written by other schemas. A caller
generic over contracts uses `Client.start(contract, input)`, whose type
follows the contract it is given.

### Starting a run

```ts
// An Effect that requires Store and answers with the run, decoded.
const started = Charge.start({ id: 'o-1', tenant: 'acme', cents: 1200 })
```

`start(input, options?)` creates a run of a task or a workflow and answers
with it, decoded. It is one commit: the run, the command that
starts it and its saved definition are written together or not at all. The
run is `queued` until a worker takes it.

| Option           | Means                                                                    |
| ---------------- | ------------------------------------------------------------------------ |
| `tags`           | replaces what the contract's `tags` builds                               |
| `idempotencyKey` | replaces what the contract's `idempotency` builds                        |
| `unique`         | `{ key, scope?, behavior? }`; replaces what the contract's builds        |
| `startAt`        | Unix milliseconds: the run exists at once, and is not worked before this |
| `headers`        | a string map kept with the run, see [Instrumentation](#instrumentation)  |

**Idempotency key.** It names one request. The same task or workflow, the
same revision and the same input under a key that a run holds is answered
with that run. Anything else under the key fails with `IdempotencyConflict`,
which carries the `runId` that owns it. The key is held for as long as the
run exists.

**Unique key.** It limits how many runs may hold a business key.

- `scope: 'active'` (default): the key is held while the run has not ended.
  `scope: 'all'`: it is held for as long as the run exists.
- `behavior: 'reject'` (default): a start that finds the key held fails with
  `RunConflict`, carrying the holder's `runId` and `status`.
  `behavior: 'join'`: it is answered with the holder instead.

```ts
/** Starts the charge of an order, or names the run its tenant is busy with. */
const admit = (order: typeof Order.Type) =>
  Charge.start(order).pipe(
    Effect.map((run) => ({ started: run.id })),
    Effect.catchTag('RunConflict', ({ runId }) =>
      Effect.succeed({ busyWith: runId }),
    ),
  )
```

`start` fails with `IdempotencyConflict`, `RunConflict`, or
`DefinitionConflict` when the contract differs from what is saved for its
revision (see [Revisions](#revisions)). An input that does not encode, and a
builder that throws, are defects: nothing is written.

**Transactions.** On PostgreSQL, a client call made inside the caller's
`sql.withTransaction` is part of that transaction: the run commits or rolls
back with the caller's own writes, and workers hear of it when it commits. A
start that is refused there (`IdempotencyConflict`, `RunConflict`,
`DefinitionConflict`) leaves the transaction usable: catch the error and it
goes on to commit its other writes.

```ts
/** An insert of the application's and a run, committed or rolled back as one. */
const placeOrder = (order: typeof Order.Type) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO orders (id) VALUES (${order.id})`
        return yield* Charge.start(order)
      }),
    )
  })
```

### Cancelling

`Client.cancel(runId)` asks a run to stop and answers with the run, or
`undefined` when none has the id. The run becomes `cancelling`, holds on to
its unique key, and ends as `cancelled` once nothing of it is still running:

- **Handlers.** Each handler of its attempts is interrupted: its worker learns
  of it from a hint, or at its next renewal without one. The attempt ends
  `cancelled` once the handler has ended, finalizers included, and an outcome
  it came to meanwhile is discarded. An attempt no worker holds, one waiting
  out its retry delay for instance, ends at once. A handler that overruns
  `cleanupTimeoutMs` is left behind by its worker, and the run waits for its
  claim's lease to end; the coordinator's `reaping` sweep then ends it.
- **Child runs.** A workflow run's next coordination pass cancels what it has
  in flight, child runs included unless their step says
  `cancellation: 'detach'`. A child run is cancelled the same way, and the
  run stays `cancelling` until every child run it cancelled has ended. The
  step of such a child, and its node, read `cancelling` meanwhile.

So a run that reads `cancelled` has no handler still holding its work, and no
run under it still going but those it detached. A run failed from outside its
own work, by its `timeout` or by the reaper, does not wait so. It ends
`failed` at once, and the child runs it cancelled, and the handlers of its
attempts, end after it; when that happens while a run above it is being
cancelled, the runs above can end before those under it have. Until a
handler of such a run has ended, its worker holds the command, and
`deleteRun` answers `RunBusy`. A run already `cancelling` is not timed out,
so a cancellation asked for first stays one. Cancelling a run that has ended
changes nothing.

### Retry and restart

Two ways to run failed work again:

|         | `Client.retry(runId, options?)`          | `Client.restart(runId, options)`                       |
| ------- | ---------------------------------------- | ------------------------------------------------------ |
| Run     | the same run, reopened in place          | a new root run                                         |
| Accepts | a `failed` root run, not a durable one   | a root run that has ended, in any status               |
| Runs    | only what failed; completed work is kept | everything, from the stored input                      |
| Keeps   | id, input, tags, keys, attempt history   | the stored tags and unique constraint, unless replaced |
| Needs   | nothing but the store                    | `definitions`: what the run may be a run of            |

```ts
/**
 * The same run again: only what failed runs, with a fresh retry budget.
 * `version` is the one the caller saw, so a stale request is refused.
 */
const reopen = (runId: string, version: number) =>
  Client.retry(runId, { expectedVersion: version })

/**
 * A new run from the stored input. The contract's idempotency builder
 * would name the first run again, so the key is replaced.
 */
const chargeAgain = (runId: string) =>
  Charge.restart(runId, { idempotencyKey: ['charge', runId, 'again'] })
```

A retry gives each piece of failed work the input its last attempt had and a
fresh retry budget; `attemptNumber` goes on counting. Failed and cancelled
runs under the root are reopened as their parents reach them, and the run's
`timeout` counts from the retry. `expectedVersion` refuses a retry decided on
an older view of the run; a management UI passes the version it displayed.

`retry` fails with `RunNotFound`, `RunNotRoot`, `RunNotFailed`,
`StaleRunVersion`, `RunConflict` when the run's `active` unique key was taken
by another run since, and `RunBusy` while anything of the run's family is
still in flight: a run that has not ended, or a command a worker still holds.
Nothing waits: ask again once it has settled.

A contract's `restart` starts its run again as `start` does, with the same
options; `Client.restart(runId, { definitions })` resolves the run to the
contract in `definitions` with its kind, name and revision, never another
revision, for a caller that may restart runs of several. The rules of
`start` hold: a contract whose `idempotency` builder names the original run
answers with that run unless `idempotencyKey` replaces it, and a constraint
of scope `all` conflicts with the run being restarted. It fails with what
`start` fails with, and with `RunNotFound`, `RunNotRoot`, `RunNotTerminal`,
and `WrongRun` on a contract (`UnknownDefinition` on `Client`).

To run finished work on another revision, start that revision yourself with
an input you map: only your code knows how one contract's input becomes
another's.

### Reading runs

| Call                              | Answers with                                                                                              |
| --------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `Client.get(runId)`               | `{ run, nodes, children, attempts }` as stored, payloads included; `undefined` for no such run            |
| `Client.getDetail(runId)`         | the same without payloads, and `childRuns`: the runs it started                                           |
| `Client.getNode(runId, nodeName)` | one step with its children and their attempts, as stored                                                  |
| `Client.getFamily(runId)`         | every run under the root of the given one, the root included, oldest first                                |
| `Client.list(filter?)`            | `{ runs, nextCursor? }`: runs as stored, newest first                                                     |
| `Client.listSummaries(filter?)`   | the same without payloads, with `nodesTotal` and `nodesCompleted`                                         |
| `Client.inspect(runId)`           | `{ detail, definition }`: the run with the graph it was created with                                      |
| `Client.getDefinition(ref)`       | a saved revision and its graph, by `{ kind, name, revision }`; fails with `DefinitionConflict` if corrupt |

Records hold stored values. `decodeRun(contract, run)` turns a stored run
into a typed one; a contract's `get` and `list` answer with typed runs.

### Waiting for a run

`C.wait(runId, options?)` waits for a run of `C` to end and has its output:
a run that ends `failed` fails the wait with the failure `C` declares, typed,
when it ended with one, and with `RunFailed`, which holds the run's stored
error, otherwise; one that ends `cancelled` fails it with `RunCancelled`. A
`blocked` run has not ended, as an operator may still resume it: the wait
goes on, and the caller bounds it with `Effect.timeout`. `C.run(input)`
starts a run and waits for it. The options are `watch`'s.

Never wait inside the transaction that started the run: no worker sees the
run until that transaction commits, so the wait would never end. Start
inside it, and wait after it.

`get`, `getDetail`, `getNode` and `inspect` give a run's records in one order
on every store: nodes by name; children by step, a map's items by index and
any other by key; attempts by child, in the order they were made. Names and
keys compare by code point.

A run id is the exact text the engine gave. The same id in another spelling,
as a uuid in capitals, names no run in any call, on any store.

A list filter takes `kind`, `name`, `revision` (`null` for unversioned runs),
`status` (one or several), `parentRunId` (`null` for root runs), `rootRunId`,
`tags` (every tag given), `input` (JSON containment), `createdBefore`,
`activeBefore`, `limit` (100 when omitted) and `cursor` (the `nextCursor` of
an earlier page of the same filter).

A run is `queued`, `running`, `waiting` (on child runs), `cancelling`, and
ends as `completed`, `failed` or `cancelled`. Times are Unix milliseconds, so
records are plain JSON, and whole: the PostgreSQL store rounds down to the
millisecond a time stored with microseconds, as one set by `now()` or by hand.

### Watching a run

`Client.watch(runId, options?)` is a `Stream` of `{ kind: 'run', status,
error? }`: the status the run has, then each new status it is found in, and
last the one it ends in. A status that came and went between two reads is
not reported. It is empty for a run that does not exist.

| Option           | Default | Means                                                                              |
| ---------------- | ------- | ---------------------------------------------------------------------------------- |
| `pollIntervalMs` | `1000`  | how often the run is read when no hint comes; what guarantees a change is seen     |
| `wake`           | `false` | also emits `{ kind: 'change' }` on every hint that something of the family changed |
| `debounceMs`     | `0`     | at most one `change` in this long; a status change is never held back              |

`change` events are coarse and best-effort: they do not say what changed, and
one may be missing. A run reopened by a retry is watched anew: the stream
ended when it failed.

### Dead commands

A command a worker keeps failing on is set aside as dead after the store's
`maxDeliveries` (20), and the coordinator's reaper then fails the work it
stood for. `Client.listDeadCommands({ runId?, limit?, cursor? })` lists them
as `{ commands, nextCursor? }`, each with its `command`, `deliveries` and
last `error`. `Client.requeueDeadCommand(id)` queues one again, to be
delivered as if for the first time, and answers `false` when no dead command
has the id: of two callers that ask for one command, one queues it.

### Deleting and pruning

`Client.deleteRun(runId)` deletes a root run that has ended, with every run
under it and all they own, and answers `{ deleted }`: `false` when no run has
the id. It fails with `RunNotRoot`, and with `RunBusy` while a run of the
family has not ended or a worker holds a command of one.

`Client.pruneRuns({ olderThan, statuses?, batchSize? })` deletes the families
of the root runs that ended in one of `statuses` (all three when omitted) and
were not written since `olderThan`, a timestamp, and answers `{ deleted }`.
Families with anything in flight stay. A coordinator does the same on a
timer when given `retention`.

Saved definitions are shared by runs and are never deleted.

### Schedules

`schedule(options)` declares that runs of a task or workflow start by
themselves:

```ts
const NightlyBilling = schedule({
  name: 'billing.nightly',
  runnable: Billing,
  input: { id: 'nightly', mode: 'automatic', cents: 0 },
  cron: '0 2 * * *',
  timeZone: 'Europe/Berlin',
})
```

| Option        | Means                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------- |
| `runnable`    | the task or workflow each slot starts a run of                                                |
| `input`       | its input, typed by the runnable                                                              |
| `cron`        | when it fires, as a cron expression; or                                                       |
| `every`       | at a fixed interval of whole milliseconds, as `'15m'` or `'1.5s'`; exactly one of the two     |
| `timeZone`    | the IANA zone `cron` is read in; the declaring process's zone when omitted, stored either way |
| `tags`        | replaces the tags the runnable builds; every run is also tagged `schedule: <name>`            |
| `enabled`     | `true` when omitted                                                                           |
| `immediately` | makes the first slot the moment the schedule is first reconciled                              |

Schedules are given to the coordinator (`schedules`). It makes the stored
schedules those it was given as it starts, **removing any other**, then fires
those that are due. A slot is fired once however many coordinators find it
due. Slots missed while nothing ran, or while a schedule was off, are skipped
and not made up for.

Each slot's run holds a key of the slot's own, so a slot starts one run; the
runnable's `idempotency` key is not used, as it would name every slot's run
alike. The runnable's `unique` key, built from the schedule's input when it is
reconciled, is held by each of the schedule's runs. A slot that finds it held,
by an earlier slot's run or any other, starts nothing and passes, whatever the
key's `behavior`: a slot has no caller to hand the holder to or to refuse.
So a runnable with an `active` key runs one slot at a time, and the slots that
come while it runs are skipped; with an `all` key, a schedule starts one run
ever.

| Call                                    | Does                                                                       |
| --------------------------------------- | -------------------------------------------------------------------------- |
| `Client.schedules.list()`               | every stored schedule, by name, with `nextRunAt` and `lastSlotAt`          |
| `Client.schedules.trigger(name)`        | starts a run now, beside the slots, whether or not the schedule is enabled |
| `Client.schedules.setEnabled(name, on)` | turns it on or off until the next reconcile says otherwise                 |

`trigger` and `setEnabled` fail with `UnknownSchedule`. A trigger holds the
unique key as a slot does, but has a caller: a key that is held is answered
as a start's is, with the run it joins or with `RunConflict`.

## Workers

Two kinds of worker serve a deployment, and both run until interrupted:

- `Worker.coordinator(options)` advances the runs of the workflows it is
  given: it computes inputs, selectors and results, starts steps and settles
  runs. It runs no handler. It also runs the engine's maintenance.
- `Worker.execution(options)` runs the handlers of tasks and of activities.

Both are given **roots** and **implementations**. `workflows` and `tasks`
are the roots: every child workflow and task a root can start is served with
it, so a task needs listing only when runs of it are started on their own.
`implementations` are what the contracts' `.implement` returned, one for
each contract that has handlers.

```ts
const NightlyBilling = schedule({
  name: 'billing.nightly',
  runnable: Billing,
  input: { id: 'nightly', mode: 'automatic', cents: 0 },
  cron: '0 2 * * *',
  timeZone: 'Europe/Berlin',
})

// The roots, and an implementation of everything they can start.
const served = { workflows: [Billing], implementations: BillingImplementations }

// Throws unless every contract a root can start has an implementation, once,
// and every pool a contract names is one of these.
Worker.verify({
  ...served,
  schedules: [NightlyBilling],
  pools: ['billing', 'payments'],
})

const workers = Effect.all(
  [
    Worker.coordinator({
      ...served,
      concurrency: 4,
      schedules: [NightlyBilling],
      retention: { olderThan: '30d', statuses: ['completed'] },
    }),
    Worker.execution({ ...served, pool: 'billing', concurrency: 8 }),
    // ChargeCard runs here, so this worker requires Payments.
    Worker.execution({
      ...served,
      pool: 'payments',
      concurrency: 2,
      cleanupTimeoutMs: 1_000,
    }),
  ],
  { concurrency: 'unbounded', discard: true },
).pipe(
  Effect.provideService(Payments, {
    charge: (invoice, cents) => Effect.succeed(`card:${invoice}:${cents}`),
  }),
)
```

`BillingImplementations` is the list of the four tasks' implementations, as
[`tests/fixtures/billing.ts`](./tests/fixtures/billing.ts) exports it.
`workers` is an `Effect<void, CleanupTimeout | DefinitionConflict |
StorageError, Store>`: provide a store layer and run it. Each worker can as
well be a process of its own.

`Worker.serve({ workflows, tasks, implementations, schedules?, coordinator?,
execution? })` runs a coordinator and an execution worker of every pool in
one Effect, after `Worker.verify`: for tests and applications of one
process. It requires the services of every handler it serves, and ends when
either worker fails. Stopped over a handler that does not end in time, it
fails with `CleanupTimeout`, as an execution worker does. `Worker.closure({ workflows, tasks })` lists every
contract roots can start, each once, for a catalog or a check of your own.

### Pools

A pool is a name. A task runs on the pool it declares, and a workflow's
activities run on the workflow's pool. An execution worker given `pool` runs
the handlers of that pool only; without one it runs all it was given. Its
type requires the services of exactly the handlers it runs, as their
implementations carry them: above, only the `payments` worker requires
`Payments`.

A worker given a contract without its implementation leaves its commands
waiting in the queue, so `Worker.verify({ workflows, tasks,
implementations, schedules?, pools? })` is the check to run once at
startup, with everything the deployment serves. It throws when a contract a
root can start, or what a schedule starts, has no implementation, when one
has two, when an implementation is given for a contract no root reaches,
when two objects are one contract's name and revision, and, given `pools`,
when a contract names another pool. Anything that is not what a contract's
`.implement` returned is refused.

A worker can also be given `registry` instead of contracts, for programs
written against the engine directly; see `ARCHITECTURE.md`.

### Options

Both workers:

| Option        | Default | Means                                                                 |
| ------------- | ------- | --------------------------------------------------------------------- |
| `concurrency` | `1`     | commands worked on at once by this worker                             |
| `leaseMs`     | `30000` | how long a claim is held without renewal: what a crashed worker costs |
| `pollMs`      | `250`   | how often an idle worker looks for work no hint announced             |

`Worker.execution` also takes `pool`, and `cleanupTimeoutMs` (`5000`): how
long an interrupted handler may take to end, finalizers included.

`Worker.coordinator` also takes the maintenance options:

| Option        | Default                 | Does                                                                                                                                 |
| ------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `reaping`     | every 30 s; `false` off | fails the work dead commands stood for, and ends cancellations nothing holds any more, so no run waits for a command nobody is given |
| `runTimeouts` | every 60 s; `false` off | fails runs of its workflows that are past their `timeout`                                                                            |
| `schedules`   | none                    | the deployment's schedules, all of them; omitted, stored schedules are left alone                                                    |
| `scheduling`  | every 1 s               | how due schedules are fired, when `schedules` is given                                                                               |
| `retention`   | none                    | `{ olderThan, statuses? }`: prunes ended root runs older than the duration, every 60 s                                               |

Each of `reaping`, `runTimeouts`, `scheduling` and `retention` takes
`everyMs` and `batchSize` (100). Options a worker cannot run with throw when
the worker is made, before it touches the store.

### Concurrency, leases and heartbeats

`concurrency` is capacity per worker, not a limit across the deployment:
three workers of a pool with two slots run six handlers.

A worker takes a command by claiming it for `leaseMs`. While a handler runs,
its worker renews the claim every third of the lease. A worker that crashes
stops renewing, and its commands are delivered again when their leases end.
The renewal is also how a worker learns that the run was cancelled or has
ended: it then interrupts the handler. With a store that gives hints, that
happens at once instead of at the next renewal.

A handler whose worker lost its claim is interrupted and its outcome
discarded: another delivery owns the work.

Idle workers wake on hints from the store and poll every `pollMs` besides.
Hints are an optimisation; polling is what finds work.

### Attempt timeouts and the cleanup deadline

When an attempt's `timeout` passes, the worker interrupts the handler and
records the attempt as `timedOut`, with an `AttemptTimeout` error. It is
retried like a failure.

An interrupted handler has `cleanupTimeoutMs` to end, counted from the moment
it is interrupted. One that does not yield to interruption cannot be stopped
from outside, so the worker fails with `CleanupTimeout`: the process is to be
replaced. Nothing is settled for
that attempt, and its command is delivered again when its lease ends.

### Shutdown

Interrupting a worker stops it. An execution worker stops claiming,
interrupts its handlers, gives their commands back for another worker without
counting the delivery against them, and is done when the handlers have ended.
A coordinator finishes the passes under way: a pass writes all or nothing and
is never interrupted.

### Storage failures

A storage failure of one command or one maintenance sweep is logged
(`Effect.logError`), the command is given back, and the worker goes on. A
worker fails with `StorageError` only when the store fails it before it
holds anything: a claim, or a coordinator reconciling its schedules as it
starts. An execution worker finishes the handlers it has first.

A coordinator fails with `DefinitionConflict` when a declared schedule's
runnable is not what is saved for its revision.

## Instrumentation

The engine traces and measures nothing of its own, and logs only its own
failures (see [Storage failures](#storage-failures)). It keeps what an
application needs to observe runs, and calls the application where only the
engine can.

**Headers.** A run may be started with `headers`, a string map the engine
stores with it and never reads: a trace context, a tenant, a correlation id.
They are not input, so a start repeated with other headers under an
idempotency key is the same start, and is answered with the run, which keeps
its own. A run's headers are fixed for its life: a retry, a reopen and a
resume keep them, and the runs it starts are created with them. A schedule's
runs have none; `restart` starts a run with what its own start gives. They are
at most 8 KiB as JSON; more, or a value that is not a string, is a defect and
starts nothing. Unlike `tags`, they are no index: what is unique to each run,
such as a `traceparent`, belongs here.

**Hooks.** `Instrumentation` is a service with three optional hooks, provided
with `Layer.succeed`, where the client runs for `start` and to the execution
workers for the others (in Neem, merged into the worker's `layer`); nothing
is called without it.

| Hook                            | Called                                                                     |
| ------------------------------- | -------------------------------------------------------------------------- |
| `start(request, next)`          | around every `Client.start` and `restart`; `next(headers)` makes the start |
| `handler(attempt, run)`         | around every handler, in its fiber: a span opened here is its parent       |
| `attemptEnded(attempt, result)` | once for every delivery of an attempt that began, when its worker is done  |

`start` answers with `created: false` when an existing run answered the start.
The span `handler` opens ends with the handler, before the attempt is settled;
`attempt.stopReason` tells why a handler was stopped. `attemptEnded` is given
the `AttemptResult`: what the handler came to (`completed`, `failed`,
`timedOut`) and what was recorded of it (`settled`, `retrying`, or `stale` when
the attempt no longer counted), or that it was `stopped` without an outcome
(`cancelled`, `claimLost`, `shutdown`), or an `error` of the worker's. It runs
before the worker takes other work in its place, so it should not wait; what
it fails with is logged and changes nothing. The wrappers must run their
continuation once, and give back what it gave.

Tracing attempts as children of the request that started their run, and
counting them:

```ts
/** The span as W3C `traceparent` carries it, and the span it names. */
const traceparent = (span: Tracer.Span) =>
  `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`
const parentOf = ({ traceparent }: Headers) => {
  const [, traceId, spanId, flags] = traceparent?.split('-') ?? []
  return traceId && spanId
    ? Tracer.externalSpan({ traceId, spanId, sampled: flags === '01' })
    : undefined
}

const attempts = Metric.counter('workflow_attempts')

const Tracing = Layer.succeed(Instrumentation, {
  start: (request, next) =>
    Effect.flatMap(Effect.option(Effect.currentSpan), (span) =>
      next(
        Option.isSome(span)
          ? { ...request.headers, traceparent: traceparent(span.value) }
          : request.headers,
      ),
    ),
  handler: (attempt, run) =>
    Effect.withSpan(run, `${attempt.kind} ${attempt.name}`, {
      kind: 'consumer',
      parent: parentOf(attempt.headers),
      attributes: {
        'workflow.run_id': attempt.runId,
        'workflow.attempt': attempt.attemptNumber,
        'workflow.queued_ms': attempt.claimedAt - attempt.availableAt,
      },
    }),
  attemptEnded: (attempt, result) =>
    Metric.update(
      Metric.withAttributes(attempts, {
        name: attempt.name,
        outcome:
          result.kind === 'settlement'
            ? `${result.execution}:${result.settlement}`
            : result.kind === 'stopped'
              ? result.reason
              : result.error,
      }),
      1,
    ),
})
```

Labels of a metric are best kept few: the name and the outcome, never a run
id. A run a workflow's step starts is created with the headers of the run
that started it, so all of a family's attempts are children of the request
that started the family, however long it takes. A trace that should
not span days links to that context instead of naming it as parent.

## Revisions

Without a `revision`, a run is identified by name: whatever code of
`billing` is deployed when a command is claimed runs it, so a deploy changes
the code under runs in flight. A `revision` pins runs instead:

```ts
const ChargeCard = Task.make('billing.charge', {
  revision: '2026-10-13',
  ...rest,
})

const Billing = StaticWorkflow.make(
  'billing',
  {
    revision: '2026-10-13',
    pool: 'billing',
    input,
    output,
    uses: { charge: ChargeCard },
  },
  function* (w) {
    return yield* w.charge({ input: w.input })
  },
)

// Every run of it is pinned: `revision` is '2026-10-13' on the run, beside
// `graphHash`, 64 hex characters.
const started = Billing.start(order)
```

A revision is an opaque, non-empty string compared for equality only. It is
never parsed, sorted or treated as "latest". A contract without one is in
the **unversioned lane**, which is a lane of its own and never a wildcard:
unversioned code does not run versioned runs, nor the other way round.

### Pinning and routing

Work is routed by kind, name and revision, and a worker claims only what it
has code for. Workers may serve any number of revisions of one name side by
side; each needs its own contract and implementation, and its own targets.

A versioned workflow may only use versioned tasks and child workflows
(`StaticWorkflow.make` and `DynamicWorkflow.make` throw otherwise), so a
pinned run pins everything it
starts. An unversioned workflow may use anything.

When a revision stops being served while runs still need it, their commands
stay queued, untouched: nothing is claimed and nothing counts against them.
Serving that revision again resumes them. Such a run is also **not timed
out**: a coordinator sweeps only runs of the workflows it holds. Cancelling a
workflow run of an unserved revision records `cancelling` and settles when a
coordinator serving it returns, and a parent that cancelled it stays
`cancelling` until then; a task run that no worker holds is cancelled at
once.

A run never moves to another revision.

### Saved graphs

Starting a run saves its **graph** under its hash: the names, kinds and order
of its steps and cases. `graphHash` is the SHA-256 of that structure. Labels,
policies, schemas, handlers and revisions are not part of it.

Starting a versioned run also saves an immutable **manifest** for its
revision: the graph hash and the exact revision of every task and child
workflow it can start, cases a run may never take included.

| Field       | Identifies                                          | Changes when                 |
| ----------- | --------------------------------------------------- | ---------------------------- |
| `revision`  | the code a run executes                             | you declare a new `revision` |
| `graphHash` | the run's topology                                  | the graph changes shape      |
| `version`   | one stored record, for `retry({ expectedVersion })` | every write to that record   |

A saved graph is a picture for inspection. It cannot run or read a run: the
codecs that read stored values are the schemas of the contract, which
exist only in code.

### Drift

Changing the graph, or the revision of a target, under a revision that is
already saved is refused:

- `Client.start` fails with `DefinitionConflict` and creates nothing.
- A worker that serves such code never runs a run with it. The command is
  given back with the conflict as its error, set aside as dead after
  `maxDeliveries`, and the reaper then fails the run with that error.

What is **not** detected: handler bodies, schemas, policies and labels
changed under an unchanged revision. Do that only when runs in flight can go
on with the new code: stored inputs and outputs must still decode. When in
doubt, declare a new revision.

Unversioned runs are not checked: their name alone selects the code.

### Deploying a new revision

1. Deploy workers that serve both revisions, of the workflow and of what it
   starts. Code that imports the new contract starts new runs on it; runs
   in flight stay on the old one, as do the children they start later.
2. Wait until no run of the old revision is active:

   ```ts
   const stillActive = Client.list({
     name: 'billing',
     revision: 'v1',
     status: ['queued', 'running', 'waiting', 'cancelling'],
   })
   ```

3. Remove the old code.

Which revision new runs get is decided by which contract your code starts
to `start`. Giving a name its first `revision` does not move its unversioned
runs: keep the unversioned contract served until they have ended.

A schedule is pinned to the revision and graph of its `runnable` when it is
reconciled, and every fire pins its run to them. Reconciling with a new
revision affects the slots still to come.

### Keys across revisions

Both key spaces are global, so a deploy cannot create a second live
operation for one business key.

- **Idempotency key.** A replay is answered with the run only for the same
  kind, name and revision. The same key with another revision fails with
  `IdempotencyConflict`. A caller that retries a start across a deploy should
  keep the contract it first started with.
- **Unique key, `reject`.** Any run holding the key refuses the start.
- **Unique key, `join`.** Joins only a run of the same kind, name and
  revision. Otherwise it fails with `RunConflict`, whose `holder` names what
  holds the key. Two unversioned runs join whatever they are.

## Showing runs in a frontend

`@nmtjs/workflows/inspector` imports no Node API, so a browser bundle
can use it. The server, which already imports the
contracts, sends graphs and runs as JSON; the browser never imports a
module that declares a workflow.

```ts
import type { RunInspection } from '@nmtjs/workflows/inspector'
import {
  nodeUnits,
  renderWorkflowGraph,
  serializeWorkflowCatalog,
  serializeWorkflowGraph,
} from '@nmtjs/workflows/inspector'

// Server: the graph deployed now, and everything the workers serve.
const graph = serializeWorkflowGraph(Billing)
const catalog = serializeWorkflowCatalog({
  workflows: Billing.workflows,
  tasks: Billing.tasks,
})

// Server: one run with the graph it was created with, from the store alone.
const inspectRun = (runId: string) => Client.inspect(runId)

// Browser: an inspection arrives as JSON; the helpers need nothing else.
const draw = ({ detail, definition }: RunInspection) => ({
  graph:
    definition.source === 'saved' && definition.structure.kind === 'workflow'
      ? renderWorkflowGraph(definition.structure, definition.presentation)
      : undefined,
  // The children of one step, each with its attempts and its child run.
  payment: nodeUnits(detail, 'payment'),
})
```

`serializeWorkflowGraph(Billing)` is:

```json
{
  "name": "billing",
  "nodes": [
    {
      "name": "invoice",
      "kind": "task",
      "target": { "kind": "task", "name": "billing.invoice" }
    },
    {
      "name": "payment",
      "kind": "branch",
      "cases": [
        {
          "key": "manual",
          "kind": "workflow",
          "target": { "kind": "workflow", "name": "billing.manual" }
        },
        {
          "key": "automatic",
          "kind": "task",
          "target": { "kind": "task", "name": "billing.charge" }
        }
      ]
    }
  ]
}
```

There are two graphs to draw from, and they answer different questions:

- **The definition deployed now**: `serializeWorkflowGraph(contract)` and
  `serializeWorkflowCatalog(...)`.
- **A run as it was created**: `Client.inspect(runId)`, from the store alone,
  so a run whose code is long gone can still be shown. When
  `definition.source` is `'saved'`, `structure` has the steps in declared
  order with every alternative, `presentation` the labels the run was created
  with, and `revision.bindings` the revision each target runs.
  `renderWorkflowGraph(structure, presentation)` gives the same shape as
  `serializeWorkflowGraph`. When it is `'observed'`, no trustworthy graph
  exists for the run (`reason`: `'legacy'`, `'missing-graph'` or
  `'invalid-graph'`): `detail` still lists everything that ran, and nothing
  may be filled in from the definition deployed today.

`Client.getDefinition({ kind, name, revision })` loads a saved revision and
its graph, to show a target no run has reached: a child that has not started,
a case that was not taken. It has the structure and not the labels.

How one run maps onto the graph:

| In the graph                            | In one run (`RunDetail`)                                        |
| --------------------------------------- | --------------------------------------------------------------- |
| a `branch` with all of its `cases`      | the node's `selectedCase`, and one child `case:<key>`           |
| a `parallel` with all of its `cases`    | one child per member, `member:<key>`, each with its status      |
| one `mapTask` / `mapWorkflow` node      | one child per item, `item:<index>`, each with its own child run |
| an `activity`, or a `task` / `workflow` | one child, `$self`, with its attempts or its child run          |
| a `target` naming a child workflow      | `childRuns`; that workflow's own graph is fetched by its name   |

`nodeUnits(detail, nodeName)` does that join for one step: each child with
its attempts and its child run, map items in their order.
`parseChildKey(key)` reads a child key back. The one node of a task run is
named `TASK`, and `isTerminal(status)` says whether a status ends a run.

The graph leaves out schemas, policies and the steps of child workflows: a
child workflow is one `target`, and its steps are its own graph.

The inspector entry also exports the record types (`RunDetail`,
`RunInspection`, `RunSummary`, `StoredNode`, ...) for typing what the
browser receives. Hashing (`hashStructure`, `describeDefinition`) needs
`node:crypto` and is in the main entry.

### A durable run

A durable run has no graph to draw: its operations are known as it comes to
them. `durableView` turns its inspection, read with `children` for each
operation's work and attempts, into what a screen or an operator shows: the
operations in the order the run took them, and what blocks it with the
actions that may unblock it.

```ts
import { durableView } from '@nmtjs/workflows/inspector'

// Server: the run, its definition, and the runs its operations started.
const durableInspection = (runId: string) =>
  Client.inspect(runId, { children: true })

// Browser: what the run did, waits for, and which run to resume.
const show = (inspection: RunInspection) => {
  const view = durableView(inspection)
  if (!view) return undefined
  return {
    waitingFor: view.operations.flatMap((operation) =>
      operation.kind === 'input' && operation.state === 'waiting'
        ? [`${operation.family} ${operation.key}`]
        : [],
    ),
    // `Client.resume(runId)` for the run itself...
    resumeRun: view.blockers.some(({ kind }) => kind !== 'child'),
    // ...and `Client.resume(childRunId)` for each child blocked in its place.
    resumeChildren: view.blockers.flatMap((blocker) =>
      blocker.kind === 'child' ? [blocker.childRunId] : [],
    ),
  }
}
```

An input is `waiting` while the run waits for it, `buffered` while a value
sent before the run came to it is kept, `received` once the run read it,
`timedOut` when its wait ended with no value. A blocker is an operation whose
work failed (`resume`), a replay that no longer matches (`resume` once code
that matches is deployed), or a child run blocked itself, which is resumed
in its place. `status: ['blocked']` finds blocked runs in `Client.list`, a
family's with `rootRunId`. A run's status changes less often than what is
shown of it, an input received or an operation blocked: `Client.watch(runId,
{ wake: true })` also gives a `change` on hints that its family changed,
which is when to read the view again. Hints are best-effort, so a screen
that must not go stale also reads it again now and then.

## Stores

A store is a `Layer` that provides `Store`. The client and the workers of one
deployment must be given the same store.

### In memory

```ts
import { InMemory } from '@nmtjs/workflows'

const store = InMemory.layer({ maxDeliveries: 20 })
```

Everything lives in the process and is lost with it. For tests and local
development. Each `InMemory.layer()` built is a store of its own.
`InMemory.makeInMemoryStore()` gives the store with an `inspect` handle on
its contents, for tests.

### PostgreSQL

On Effect SQL: any `SqlClient` for PostgreSQL serves, `@effect/sql-pg` and
`@effect/sql-pglite` included.

```ts
import { PgClient } from '@effect/sql-pg'
import * as Postgres from '@nmtjs/workflows/postgres'
import * as PostgresPg from '@nmtjs/workflows/postgres/pg'

const store = Postgres.layer({ maxDeliveries: 20 }).pipe(
  // Optional: without it workers find their work by polling alone.
  Layer.provide(PostgresPg.notifications),
  Layer.provide(PgClient.layer({ url })),
)
```

The same on PGlite, PostgreSQL in the process:

```ts
// PGlite: PostgreSQL in the process, for tests and local development.
const database = Layer.orDie(PgliteClient.layer())
const store = Postgres.layer().pipe(
  // Optional: without it workers find their work by polling alone.
  Layer.provide(PostgresPglite.notifications),
  // `install` is for tests; production migrations are the application's.
  Layer.provide(Layer.effectDiscard(Effect.orDie(Postgres.install))),
  Layer.provideMerge(database),
)
```

The schema is the application's to migrate.
`@nmtjs/workflows/postgres/drizzle` exports it as Drizzle objects
(`createSchema()`), `Postgres.install` creates it on an empty database for
tests, and `Postgres.verify` dies at startup unless the installed schema is
the one the adapter needs. Engine calls take part in the caller's
transaction, as [shown above](#starting-a-run). This release's schema is
generation 10: a database at 9 moves to it with `Postgres.migrateFrom9`, one
at 8 with `Postgres.migrateFrom8`, one at 7 with `Postgres.migrateFrom7`, and
one at 6 with `Postgres.migrateFrom6`, once the older release's workers are
stopped.

Options (`maxDeliveries`, `channel`, `answerTimeoutMs`), how commits are
guarded, the tables and the migration:
[`src/postgres/README.md`](./src/postgres/README.md). A database that stops
answering holds a transaction's `COMMIT`, and with it a worker's stop, for as
long as the client waits: `PostgresPg.stream` gives `@effect/sql-pg` a
deadline for answers, which a deployment whose workers must stop in time
needs.

### Redis

On Effect's `Redis` service (`effect/persistence/Redis`); Valkey serves too.

```ts
import { NodeRedis } from '@effect/platform-node'
import * as Redis from '@nmtjs/workflows/redis'

const store = Redis.layer({ prefix: 'billing:', maxDeliveries: 20 }).pipe(
  Layer.provide(NodeRedis.layer({ url })),
)
```

It passes the same store contract as the others, schedules and retention
included. Durability is the server's: run it with `maxmemory-policy
noeviction`, and know what your persistence settings may lose on a crash or
a failover. No key expires; history stays until it is pruned. Limits, the
key layout and cluster use: [`src/redis/README.md`](./src/redis/README.md).

## Hosting in Neem

`@nmtjs/workflows/neem` runs the workers as Neem worker threads:
coordinator threads, and execution threads for each pool or for a group of
pools.

```ts
// workflows.runtime.ts
import { createWorkflowsRuntime } from '@nmtjs/workflows/neem'

export default createWorkflowsRuntime({
  name: 'workflows',
  planner: './workflows.planner.ts',
  worker: { entry: './workflows.worker.ts' },
})
```

```ts
// workflows.planner.ts: the thread layout; it loads no application code.
import { defineWorkflowsPlanner } from '@nmtjs/workflows/neem'

export default defineWorkflowsPlanner(() => ({
  coordinator: { threads: 1, concurrency: 4 },
  pools: {
    billing: { concurrency: 8 },
    payments: { threads: 2, cleanupTimeoutMs: 1_000 },
  },
}))
```

```ts
// workflows.worker.ts: what every thread serves.
import { defineWorkflowsWorker } from '@nmtjs/workflows/neem/worker'

export default defineWorkflowsWorker({
  workflows: [Billing],
  implementations: BillingImplementations,
  schedules: [NightlyBilling],
  store: () => Postgres.layer().pipe(Layer.provide(database)),
  layer: (ctx) => Layer.succeed(Payments, payments(ctx.logger)),
})
```

The plan's `coordinator` and each pool take `threads` and the options of the
worker they run. Every pool a contract names must be in the plan.
`groups: { background: ['reports', 'exports'] }` runs those pools in one
thread instead of one each: every pool still claims under its own options,
and they share the thread's event loop, store and `layer`. A thread
starts only if `Worker.verify` accepts what is served and scheduled, and the
type of `layer` requires it to provide the services of every implementation's
handlers. `layer` is built on execution threads only: a coordinator runs no
handler. Threads share runs
only through a durable store. Details, logging and stopping:
[`src/neem/README.md`](./src/neem/README.md).

## Guarantees and limits

**What the engine guarantees**

- A run that was started is worked until it ends, across crashes and
  deploys, as long as some worker serves its code.
- Every write is one all-or-nothing commit: a run with the command that
  starts it, an attempt's outcome with what it leads to.
- An outcome counts once. Only the delivery that holds a command's claim can
  settle its attempt; a late one changes nothing.
- A schedule's slot is fired once.

**What you must provide**

- **Handlers run at least once.** A handler can run again after it failed,
  after its worker crashed, and after it succeeded but its outcome was not
  recorded. Make side effects idempotent with `attempt.idempotencyKey`.
- **Computed values are pure.** Inputs, selectors and results may be computed
  more than once.
- **Stored values stay readable.** A run's values are read by the code
  deployed when they are read. Change schemas under a revision, or in the
  unversioned lane, only compatibly.

**What a retry re-runs**

- An automatic retry re-runs one handler, on the same input.
- A manual `Client.retry` re-runs the steps, members and items that did not
  complete, on the input their last attempt had, and computes again what
  never got as far as starting. Completed steps keep their outputs; a map's
  `items` are not computed again.

**What is not supported**

- In a static workflow, steps decided at run time: loops whose count depends
  on a run, `if` on a run's values, recovering from a failed step. Use
  `branch` and maps, or a [dynamic workflow](#dynamic-workflows).
- Branches, parallels or maps nested in one another, a map over activities,
  a member reading another member, cancelling siblings when one fails.
- Waiting inside a static workflow for a signal, an event or a timer. A
  dynamic workflow waits for them with `d.input` and `Durable.sleep`; a run
  can be delayed as a whole with `startAt`.
- A handler inside a contract, or a closure as a step: what an execution
  worker runs is found by route, without replaying anything.
- Limits across a deployment: `concurrency` is per worker, a map's per step.
- Moving a run to another revision.
- Schemas other than `effect/Schema`, and handlers that are not Effects.
- Collecting saved definitions: they are small, bounded by how many graphs
  and revisions were ever deployed, and stay.

## Upgrading

### From 0.21

- **The PostgreSQL schema is generation 10.** It changes indexes and drops a
  foreign key, and no column. Stop the workers, run `Postgres.migrateFrom9`,
  check with `Postgres.verify`, and start the new release. Runs cannot be
  written while it builds an index over every run kept, and there is no
  migration back. One generated from `createSchema()` has to set the version
  row as well: see
  [Migrating from generation 9](./src/postgres/README.md#migrating-from-generation-9).
- **Reads of a run do not wait for its commits.** `Client.getDetail`,
  `inspect`, `list`, `read`, `watch` and `wait` show what is committed as they
  ask, where they used to wait for a commit under way.
- **PostgreSQL hints follow the commit.** They used to be part of it. A
  process that dies in between loses them, and polling finds the work.
- **A `Store` of your own provides `read`.** `reading`, which
  `@nmtjs/workflows` exports, makes it from a function that loads a scope.

### From 0.20

Pools can share a Neem thread: see [Hosting in Neem](#hosting-in-neem). Two
things change for code that exists.

- **An execution thread's data lists its pools.** A `store` or `layer`
  factory that read `ctx.data.pool` and `ctx.data.options` reads
  `ctx.data.serves`: an array of `{ pool, options }`, of one entry for a
  thread of one pool. `ctx.data.role` and a coordinator's data are as they
  were.
- **`Worker.serve` says when its stop was not a clean one.** Interrupted over
  a handler that outlives its `cleanupTimeoutMs`, it fails with
  `CleanupTimeout` beside the interruption, as `Worker.execution` does. It
  used to end as if every handler had stopped, and a caller that released
  the store then took it from under one that was still running.

### From 0.19

0.20 splits every declaration into a contract and an implementation. The
engine, the stores and what they hold are unchanged: runs in flight go on
under the new code as long as each definition saves the same graph (see the
last point below).

| 0.19                                                                   | 0.20                                                                                                                         |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `task({ name, ..., handler })`                                         | `const T = Task.make(name, { ... })` and `T.implement(handler)`                                                              |
| `workflow({ name, ... }, function* (w) {...})`                         | `StaticWorkflow.make(name, { ..., uses, activities }, function* (w) {...})`, and `.implement(handlers)` if it has activities |
| `w.task('step', T, { input })`, `w.workflow('step', W, opts)`          | `uses: { step: T }` and `w.step({ input })`                                                                                  |
| `w.activity('step', { input, output, from, handler, ... })`            | `activities: { step: Activity.make({ input, output, ... }) }`, `w.step({ input: from })`, the handler to `.implement`        |
| `w.mapTask('m', T, opts)`, `w.mapWorkflow('m', W, opts)`               | `uses: { m: T }` and `w.m.map(opts)`                                                                                         |
| `p.task(T, opts)`, `p.workflow(W, opts)`, `p.activity({...})`          | `p.key(opts)`                                                                                                                |
| `durable({ name, tasks, workflows, ... }, body)`                       | `DynamicWorkflow.make(name, { ..., uses, activities })` and `.implement(handlers, body)` or `.implement(body)`               |
| `d.task('op', T, input, opts)`, `d.workflow('op', W, input, opts)`     | `d.key(input, { name: 'op', ...opts })`; without `name`, the operation is named after the key                                |
| `d.sleep(name, d)`, `d.now(name)`                                      | `Durable.sleep(name, d)`, `Durable.now(name)`; also new, `Durable.sleepUntil(name, at)`                                      |
| an `onFailure: 'fail'` and a check of `OperationFailed` for an outcome | a declared `error` on the task or activity, see [Declared failures](#declared-failures)                                      |
| `Client.start(D, input)`, `Client.send(D, ...)`                        | `D.start(input)`, `D.send(...)`; the `Client` forms stay, `Client.send` for several revisions                                |
| `Client.restart(runId, { definitions: [D] })`                          | `D.restart(runId)`; the `Client` form stays for several                                                                      |
| watch, then `Client.get`, then `decodeRun`                             | `D.wait(runId)`, or `D.run(input)`                                                                                           |
| `decodeRun` throwing `Error` for another declaration's run             | `WrongRun`                                                                                                                   |
| `Worker.*({ workflows, tasks })` with every child and task listed      | roots and implementations: `{ workflows, tasks, implementations }`                                                           |
| `defineWorkflowsWorker({ workflows, tasks, ... })`                     | `+ implementations`                                                                                                          |
| `PoolServices<Declarations, Pool>`, `Services<D>`                      | `PoolServices<Implementations, Pool>`, `ImplementationServices<I>`                                                           |
| `ServedWorkflow`, `AnyWorkflow`, `AnyDurableWorkflow`                  | `AnyWorkflowContract`, `AnyStaticWorkflow`, `AnyDynamicWorkflow`                                                             |

**Keeping runs in flight.** A run is pinned to the graph its definition
saved, and a worker refuses to run one whose code saves another
(`DefinitionConflict`). A static workflow saves the same graph when its
steps keep their names, kinds and targets: make each step's key its old
name, or pass `name`. A dynamic workflow saves the same when its `uses`
lists the old `tasks`, then the old `workflows`, in their order, and it has
no activities: turning a task it started into an activity is a new revision,
served beside the old one until its runs have ended.

### From the Promise engine

These tables lead to 0.19's API; from there, [From 0.19](#from-019),
[From 0.20](#from-020) and [From 0.21](#from-021) lead to this one.

Up to `0.18.0-alpha.4`, `@nmtjs/workflows` was a Promise-based engine with
optional Effect entry points. This engine replaces it under the same name.
The model is the same: static graphs, durable runs, attempts, pools. The
API and the storage are not, and revisions are new: every run the old
engine made is unversioned. The tables below compare with the published
`0.18.0-alpha.4`.

#### Entry points

| Before                                             | Now                                                                              |
| -------------------------------------------------- | -------------------------------------------------------------------------------- |
| `@nmtjs/workflows`, `@nmtjs/workflows/effect`      | `@nmtjs/workflows`                                                               |
| `@nmtjs/workflows/runtime`                         | `@nmtjs/workflows` (`Client`, `Worker`, `InMemory`)                              |
| `@nmtjs/workflows/inspector`                       | `@nmtjs/workflows/inspector`                                                     |
| `@nmtjs/workflows/postgres`, `/postgres/effect`    | `@nmtjs/workflows/postgres`, with `/postgres/pg` or `/postgres/pglite` for hints |
| `@nmtjs/workflows/postgres/testing`                | `Postgres.install` from `@nmtjs/workflows/postgres`                              |
| `@nmtjs/workflows/postgres/drizzle`                | `@nmtjs/workflows/postgres/drizzle`                                              |
| `@nmtjs/workflows/redis`                           | `@nmtjs/workflows/redis`                                                         |
| `@nmtjs/workflows/neem`, `/effect/neem`            | `@nmtjs/workflows/neem` (planner), `/neem/worker` (worker)                       |
| `@nmtjs/workflows/neem/host`, `/neem/worker-entry` | none: the planner and `/neem/worker` are the entries Neem loads                  |

#### Authoring

| Before                                                                                                   | Now                                                                       |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `defineTask(...)` + `implementTask(def, { pool, handler })`                                              | `task({ ..., pool, handler })`                                            |
| `defineWorkflow(...).activity(...).task(...).build()` + `implementWorkflow(def, { pool })...finish(...)` | `workflow({ ..., pool }, function* (w) { ... })`                          |
| `.finish((outputs, input) => ...)`                                                                       | the value the body returns: an Effect computed from references            |
| mappers `(outputs, workflowInput) => value`                                                              | Effects over references: `Effect.map(w.input, ...)`                       |
| a step's `input` omitted, meaning the workflow input                                                     | always written: `{ input: w.input }`                                      |
| `parallel(name, callback)`                                                                               | `w.parallel(name, { members: (p) => ({ ... }) })`                         |
| Standard Schema (Zod, Valibot, ...) or `{ decode, encode }` pairs                                        | `effect/Schema` only; a transformation is one schema                      |
| handler `(input, lifecycle, env)`, `lifecycle.signal`                                                    | handler `(input, attempt)`; interruption stops it; services replace `env` |
| per-step and per-item `idempotency` callbacks                                                            | `attempt.idempotencyKey`, made by the engine                              |
| `defineSchedule(...)`                                                                                    | `schedule(...)`, with the new `timeZone`                                  |

#### Client

`createWorkflowRuntimeClient(runtime)` and its Promise methods become the
`Client` module, whose functions are Effects requiring `Store`.

| Before                                                | Now                                                             |
| ----------------------------------------------------- | --------------------------------------------------------------- |
| `client.start(definition, input, options)`            | `Client.start(declaration, input, options)`                     |
| `options.connection`, `createEffectSqlWorkflowClient` | call `Client.*` inside `sql.withTransaction`                    |
| `client.restart(runId)`, `definitions` on the client  | `Client.restart(runId, { definitions })`                        |
| `client.watch(runId)`: `AsyncIterable`, `signal`      | `Client.watch(runId)`: `Stream`; interrupt it to stop           |
| `client.listDeadCommands()`: an array                 | `Client.listDeadCommands()`: `{ commands, nextCursor? }`, paged |
| `client.requeueDeadCommand(id)`: `void`               | answers `boolean`: whether a dead command had the id            |
| `isTerminalRunStatus(status)`                         | `isTerminal(status)`                                            |
| `run.workflowName`, `run.taskName`                    | `run.kind` and `run.name`                                       |
| `StoredNodeChild`                                     | `StoredChild`                                                   |

`cancel`, `retry`, `deleteRun`, `get`, `getDetail`, `getNode`, `getFamily`,
`list`, `listSummaries`, `pruneRuns` and `schedules.*` keep their names and
meanings: `pruneRuns` takes the same parameters and, as before, goes on
batch by batch until nothing is left that may go, answering `{ deleted }`.

#### Errors

Errors are tagged and in the Effect failure channel; match them with
`Effect.catchTag`.

| Before                                            | Now                              |
| ------------------------------------------------- | -------------------------------- |
| `WorkflowRunConflictError`                        | `RunConflict`                    |
| `WorkflowIdempotencyConflictError`                | `IdempotencyConflict`            |
| `WorkflowCleanupTimeoutError`                     | `CleanupTimeout`                 |
| `Error('Run [...] not found')`                    | `RunNotFound`                    |
| `Error('Run [...] is not a root run')`            | `RunNotRoot`                     |
| `Error('Run [...] is not failed')`                | `RunNotFailed`                   |
| `Error('Run [...] is not terminal')`              | `RunNotTerminal`                 |
| `Error('Stale retry version ...')`                | `StaleRunVersion`                |
| `Error('Run family [...] still has active work')` | `RunBusy`, with `busyRunId`      |
| a restart without a matching definition           | `UnknownDefinition`              |
| an unknown schedule                               | `UnknownSchedule`                |
| a failure of the database or Redis client         | `StorageError`, with the `cause` |

#### Workers and hosting

| Before                                                                                                                                             | Now                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `serveWorkflowWorker({ ...runtime, workflows, workerId })`                                                                                         | `Worker.coordinator({ workflows })`                                                                                           |
| `serveExecutionWorker({ ...runtime, workflows, tasks, pool })`                                                                                     | `Worker.execution({ workflows, tasks, pool })`                                                                                |
| `runWorkflowWorker`, `runExecutionWorker` (drain once)                                                                                             | none: workers run until interrupted                                                                                           |
| `env`, `context`, `createHandlerRuntime`                                                                                                           | provide the handlers' services to the worker Effect                                                                           |
| `pollIntervalMs`                                                                                                                                   | `pollMs`                                                                                                                      |
| `workerId`                                                                                                                                         | none                                                                                                                          |
| `createInMemoryWorkflowRuntime()`                                                                                                                  | `InMemory.layer()`                                                                                                            |
| `createPostgresWorkflowRuntime({ connection })`                                                                                                    | `Postgres.layer()` over an Effect `SqlClient`                                                                                 |
| `createPostgresWorkflowWakeEvents(...)`                                                                                                            | `Layer.provide(PostgresPg.notifications)`                                                                                     |
| `verifyPostgresWorkflowSchema(connection)`                                                                                                         | `Postgres.verify`                                                                                                             |
| `createRedisWorkflowRuntime({ client, keyPrefix })`                                                                                                | `Redis.layer({ prefix })` over Effect's `Redis` service                                                                       |
| Neem `defineWorkflowsWorker({ workflows: () => [...], tasks: () => [...], runtime, layer })` from `/effect/neem`, or `{ ..., setup }` from `/neem` | `defineWorkflowsWorker({ workflows: [...], tasks: [...], store: (ctx) => Layer, layer: (ctx) => Layer })` from `/neem/worker` |
| Neem plan: `pollIntervalMs`; `cleanupTimeoutMs` on the coordinator                                                                                 | `pollMs`; `cleanupTimeoutMs` on pools only                                                                                    |

#### Behaviour that differs

- **Maintenance is the coordinator's.** Reaping, run timeouts, schedules and
  retention run in `Worker.coordinator` only. A deployment needs at least one
  coordinator for dead commands to be reaped.
- **Results are computed, not run.** The old `finish` could be an Effect with
  services; the result is now a pure value computed in the coordinator. Work
  that waits or needs services belongs in a last activity.
- **Schedules have a time zone.** A cron schedule is read in its stored
  `timeZone`. A schedule carried over from the old engine has none until a
  coordinator reconciles it.
- **Restart takes its definitions per call**, and a declaration's
  `idempotency` builder applies to it: see [Retry and restart](#retry-and-restart).
- **Redis keeps history.** The old Redis runtime expired ended runs
  (`terminalRetentionMs`); nothing expires now. Configure `retention` on the
  coordinator, or call `Client.pruneRuns`. Redis also has schedules now.
- **`Effect.log*` under Neem** goes to the worker's logger.
- **Not carried over:** `toStoredJsonSchema`, `createContract`, and Promise
  handlers.

#### Upgrading the storage

Runs in flight are **not** converted on either store: their records and
commands are the old engine's, which the new one cannot continue. In every
case:

1. Stop starting runs on the old engine and let it finish, or cancel, what
   it has.
2. Stop every process of the old engine.
3. Upgrade the storage as below, then start the new engine.

**PostgreSQL: generation 4 to 10.** `0.18.0-alpha.4` installs schema
generation 4; a database at an earlier generation applies that release's
upgrades to 4 first. The migration keeps history, identity keys and
schedules in place, all unversioned, and rebuilds the command queue. It
**refuses to run** unless the generation is 4, every run has ended and no
command is queued. `Postgres.migrateFrom4` runs it in the process;
`Postgres.MIGRATION_FROM_4_SQL` is the same as a script, which refuses the
few databases whose keys SQL cannot carry over exactly and names their runs.
What it changes, column by column:
[Migrating from generation 4](./src/postgres/README.md#migrating-from-generation-4).

**Redis: starts empty.** Nothing is converted. History and identity keys are
not carried over, so a start that repeats a key of an old run creates a new
run. The two engines share no key, even under one prefix. What is left
behind and when to delete it:
[Moving from the Promise engine](./src/redis/README.md#moving-from-the-promise-engine).
