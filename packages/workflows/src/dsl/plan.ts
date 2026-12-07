import type {
  CancellationPolicy,
  DurationString,
  RetryPolicy,
} from '../model.ts'
import type {
  Activities,
  ActivityInput,
  ActivityOutput,
  AnyActivity,
} from './activity.ts'
import type { EffectSchema } from './codec.ts'
import type { InputOf, Labels, OutputOf } from './declaration.ts'
import type { AnyWorkflowContract } from './durable.ts'
import type { Ref, Scope } from './ref.ts'
import type { AnyTask } from './task.ts'
import type { AnyStaticWorkflow } from './workflow.ts'
import { inputRef, stepRef } from './ref.ts'

declare const output: unique symbol

type AttemptPolicy = {
  /** Replaces the activity's or task's retry policy for this step. */
  readonly retry?: RetryPolicy
  /** Replaces the activity's or task's attempt timeout for this step. */
  readonly timeout?: DurationString
}

type WorkflowPolicy = {
  readonly cancellation?: CancellationPolicy
}

/**
 * What a static workflow may start, by the key its body places it by. Not a
 * dynamic workflow: only a dynamic workflow may start one, and the engine
 * refuses a run that would.
 */
export type StaticUses = Readonly<Record<string, AnyTask | AnyStaticWorkflow>>

/** What a step, case or member of a key is given. */
export type CallOptions<Input, Policy> = Labels &
  Policy & {
    /** The value the activity, task or child workflow receives. */
    readonly input: Ref<Input>
  }

type StepName = {
  /**
   * The step's name in the graph: its key when omitted. A key placed more
   * than once needs a name of its own each other time.
   */
  readonly name?: string
}

/** Called when the engine starts one item, never while the workflow is built. */
export type ItemInput<Item, Input> = (item: Item, index: number) => Ref<Input>

export type MapCall<Item, Input> = Labels &
  StepName & {
    /** One item's schema; every item is stored through it. */
    readonly item: EffectSchema<Item>
    /** Resolved once, when the run reaches the step; may be empty. */
    readonly items: Ref<readonly NoInfer<Item>[]>
    readonly input: ItemInput<NoInfer<Item>, Input>
    /** At most this many items run at once; all of them when omitted. */
    readonly concurrency?: number
  }

/** What a map step's reference holds: the items in their order. */
export type MapOutput<Item, Output> = {
  readonly items: readonly {
    readonly item: Item
    readonly index: number
    readonly runId: string
    readonly output: Output
  }[]
}

export type Leaf =
  | (Labels &
      AttemptPolicy & {
        readonly kind: 'activity'
        /** Its key in the contract's activities: what implements it. */
        readonly key: string
        readonly activity: AnyActivity
        readonly input: Ref<unknown>
      })
  | (Labels &
      AttemptPolicy & {
        readonly kind: 'task'
        /** Its key in the contract's `uses`. */
        readonly key?: string
        readonly task: AnyTask
        readonly input: Ref<unknown>
      })
  | (Labels &
      WorkflowPolicy & {
        readonly kind: 'workflow'
        /** Its key in the contract's `uses`. */
        readonly key?: string
        readonly workflow: AnyWorkflowContract
        readonly input: Ref<unknown>
      })

/** Branch cases or parallel members, in declaration order. */
export type Leaves = readonly (readonly [key: string, leaf: Leaf])[]

type Mapped = Labels & {
  /** Its target's key in the contract's `uses`. */
  readonly key?: string
  readonly item: EffectSchema
  readonly items: Ref<readonly unknown[]>
  // Erased: the builder checked it against the item schema.
  readonly input: ItemInput<any, unknown>
  readonly concurrency?: number
}

export type MapStep =
  | (Mapped &
      AttemptPolicy & { readonly kind: 'mapTask'; readonly task: AnyTask })
  | (Mapped &
      WorkflowPolicy & {
        readonly kind: 'mapWorkflow'
        readonly workflow: AnyWorkflowContract
      })

export type Step =
  | Leaf
  | (Labels & {
      readonly kind: 'branch'
      readonly select: Ref<string>
      readonly cases: Leaves
    })
  | (Labels & { readonly kind: 'parallel'; readonly members: Leaves })
  | MapStep

/** A step in its place in a workflow: what `yield*` appended. */
export type Placed = Step & { readonly name: string }

/** A task or child workflow a step names, under its case or member key. */
export type StepTarget = {
  readonly caseKey?: string
  readonly target: AnyTask | AnyWorkflowContract
}

/** In case order: the order the graph lists them in. */
export function stepTargets(step: Step): readonly StepTarget[] {
  const own = (leaf: Leaf | MapStep): readonly StepTarget[] => {
    switch (leaf.kind) {
      case 'activity':
        return []
      case 'task':
      case 'mapTask':
        return [{ target: leaf.task }]
      case 'workflow':
      case 'mapWorkflow':
        return [{ target: leaf.workflow }]
    }
  }
  const keyed = (leaves: Leaves) =>
    leaves.flatMap(([caseKey, leaf]) =>
      own(leaf).map(({ target }) => ({ caseKey, target })),
    )

  switch (step.kind) {
    case 'branch':
      return keyed(step.cases)
    case 'parallel':
      return keyed(step.members)
    default:
      return own(step)
  }
}

/**
 * A branch case or parallel member: a detached description of one activity,
 * task or child workflow. It is not iterable, so it cannot be yielded into a
 * workflow's sequence, and it has no identity of its own, so one case plan may
 * serve several keys.
 */
export class CasePlan<out A> {
  /** Type-only: what the case produces. */
  declare readonly [output]?: A

  constructor(readonly leaf: Leaf) {
    Object.freeze(this)
  }
}

type CasePlans = Record<string, CasePlan<unknown>>

type CaseKey<Cases> = Extract<keyof Cases, string>

type CaseOutput<Case> = Case extends CasePlan<infer A> ? A : never

/**
 * One named step of a workflow, detached until `yield*` places it. Creating a
 * plan adds nothing to the workflow; yielding it appends the step and returns
 * a reference to its output.
 */
export class Plan<out A> {
  /** Type-only: what the step produces. */
  declare readonly [output]?: A
  readonly #scope: Scope
  #ref: Ref<A> | undefined
  #delegated = false

  constructor(
    scope: Scope,
    readonly name: string,
    readonly step: Step,
  ) {
    this.#scope = scope
  }

  *[Symbol.iterator](): Generator<Plan<A>, Ref<A>, unknown> {
    this.#delegated = true
    yield this
    if (!this.#ref) {
      throw new Error(
        `Plan [${this.name}] can only be yielded inside its workflow`,
      )
    }
    return this.#ref
  }

  /** Called by the workflow that receives this plan from its generator. */
  place(scope: Scope, index: number) {
    const label = `${scope.workflow}.${this.name}`

    if (this.#scope !== scope) {
      throw new Error(
        `Plan [${this.#scope.workflow}.${this.name}] belongs to another workflow and cannot be yielded in [${scope.workflow}]`,
      )
    }
    if (this.#ref) throw new Error(`Plan [${label}] was already yielded`)
    // A bare `yield` would place the step and hand back no reference.
    if (!this.#delegated) {
      throw new Error(`Plan [${label}] must be yielded with yield*`)
    }

    this.#ref = stepRef(scope, this.name, index)
  }
}

export type AnyPlan = Plan<unknown>

/** What a key of a static workflow's body is, as a case or member. */
type CaseHandle<Input, Output, Policy> = (
  options: CallOptions<Input, Policy>,
) => CasePlan<Output>

/** The handles a `cases` or `members` callback is given, by key. */
export type CaseHandles<A extends Activities, U extends StaticUses> = {
  readonly [K in keyof A]: CaseHandle<
    ActivityInput<A[K]>,
    ActivityOutput<A[K]>,
    AttemptPolicy
  >
} & {
  readonly [K in keyof U]: U[K] extends AnyTask
    ? CaseHandle<InputOf<U[K]>, OutputOf<U[K]>, AttemptPolicy>
    : CaseHandle<InputOf<U[K]>, OutputOf<U[K]>, WorkflowPolicy>
}

type StepHandle<Input, Output, Policy> = (
  options: CallOptions<Input, Policy> & StepName,
) => Plan<Output>

type Mappable<Input, Output, Policy> = StepHandle<Input, Output, Policy> & {
  /** Runs the target once per item; the output lists the items in order. */
  readonly map: <Item>(
    options: MapCall<Item, Input> & Policy,
  ) => Plan<MapOutput<Item, Output>>
}

/**
 * What a static workflow's body is given: a handle per key, which places a
 * step named after it, the workflow input, and the branch and parallel
 * steps, whose cases and members are built by key too.
 */
export type Builder<
  Input,
  A extends Activities = {},
  U extends StaticUses = {},
> = {
  readonly [K in keyof A]: StepHandle<
    ActivityInput<A[K]>,
    ActivityOutput<A[K]>,
    AttemptPolicy
  >
} & {
  readonly [K in keyof U]: U[K] extends AnyTask
    ? Mappable<InputOf<U[K]>, OutputOf<U[K]>, AttemptPolicy>
    : Mappable<InputOf<U[K]>, OutputOf<U[K]>, WorkflowPolicy>
} & {
  /** The workflow input, readable at every step. */
  readonly input: Ref<Input>
  /**
   * Every case is built when the branch is declared; `select` picks the one
   * that runs. Cases are single activities, tasks or child workflows.
   */
  readonly branch: <Cases extends CasePlans>(
    name: string,
    options: Labels & {
      readonly select: Ref<NoInfer<CaseKey<Cases>>>
      readonly cases: (p: CaseHandles<A, U>) => Cases
    },
  ) => Plan<CaseOutput<Cases[CaseKey<Cases>]>>
  /**
   * Every member runs, each as its own engine child; the step's output holds
   * each member's output under its key. Members cannot read one another.
   */
  readonly parallel: <Members extends CasePlans>(
    name: string,
    options: Labels & { readonly members: (p: CaseHandles<A, U>) => Members },
  ) => Plan<{ readonly [Key in CaseKey<Members>]: CaseOutput<Members[Key]> }>
}

/** Keys a static body's builder uses for something of its own. */
export const BUILDER_RESERVED: ReadonlySet<string> = new Set([
  'input',
  'branch',
  'parallel',
])

/** A key's leaf, from what the call gave. */
function leafOf(
  key: string,
  activities: Activities,
  uses: StaticUses,
  options: CallOptions<unknown, AttemptPolicy & WorkflowPolicy> & StepName,
): Leaf {
  const { input, name: _name, ...rest } = options
  if (Object.hasOwn(activities, key)) {
    const activity = activities[key]!
    // The activity's labels are the step's unless the call gives its own.
    const labels = {
      ...(activity.title === undefined ? {} : { title: activity.title }),
      ...(activity.description === undefined
        ? {}
        : { description: activity.description }),
    }
    return { ...labels, ...rest, kind: 'activity', key, activity, input }
  }
  const target = uses[key]!
  return target.kind === 'task'
    ? { ...rest, kind: 'task', key, task: target, input }
    : { ...rest, kind: 'workflow', key, workflow: target, input }
}

export function createBuilder<
  Input,
  A extends Activities,
  U extends StaticUses,
>(
  scope: Scope,
  activities: A,
  uses: U,
  created: (plan: AnyPlan) => void,
): Builder<Input, A, U> {
  function plan<Out>(name: string, step: Step) {
    const result = new Plan<Out>(scope, name, step)
    created(result)
    return result
  }

  const keys = [...Object.keys(activities), ...Object.keys(uses)]

  const cases = Object.create(null) as Record<string, unknown>
  for (const key of keys) {
    cases[key] = (options: CallOptions<unknown, AttemptPolicy>) =>
      new CasePlan(leafOf(key, activities, uses, options))
  }
  Object.freeze(cases)

  /** Unpacks the plans a `cases` or `members` callback returned. */
  function unpack(
    plans: CasePlans,
    name: string,
    owner: 'Branch case' | 'Parallel member',
    builder: 'cases' | 'members',
  ) {
    const leaves: [string, Leaf][] = []
    for (const key in plans) {
      if (!Object.hasOwn(plans, key)) continue
      const member = plans[key]
      if (!(member instanceof CasePlan)) {
        throw new Error(
          `${owner} [${scope.workflow}.${name}.${key}] must be built with the ${builder} builder`,
        )
      }
      leaves.push([key, member.leaf])
    }
    return leaves
  }

  const builder = Object.create(null) as Record<string, unknown>
  for (const key of keys) {
    const step = (options: CallOptions<unknown, AttemptPolicy> & StepName) =>
      plan(options.name ?? key, leafOf(key, activities, uses, options))
    builder[key] = step
    if (Object.hasOwn(activities, key)) continue

    const target = uses[key]!
    ;(step as { map?: unknown }).map = (
      options: MapCall<unknown, unknown> & AttemptPolicy & WorkflowPolicy,
    ) => {
      const { name = key, ...rest } = options
      return plan(
        name,
        target.kind === 'task'
          ? { ...rest, kind: 'mapTask', key, task: target }
          : { ...rest, kind: 'mapWorkflow', key, workflow: target },
      )
    }
    Object.freeze(step)
  }

  builder.input = inputRef<Input>(scope)
  builder.branch = (
    name: string,
    options: Labels & {
      readonly select: Ref<string>
      readonly cases: (p: typeof cases) => CasePlans
    },
  ) => {
    const { cases: declare, ...declared } = options
    const leaves = unpack(declare(cases), name, 'Branch case', 'cases')
    return plan(name, { ...declared, kind: 'branch', cases: leaves })
  }
  builder.parallel = (
    name: string,
    options: Labels & { readonly members: (p: typeof cases) => CasePlans },
  ) => {
    const { members: declare, ...labels } = options
    const leaves = unpack(declare(cases), name, 'Parallel member', 'members')
    return plan(name, { ...labels, kind: 'parallel', members: leaves })
  }

  return Object.freeze(builder) as Builder<Input, A, U>
}
