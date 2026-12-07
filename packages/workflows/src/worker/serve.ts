import type * as Context from 'effect/Context'
import type * as Scope from 'effect/Scope'

import type { AnyContract } from '../dsl/declaration.ts'
import type { AnyWorkflowContract } from '../dsl/durable.ts'
import type {
  AnyImplementation,
  Implementation,
} from '../dsl/implementation.ts'
import type { AnySchedule } from '../dsl/schedule.ts'
import type { AnyTask } from '../dsl/task.ts'
import type { Program, Registry } from '../program.ts'
import {
  ACTIVITY_SEPARATOR,
  contractKey,
  contractLabel,
} from '../dsl/declaration.ts'
import { implementationsOf } from '../dsl/implementation.ts'
import { registry } from '../program.ts'

/**
 * What a worker is given: the contracts it serves, as roots, and their
 * implementations. Every child workflow and task a root can start is served
 * with it; a task started on its own is a root of its own.
 */
export type Served<L extends AnyImplementation = AnyImplementation> = {
  readonly workflows?: readonly AnyWorkflowContract[]
  readonly tasks?: readonly AnyTask[]
  /**
   * What the contracts' `.implement` returned: one per contract that has
   * handlers. A static workflow without activities needs none.
   */
  readonly implementations?: readonly L[]
}

/**
 * What the handlers a pool runs require: a workflow's activities run on the
 * workflow's pool, a task on its own. An implementation whose pool is not
 * known to the type level counts for every pool, as does every one for a
 * worker that names none.
 *
 * A `Scope` is not among them: every handler is given one of its own, which
 * lasts for its attempt.
 */
export type PoolServices<L, Pool extends string> =
  L extends Implementation<infer C, infer R, any>
    ? [Pool & C['pool']] extends [never]
      ? never
      : Exclude<R, Scope.Scope>
    : // Erased, as `AnyImplementation`: what it requires is not known.
      unknown

/**
 * What a worker of a pool can fail with as it starts: what building the
 * layers given to the implementations it runs can. See
 * `Implementation.provide`.
 */
export type PoolFailures<L, Pool extends string> =
  L extends Implementation<infer C, infer _R, infer E>
    ? [Pool & C['pool']] extends [never]
      ? never
      : E
    : unknown

/** The contracts of a deployment, from its roots: each once, roots first. */
export function closure({
  workflows = [],
  tasks = [],
}: Pick<Served, 'workflows' | 'tasks'>): {
  readonly workflows: readonly AnyWorkflowContract[]
  readonly tasks: readonly AnyTask[]
} {
  const allWorkflows = new Set<AnyWorkflowContract>()
  const allTasks = new Set<AnyTask>(tasks)
  for (const root of workflows) {
    for (const workflow of root.workflows) allWorkflows.add(workflow)
    for (const task of root.tasks) allTasks.add(task)
  }
  return {
    workflows: Array.from(allWorkflows),
    tasks: Array.from(allTasks),
  }
}

/** Whether a task is one a dynamic workflow's activity runs as. */
export const isActivityTask = (task: AnyTask) =>
  task.name.includes(ACTIVITY_SEPARATOR)

/**
 * What runs each contract served: its implementation, or what it carries
 * when it needs none. The tasks of a dynamic workflow's activities come
 * with its implementation. A contract without one is left out, for
 * `verify` to report.
 */
function implementations(served: Served) {
  const given = implementationsOf(served.implementations ?? [])
  const { workflows, tasks } = closure(served)
  const found: AnyImplementation[] = []
  for (const contract of [...workflows, ...tasks]) {
    const implementation =
      given.get(contractKey(contract)) ??
      ('builtIn' in contract ? contract.builtIn : undefined)
    if (implementation) found.push(implementation)
  }
  return found
}

/** What a worker runs of what it serves: on `pool` when it names one. */
export function running(
  served: Served,
  pool?: string,
): readonly AnyImplementation[] {
  return implementations(served).filter(
    ({ contract }) => pool === undefined || contract.pool === pool,
  )
}

/**
 * The programs of what a worker serves, on `pool` when it names one, with
 * the services it built for their handlers.
 */
export function serving(
  served: Served,
  pool?: string,
  provided?: ReadonlyMap<Program, Context.Context<never>>,
): Registry {
  return registry(
    running(served, pool).flatMap(({ programs }) => programs),
    provided,
  )
}

const listed = (names: ReadonlySet<string>) => Array.from(names).join(', ')

/**
 * Checks that what a deployment serves is complete, before any worker starts.
 * A gap would leave durable commands waiting forever, so a host calls this
 * once with everything its workers serve between them. Revisions of one name
 * are separate contracts: each needs its own implementation.
 *
 * What a schedule starts runs of is a target as much as what a step calls:
 * a schedule fires whether or not any worker has code for its run.
 */
export function verify(
  served: Served & {
    /** The schedules the deployment's coordinators are given. */
    readonly schedules?: readonly AnySchedule[]
    /** The pools the deployment runs workers for; unchecked when omitted. */
    readonly pools?: readonly string[]
  },
): void {
  const { workflows, tasks } = closure(served)
  const contracts: AnyContract[] = [...workflows, ...tasks]

  // A run is started by route, so a copy of a contract would be written
  // with one schema and read with another.
  const registered = new Map<string, AnyContract>()
  const copies = new Set<string>()
  for (const contract of contracts) {
    const key = contractKey(contract)
    const known = registered.get(key)
    if (known && known !== contract) copies.add(contractLabel(contract))
    registered.set(key, contract)
  }
  if (copies.size > 0) {
    throw new Error(
      `Contracts [${listed(copies)}] exist as more than one object; a reference and what is served must be one contract`,
    )
  }

  const given = implementationsOf(served.implementations ?? [])
  const missing = new Set<string>()
  for (const contract of contracts) {
    if (contract.kind === 'task' && isActivityTask(contract as AnyTask)) {
      continue
    }
    const implementation = given.get(contractKey(contract))
    if (!implementation) {
      // A static workflow without activities may go unimplemented; one
      // given an implementation still needs it to be its own.
      if (!('builtIn' in contract && contract.builtIn)) {
        missing.add(contractLabel(contract))
      }
    } else if (implementation.contract !== contract) {
      copies.add(contractLabel(contract))
    }
  }
  if (missing.size > 0) {
    throw new Error(
      `Contracts [${listed(missing)}] have no implementation: give what their \`.implement\` returns`,
    )
  }
  if (copies.size > 0) {
    throw new Error(
      `Implementations of [${listed(copies)}] were made from another object than the contract served`,
    )
  }
  const stray = new Set<string>()
  for (const [key, { contract }] of given) {
    if (!registered.has(key)) stray.add(contractLabel(contract))
  }
  if (stray.size > 0) {
    throw new Error(
      `Implementations of [${listed(stray)}] are given for contracts no root reaches: serve them as roots`,
    )
  }

  const unserved = new Set<string>()
  for (const { runnable } of served.schedules ?? []) {
    const known = registered.get(contractKey(runnable))
    if (known !== runnable) unserved.add(contractLabel(runnable))
  }
  if (unserved.size > 0) {
    throw new Error(
      `Contracts [${listed(unserved)}] referenced by schedules are not served`,
    )
  }

  if (!served.pools) return
  const undeclared = new Set<string>()
  for (const { pool } of registered.values()) {
    if (!served.pools.includes(pool)) undeclared.add(pool)
  }
  if (undeclared.size > 0) {
    throw new Error(
      `Execution pools [${listed(undeclared)}] named by contracts are not declared`,
    )
  }
}
