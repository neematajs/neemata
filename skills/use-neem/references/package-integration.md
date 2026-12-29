# Package Integration

Register runtime declaration files in `NeemConfig.runtimes`. Package helpers
supply their own defaults; the app owns its entry modules and resources.
Neem owns discovery, artifacts, lifecycle, env, proxying, health, and selection.

- `createWorkflowsRuntime({ ... })` from `@nmtjs/workflows/neem` directly
  creates a workflows declaration; the app supplies its planner and worker.
- `createEffectRuntime({ ... })` directly creates a declaration with the
  single-worker Effect planner. See [Effect applications](effect.md).
- For an entirely app-owned runtime, use `defineRuntime` from `@nmtjs/neem`;
  see [declaration rules](runtimes.md#discovery-and-declarations). Detailed
  worker/host authoring belongs in `build-neem-runtime`.
- Metrics supplies a controller plugin, not a runtime. Put
  `metrics(...)` from `@nmtjs/metrics/neem` in `plugins`; see [metrics](metrics.md).

## Workflows Runtime

```ts
// workflows.runtime.ts
import { createWorkflowsRuntime } from '@nmtjs/workflows/neem'

export default createWorkflowsRuntime({
  name: 'workflows',
  planner: './workflows.planner.ts',
  worker: { entry: './workflows.worker.ts' },
})
```

The planner describes deployment, not application contracts or clients.
It executes in Neem's host-runner thread; keep app imports in the worker.

```ts
// workflows.planner.ts
import { defineWorkflowsPlanner } from '@nmtjs/workflows/neem'

export default defineWorkflowsPlanner(() => ({
  coordinator: { threads: 1, concurrency: 4 },
  pools: { jobs: { threads: 2, concurrency: 1, cleanupTimeoutMs: 1_000 } },
}))
```

`defineWorkflowsPlanner` takes a zero-argument sync/async factory returning
`{ coordinator?, pools, groups? }`. At least one named execution pool is required, and
every pool a contract names must be planned. The coordinator and each pool
take `threads` (default 1, a positive integer) plus the options of the worker
they run, passed through unchanged: `concurrency` (1), `leaseMs` (30,000) and
`pollMs` (250) for both, `cleanupTimeoutMs` (5,000) for pools, and the
maintenance options (`reaping`, `runTimeouts`, `scheduling`, `retention`) for
the coordinator. Concurrency is per thread, not cluster-wide. The plan is
copied to threads as data, so schedules belong to the worker. Neem names the
threads `<runtime>:coordinator:<n>` and `<runtime>:execution:<n>`. Readiness
needs one ready thread of the coordinator, of every pool and of every group:
`/ready` is 503 while the only thread of one pool is being replaced.

`groups: { background: ['reports', 'exports'] }` runs those pools in one
thread, `<runtime>:background:0`, to save the memory of a thread each. Every
pool keeps its own options and its own claiming; the pools of a group share
the thread's event loop, store and `layer`. A grouped pool takes no
`threads`, and the coordinator always has threads of its own.

### Worker

`defineWorkflowsWorker` from `@nmtjs/workflows/neem/worker` (requires the
`@nmtjs/effect` and `effect@^4.1.4` peers) takes
`{ workflows?, tasks?, implementations?, schedules?, store, layer? }`:

- `workflows` / `tasks` are the roots, as contract arrays: every child
  workflow and task a root can start is served with it, so a task is listed
  only when runs of it are started on their own.
- `implementations` are what the contracts' `.implement` returned, one per
  contract with handlers. A root or implementation listed twice counts once.
- `schedules` is the deployment's complete list. Coordinators reconcile the
  stored schedules to it, removing any other; omitted, they are left alone.
- `store(ctx)` returns a `Layer` providing `Store`. Every thread builds its
  own, so threads share runs only through a durable store (PostgreSQL or
  Redis); `InMemory.layer()` is per thread.
- `layer(ctx)` returns a `Layer` of the handlers' services; it may require
  `Store`. Its type must cover the services every implementation carries,
  whatever pool runs it; it is optional only when they need none. It is
  built only in execution threads.
- A layer an implementation was given with `Implementation.provide` is its
  handlers' alone. An execution thread builds those of its pools after
  `store` and `layer`, from their services, and is ready only once they are
  built: one that cannot build them fails to start, and releases what it
  built.
- Both are called each time a thread starts, including dev reloads in the
  same thread. `ctx.data` names the `role` (`'coordinator' | 'execution'`)
  and every planned pool as `pools`. A coordinator's also carries its
  `options`; an execution thread's carries `serves`, a `{ pool, options }`
  for each pool it runs: one, or those of its group. `ctx.logger` receives
  `Effect.log*`.
- Every thread evaluates this module, coordinators too, so its static imports
  load in all of them. Keep a pool's heavy handlers and services to the
  threads that run it by importing them lazily: a handler that does
  `Effect.promise(() => import('./handler.ts'))` on its run, and
  `Implementation.provide(Layer.unwrap(...))` around an imported layer. The
  list of implementations stays complete, and Neem's default `deps` chunks
  follow dynamic imports.

```ts
// workflows.worker.ts
import { NodeRedis } from '@effect/platform-node'
import { Task } from '@nmtjs/workflows'
import { defineWorkflowsWorker } from '@nmtjs/workflows/neem/worker'
import * as Redis from '@nmtjs/workflows/redis'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'

// The contract; app code that starts runs imports it, usually from a module
// of its own.
const Normalize = Task.make('normalize', {
  pool: 'jobs',
  input: Schema.String,
  output: Schema.String,
})

// The handler: only the worker imports it.
const NormalizeImplementation = Normalize.implement((input) =>
  Effect.succeed(input.trim()),
)

export default defineWorkflowsWorker({
  tasks: [Normalize],
  implementations: [NormalizeImplementation],
  store: () =>
    Redis.layer({ prefix: 'jobs:' }).pipe(
      Layer.provide(NodeRedis.layer({ url: process.env.REDIS_URL! })),
    ),
})
```

A thread starts only if `Worker.verify` accepts the definition with the
planned pools and schedules: a contract a root or schedule can start without
an implementation, an implementation given twice or for a contract no root
reaches, two contracts of one name and revision, and undeclared pools fail
startup before anything is acquired.

On stop, Neem interrupts the thread: handlers are interrupted and their
commands given back for redelivery, coordinator passes under way finish, then
the handler services and the store are released. A handler that outlives its
pool's `cleanupTimeoutMs` fails the thread with `CleanupTimeout` so Neem
replaces it; services are not released under a running handler. A requested
stop is also bounded by Neem's own
[`lifecycle.stopTimeout`](cli.md#start-failure-and-shutdown).

This helper owns the coordinator/execution workers and readiness; it is built
on `defineEffectWorker` from `@nmtjs/effect`, whose application-owned
`main(ready)` API is for other Effect services.

## Store Ownership

Acquire store clients inside the worker's `store` layer, never in
`neem.config.ts` or at module level: the layer is released with the thread.

- Redis/Valkey: `@nmtjs/workflows/redis` runs on Effect's `Redis` service,
  e.g. `NodeRedis.layer` from `@effect/platform-node`. Threads of one
  workflows runtime share a `prefix`; isolate independent runtimes with
  distinct prefixes. Use `maxmemory-policy noeviction`. A failure while a
  script is in flight leaves its outcome unknown; retry the high-level
  operation with the same idempotency identity.
- PostgreSQL: `Postgres.layer()` over an Effect `SqlClient` (`@effect/sql-pg`),
  optionally with `PostgresPg.notifications` for hints. The app owns
  migrations; run `Postgres.verify` at startup. See the workflows package
  README for the transaction and schema contracts.
