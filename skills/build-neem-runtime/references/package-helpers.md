# Package Runtime Helpers

Package helpers map application configuration to Neem's declaration, planner,
and worker contracts. Keep shared types/helpers separate from executable entry
modules, and keep package-owned entry defaults as published module specifiers.
Choose a helper's call shape deliberately: both presets below are
declaration functions made by `createRuntime`; a helper that needs arguments
can instead be a factory returning one.

## Workflows: role-based planning over the Effect worker preset

`@nmtjs/workflows/neem` exports `createWorkflowsRuntime`,
`defineWorkflowsPlanner` and the plan types (`WorkflowsPlan`,
`CoordinatorPlan`, `PoolPlan`, `WorkerData`). The worker helper is a
separate entry, `@nmtjs/workflows/neem/worker`, so that a planner loads no
Effect runtime. There is no host entry: the runtime uses Neem's default host.

`createWorkflowsRuntime` is `createRuntime({})`: a declaration function that
takes the declaration directly, with no package defaults:

```ts
import { createWorkflowsRuntime } from '@nmtjs/workflows/neem'

export default createWorkflowsRuntime({
  name: 'jobs',
  planner: './workflows.planner.ts',
  worker: { entry: './workflows.worker.ts' },
})
```

The planner module can default-export this:

```ts
import { defineWorkflowsPlanner } from '@nmtjs/workflows/neem'

export default defineWorkflowsPlanner(() => ({
  coordinator: { threads: 1 },
  pools: {
    default: { threads: 2, concurrency: 4 },
    slow: { threads: 1, concurrency: 1 },
  },
}))
```

`defineWorkflowsPlanner(factory: () => WorkflowsPlan | Promise<WorkflowsPlan>)`
calls a zero-argument factory, not a callback receiving Neem context. It runs
in the host runner, without loading application declarations, and returns
`defineRuntimePlanner<undefined, WorkerData>(...)`.

- `WorkflowsPlan` has optional `coordinator`, required named `pools` and
  optional `groups`. At least one pool and nonempty pool names are required;
  a `schedules` field on the coordinator is rejected, since schedules are
  worker declarations.
- `groups` is `Record<string, readonly string[]>`: a thread name and the
  pools that share that thread. The planner rejects a group that names an
  undeclared pool, a pool placed twice, a grouped pool that sets `threads`,
  an empty group, and a name that is empty, contains `:`, or is
  `coordinator` or `execution`.
- `CoordinatorPlan` / `PoolPlan` are `threads` (1, a positive integer) plus
  the engine worker's options, passed through unvalidated: each worker checks
  its own options when it starts. Defaults are the engine's.
- The planner emits the worker groups `coordinator` and `execution`, one
  data entry per thread, and one more group of one entry for each of the
  plan's `groups`, under its name. Every entry carries `role` and all planned
  `pools`. A coordinator entry carries its `options`; an execution entry
  carries `serves`, a `{ pool, options }` for each pool the thread runs: one
  for a pool's own thread, several for a group's. Pool names select which
  handlers a thread runs, not separate Neem worker artifacts.
- Name is the trimmed explicit `name`, otherwise the nearest nonempty
  `package.json#name` walking upward. Duplicate names fail resolution.
- Project `runtimes` entries are files, directories, globs, or negated globs
  relative to the config file. Directories use `neem.runtime.ts`, `.mts`,
  `.js`, `.mjs` in that order. Positive entries matching nothing fail.

## Workflows: worker definition and resource ownership

`defineWorkflowsWorker<const L extends AnyImplementation = never>`
takes `{ workflows?, tasks?, implementations?, schedules?, store, layer? }`
and returns `defineEffectWorker(...)` from `@nmtjs/effect/neem/worker`, so
it is a marked `NeemRuntimeWorker<WorkerData, undefined>` loaded inside each
thread.

- `store: (ctx) => Layer<Store, unknown>` and
  `layer: (ctx) => Layer<Services, unknown, Store>` are called with
  `NeemRuntimeWorkerContext<WorkerData, undefined>` on every thread start,
  including dev reloads. `layer`'s type must provide the services every
  implementation carries, whatever pool runs it; it is optional only when
  there are none, and is built only in execution threads.
- `workflows` and `tasks` are roots: every child workflow and task they can
  start is served with them. `implementations` are what the contracts'
  `.implement` returned; each thread takes the programs of its role and
  pools from them.
- Before acquiring anything, the thread deduplicates roots and
  implementations and runs `Worker.verify` with the planned `pools` and the
  schedules: a contract a root or schedule can start without an
  implementation, an implementation given twice or for a contract no root
  reaches, conflicting contracts of one name and revision, and undeclared
  pools fail startup. Worker data without a `role` (no workflows planner) is
  rejected.
- A coordinator thread runs `Worker.coordinator` with the plan's options and
  the schedules; an execution thread runs one `Worker.execution` for each
  pool in `serves`, side by side, and ends when any of them fails, keeping
  what the others failed with as they stopped. A coordinator never builds
  `layer`.
- An execution thread also builds the layers the implementations of its
  pools were given with `Implementation.provide`, in the thread's scope, after
  `store` and `layer` and with their services, and signals readiness only
  after that. A failed build fails startup and releases what was built.
- `Effect.log*` is routed to `ctx.logger` around everything the thread runs,
  layer construction included.
- Stop interrupts the worker: handlers are interrupted and their commands
  given back, then handler services and the store are released in a scope
  the helper owns. When the worker fails with `CleanupTimeout`, those layers
  are deliberately not released, because a handler still running may use
  them; the thread fails and Neem replaces it. On a thread of several pools
  that holds for a handler of any of them, and keeps the layers of all.

`cleanupTimeoutMs` sets the engine's per-handler cleanup deadline. It cannot
extend Neem's stop deadline (`lifecycle.stopTimeout`, default 15,000 ms). Keep the package deadline
and the outer thread deadline distinct.

## Effect: a declaration function and supervised application

`createEffectRuntime` from `@nmtjs/effect` is already the declaration function
returned by `createRuntime({ planner: '@nmtjs/effect/neem/planner' })`.
Pass declaration options directly; do not call it with no arguments first.

```ts
import { createEffectRuntime } from '@nmtjs/effect'

export default createEffectRuntime({
  name: 'service',
  worker: { entry: './neem.worker.ts' },
})
```

The default planner is a marked planner returning `workers: [{}]`, with no
host options. A user planner overrides it through declaration layering. The
preset supplies no custom host, application worker, or transports; a default
planner is itself a useful declaration default even for a host-free package.

`@nmtjs/effect/neem/worker` exports `defineEffectWorker`, `EffectApplication`,
and `Ready`. `defineEffectWorker<R, EL, EM, Data = unknown>(create)` accepts a
synchronous callback from `NeemRuntimeWorkerContext<Data, undefined>` to
`EffectApplication<R, EL, EM>`, returning
`NeemRuntimeWorker<Data, undefined>`:

- `layer: Layer.Layer<R, EL>` supplies the application services and must have
  its own dependencies provided.
- `main(ready): Effect.Effect<unknown, EM, NoInfer<R> | Scope.Scope>` runs the
  long-lived application. Acquire resources through the Layer or scoped main,
  not eagerly in `create`.
- `Ready` is `(upstreams?: readonly NeemRuntimeUpstream[]) => Effect.Effect<void>`.
  Execute this effect only after listeners/resources are ready. Omitted
  upstreams mean `[]`. Then keep main alive; successful completion before a
  requested stop is also failure.

```ts
import { defineEffectWorker } from '@nmtjs/effect/neem/worker'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

export default defineEffectWorker(() => ({
  layer: Layer.empty,
  main: (ready) =>
    Effect.gen(function* () {
      yield* ready()
      yield* Effect.never
    }),
}))
```

One supervised fiber owns the scoped main and provided Layer. `stop()`
interrupts and joins it, including finalizers; `finished` reflects its exit.
Pre-readiness failure rejects start; post-readiness failure reaches Neem via
`finished`. Background work must be composed into main or explicitly
supervised. The preset requires the `effect@^4.1.4` peer and does not
bridge Effect logging into `ctx.logger` automatically.

## Applying these patterns

Keep planner data cloneable and free of clients/functions. Keep worker
configuration, implementation loaders, and resource acquisition worker-local.
Use `NeemRuntimePlanner<Options, Data>` and
`defineRuntimePlanner<Options, Data>` for custom planners; keep the host's
options and worker's data types aligned with that plan. Use
`defineRuntimeWorker<Data, Definition>` for package-owned definitions.

A package helper may supply planner, host, worker, or build defaults when it
owns them; application-specific choices remain with the application. Use raw
`defineRuntime` when no package defaults are needed. Neem owns declaration
merging, build targets, thread lifecycle, env, health, proxy, and hooks; the
package owns its application protocol and resource cleanup.
