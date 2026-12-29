# Neem hosting

Runs the engine's workers as Neem worker threads: coordinators that advance
runs and do the engine's maintenance, and execution workers that run the
handlers of one pool each, in threads of their own or in a thread several
pools share. It is glue over `@nmtjs/effect`, the Neem preset
for supervised Effect applications, which owns the lifetime of every thread.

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
// workflows.planner.ts: the main thread; it loads no application code.
import { defineWorkflowsPlanner } from '@nmtjs/workflows/neem'

export default defineWorkflowsPlanner(() => ({
  coordinator: { threads: 1, concurrency: 4, runTimeouts: { everyMs: 30_000 } },
  pools: {
    billing: { concurrency: 8 },
    payments: { threads: 2, cleanupTimeoutMs: 1_000 },
    reports: { concurrency: 1 },
    exports: { concurrency: 2, leaseMs: 60_000 },
  },
  // One thread for both, not one each.
  groups: { background: ['reports', 'exports'] },
}))
```

```ts
// workflows.worker.ts: every thread, whatever its role.
import { defineWorkflowsWorker } from '@nmtjs/workflows/neem/worker'

export default defineWorkflowsWorker({
  // The roots; every child workflow and task they start is served with them.
  workflows: [Billing],
  // What their contracts' `.implement` returned.
  implementations: BillingImplementations,
  schedules: [NightlyBilling],
  store: () => Postgres.layer().pipe(Layer.provide(database)),
  layer: (ctx) => Layer.succeed(Payments, payments(ctx.logger)),
})
```

Register `./workflows.runtime.ts` in Neem's `runtimes`.

## The plan

`coordinator` and every pool take `threads` (1 when omitted) and the options
of the worker they run: `concurrency`, `leaseMs` and `pollMs` for both,
`cleanupTimeoutMs` for a pool, and for the coordinator what
`Worker.coordinator` takes for its maintenance (`reaping`, `runTimeouts`,
`scheduling`, `retention`). They are handed to the workers as they are, so an
option the engine adds is an option of the plan.

A plan is copied to the threads as data, so it holds settings only. The
schedules are contracts' and belong to the worker.

`groups` names the threads that several pools share, each with the pools it
runs: see [Pools that share a thread](#pools-that-share-a-thread). A pool of
a group takes no `threads` and is in that group only.

Neem names the threads `<runtime>:coordinator:<n>` and
`<runtime>:execution:<n>`, the pools of no group in the order they are
declared, and the thread of a group `<runtime>:<group>:0`. A group is
therefore not named `coordinator` or `execution`, and its name has no `:`.
Every pool a contract names must be declared; there is no default pool.

The runtime is ready while the coordinator, every pool and every group has a
thread that is. A pool of several threads therefore stays ready while Neem
replaces one of them, and one whose only thread failed makes `/ready` answer 503
until it is replaced.

## Pools that share a thread

A thread is an isolate that loads the whole application, and a pool that is
idle most of the time costs the memory of its thread all the same. The pools
of a group run in one thread instead:

- Each is still a worker of its own, which claims for that pool alone under
  its own `concurrency`, `leaseMs`, `pollMs` and `cleanupTimeoutMs`. A pool
  never takes the slots of another.
- They share the thread's event loop and its heap. Limits on concurrency
  are not limits on latency: a handler that holds the event loop holds up
  the handlers of every pool of the thread, and the renewals of their
  claims with them. A claim is renewed every third of its `leaseMs`, and
  one that is not renewed in time is delivered again. Group the pools whose
  handlers wait, not those that compute.
- They share one store and one `layer`, built once for the thread. What is
  sized for a thread, a database pool for one, serves the `concurrency` of
  every pool there: `ctx.data.serves` lists them with their options. A
  service that differs from pool to pool is given to its implementations
  with `Implementation.provide`, as a layer for each: one layer value given
  to implementations of several pools of the thread is one instance.
- They end together. A pool whose worker fails ends the thread, which
  interrupts the handlers of the others and gives their commands back. A
  handler of any of them that outlives its cleanup keeps the services of
  them all.

A group is one thread, and may be of one pool, which then only names its
thread. The coordinator always has threads of its own: what advances every
run shares an event loop with no handler.

## The worker

`store` and `layer` are called with Neem's worker context each time a thread
starts, which a development reload does again in the same thread. `ctx.data`
names the role, and for an execution thread the pools it runs with the
options of each, as `serves`: one entry, or one for each pool of its group.
`ctx.data.pools` is every pool of the plan. `ctx.logger` is the worker's
logger.

- `store` provides `Store` to the thread. Threads share runs only through a
  durable store: `InMemory.layer()` gives every thread a store of its own.
  Application code elsewhere reaches the same runs by providing the same
  layer to `Client`.
- `schedules` are the deployment's schedules, all of them. Every coordinator
  thread makes the stored schedules these as it starts, removing any other,
  and fires those that are due. Omitted, schedules are left alone.
- `workflows` and `tasks` are the roots: a task is listed only when runs of
  it are started on their own. `implementations` are what the contracts'
  `.implement` returned; every thread takes the programs of its role and
  pools from them.
- `layer` provides what the handlers require, and the type of the definition
  requires it to provide all of it: the services every implementation
  carries, whatever pool runs it. It may use the store, as handlers may. It
  is built only in the threads that run handlers.
- A layer given to an implementation with
  [`Implementation.provide`](../../README.md#services-of-a-handlers-own) is
  built after `layer`, with its services, in the threads that run that
  implementation's pool. A thread is ready once they are built: one that
  cannot build them fails to start, and releases what it built.

A thread starts only if `Worker.verify` accepts what is served with the
planned pools and the schedules, and its options are valid; nothing is
acquired before that. A root or an implementation listed twice counts once.

`Effect.log*` goes to `ctx.logger`: the engine's reports and the handlers' own
logs, annotations as fields and a cause as `err`.

## Stopping

Neem stops a thread, on shutdown and on a development reload, by interrupting
it: handlers are interrupted and their commands given back for another worker,
passes under way are finished, then the handler services are released, then
the store. Neem's stop deadline bounds all of it. A store whose database has
stopped answering is released only when its client gives up waiting: on
`@effect/sql-pg`, give the client `PostgresPg.stream` with a deadline well
inside Neem's (see [the PostgreSQL adapter](../postgres/README.md)).

A handler that does not end within its pool's `cleanupTimeoutMs` fails the
thread with `CleanupTimeout`, so Neem replaces it. The store and the handler
services are not released then: the handler is still running and may still
use them. Its command is delivered again when its lease ends.
