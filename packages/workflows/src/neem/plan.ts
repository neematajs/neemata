import { createRuntime, defineRuntimePlanner } from '@nmtjs/neem'

import type { ExecutionOptions, MaintenanceOptions } from '../worker/index.ts'
import type { PoolOptions } from '../worker/pool.ts'

type Threads = {
  /** Worker threads; 1 when omitted. */
  readonly threads?: number
}

/**
 * The threads that advance runs and run the engine's maintenance. Neem
 * copies a plan to its threads as data, so it holds settings only: the
 * schedules themselves are declarations, with schemas and functions, and are
 * registered with the worker, which every thread loads for itself.
 */
export type CoordinatorPlan = Threads &
  PoolOptions &
  Omit<MaintenanceOptions, 'schedules'>

/**
 * The threads that run the handlers of one pool. A pool of a group takes no
 * `threads`: it runs on the group's thread.
 */
export type PoolPlan = Threads & PoolOptions & ExecutionOptions

/**
 * The deployment's thread layout. Declarations choose a pool by name; its
 * size and timing are decided here, per environment.
 */
export type WorkflowsPlan = {
  readonly coordinator?: CoordinatorPlan
  /** Every pool a declaration names, by name. */
  readonly pools: Readonly<Record<string, PoolPlan>>
  /**
   * Threads that several pools share, by name, each with the pools it runs.
   * A thread is an isolate that loads the whole application, which pools
   * that are mostly idle need not pay for one each. Only the thread is
   * shared, with its event loop and its services: every pool still claims
   * for itself, under its own options. A pool of no group has threads of
   * its own.
   */
  readonly groups?: Readonly<Record<string, readonly string[]>>
}

/** One pool a thread runs the handlers of, and the options of its worker. */
export type ServedPool = {
  readonly pool: string
  readonly options: Omit<PoolPlan, 'threads'>
}

/** What a worker thread is told: its role, and the pools that were planned. */
export type WorkerData = {
  /**
   * Every pool of the plan, whatever thread runs it: to refuse declarations
   * that name a pool no thread serves.
   */
  readonly pools: readonly string[]
} & (
  | {
      readonly role: 'coordinator'
      readonly options: Omit<CoordinatorPlan, 'threads'>
    }
  | {
      readonly role: 'execution'
      /** The pools this thread runs: one, or those of its group. */
      readonly serves: readonly ServedPool[]
    }
)

/** One entry of worker data for each thread of a plan. */
function replicate<Plan extends Threads>(
  label: string,
  { threads = 1, ...options }: Plan,
  data: (options: Omit<Plan, 'threads'>) => WorkerData,
): WorkerData[] {
  if (!Number.isInteger(threads) || threads < 1) {
    throw new Error(
      `Invalid workflows worker thread count for ${label}: expected positive integer, received ${threads}`,
    )
  }
  return Array.from({ length: threads }, () => data(options))
}

/**
 * The group of each pool that is in one. Neem names a thread after the key
 * its data is planned under, so a group's name is its thread's, and must not
 * be taken for another's.
 */
function grouped({ pools, groups = {} }: WorkflowsPlan) {
  const placed = new Map<string, string>()
  for (const [group, members] of Object.entries(groups)) {
    if (
      group === '' ||
      group.includes(':') ||
      group === 'coordinator' ||
      group === 'execution'
    ) {
      throw new Error(
        `Invalid workflows thread group name [${group}]: expected a name without ":" other than "coordinator" and "execution"`,
      )
    }
    if (members.length === 0) {
      throw new Error(`Workflows thread group [${group}] names no pool`)
    }
    for (const pool of members) {
      const config = Object.hasOwn(pools, pool) ? pools[pool] : undefined
      if (!config) {
        throw new Error(
          `Workflows thread group [${group}] names execution pool [${pool}], which is not declared`,
        )
      }
      const other = placed.get(pool)
      if (other !== undefined) {
        throw new Error(
          `Execution pool [${pool}] is placed twice, in thread groups [${other}] and [${group}]`,
        )
      }
      if (config.threads !== undefined) {
        throw new Error(
          `Execution pool [${pool}] runs on the thread of group [${group}]: it takes no thread count`,
        )
      }
      placed.set(pool, group)
    }
  }
  return placed
}

/** A Neem runtime of workflow workers; it names its planner and worker. */
export const createWorkflowsRuntime = createRuntime({})

/**
 * Decides the thread layout on the main thread, without loading application
 * code. Options are handed to the workers as they are: each worker checks
 * its own when it starts, before it acquires anything.
 */
export function defineWorkflowsPlanner(
  factory: () => WorkflowsPlan | Promise<WorkflowsPlan>,
) {
  return defineRuntimePlanner<undefined, WorkerData>(async () => {
    const plan = await factory()
    const pools = Object.keys(plan.pools)
    // Nothing is placed implicitly, so a layout without pools runs no handlers.
    if (pools.length === 0) {
      throw new Error(
        'Workflows planner must declare at least one execution pool',
      )
    }
    if (pools.includes('')) {
      throw new Error('Workflows execution pool requires a name')
    }
    // Types rule it out; an untyped plan gets this instead of a failed copy.
    if (plan.coordinator && 'schedules' in plan.coordinator) {
      throw new Error(
        'Workflows planner takes no schedules: register them with defineWorkflowsWorker({ schedules })',
      )
    }

    const placed = grouped(plan)
    const own = Object.entries(plan.pools).filter(([pool]) => !placed.has(pool))

    return {
      workers: {
        coordinator: replicate(
          'coordinator',
          plan.coordinator ?? {},
          (options) => ({ role: 'coordinator', options, pools }),
        ),
        execution: own.flatMap(([pool, config]) =>
          replicate(`execution pool [${pool}]`, config, (options) => ({
            role: 'execution',
            serves: [{ pool, options }],
            pools,
          })),
        ),
        // After the two above, which keep their names whatever is grouped.
        ...Object.fromEntries(
          Object.entries(plan.groups ?? {}).map(([group, members]) => [
            group,
            [
              {
                role: 'execution',
                serves: members.map((pool) => {
                  const { threads: _, ...options } = plan.pools[pool]!
                  return { pool, options }
                }),
                pools,
              } satisfies WorkerData,
            ],
          ]),
        ),
      },
      // The pools share the `execution` names, but no thread of one runs the
      // handlers of another: the runtime is not ready while a pool has none.
      roles: {
        execution: own.flatMap(([pool, { threads = 1 }]) =>
          Array.from({ length: threads }, () => pool),
        ),
      },
    }
  })
}
