---
name: use-neemata
description: 'Use when answering questions or writing code for Neemata durable workflows and pubsub: Effect task, static workflow and dynamic (replayed) workflow contracts and their implementations, execution pools, revisions, the Client and Worker modules, instrumentation (tracing/metrics hooks and run headers), in-memory, PostgreSQL and Redis/Valkey stores, Neem workflow workers, and typed publish/subscribe channels.'
---

# Use Neemata

Neemata provides shared utilities (`common`), Effect application hosting
(`effect`), metrics, Neem worker hosting (`neem`), typed pubsub, durable
workflows, and Vite/Nuxt integration (`vite`, `nuxt`). Applications own their
RPC/HTTP APIs and dependency wiring.

- Workflows are Effect-only and contract-first: contracts (`Task`,
  `Activity`, `StaticWorkflow`, `DynamicWorkflow`), `Client`, `Worker` and
  `InMemory` come from `@nmtjs/workflows`; stores from
  `@nmtjs/workflows/postgres` and `@nmtjs/workflows/redis`. They require
  `effect@^4.1.4`.
- Pubsub is Effect-only: it imports from `@nmtjs/pubsub` and
  `@nmtjs/pubsub/RedisBroker`.
- Neem hosts workflows with `@nmtjs/workflows/neem` (runtime declaration and
  planner) and `@nmtjs/workflows/neem/worker` (the worker).
- Hosting an Effect application in Neem uses `@nmtjs/effect`; configuring and
  running Neem itself is covered by the `use-neem` skill.

## References

- [Workflows](references/workflows.md) - contracts and implementations,
  tasks, static workflow steps, references, dynamic workflows and operation
  names, handlers, pools, the client and contract methods, workers (roots
  and implementations), instrumentation (run headers, tracing and metrics
  hooks), schedules, revisions, Redis/Valkey, inspector, Neem integration
  and upgrading from 0.19 and from the Promise engine.
- [PostgreSQL](references/postgres.md) - the Effect SQL store, hints,
  transactions, schema generation 9, Drizzle and the migrations from
  generations 8, 7, 6 and 4.
- [PubSub](references/pubsub.md) - typed Effect channels, delivery semantics,
  errors and retrying, in-memory and Redis/Valkey brokers.
