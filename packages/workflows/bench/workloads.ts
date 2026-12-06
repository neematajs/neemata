import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import { Activity, StaticWorkflow, Task } from '../src/index.ts'

/** What every step of every workload reads and writes. */
export const Count = Schema.Struct({ n: Schema.Number })
export type Count = typeof Count.Type

export const POOL = 'bench'

/** Items a map's task runs at once. */
export const MAP_CONCURRENCY = 16
export const PARALLEL_MEMBERS = 8
export const CHILD_WORKFLOWS = 20

/** The workflows declared below, by the name the harness starts them. */
export type Workload = 'sequential' | 'tasks' | 'parallel' | 'map' | 'children'

/** Handler calls one run of a workload makes when nothing is retried. */
export function handlerCalls(workload: Workload, input: Count) {
  switch (workload) {
    case 'sequential':
    case 'tasks':
      return 5
    case 'parallel':
      return PARALLEL_MEMBERS
    case 'map':
      return input.n
    case 'children':
      return CHILD_WORKFLOWS * 3
  }
}

/**
 * Handler calls since the last `expect`, counted in the process. The last
 * handler of a batch is the earliest moment its runs can have ended, so a
 * harness waits for it here and reads the store only after: nothing polls the
 * store while the engine under measurement works.
 */
export const calls = (() => {
  let count = 0
  let target = Infinity
  let reached = () => {}
  return {
    get count() {
      return count
    },
    hit() {
      count += 1
      if (count === target) reached()
    },
    /** Resets the count; the promise resolves at the `total`th call. */
    expect(total: number) {
      count = 0
      target = total
      return new Promise<void>((resolve) => {
        reached = resolve
        if (total === 0) resolve()
      })
    },
  }
})()

export function items(count: number): Count[] {
  return Array.from({ length: count }, (_, n) => ({ n }))
}

// Handlers do no work, so what is measured is the engine.
const step = ({ n }: Count) =>
  Effect.sync(() => {
    calls.hit()
    return { n: n + 1 }
  })

// Every activity of the workloads is this one, placed under its own name.
const activities = {
  step: Activity.make({ input: Count, output: Count }),
}
const handlers = { step }

export const Increment = Task.make('bench.increment', {
  pool: POOL,
  input: Count,
  output: Count,
})

export const IncrementImplementation = Increment.implement(step)

export const Sequential = StaticWorkflow.make(
  'bench.sequential',
  { pool: POOL, input: Count, output: Count, activities },
  function* (w) {
    const a = yield* w.step({ name: 'a', input: w.input })
    const b = yield* w.step({ name: 'b', input: a })
    const c = yield* w.step({ name: 'c', input: b })
    const d = yield* w.step({ name: 'd', input: c })
    return yield* w.step({ name: 'e', input: d })
  },
)

export const Tasks = StaticWorkflow.make(
  'bench.tasks',
  {
    pool: POOL,
    input: Count,
    output: Count,
    uses: { increment: Increment },
  },
  function* (w) {
    const a = yield* w.increment({ name: 'a', input: w.input })
    const b = yield* w.increment({ name: 'b', input: a })
    const c = yield* w.increment({ name: 'c', input: b })
    const d = yield* w.increment({ name: 'd', input: c })
    return yield* w.increment({ name: 'e', input: d })
  },
)

export const Parallel = StaticWorkflow.make(
  'bench.parallel',
  { pool: POOL, input: Count, output: Count, activities },
  function* (w) {
    const fan = yield* w.parallel('fan', {
      members: (p) => ({
        m1: p.step({ input: w.input }),
        m2: p.step({ input: w.input }),
        m3: p.step({ input: w.input }),
        m4: p.step({ input: w.input }),
        m5: p.step({ input: w.input }),
        m6: p.step({ input: w.input }),
        m7: p.step({ input: w.input }),
        m8: p.step({ input: w.input }),
      }),
    })
    return Effect.map(fan, (members) => ({
      n: Object.values(members).length,
    }))
  },
)

/** One `Increment` run for each of `n` items. */
export const MapTask = StaticWorkflow.make(
  'bench.map',
  {
    pool: POOL,
    input: Count,
    output: Count,
    uses: { items: Increment },
  },
  function* (w) {
    const mapped = yield* w.items.map({
      item: Count,
      items: Effect.map(w.input, ({ n }) => items(n)),
      input: (item) => Effect.succeed(item),
      concurrency: MAP_CONCURRENCY,
    })
    return Effect.map(mapped, ({ items }) => ({ n: items.length }))
  },
)

export const Child = StaticWorkflow.make(
  'bench.child',
  { pool: POOL, input: Count, output: Count, activities },
  function* (w) {
    const a = yield* w.step({ name: 'a', input: w.input })
    const b = yield* w.step({ name: 'b', input: a })
    return yield* w.step({ name: 'c', input: b })
  },
)

/** A parent that starts `CHILD_WORKFLOWS` runs of `Child` at once. */
export const Children = StaticWorkflow.make(
  'bench.children',
  {
    pool: POOL,
    input: Count,
    output: Count,
    uses: { children: Child },
  },
  function* (w) {
    const mapped = yield* w.children.map({
      item: Count,
      items: Effect.succeed(items(CHILD_WORKFLOWS)),
      input: (item) => Effect.succeed(item),
    })
    return Effect.map(mapped, ({ items }) => ({ n: items.length }))
  },
)

export const workloads = {
  sequential: Sequential,
  tasks: Tasks,
  parallel: Parallel,
  map: MapTask,
  children: Children,
} satisfies Record<Workload, unknown>

/** What the workers of the benchmark serve: every workload, each once. */
export const served = {
  workflows: [Sequential, Tasks, Parallel, MapTask, Child, Children],
  tasks: [Increment],
  implementations: [
    Sequential.implement(handlers),
    Parallel.implement(handlers),
    Child.implement(handlers),
    IncrementImplementation,
  ],
}
