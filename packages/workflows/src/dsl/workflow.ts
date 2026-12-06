import * as Schema from 'effect/Schema'

import type {
  Compute,
  Execute,
  Outputs,
  Leaf as ProgramLeaf,
  Step as ProgramStep,
  Selected,
  Target,
  WorkflowProgram,
} from '../program.ts'
import type { Activities } from './activity.ts'
import type { Contract, ContractOptions } from './declaration.ts'
import type {
  ActivityHandlers,
  AnyWorkflowContract,
  HandlersServices,
} from './durable.ts'
import type { AnyImplementation, Implementation } from './implementation.ts'
import type { ContractMethods } from './methods.ts'
import type {
  AnyPlan,
  Builder,
  Leaf,
  Leaves,
  MapStep,
  Placed,
  StaticUses,
} from './plan.ts'
import type { Position, Read, Ref, Scope } from './ref.ts'
import type { AnyTask } from './task.ts'
import { describe } from '../graph/revision.ts'
import { activityBoundaries, assertKeys } from './activity.ts'
import { boundary } from './codec.ts'
import { assertName, assertRevision, route } from './declaration.ts'
import { implementation } from './implementation.ts'
import { contractMethods } from './methods.ts'
import { BUILDER_RESERVED, createBuilder, Plan, stepTargets } from './plan.ts'
import { assertValue, INPUT, resolve } from './ref.ts'
import { execution } from './task.ts'

/**
 * A static workflow: a fixed graph of steps, known before any run. Its
 * contract holds the graph, as the body built it, and what the steps read;
 * `.implement` gives the handlers of its activities. A workflow without
 * activities needs no implementation.
 */
export type StaticWorkflow<
  Name extends string = string,
  Input = unknown,
  Output = unknown,
  A extends Activities = Activities,
  U extends StaticUses = StaticUses,
  Pool extends string = string,
  Revision extends string | undefined = string | undefined,
> = StaticShape<Name, Input, Output, A, U, Pool, Revision> & {
  /** Checks a map of handlers against the activities, keeping its types. */
  readonly of: <H extends ActivityHandlers<A>>(handlers: H) => H
  /** Implements the workflow: the handlers of its activities. */
  readonly implement: <H extends ActivityHandlers<A>>(
    handlers: H,
  ) => Implementation<
    StaticWorkflow<Name, Input, Output, A, U, Pool, Revision>,
    HandlersServices<H>
  >
}

/** What a static workflow is, but how it is implemented. */
type StaticShape<
  Name extends string,
  Input,
  Output,
  A extends Activities,
  U extends StaticUses,
  Pool extends string,
  Revision extends string | undefined,
> = Contract<'workflow', Name, Input, Output, Pool, Revision> &
  ContractMethods<Input, Output> & {
    readonly activities: A
    /** What its steps may start, by key. */
    readonly targets: U
    /** In the order they were yielded, which is the order they run in. */
    readonly steps: readonly Placed[]
    /** This workflow and every child workflow it can start, each once. */
    readonly workflows: readonly AnyWorkflowContract[]
    /** Every task this workflow or its child workflows can start, each once. */
    readonly tasks: readonly AnyTask[]
    /** What a worker runs for it when it has no activities to implement. */
    readonly builtIn?: AnyImplementation
  }

// Without what is generic in the contract: see `AnyTask`. An interface, as
// the shapes reference each other and TypeScript resolves an alias eagerly.
export interface AnyStaticWorkflow extends StaticShape<
  any,
  any,
  any,
  any,
  any,
  any,
  any
> {}

export type StaticOptions<
  Input,
  Output,
  A extends Activities,
  U extends StaticUses,
  Pool extends string,
  Revision extends string | undefined,
> = ContractOptions<Input, Output, Pool, Revision> & {
  /** Steps private to the workflow, implemented with it, by key. */
  readonly activities?: A
  /** The tasks and workflows its steps start, by key. */
  readonly uses?: U
}

/** The decoded values one pass may read, from what it has stored. */
type Reading = (outputs: Outputs, input: unknown, selected: Selected) => Read

type Decode = (stored: unknown, selectedCase?: string) => unknown

/** What the engine runs for a step, and how that step's output is read back. */
type Lowered<S> = { readonly step: S; readonly decode: Decode }

/** An activity's handler, stood in for until an implementation gives it. */
const unbound =
  (key: string): Execute =>
  () => {
    throw new Error(`Activity [${key}] has no handler`)
  }

const keyOf = new WeakMap<object, string>()

/** The steps with each activity's handler, by the key it was lowered with. */
function bind(
  steps: readonly ProgramStep[],
  executes: Readonly<Record<string, Execute>>,
): readonly ProgramStep[] {
  const leaf = <L extends ProgramLeaf>(target: L): L => {
    if (target.kind !== 'activity') return target
    const key = keyOf.get(target.execute)!
    return { ...target, execute: executes[key]! }
  }
  const leaves = (record: Readonly<Record<string, ProgramLeaf>>) => {
    const bound: Record<string, ProgramLeaf> = Object.create(null)
    for (const key of Object.keys(record)) bound[key] = leaf(record[key]!)
    return bound
  }
  return steps.map((step) => {
    switch (step.kind) {
      case 'branch':
        return { ...step, cases: leaves(step.cases) }
      case 'parallel':
        return { ...step, members: leaves(step.members) }
      case 'map':
        return step
      default:
        return leaf(step)
    }
  })
}

function make<
  const Name extends string,
  Input,
  Output,
  const A extends Activities = {},
  const U extends StaticUses = {},
  const Pool extends string = string,
  const Revision extends string | undefined = undefined,
>(
  name: Name,
  options: StaticOptions<Input, Output, A, U, Pool, Revision>,
  // The schemas alone decide Input and Output, never the body.
  body: (
    w: Builder<NoInfer<Input>, A, U>,
  ) => Generator<AnyPlan, Ref<NoInfer<Output>>, unknown>,
): StaticWorkflow<Name, Input, Output, A, U, Pool, Revision> {
  assertName('workflow', name)
  assertRevision('workflow', { name, revision: options.revision })
  const {
    input: from,
    output: to,
    activities = {} as A,
    uses: targets = {} as U,
    ...declared
  } = options
  assertKeys(
    name,
    [...Object.keys(activities), ...Object.keys(targets)],
    BUILDER_RESERVED,
  )
  const input = boundary(from, `workflow input [${name}]`)
  const output = boundary(to, `workflow output [${name}]`)
  const identity = { name, revision: options.revision }
  const scope: Scope = { workflow: name }
  const pending = new Set<AnyPlan>()
  const steps: Placed[] = []
  const lowered: Lowered<ProgramStep>[] = []

  // The values of one pass are computed from one `outputs` object, a map's
  // inputs once per item: a source is decoded once for all of them, for as
  // long as the same stored value stands behind it.
  const passes = new WeakMap<
    Outputs,
    Map<number, { readonly stored: unknown; readonly value: unknown }>
  >()
  const reading: Reading = (outputs, storedInput, selected) => {
    const pass = passes.get(outputs) ?? new Map()
    passes.set(outputs, pass)

    return ({ name: step, index }) => {
      const stored = index === INPUT ? storedInput : outputs[step]
      const known = pass.get(index)
      if (known && Object.is(known.stored, stored)) return known.value

      const value =
        index === INPUT
          ? input.decode(stored)
          : decodeOutput(lowered[index]!, stored, selected[step])
      pass.set(index, { stored, value })
      return value
    }
  }

  const iterator = body(
    createBuilder<NoInfer<Input>, A, U>(scope, activities, targets, (plan) =>
      pending.add(plan),
    ),
  )
  let next = iterator.next()

  while (!next.done) {
    const plan = next.value
    if (!(plan instanceof Plan)) {
      // Yielding a reference lands here too: it has a value only in a run.
      throw new Error(
        `Workflow [${name}] can only yield plans created by its builder`,
      )
    }

    const at = { scope, limit: steps.length, label: `${name}.${plan.name}` }
    plan.place(scope, at.limit)
    pending.delete(plan)
    const step = { ...plan.step, name: plan.name }
    assertStep(identity, step, steps)
    lowered.push(lower(step, at, reading))
    steps.push(step)
    next = iterator.next()
  }

  // A plan that was created and dropped is almost always a missing `yield*`.
  if (pending.size > 0) {
    const names = Array.from(pending, (plan) => plan.name).join(', ')
    throw new Error(`Workflow [${name}] never yielded its plans: ${names}`)
  }

  const result = next.value
  const end = { scope, limit: steps.length, label: `${name} result` }
  assertValue(result, end)

  // What the contract declares and no step places would be served and
  // pinned for nothing; it is almost always a step that was left out.
  const placed = new Set<unknown>(
    steps.flatMap((step) => stepTargets(step).map(({ target }) => target)),
  )
  // By key: two keys of one target are two declarations, each to be placed.
  const placedKeys = new Set<string | undefined>(
    steps.flatMap((step) =>
      step.kind === 'mapTask' || step.kind === 'mapWorkflow'
        ? [step.key]
        : leavesOf(step).map((leaf) => leaf.key),
    ),
  )
  for (const key of Object.keys(targets)) {
    if (!placedKeys.has(key)) {
      throw new Error(`Workflow [${name}] uses [${key}], which no step places`)
    }
  }
  for (const key of Object.keys(activities)) {
    if (!placedKeys.has(key)) {
      throw new Error(
        `Workflow [${name}] declares activity [${key}], which no step places`,
      )
    }
  }

  const programSteps = lowered.map(({ step }) => step)
  const programOf = (executes: Readonly<Record<string, Execute>>) =>
    Object.freeze({
      kind: 'workflow',
      ...route(identity),
      steps: bind(programSteps, executes),
      result: compute(result, end, reading, output.encode),
      timeout: options.timeout,
      definition: contract.definition,
    }) as WorkflowProgram

  type Self = StaticWorkflow<Name, Input, Output, A, U, Pool, Revision>
  // The lists hold the contract itself, so they are filled once it exists.
  const workflows: AnyWorkflowContract[] = []
  const tasks: AnyTask[] = []
  const hasActivities = Object.keys(activities).length > 0
  const contract = {
    ...declared,
    name,
    revision: options.revision as Revision,
    kind: 'workflow' as const,
    input,
    output,
    activities,
    targets,
    steps,
    definition: describe({
      ...declared,
      name,
      kind: 'workflow',
      steps,
    }),
    workflows,
    tasks,
    ...contractMethods<Input, Output>(() => contract),
    of: (handlers: ActivityHandlers<A>) => handlers,
    implement: (handlers: ActivityHandlers<A>) => {
      const executes: Record<string, Execute> = Object.create(null)
      for (const key of Object.keys(activities)) {
        const handler = (handlers as Record<string, unknown>)[key]
        if (typeof handler !== 'function') {
          throw new Error(`Missing activity handler [${name}.${key}]`)
        }
        const { input, output } = activityBoundaries(
          activities[key]!,
          `${name}.${key}`,
        )
        executes[key] = execution(input, output, handler as never)
      }
      for (const key of Object.keys(handlers)) {
        if (!Object.hasOwn(activities, key)) {
          throw new Error(
            `Workflow [${name}] has a handler for [${key}], which is no activity of it`,
          )
        }
      }
      return implementation({ contract, programs: [programOf(executes)] })
    },
  } as Self
  if (!hasActivities) {
    // Nothing to implement: the graph is the whole program. Made as
    // `.implement` makes one, so a worker given it by hand takes it too.
    ;(contract as { builtIn?: AnyImplementation }).builtIn = implementation({
      contract,
      programs: [programOf({})],
    })
  }
  Object.freeze(contract)

  const served = new Set<AnyWorkflowContract>([contract])
  const servedTasks = new Set<AnyTask>()
  for (const target of placed as Set<AnyTask | AnyWorkflowContract>) {
    if (target.kind === 'task') {
      servedTasks.add(target)
      continue
    }
    for (const child of target.workflows) served.add(child)
    for (const task of target.tasks) servedTasks.add(task)
  }
  workflows.push(...served)
  tasks.push(...servedTasks)
  for (const list of [steps, workflows, tasks]) Object.freeze(list)

  return contract
}

/** The leaves of a step: its own, or its cases' or members'. */
function leavesOf(step: Placed): readonly Leaf[] {
  switch (step.kind) {
    case 'branch':
      return step.cases.map(([, leaf]) => leaf)
    case 'parallel':
      return step.members.map(([, leaf]) => leaf)
    case 'mapTask':
    case 'mapWorkflow':
      return []
    default:
      return [step]
  }
}

/**
 * Declares a static workflow: `body` runs once, now, to collect its steps.
 * No reference is run: there is no run yet to read from. Plain JavaScript in
 * the body runs like any other code, so it must not branch on a reference:
 * use `w.branch`.
 */
export const StaticWorkflow = Object.freeze({ make })

const namePattern = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/

// Names cross JSON, jsonb, schema libraries and user code, where handling of
// reserved keys such as `__proto__` is outside our control.
const reservedNames = new Set(['__proto__', 'constructor', 'prototype'])

/** What can be refused about a step from its declaration alone. */
function assertStep(
  {
    name: workflow,
    revision,
  }: { readonly name: string; readonly revision?: string },
  step: Placed,
  placed: readonly Placed[],
) {
  const { name } = step
  if (!namePattern.test(name)) {
    throw new Error(`Invalid workflow node name: ${name}`)
  }
  if (name === 'input') {
    throw new Error('Workflow node name cannot be "input"')
  }
  if (reservedNames.has(name)) {
    throw new Error(`Workflow node name cannot be "${name}"`)
  }
  if (placed.some((other) => other.name === name)) {
    throw new Error(`Duplicate workflow node name: ${name}`)
  }

  if (step.kind === 'branch' || step.kind === 'parallel') {
    const [kind, leaves] =
      step.kind === 'branch'
        ? (['branch case', step.cases] as const)
        : (['parallel member', step.members] as const)
    for (const [key] of leaves) {
      if (reservedNames.has(key)) {
        throw new Error(`Workflow ${kind} key cannot be "${key}": ${name}`)
      }
    }
  }

  if (step.kind === 'mapTask' || step.kind === 'mapWorkflow') {
    const { concurrency } = step
    // The engine starts items while fewer than this many are in flight, and
    // reads as many of those waiting: a count, which a store can keep.
    if (
      concurrency !== undefined &&
      (!Number.isSafeInteger(concurrency) || concurrency < 1)
    ) {
      throw new Error('Map node concurrency must be a positive integer')
    }
  }

  // A versioned run is pinned to exact code, which an unversioned target
  // cannot provide: its name resolves to whatever is deployed.
  if (revision === undefined) return
  for (const { target } of stepTargets(step)) {
    if (target.revision !== undefined) continue
    throw new Error(
      `Workflow [${workflow}@${revision}] node [${name}] references unversioned ${target.kind} [${target.name}]: every task and child workflow of a versioned workflow must declare a revision`,
    )
  }
}

/** A task or child workflow as a step's program names it. */
const reference = (target: AnyTask | AnyWorkflowContract) => ({
  ...route(target),
  definition: target.definition,
})

/** A value computed at one position, encoded for whatever receives it. */
function compute<A, Stored>(
  value: Ref<A>,
  at: Position,
  reading: Reading,
  encode: (value: A) => Stored,
): Compute<Stored> {
  return (outputs, input, selected) =>
    encode(resolve(value, at, reading(outputs, input, selected)))
}

function decodeOutput(
  { step, decode }: Lowered<ProgramStep>,
  stored: unknown,
  selectedCase: string | undefined,
) {
  try {
    return decode(stored, selectedCase)
  } catch (cause) {
    throw new Error(`Invalid node output [${step.name}]`, { cause })
  }
}

function lower(
  step: Placed,
  at: Position,
  reading: Reading,
): Lowered<ProgramStep> {
  const { name } = step

  switch (step.kind) {
    case 'branch': {
      assertValue(step.select, at)
      const { leaves, decoders } = lowerLeaves(step.cases, at, reading)

      return {
        step: {
          name,
          kind: 'branch',
          select: compute(step.select, at, reading, (key) => key),
          cases: leaves,
        },
        // Cases may produce one type through different encodings, so the
        // selected case owns the stored one.
        decode(stored, selectedCase) {
          const decode =
            selectedCase !== undefined && Object.hasOwn(decoders, selectedCase)
              ? decoders[selectedCase]
              : undefined
          if (!decode) {
            throw new Error(
              `Missing selected branch case [${name}.${selectedCase}]`,
            )
          }
          return decode(stored)
        },
      }
    }
    case 'parallel': {
      const { leaves, decoders } = lowerLeaves(step.members, at, reading)

      return {
        step: { name, kind: 'parallel', members: leaves },
        decode(stored) {
          const outputs = record(stored)
          const members: Record<string, unknown> = Object.create(null)
          for (const key of Object.keys(decoders)) {
            members[key] = decoders[key]!(outputs[key])
          }
          return members
        },
      }
    }
    case 'mapTask':
    case 'mapWorkflow':
      return lowerMap(step, at, reading)
    default: {
      const { step: leaf, decode } = lowerLeaf(step, at, reading)
      return { step: { name, ...leaf }, decode }
    }
  }
}

/** Cases and members read what the step itself may read: nothing later. */
function lowerLeaves(leaves: Leaves, at: Position, reading: Reading) {
  // Null prototypes, so no key is mistaken for an inherited member.
  const lowered: Record<string, ProgramLeaf> = Object.create(null)
  const decoders: Record<string, Decode> = Object.create(null)

  for (const [key, leaf] of leaves) {
    const label = `${at.label}.${key}`
    const { step, decode } = lowerLeaf(leaf, { ...at, label }, reading)
    lowered[key] = step
    decoders[key] = decode
  }

  return { leaves: lowered, decoders }
}

function lowerLeaf(
  leaf: Leaf,
  at: Position,
  reading: Reading,
): Lowered<ProgramLeaf> {
  assertValue(leaf.input, at)

  switch (leaf.kind) {
    case 'activity': {
      const { key, activity } = leaf
      const { input, output } = activityBoundaries(activity, at.label)
      // Its handler is the implementation's: bound by key when there is one.
      const execute = unbound(key)
      keyOf.set(execute, key)

      return {
        step: {
          kind: 'activity',
          execute,
          input: compute(leaf.input, at, reading, input.encode),
          retry: leaf.retry ?? activity.retry,
          timeout: leaf.timeout ?? activity.timeout,
        },
        decode: output.decode,
      }
    }
    case 'task': {
      const { task, retry, timeout } = leaf

      return {
        step: {
          kind: 'task',
          task: reference(task),
          input: compute(leaf.input, at, reading, task.input.encode),
          retry,
          timeout,
        },
        decode: task.output.decode,
      }
    }
    case 'workflow': {
      const { workflow, cancellation } = leaf

      return {
        step: {
          kind: 'workflow',
          workflow: reference(workflow),
          input: compute(leaf.input, at, reading, workflow.input.encode),
          cancellation,
        },
        decode: workflow.output.decode,
      }
    }
  }
}

/**
 * The engine calls `items` once and `input` once per item, when it starts that
 * item; both read the outputs that existed before the map.
 */
function lowerMap(
  step: MapStep & { readonly name: string },
  at: Position,
  reading: Reading,
): Lowered<ProgramStep> {
  assertValue(step.items, at)
  if (typeof step.input !== 'function') {
    throw new Error(
      `[${at.label}] needs an input callback for its items, received ${typeof step.input}`,
    )
  }

  const one = boundary(step.item, `map item [${at.label}]`)
  // Encoded as one list, so a value that is no list is refused like any
  // other value its schema does not fit.
  const list = boundary(Schema.Array(step.item), `map items [${at.label}]`)
  const declared = step.kind === 'mapTask' ? step.task : step.workflow
  const target: Exclude<Target, { kind: 'activity' }> =
    step.kind === 'mapTask'
      ? {
          kind: 'task',
          task: reference(step.task),
          retry: step.retry,
          timeout: step.timeout,
        }
      : {
          kind: 'workflow',
          workflow: reference(step.workflow),
          cancellation: step.cancellation,
        }

  return {
    step: {
      name: step.name,
      kind: 'map',
      items: compute(
        step.items,
        at,
        reading,
        // A list schema encodes to a list.
        (items) => list.encode(items) as readonly unknown[],
      ),
      input: (outputs, input, item, index, selected) =>
        declared.input.encode(
          resolve(
            step.input(one.decode(item), index),
            at,
            reading(outputs, input, selected),
          ),
        ),
      target,
      concurrency: step.concurrency,
    },
    decode(stored) {
      const { items } = record(stored)
      if (!Array.isArray(items)) throw new TypeError('Expected items array')

      return {
        items: items.map((entry: unknown) => {
          const { item, index, runId, output } = record(entry)
          if (typeof index !== 'number') {
            throw new TypeError('Expected a numeric item index')
          }
          if (typeof runId !== 'string') {
            throw new TypeError('Expected an item run id')
          }
          return {
            item: one.decode(item),
            index,
            runId,
            output: declared.output.decode(output),
          }
        }),
      }
    },
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected an object')
  }
  return value as Record<string, unknown>
}
