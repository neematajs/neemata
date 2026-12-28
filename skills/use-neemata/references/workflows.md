# Workflows

Use `@nmtjs/workflows` for durable orchestration on Effect 4: every run is
stored, every step runs as an attempt with retries and timeouts, and a run
continues from what is stored after a crash or deploy. Handlers run at least
once; make external side effects idempotent with `attempt.idempotencyKey`.
PostgreSQL suits transactional starts, SQL inspection and long retention;
Redis/Valkey suits high throughput with history pruned by retention. Use the
in-memory store for tests.

The package README is the full guide; its examples run in
`packages/workflows/tests/integration/readme.spec.ts`.

## Imports

Use package subpaths, not an umbrella `nmtjs` import:

- `@nmtjs/workflows`: `Task`, `Activity`, `StaticWorkflow`,
  `DynamicWorkflow`, `Durable`, `schedule`, `decodeRun`, the `Client`,
  `Worker` and `InMemory` modules, the `Store` and `Instrumentation`
  services, tagged errors, record types (`Headers`, `AttemptInfo`,
  `AttemptResult`, `StartRequest`) and `InputOf` / `OutputOf` /
  `ImplementationServices`.
- `@nmtjs/workflows/postgres`: `layer`, `install`, `verify`, `migrateFrom4`;
  `/postgres/pg` and `/postgres/pglite`: their `notifications` layers;
  `/postgres/drizzle`: `createSchema`. See [PostgreSQL](postgres.md).
- `@nmtjs/workflows/redis`: `layer({ prefix?, maxDeliveries? })`.
- `@nmtjs/workflows/inspector`: browser-safe graph/catalog serialization,
  `nodeUnits`, `durableView`, `parseChildKey`, `isTerminal` and record
  types.
- `@nmtjs/workflows/neem`: `createWorkflowsRuntime`, `defineWorkflowsPlanner`;
  `@nmtjs/workflows/neem/worker`: `defineWorkflowsWorker`.

Peers: `effect@^4.1.4`; `@effect/sql-pg` or `@effect/sql-pglite` for
PostgreSQL; `drizzle-orm` for `/postgres/drizzle`; `@nmtjs/effect` for
`/neem/worker`. Redis needs a driver that provides Effect's `Redis` service,
such as `NodeRedis.layer` from `@effect/platform-node`.

## Contracts and implementations

Every task and workflow is declared in two parts:

- The **contract** (`Task.make`, `StaticWorkflow.make`,
  `DynamicWorkflow.make`): name, revision, pool, schemas, policies, keys and
  a static workflow's graph, no handler. Clients, workers and other
  contracts import it.
- The **implementation**, the contract's `.implement(...)`: the task's handler,
  a workflow's activity handlers and a dynamic body. Only workers import it.

A module that starts runs therefore never imports the services its handlers
need, and two contracts may use each other without an import cycle through
their handlers. An implementation is a plain value, not a `Layer`; the
services its handlers require are carried in its type and required by the
worker that runs them, which is where you provide them.

`Implementation.provide(layer)` gives the handlers of one implementation
services of their own: `Report.implement(handler).pipe(
Implementation.provide(ReplicaDb))`. It reads as `Effect.provide(layer)`
around the handler, but the layer is built once by each execution worker
that runs the handler, as it starts, and released when it has stopped. A
coordinator builds none, and a worker given `pool` only those of its pool.
The handler sees the layer's services before the worker's; what the layer
requires, and its build error, become that worker's. One layer value given
to several implementations, or also around the worker, is one instance per
worker; a layer made by calling a function twice is two. Under Neem the
instance is the thread's: the pools of a group share it. Sharing follows
Effect's memoization, by the layer and not by what it is fed: one `Db` layer
given to two implementations with a configuration layer each is one `Db`,
built from the first, so use `Layer.fresh(Db)` for one each. The attempt's
own `Scope` and the span instrumentation opened around the handler are not
replaced by a layer's, so a handler that requires the parent span still
requires it of its worker. For a workflow the layer is its activities':
nothing is built for one without any. A handler that provides the layer
again inside itself builds another. A static workflow without activities
has nothing to implement.

## Schemas and handlers

Schemas are `effect/Schema`, decoding synchronously without services.
Handlers, clients and computed values see the schema's `Type`; the store holds
its encoded form, which must be JSON (`Schema.NumberFromString` is a number in
code, text in the store). The engine fails the attempt, or refuses the start,
when an encoded value is not JSON.

A task or activity handler is `(input, attempt) => Effect<Output, unknown, R>`,
given to the contract's `.implement`:

- `R` is the services it yields; the implementation carries it, the
  execution worker that runs it must provide them, and `Worker.execution`'s
  type requires it on the contract's pool. Each attempt gets its own `Scope`,
  so `Effect.acquireRelease` works directly.
- A failure or defect fails the attempt, which is retried under its policy.
- Interruption tells a handler to stop: cancellation, attempt timeout,
  shutdown or a lost claim. There is no signal argument; use
  `Effect.tryPromise` with its `AbortSignal` for Promise APIs.
  `attempt.stopReason` (`cancelled`, `timedOut`, `shutdown`, `claimLost`) is
  set before the interruption, so finalizers can read why.
- `attempt` carries `runId`, `nodeName`, `childKey`, `attemptNumber` (from 1,
  across retries) and `idempotencyKey`: one opaque string for every attempt
  of this work, manual retries included. Also `kind` (`task` / `activity`),
  `name`, `revision`, `attemptId`, `deliveries`, the run's `headers`, and
  `createdAt` / `availableAt` / `claimedAt` by the store's clock (claimed
  less available is the wait for a worker).

## Tasks

```ts
import { Task } from '@nmtjs/workflows'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

/** Formats text; the worker supplies it. */
export class Formatter extends Context.Service<
  Formatter,
  { readonly decorate: (text: string) => Effect.Effect<string> }
>()('content/Formatter') {}

export const Decorate = Task.make('content.decorate', {
  pool: 'content',
  input: Schema.String,
  output: Schema.String,
  retry: { attempts: 3, backoff: 'exponential', delay: '1s' },
  timeout: '30s',
})

// The handler, apart from the contract: only workers import this.
export const DecorateImplementation = Decorate.implement((text) =>
  Effect.flatMap(Formatter, (formatter) => formatter.decorate(text)),
)
```

`Task.make(name, options)`: `pool` (required, no default pool), `input`,
`output`, `retry`, `timeout` (one attempt; units `ms`, `s`, `m`, `h`, `d`),
`revision`, `error` (see below), `tags: (input) => Record<string, string>`
(every run of the contract, child runs too), `idempotency: (input) =>
unknown[]`, `unique` (a key function or `{ key, scope?, behavior? }`),
`title`, `description`. `retry.attempts` counts every attempt, the first
included; without `retry` the work runs once. A task name may not contain
`#`, which names a dynamic workflow's activities.

### Declared failures

`error: Schema.Union([CardDeclined, CardExpired])` (any `effect/Schema`,
usually `Schema.TaggedError` classes) on a task or an activity declares the
failures that are outcomes, not faults. A handler failure the schema takes
is not retried, is stored encoded under the run's `error.declared`, and
reaches callers typed: a dynamic body's `d.key(...)` fails with it (even
under `onFailure: 'block'`; it never blocks), so `Effect.catchTags` works,
and `C.wait` / `C.run` fail with it. A static step failing with one fails
the run. Any other failure follows the retry policy as before.

## Static workflows

`StaticWorkflow.make(name, options, body)` takes the task options except
`retry`, plus `uses` (the tasks and workflows its steps start) and
`activities` (steps private to it, `Activity.make({ input, output, error?,
retry?, timeout?, tags?, title?, description? })`), both by key; `tags` tag
the activity's runs in a dynamic workflow. Its `timeout` limits the
whole run (`RunTimeout`), counted from creation or the last manual retry and
enforced by a coordinator sweep. The body is a generator run once, at
declaration: `w` has a handle per key, each call describes a step named
after the key, and `yield*` places it and returns a `Ref` to its output. The
body returns the result, computed from references. `.implement(handlers)`
gives the activities' handlers, by key.

```ts
import { Activity, StaticWorkflow } from '@nmtjs/workflows'

export const Prepare = StaticWorkflow.make(
  'content.prepare',
  {
    pool: 'content',
    input: Schema.Struct({ text: Schema.String }),
    output: Schema.Struct({ text: Schema.String }),
    uses: { decorate: Decorate },
    activities: {
      clean: Activity.make({ input: Schema.String, output: Schema.String }),
    },
  },
  function* (w) {
    const clean = yield* w.clean({
      input: Effect.map(w.input, ({ text }) => text),
    })
    const decorated = yield* w.decorate({ input: clean })
    return Effect.map(decorated, (text) => ({ text }))
  },
)

export const PrepareImplementation = Prepare.implement({
  clean: (text) => Effect.succeed(text.trim()),
})
```

Steps (`w` in the body, `p` in `cases` / `members`; `key` is a key of
`activities` or `uses`):

| Call                     | Options                                                                                                 | Reference holds                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `w.key(opts)`            | `input`, `name?`; `retry?`, `timeout?` for an activity or task; `cancellation?` for a workflow          | the activity's, task's or child's output      |
| `w.key.map(opts)`        | `item` (schema), `items`, `input: (item, index) => Effect`, `concurrency?`, `name?`, the policies above | `{ items: { item, index, runId, output }[] }` |
| `w.branch(name, opts)`   | `select`, `cases: (p) => ({ case: p.key(...) })`                                                        | the union of case outputs                     |
| `w.parallel(name, opts)` | `members: (p) => ({ member: p.key(...) })`                                                              | `{ [member]: member output }`                 |
| `p.key(opts)`            | as `w.key`, without `name`                                                                              |                                               |

Every step and case also takes `title` / `description` (presentation only;
an activity's own labels are its steps' unless the step gives others).
`w.input` is the workflow input's `Ref`.

- `input` is the value the activity or target receives. Always pass it:
  `{ input: w.input }` when the step takes the workflow input.
- A step is named after its key; a key placed more than once takes `name`
  for its other steps. `input`, `branch` and `parallel` are not keys a
  contract may use, and a key no step places is refused.
- Activities run on the execution workers of the workflow's pool, as
  attempts of the workflow's run. Make it a task when it needs another pool,
  reuse across workflows or a run of its own.
- `retry` / `timeout` on a step or map replace the activity's or task's
  policy whole, per item for a map: N failing items can make N × `attempts`
  calls.
- Branch: `select` runs once per run and the choice is stored; a case is one
  activity, task or child workflow.
- Parallel and maps wait for every member/item; a failure does not stop
  siblings, and the step fails after all settle. Maps are of tasks and
  workflows, not activities. A map's `items` is computed once and stored
  through `item`; `concurrency` must be a positive integer. An empty map
  completes with `{ items: [] }`.
- `cancellation: 'propagate'` (default) cancels the child with its parent;
  `'detach'` lets it run on.
- A multi-step case or member is a child workflow placed by key. Branches,
  parallels and maps do not nest; a failed step fails the run; no loops or
  `if` on run values (use `w.branch` or a dynamic workflow); no signals,
  events or timers inside a static run.

References are `Effect<A, never, Run>`. `input`, `items`, `select` and the
result take Effects over references: `Effect.map(w.input, f)`,
`Effect.all({ ... })`, `Effect.gen`, `Effect.succeed(constant)`. They run in
the coordinator and must be pure and synchronous: the only allowed
requirement is `Run`, the error type is `never`, waiting fails the step, and
they may run more than once. A value reads only the input and earlier steps.
Never branch on a `Ref` in the body: it is always truthy.

Build-time errors throw from the `make` calls and `.implement`: invalid or
duplicate node names (`input`, `__proto__`, `constructor`, `prototype` are
reserved), invalid or reserved keys, one key in both `activities` and
`uses`, a key no step places, a task name with `#`, a missing `yield*`,
references of another workflow, a map `concurrency` that is not a positive
integer, a versioned workflow using unversioned targets, and `.implement`
with a missing activity handler or one for no activity.

`Prepare.workflows` is the workflow with every child workflow it can start;
`Prepare.tasks` every task they can start. Workers compute the same from
their roots (`Worker.closure`), so these lists are for catalogs and checks.

## Dynamic workflows

`DynamicWorkflow.make(name, options)` declares a workflow whose steps are
decided as a run goes. Its body, given to `.implement`, is ordinary Effect
code, with loops, `if` and `Effect.all` on real values, that the coordinator
**replays from the start on every pass** against the run's stored
operations. Use it when what happens next depends on earlier results; use a
static workflow for a fixed graph or a map of thousands.

```ts
import { Activity, Durable, DynamicWorkflow } from '@nmtjs/workflows'

export const Document = DynamicWorkflow.make('docs.document', {
  revision: 'v1', // required
  pool: 'docs',
  input: Schema.Struct({ sections: Schema.Array(Section) }),
  output: Schema.String,
  uses: { draft: DraftSection }, // everything the body may start, each versioned
  activities: {
    assemble: Activity.make({
      input: Schema.Array(Schema.String),
      output: Schema.String,
    }),
  },
})

export const DocumentImplementation = Document.implement(
  { assemble: (drafts) => Effect.succeed(drafts.join('\n')) },
  // `.body` types the body from the contract, without annotations.
  Document.body(function* ({ sections }, d) {
    const drafts: string[] = []
    for (const section of sections) {
      const draft = yield* d.draft(section, { name: `draft:${section.id}` })
      drafts.push(draft.text)
      if (!draft.ok) yield* Durable.sleep(`cool-off:${section.id}`, '1h')
    }
    // Called once, so named after its key: `assemble`.
    return yield* d.assemble(drafts)
  }),
)
```

`.implement(handlers, body)` gives the activities' handlers and the body;
`.implement(body)` when it has no activities. A body is
`(input, d) => Effect`, or a generator through `Document.body`.

| Operation                                               | Gives                                                                              |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `d.key(input, { name?, retry?, timeout?, onFailure? })` | an activity's or task's output; on failure it blocks the run, or `OperationFailed` |
| `d.key(input, { name?, cancellation?, onFailure? })`    | a static or dynamic child workflow's output                                        |
| `Durable.sleep(name, '1h')`                             | `void`, the duration after first reaching it                                       |
| `Durable.now(name)`                                     | Unix ms when first reached, the same on every replay                               |
| `Durable.sleepUntil(name, at)`                          | `void`, at `at` (`Date` or Unix ms); a past time ends it at once                   |
| `d.input(family, key)`                                  | the value sent with `send`, however long it takes                                  |
| `d.input(family, key, { timeout: '7d' })`               | `{ _tag: 'Received', value }` or `{ _tag: 'TimedOut' }`                            |

A `d.key` call's operation is named after its key when `name` is omitted.
`Durable.sleep` and `Durable.now` need nothing of a contract, so a helper
may call them without `d`.

Options are the static workflow's (but the body) plus `revision`
(required), `inputs` (`{ family: Schema }`) and `onFailure` (`'block'` by
default): every target in `uses` must be versioned and appear once, at one
revision; a family is an identifier (`[a-zA-Z_$][\w$-]*`). An activity runs
as a run of a task of its own, `<workflow>#<key>`, pinned to the workflow's
revision. Serve `Document` as a root like any workflow.

### Operation names

The app chooses each operation's name, and **the name is its identity**.

- A replay finds a stored operation by name alone: done, it returns the
  stored output at once (the work never runs again); still open, that branch
  suspends; a new name opens a node.
- After the body stops and before anything is written, every operation the
  replay reached is compared with the node under its name: kind, target
  (name and revision) and encoded input. A difference, or a name reached
  twice in one replay, is `ReplayMismatch`: the replay is discarded and the
  run is `blocked` until code that replays it as stored is deployed under
  that revision and the run is resumed. A stored node is never changed to
  fit the code.
- Names are unique within a run (not across runs) and **stable for as long as
  runs of the revision are in flight, across deploys**. Build them from
  stable ids the run already holds, its input or earlier outputs:
  `` `draft:${section.id}` ``. Never from a changing list's index, a
  timestamp, a random value or anything read outside `d` and `Durable`. A
  key called once may keep its default name; put the round in a repeated
  one (`` `review:${id}:round-${n}` ``, with `n` counted from stored
  results). A key called twice without a `name` of its own asks for one name
  twice: `ReplayMismatch`.
- Names starting with `@` are the engine's (inputs are stored as
  `@family:key`), so `d.draft(section, { name: '@x' })` throws.
- Only operations the replay reaches are compared: a call the code no longer
  makes leaves its node unused, unnoticed. Renaming, removing or changing an
  operation that runs in flight have stored, or renaming or adding an
  activity, is a **new revision**, served beside the old one until its runs
  end. Keep the order of `uses` too: it is the order of the saved definition.

### Replay rules

- The body may require only `Durable` (a handler's service is a type error)
  and must be pure and synchronous: no clock (use `Durable.now`), no random,
  no I/O; side effects go in activities or tasks. Waiting on anything but
  its operations, a promise or `Effect.sleep`, fails the run.
- `Effect.all` / `Effect.forEach` with `concurrency` open several operations
  in one pass. A run whose body ended with abandoned operations still open
  ends once they are stopped.
- An operation whose work failed, retries spent, blocks the run by default;
  with `onFailure: 'fail'` it fails with `OperationFailed` (`operation`,
  `error`), which the body may catch; uncaught, that fails the run. See
  [Blocking and resuming](#blocking-and-resuming).
- Each pass replays everything the run has done: plan for tens or hundreds of
  operations per run, not thousands.
- `Client.retry` refuses a failed dynamic run (`RunNotRetryable`), since its
  body may have decided from the failure; use `restart`.

### Inputs

A body waits for a value from outside with `d.input(family, key)`; the app
sends it with the contract's `send`, by run id or by the unique key the run
holds, in its own transaction when it is in one:

```ts
const decide = (id: string, section: string, approved: boolean) =>
  Review.send({ unique: ['review', id] }, 'verdict', section, { approved })
// Receipt: { runId, input: '@verdict:<section>', receivedAt, duplicate }
```

- **Kept until read.** A value sent before the body reaches its input is
  stored and read when it gets there. Open an input together with the work
  that prompts it (`Effect.all`) so the wait exists as soon as anyone can
  answer.
- **First value wins.** The same value again answers with its receipt,
  `duplicate: true`; another fails with `InputRefused` (`reason: 'received'`).
- **A timeout is a deadline** from when the body first reaches the input; a
  value after it is refused (`closed`) even before a pass has noticed.
- **Refused otherwise:** `missing` (no run for the id or key), `other` (a run
  of another workflow, or of a revision not given; `found` names it),
  `ended` (ended or cancelling).
- **A receipt is storage, not processing**: the run reads the value when its
  body reaches the input, if it does.
- **Across revisions** pass every revision the sender may reach:
  `Client.send([ReviewV1, ReviewV2], to, family, key, value)`. The value's
  type is what all of them take; it is encoded in the commit by the run's own
  revision's schema, so schemas must be pure.
- Authorization and validation beyond the schema are the app's, before it
  sends.

### Blocking and resuming

A run that waits days for people should not end because one provider call
failed. Under `onFailure: 'block'` (the default; per call or on the
contract) work that failed with its retries spent blocks the run instead:
the body never sees the failure, other branches go on, and the run's status
is `blocked` until someone resumes it.

```ts
// After fixing the cause. A resume decided on an older view is refused.
yield * Client.resume(runId, { expectedVersion: run.version })
yield * Client.resume(runId, { blockers: ['publish:intro'] }) // only these
```

- Use `onFailure: 'fail'` where the body handles a failure itself (a
  fallback provider): a blocking operation never reaches its `catch`. A
  dynamic child's failure is one its body decided, so a call of a dynamic
  child always fails and may not block.
- Resume reruns the same work as the same run: completed work kept, a fresh
  retry budget, the operation's own limits, the same
  `attempt.idempotencyKey`. A mismatch-blocked run is replayed by the code
  deployed now and blocks again if it still does not match.
- A blocked child run is resumed by its own id, not through its parent.
- While blocked the run keeps its unique key, takes inputs and can be
  cancelled; its run timeout keeps counting and resume resets none of it.
- Refused: `RunNotBlocked`, `StaleRunVersion`, `BlockerNotResumable` (an
  operation that does not block it), `RunBusy` while anything under the work
  is still ending, so it never runs twice.
- What blocks is what the body waits on: an operation it let go of (a lost
  race) no longer blocks.
- A declared failure never blocks: the body gets it typed.
- Find blocked runs with `Client.list({ status: ['blocked'], rootRunId? })`.

## Client

A contract carries the calls on its own runs, typed by it; `Client.*` holds
the calls by run id alone, as an operator makes them, and the generic forms
of the contract's own. All are Effects requiring `Store`; none retries, and
any may fail with `StorageError`.

```ts
import { InMemory } from '@nmtjs/workflows'

// Nothing completes until workers serve the store; see Workers.
const program = Effect.gen(function* () {
  const run = yield* Prepare.start(
    { text: ' hello ' },
    { tags: { documentId: 'd1' }, idempotencyKey: ['prepare', 'd1'] },
  )
  return yield* Prepare.wait(run.id) // { text: 'Prepared: hello' }
}).pipe(Effect.provide(InMemory.layer()))
```

On the contract `C`:

- `C.start(input, options?)`: starts a run, or answers with the run its keys
  name; `Client.start(C, input, options?)` for code generic over contracts.
- `C.wait(runId, options?)`: waits for the run to end and has its output; a
  `failed` run fails it with `RunFailed`, a `cancelled` one with
  `RunCancelled`; a failure `C` declares fails it typed instead of
  `RunFailed`. A `blocked` run has not ended, so bound the wait with
  `Effect.timeout`. Never wait inside the transaction that started the run.
- `C.run(input, options?)`: `start`, then `wait`.
- `C.get(runId)` (decoded, `undefined` when missing), `C.list(filter?)`,
  `C.listSummaries(filter?)` (runs of `C`'s revision).
- `C.restart(runId, options?)`, `C.send(to, family, key, value)` (dynamic
  workflows) and `C.idempotencyKey(input)`: see below.
- `get`, `wait` and `restart` fail with `WrongRun` for a run of another task,
  workflow or revision.

Start options replace what the contract's builders give: `tags`,
`idempotencyKey`, `unique: { key, scope?, behavior? }`, and `startAt` (Unix
ms; the run exists at once and is worked from then). `headers` is a string
map (at most 8 KiB as JSON) kept with the run for instrumentation: not
compared by keys, not indexed, fixed for the run's life and copied to the
runs it starts; put a `traceparent` here, never in `tags`. `start` answers
with the decoded run, written in one commit with its command and saved
definition.

- Idempotency key: the same kind, name, revision and input answer with the
  holder; anything else fails with `IdempotencyConflict` (`runId`). Held for
  as long as the run exists.
- Unique key: `scope: 'active'` (default) holds it until the run ends,
  `'all'` while the run exists; `behavior: 'reject'` (default) fails with
  `RunConflict` (`runId`, `status`), `'join'` answers with the holder.
- `DefinitionConflict` when the contract differs from what is saved for
  its revision. A non-encodable input or throwing builder is a defect.
- Errors are tagged; handle them with `Effect.catchTag('RunConflict', ...)`.

Other calls:

- `C.send(runId | { unique, scope? }, family, key, value)`, or
  `Client.send(C | [revisions], ...)`: an input for a dynamic run, see
  [Inputs](#inputs). Fails with `InputRefused` (`reason`, `input`, `runId?`,
  `found?`).
- `Client.resume(runId, { expectedVersion?, blockers? })`: unblocks a blocked
  dynamic run, see [Blocking and resuming](#blocking-and-resuming).

- `Client.cancel(runId)`: the run or `undefined`. A task run is cancelled at
  once; a workflow run becomes `cancelling` until its next coordination pass
  cancels what is in flight (detached children excepted). Handlers are
  interrupted.
- `Client.retry(runId, { expectedVersion? })`: reopens a failed root in place,
  rerunning only what failed with a fresh retry budget; keeps id, input, tags
  and keys. Fails with `RunNotFound`, `RunNotRoot`, `RunNotFailed`,
  `StaleRunVersion`, `RunConflict` or `RunBusy` (family still in flight).
- `C.restart(runId, startOptions?)`: a new root from an ended run's stored
  input, tags and unique key; `Client.restart(runId, { definitions,
  ...startOptions })` resolves the run to the contract with the same kind,
  name and revision, for a caller that restarts runs of several. The
  contract's `idempotency` builder still applies: pass a fresh
  `idempotencyKey` for a genuinely new run. Adds `RunNotTerminal`, and
  `WrongRun` on a contract or `UnknownDefinition` on `Client`.
- Reads by run id: `Client.get` (`{ run, nodes, children, attempts }` with
  payloads), `getDetail` (payload-free, with `childRuns`), `getNode`, `getFamily`,
  `list` / `listSummaries` (`{ runs, nextCursor? }`, newest first),
  `inspect` (`{ detail, definition }`); `getDetail` and `inspect` take
  `{ children: true }` to add `childDetails` (one level, with attempts),
  `getDefinition({ kind, name,
  revision })`. Filters: `kind`, `name`, `revision` (`null` = unversioned),
  `status`, `parentRunId` (`null` = roots), `rootRunId`, `tags`, `input`
  (JSON containment), `createdBefore`, `activeBefore`, `limit` (100),
  `cursor`. Records are stored JSON with Unix-ms times; `decodeRun(C, run)`
  types one, and throws `WrongRun` for a run of another contract.
- `Client.watch(runId, { pollIntervalMs?, wake?, debounceMs? })`: a `Stream` of
  `{ kind: 'run', status, error? }` ending with the final status; `wake`
  adds coarse, best-effort `{ kind: 'change' }` hints. A retried run needs a
  new watch.
- `listDeadCommands({ runId?, limit?, cursor? })` and
  `requeueDeadCommand(id)` (answers `boolean`). A command is dead after the
  store's `maxDeliveries` (20); the coordinator's reaper then fails its work.
- `deleteRun(runId)` (`{ deleted }`; `RunBusy` while in flight) and
  `pruneRuns({ olderThan, statuses?, batchSize? })` (`{ deleted }`) delete
  ended root families. Saved definitions are never deleted.
- `schedules.list()`, `schedules.trigger(name)`,
  `schedules.setEnabled(name, on)`; the last two fail with `UnknownSchedule`.

Run statuses: `queued`, `running`, `waiting`, `blocked` (dynamic runs only),
`cancelling`, then `completed`, `failed` or `cancelled`.

## Workers

Both workers run until interrupted and require `Store`. Both take **roots**
and **implementations**: `workflows` and `tasks` are roots, and every child
workflow and task a root can start is served with it, so a task is listed
only when runs of it are started on their own. `implementations` are what
`.implement` returned, one per contract with handlers. They are plain values,
not Effect layers: give the handlers' services to the worker instead.

```ts
import { Worker } from '@nmtjs/workflows'

const served = {
  workflows: [Prepare],
  implementations: [PrepareImplementation, DecorateImplementation],
}
// Throws unless every contract a root can start, and every schedule's
// runnable, has one implementation, and every pool a contract names is
// listed.
Worker.verify({ ...served, pools: ['content'] })

const workers = Effect.all(
  [
    Worker.coordinator({
      ...served,
      concurrency: 4,
      retention: { olderThan: '30d', statuses: ['completed'] },
    }),
    // Decorate runs here, so this worker requires Formatter.
    Worker.execution({ ...served, pool: 'content', concurrency: 8 }),
  ],
  { concurrency: 'unbounded', discard: true },
).pipe(
  Effect.provideService(Formatter, {
    decorate: (text) => Effect.succeed(`Prepared: ${text}`),
  }),
)
```

- `Worker.coordinator` advances workflow runs (inputs, selectors, results,
  settlement) and owns maintenance: `reaping` (30 s), `runTimeouts` (60 s),
  `schedules` + `scheduling` (1 s), `retention: { olderThan, statuses? }`.
  Each sweep takes `everyMs` / `batchSize`; `false` turns reaping or run
  timeouts off. A deployment needs at least one coordinator.
- `Worker.execution` runs task and activity handlers, of one `pool` or of all
  given; its type requires exactly the services those handlers'
  implementations carry. Provide them to the worker Effect.
  `cleanupTimeoutMs` (5,000) bounds an interrupted handler; an overrun fails
  the worker with `CleanupTimeout` so the process is replaced.
- Both take `concurrency` (1, per worker, not deployment-wide), `leaseMs`
  (30,000; renewed every third) and `pollMs` (250). Store hints wake idle
  workers early; polling is the guarantee.
- A contract served without its implementation is silent: its queued
  commands wait. Run `Worker.verify({ workflows, tasks, implementations,
  schedules?, pools? })` once at startup with everything a deployment
  serves; it also refuses an implementation given twice, one for a contract
  no root reaches, and anything `.implement` did not return.
- `Worker.serve({ workflows, tasks, implementations, schedules?,
  coordinator?, execution? })` runs a coordinator and an execution worker of
  every pool in one Effect, after `Worker.verify`: for tests and
  single-process apps. Stopped over a handler that outlives its cleanup, it
  fails with `CleanupTimeout`. `Worker.closure({ workflows, tasks })` lists every
  contract the roots can start.
- Storage failures of one command or sweep are logged and retried; a worker
  fails with `StorageError` only before it holds anything.
- Tracing, metrics and logs of runs are the application's: see
  [Instrumentation](#instrumentation).

## Instrumentation

The engine emits no spans or metrics, and logs only its own failures; the
application plugs in whatever tracer and metrics it uses. Two pieces:

**Headers**: an opaque `Record<string, string>` kept with a run
(`C.start(input, { headers })`). Rules:

- Never compared by idempotency or unique keys: a keyed start repeated with
  other headers joins the run, which keeps its own (`created: false`).
- Fixed for the run's life (retry, reopen, resume keep them); runs a step
  starts are created with their parent's, so a family shares one context.
- Schedule fires have none; `restart` gets what its own start gives, not the
  old run's.
- Strings only, at most 8 KiB as JSON; otherwise the start is a defect and
  writes nothing. Not an index: a per-run `traceparent` goes here, never in
  `tags`.
- Handlers read them as `attempt.headers` (`{}` when none), with no hooks.

**`Instrumentation`**: a `Context.Reference`, no-op by default, with three
optional hooks. Provide it with `Layer.succeed(Instrumentation, { ... })`
where each hook runs: the client's process for `start`, execution workers for
the others.

| Hook                            | Runs                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `start(request, next)`          | around every `start` / `restart`; `next(headers)` makes the start, `Started.created`  |
| `handler(attempt, run)`         | around each handler, in the handler's fiber: a span opened here parents the handler's |
| `attemptEnded(attempt, result)` | once per delivery of an attempt that began, after its worker is done; `Effect<void>`  |

`AttemptResult` is `{ kind: 'settlement', execution: 'completed' | 'failed' |
'timedOut', settlement: 'settled' | 'retrying' | 'stale', error? }`, `{ kind:
'stopped', reason: 'cancelled' | 'claimLost' | 'shutdown' }` or `{ kind:
'error', error: 'storage' | 'cleanupTimeout' | 'defect', cause }`. `failed`
with `settled` means no retry follows, not that the run ended.

`attempt` also carries `kind` (`task` / `activity`), `name` (the task, or the
activity's workflow), `revision`, `attemptId`, `deliveries`, and
`createdAt` / `availableAt` / `claimedAt` by the store's clock: claimed minus
available is the wait for a worker (a retry's backoff is not counted).

```ts
import type { Headers } from '@nmtjs/workflows'
import { Instrumentation } from '@nmtjs/workflows'

const traceparent = (span: Tracer.Span) =>
  `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`
const parentOf = ({ traceparent }: Headers) => {
  const [, traceId, spanId, flags] = traceparent?.split('-') ?? []
  return traceId && spanId
    ? Tracer.externalSpan({ traceId, spanId, sampled: flags === '01' })
    : undefined
}
const attempts = Metric.counter('workflow_attempts')

export const Tracing = Layer.succeed(Instrumentation, {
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

// API process: Layer.mergeAll(storeLayer, Tracing, otlpLayer)
// Worker:      Worker.execution({ ...served }).pipe(Effect.provide(Tracing))
// Neem:        layer: (ctx) => Layer.mergeAll(handlerServices(ctx), Tracing)
```

- Hooks are trusted middleware: `start` and `handler` must run their
  continuation once and return what it gave. A `handler` hook that fails or
  throws fails the attempt as the handler would. `attemptEnded` failures are
  logged and ignored; it runs before the worker frees the slot, so keep it
  non-blocking (buffer exports).
- The `handler` span ends with the handler, before settlement: read
  `attempt.stopReason` there for why it was stopped; `retrying` / `stale`
  reach only `attemptEnded`.
- Keep metric labels bounded (name, kind, outcome; never run ids).
- For long dynamic families, prefer a span link to `parentOf(...)` over a
  parent, so one trace does not span days.
- Not covered: coordination passes, run-level events (a run ended) and
  backlog; read those from the store or `Client`.

## Schedules

```ts
const Nightly = schedule({
  name: 'content.nightly',
  runnable: Prepare,
  input: { text: 'nightly' },
  cron: '0 2 * * *',
  timeZone: 'Europe/Berlin',
})
```

Exactly one of `cron` or `every` (`'15m'`); optional `timeZone` (stored;
defaults to the process zone), `tags`, `enabled`, `immediately`. Give the
deployment's complete list to `Worker.coordinator({ schedules })`: it
reconciles the stored schedules to that list, **removing any other**, then
fires due slots once across coordinators. Missed slots are skipped. Omitting
`schedules` leaves stored schedules alone. Every store supports schedules.

## Revisions

Without `revision`, a run is identified by name and runs whatever code is
deployed when a command is claimed. A `revision` (an opaque non-empty string)
pins a run, and everything it starts, to that code: work is routed by kind,
name and revision, and unversioned code never runs versioned runs or the
reverse. A versioned workflow may use only versioned targets, and a dynamic
workflow must have a revision. Which revision new runs get is decided by the
contract code starts.

- Starting a run saves its graph (`graphHash`, SHA-256 of step names, kinds
  and order) and, for versioned runs, a manifest of target revisions.
  Changing the graph or a target revision under a saved revision fails with
  `DefinitionConflict`; handler, schema and policy changes are not detected.
- A revision no worker serves leaves its commands queued untouched and its
  runs untimed until it is served again. Runs never move revision.
- A dynamic workflow's activities run as tasks of its definition, so
  renaming or adding one is a new revision.
- Deploy a new revision by serving both (each with its own contract and
  implementation), waiting until
  `Client.list({ name, revision: old, status: [active statuses] })` is empty,
  then removing the old code. Idempotency replays and `join` match only the
  same revision.

## Stores and inspector

A store is a `Layer` providing `Store`; clients and workers of a deployment
share one. `InMemory.layer({ maxDeliveries? })` is per build and not durable.
PostgreSQL: see [PostgreSQL](postgres.md).

```ts
import { NodeRedis } from '@effect/platform-node'
import * as Redis from '@nmtjs/workflows/redis'

const store = Redis.layer({ prefix: 'content:', maxDeliveries: 20 }).pipe(
  Layer.provide(NodeRedis.layer({ url })),
)
```

Redis/Valkey: the default prefix is `nmtjs:workflows:`; isolate deployments
by prefix. Run `maxmemory-policy noeviction`; durability is the server's
persistence and replication. No key expires: prune with coordinator
`retention` or `Client.pruneRuns`. Every key shares one hash tag, so a
cluster keeps the store in one slot. A failure during a script leaves its
outcome unknown: retry the high-level operation with the same identity.

`@nmtjs/workflows/inspector` imports no Node API. Serve
`serializeWorkflowGraph(contract)` / `serializeWorkflowCatalog({ workflows:
Root.workflows, tasks: Root.tasks })` for the deployed definitions and
`Client.inspect(runId)` for a run's saved graph; in the browser,
`renderWorkflowGraph(structure, presentation)` and
`nodeUnits(detail, nodeName)` join a step's children, attempts and child
runs. Child keys are `$self`, `case:<key>`,
`member:<key>` and `item:<index>`. When `definition.source` is `'observed'`,
no trustworthy graph exists for the run; do not fill one in from current code.

A dynamic (durable) run has no graph: serve `Client.inspect(runId, {
children: true })` and build its view in the browser with
`durableView(inspection)` (`undefined` for a static run):

- `operations`, in the order the run admitted them (an input sent early comes
  before the work it answers): task/workflow with `target`, `childRun`,
  `attempts`, `limits`, `blocked`; `sleep` with `until`; `now`; `input` with
  `family`, `key`, `until`, `receivedAt`, `readAt` and `state`: `waiting`,
  `buffered` (stored, not yet read), `received` (the body read it),
  `timedOut` or `cancelled`.
- `blockers` with advisory `actions`: `operation` (`resume`, `cancel`),
  `mismatch` (`resume` once matching code is deployed), `child` (resume the
  child by `childRunId`). `operation` and `mismatch` show only while the run
  is `blocked`; `child` shows while the parent is active, which may be
  `waiting` on that child. A cancelled or ended run shows none.
- Labels, journey order and progress are the app's, keyed by operation name;
  `readAt` says the body read an input, not that its effects committed.
- Re-read on `Client.watch(runId, { wake: true })` changes and periodically:
  hints are best-effort.

## Neem integration

Use three modules: a runtime declaration, a planner (main thread, no
application imports) and a worker loaded in every thread.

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
// workflows.planner.ts
import { defineWorkflowsPlanner } from '@nmtjs/workflows/neem'

export default defineWorkflowsPlanner(() => ({
  coordinator: { threads: 1, concurrency: 4 },
  pools: { content: { threads: 2, concurrency: 8 } },
}))
```

```ts
// workflows.worker.ts
import { defineWorkflowsWorker } from '@nmtjs/workflows/neem/worker'
import * as Postgres from '@nmtjs/workflows/postgres'

export default defineWorkflowsWorker({
  // The roots; every child workflow and task they start is served with them.
  workflows: [Prepare],
  // What their contracts' `.implement` returned.
  implementations: [PrepareImplementation, DecorateImplementation],
  schedules: [Nightly],
  store: () => Postgres.layer().pipe(Layer.provide(database)),
  layer: (ctx) => Layer.succeed(Formatter, formatter(ctx.logger)),
})
```

- The plan's `coordinator` and each pool take `threads` (1) plus the worker
  options above (`concurrency`, `leaseMs`, `pollMs`; `cleanupTimeoutMs` for
  pools; maintenance options for the coordinator). At least one pool is
  required, and every pool a contract names must be planned. Schedules
  belong to the worker, not the plan.
- `groups: { background: ['reports', 'exports'] }` runs those pools in one
  thread, `<runtime>:background:0`, instead of one each. Every pool stays a
  worker of its own under its own options; they share the thread's event
  loop, store and `layer`, and end together. A grouped pool takes no
  `threads`; the coordinator always has its own. Group pools whose handlers
  wait, not those that compute: a blocked event loop delays every pool's
  lease renewals.
- `ctx.data` is `{ role: 'coordinator', options, pools }` or
  `{ role: 'execution', serves: [{ pool, options }], pools }`: `serves` is
  the thread's own pools, `pools` every planned one.
- `store(ctx)` and `layer(ctx)` are called each time a thread starts,
  including dev reloads. Threads share runs only through a durable store;
  `InMemory.layer()` would give each thread its own.
- `layer` must provide the services every implementation carries, whatever
  pool runs it (the type requires it; optional when there are none). It may
  use the store and is built only in execution threads. Merge
  `Instrumentation` into it to instrument the thread's handlers.
- A layer given with `Implementation.provide` is built after them, in the
  execution threads of its implementation's pool, from the services of
  `layer`. A thread is ready once these are built; one that cannot build
  them fails to start and releases what it built.
- A thread starts only if `Worker.verify` accepts what is served, scheduled
  and planned. `Effect.log*` goes to `ctx.logger`.
- Stopping interrupts handlers, gives their commands back, then releases the
  handler services and the store, within Neem's stop deadline. A
  `CleanupTimeout` fails the thread without releasing services still in use.

### Keeping a pool's code to its threads

Every thread evaluates the worker module, so whatever it imports statically
loads in the coordinator and in every pool's threads, whatever runs there.
Contracts, static graphs and dynamic bodies are needed everywhere; handlers
and their services are not. To keep heavy ones to the threads that run them,
import them when they are first needed:

```ts
const ChatImplementation = Chat.implement((input) =>
  // Imported by the first attempt a thread runs.
  Effect.flatMap(
    Effect.promise(() => import('./chat.handler.ts')),
    ({ handler }) => handler(input),
  ),
).pipe(
  // Imported as a thread that runs the contract's pool starts, and only there.
  Implementation.provide(
    Layer.unwrap(
      Effect.map(
        Effect.promise(() => import('./llm.layer.ts')),
        ({ layer }) => layer,
      ),
    ),
  ),
)
```

- `implementations` stays the complete list, so `Worker.verify` and the type
  check of what `layer` provides are unchanged: the shim has the handler's
  type, and so its requirements.
- Services of one pool go in `Implementation.provide`, not in `layer`, which
  every execution thread builds. A thread of a group loads what each of its
  pools needs.
- Neem's default `deps` chunks follow dynamic imports, so the dependencies of
  such a module load with it. A `deps` group of the application's own needs
  `entriesAware: true` for that.
- In `neem dev`, an edit to a module a thread has not loaded yet restarts the
  runtime instead of patching it.

## Upgrading

### From 0.21

PostgreSQL's schema is generation 10: stop the workers and run
`Postgres.migrateFrom9` (see [PostgreSQL](postgres.md)). `Client` reads of a
run no longer wait for a commit under way. A `Store` implemented outside the
package provides `read`; `reading` makes it from a loader.

### From 0.20

Pools can share a Neem thread through the plan's `groups`. Two things
change for existing code:

- An execution thread's `ctx.data` has `serves`, an array of
  `{ pool, options }`, in place of `pool` and `options`. `role` and a
  coordinator's data are unchanged.
- `Worker.serve` interrupted over a handler that outlives its
  `cleanupTimeoutMs` fails with `CleanupTimeout` beside the interruption, as
  `Worker.execution` does.

### From 0.19

0.20 splits every declaration into a contract and an implementation; the
engine, the stores and what they hold are unchanged. Follow the README's
"Upgrading → From 0.19" table. In short:

- `task({ name, ..., handler })` becomes `Task.make(name, { ... })` plus
  `.implement(handler)`.
- `workflow({ name, ... }, body)` becomes `StaticWorkflow.make(name, {
  ..., uses, activities }, body)`: `w.task('step', T, opts)` /
  `w.workflow('step', W, opts)` become `uses: { step: T }` and
  `w.step(opts)`; `w.activity('step', { input, output, from, handler })`
  becomes `activities: { step: Activity.make({ input, output }) }`,
  `w.step({ input: from })` and the handler in `.implement({ step })`;
  `w.mapTask` / `w.mapWorkflow` become `w.key.map`; `p.task` / `p.workflow`
  / `p.activity` become `p.key`.
- `durable({ name, tasks, workflows, ... }, body)` becomes
  `DynamicWorkflow.make(name, { ..., uses })` plus `.implement(body)`:
  `d.task('op', T, input)` becomes `d.key(input, { name: 'op' })`, and
  `d.sleep` / `d.now` become `Durable.sleep` / `Durable.now`.
- `Client.start(C, ...)`, `Client.send(C, ...)` and `Client.restart(runId, {
  definitions: [C] })` become `C.start`, `C.send` and `C.restart` (the
  `Client` forms stay); watch-then-`get`-then-`decodeRun` becomes `C.wait`
  or `C.run`.
- Workers and `defineWorkflowsWorker` take roots plus `implementations`
  instead of every child and task listed.
- An outcome signalled by `onFailure: 'fail'` and an `OperationFailed`
  check becomes a declared `error` on the task or activity.

Runs in flight continue when each definition saves the same graph: give
each static step a key equal to its old name (or pass `name`), and list a
dynamic workflow's old `tasks` then `workflows`, in order, in `uses`, with no
activities; turning a started task into an activity is a new revision.

### From the Promise engine

`@nmtjs/workflows` up to `0.18.0-alpha.4` was a Promise engine
(`defineTask` / `implementTask`, `createWorkflowRuntimeClient`,
`/effect`, `/runtime`, Standard Schema, `lifecycle.signal`). Its code does not
carry over: follow the README's "Upgrading → From the Promise engine" tables
to 0.19's API, then "From 0.19", "From 0.20" and "From 0.21". Runs in flight are never converted: drain
and stop the old engine first. PostgreSQL then migrates schema generation 4,
which `0.18.0-alpha.4` installs, to 10 (`Postgres.migrateFrom4` or
`MIGRATION_FROM_4_SQL`, which refuse while runs or commands are in flight;
old runs stay unversioned); Redis starts empty.
