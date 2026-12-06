import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Formatter from 'effect/Formatter'

import type {
  CancellationPolicy,
  DurationString,
  RetryPolicy,
} from '../model.ts'
import type {
  DurableProgram,
  History,
  Operation,
  Program,
  Replay,
  ReplayOutcome,
} from '../program.ts'
import type { NodeWithoutInput } from '../store.ts'
import type {
  Activities,
  ActivityError,
  ActivityInput,
  ActivityOutput,
  AnyActivity,
} from './activity.ts'
import type { Boundary, EffectSchema } from './codec.ts'
import type {
  Contract,
  ContractOptions,
  Handler,
  HandlerServices,
  InputOf,
  OutputOf,
} from './declaration.ts'
import type { Implementation } from './implementation.ts'
import type { ContractMethods } from './methods.ts'
import type { AnyTask, ErrorOf } from './task.ts'
import type { AnyStaticWorkflow } from './workflow.ts'
import * as Client from '../client.ts'
import { OperationFailed } from '../errors.ts'
import { describe } from '../graph/revision.ts'
import { errorLike, parseDurationMs, storedError } from '../model.ts'
import { ENGINE, inputName } from '../plan/send.ts'
import { assertKeys } from './activity.ts'
import { boundary } from './codec.ts'
import {
  ACTIVITY_SEPARATOR,
  assertName,
  assertRevision,
  route,
} from './declaration.ts'
import { implementation } from './implementation.ts'
import { contractMethods } from './methods.ts'
import { taskContract, taskProgram } from './task.ts'

/**
 * One replay of a body: the run's history it reads, and what it records of
 * the operations it comes to. Provided by this module for each replay and by
 * nothing else: it is the only requirement a body may have, so a service of
 * a handler's, which exists on workers, is a type error in the coordinator.
 *
 * Its statics are the operations that need nothing of a contract: they read
 * this service alone, so a helper may call them without a body's handles.
 */
export class Durable extends Context.Service<
  Durable,
  {
    readonly history: History
    /** The body came to an operation. */
    readonly reached: (operation: Operation) => void
    /** The body waits on an operation that is not done. */
    readonly waits: () => void
    /** The body waits on an operation whose work failed: it blocks the run. */
    readonly blocks: (name: string) => void
    /**
     * The body let go of a wait in the replay, as a race does of its loser:
     * it no longer waits there, nor is blocked there.
     */
    readonly releases: (name: string, blocked: boolean) => void
  }
>()('@nmtjs/workflows/dsl/Durable') {
  /**
   * Waits for this long from when the run first comes to it, without a
   * worker held: the run is woken when it is over.
   */
  static sleep(
    name: string,
    duration: DurationString,
  ): Effect.Effect<void, never, Durable> {
    return Effect.suspend(() => {
      assertOperationName(name)
      const durationMs = parseDurationMs(duration)
      if (durationMs === undefined) {
        throw new Error(
          `Durable sleep [${name}] has an invalid duration [${duration}]`,
        )
      }
      // Nothing a sleep or a time starts can fail.
      return Effect.orDie(
        operate({ name, kind: 'sleep', durationMs }, () => Effect.void),
      )
    })
  }

  /**
   * Waits until a time, in Unix milliseconds or as a `Date`, without a
   * worker held; a time already past ends it at once. The time is the one
   * the run first came to it with, as a `sleep`'s end is: a replay asking
   * another keeps it.
   */
  static sleepUntil(
    name: string,
    at: number | Date,
  ): Effect.Effect<void, never, Durable> {
    return Effect.suspend(() => {
      assertOperationName(name)
      const until = typeof at === 'number' ? at : at.getTime()
      if (!Number.isFinite(until)) {
        throw new Error(
          `Durable sleep [${name}] has an invalid time [${String(at)}]`,
        )
      }
      return Effect.orDie(
        operate({ name, kind: 'sleep', until }, () => Effect.void),
      )
    })
  }

  /**
   * The time, in Unix milliseconds, as the run first came to it, and the
   * same in every replay after. The body has no clock of its own.
   */
  static now(name: string): Effect.Effect<number, never, Durable> {
    return Effect.suspend(() => {
      assertOperationName(name)
      return Effect.orDie(
        operate({ name, kind: 'now' }, (output) =>
          Effect.sync(() => {
            if (typeof output !== 'number') {
              throw new TypeError(`Invalid stored time [${name}]`)
            }
            return output
          }),
        ),
      )
    })
  }
}

/**
 * What an operation whose work failed, its retries spent, comes to: `block`
 * keeps the failure from the body and blocks the run until `Client.resume`
 * runs the work again; `fail` gives the body `OperationFailed`, which it may
 * catch. A body that handles a failure itself sets `fail` where it does.
 */
export type OnFailure = 'block' | 'fail'

/** A workflow a dynamic one may start: any declared workflow. */
export type AnyWorkflowContract = AnyStaticWorkflow | AnyDynamicWorkflow

/** What a dynamic workflow may start, by the key its body calls it by. */
export type Uses = Readonly<Record<string, AnyTask | AnyWorkflowContract>>

/** The inputs a dynamic workflow takes from outside: a schema per family. */
export type InputSchemas = Readonly<Record<string, EffectSchema<any>>>

// `any` stays `any`, so a contract of any inputs takes every contract's.
type SchemaType<S> = 0 extends 1 & S
  ? any
  : S extends EffectSchema<infer A>
    ? A
    : never

/** What a wait for an input with a timeout came to. */
export type InputOutcome<A> =
  | { readonly _tag: 'Received'; readonly value: A }
  | { readonly _tag: 'TimedOut' }

/** What every call of a body may say: the name it keeps, and its failure. */
export type CallOptions = {
  /**
   * The operation's name in the run: the key it is called by when omitted.
   * A call made more than once in a run, in a loop say, needs one of its
   * own each time, built from ids the run holds.
   */
  readonly name?: string
  /** The declaration's `onFailure` when omitted. */
  readonly onFailure?: OnFailure
}

export type TaskCallOptions = CallOptions & {
  readonly retry?: RetryPolicy
  readonly timeout?: DurationString
}

export type WorkflowCallOptions = CallOptions & {
  readonly cancellation?: CancellationPolicy
}

type Call<Input, Output, Options, Error = never> = (
  input: Input,
  options?: Options,
) => Effect.Effect<Output, OperationFailed | Error, Durable>

/** Waits for an input sent with `send`, under the name `@family:key`. */
export type InputWait<I extends InputSchemas> = {
  <F extends keyof I & string>(
    family: F,
    key: string,
  ): Effect.Effect<SchemaType<I[F]>, never, Durable>
  <F extends keyof I & string>(
    family: F,
    key: string,
    options: { readonly timeout: DurationString },
  ): Effect.Effect<InputOutcome<SchemaType<I[F]>>, never, Durable>
}

/**
 * What a body calls to have something done durably, by key: its activities,
 * what it uses, and `input`. Each call is an operation the run keeps under
 * its name, and a replay that comes to the name again gets what is kept.
 */
export type Handles<
  A extends Activities,
  U extends Uses,
  I extends InputSchemas,
> = {
  readonly [K in keyof A]: Call<
    ActivityInput<A[K]>,
    ActivityOutput<A[K]>,
    TaskCallOptions,
    ActivityError<A[K]>
  >
} & {
  readonly [K in keyof U]: U[K] extends AnyTask
    ? Call<InputOf<U[K]>, OutputOf<U[K]>, TaskCallOptions, ErrorOf<U[K]>>
    : Call<InputOf<U[K]>, OutputOf<U[K]>, WorkflowCallOptions>
} & { readonly input: InputWait<I> }

/** A dynamic workflow's body: replayed by the coordinator, pure, synchronous. */
export type Body<Input, Output, H> = (
  input: Input,
  handles: H,
) => Effect.Effect<Output, unknown, Durable>

/** The handlers of a contract's activities, by key. */
export type ActivityHandlers<A extends Activities> = {
  readonly [K in keyof A]: Handler<
    any,
    ActivityInput<A[K]>,
    ActivityOutput<A[K]>
  >
}

/** The services the handlers of a map require. */
export type HandlersServices<H> = {
  [K in keyof H]: HandlerServices<H[K]>
}[keyof H]

/** Keys a body's handles use for something of their own. */
const RESERVED = new Set(['input'])

export type DynamicOptions<
  Input,
  Output,
  A extends Activities,
  U extends Uses,
  I extends InputSchemas,
  Pool extends string,
  Revision extends string,
> = ContractOptions<Input, Output, Pool, Revision> & {
  /**
   * Required: a run replays its body for days, and is pinned to the code it
   * started with. A fix that keeps what runs in flight have stored may ship
   * under the same revision; anything else needs a new one.
   */
  readonly revision: Revision
  /** Steps private to the workflow, implemented with it, by key. */
  readonly activities?: A
  /**
   * The tasks and workflows the body may start, by the key it calls them
   * by, each with a revision of its own. Their order is the order of the
   * saved definition's: keep it as it is for runs in flight.
   */
  readonly uses?: U
  /** The inputs the body waits for, sent from outside the run, by family. */
  readonly inputs?: I
  /**
   * What an operation whose work failed comes to when it does not say:
   * `block` when omitted, so a run waits for an operator instead of ending
   * on one failure. Read from the code as it is deployed, not stored.
   */
  readonly onFailure?: OnFailure
}

/**
 * A dynamic workflow: a body written as ordinary Effect code, with loops and
 * branches on real values, that the coordinator replays from the start
 * against what the run has stored, in every pass. Declared without the body,
 * which `.implement` gives with the activities' handlers.
 */
export type DynamicWorkflow<
  Name extends string = string,
  Input = unknown,
  Output = unknown,
  A extends Activities = Activities,
  U extends Uses = Uses,
  I extends InputSchemas = InputSchemas,
  Pool extends string = string,
  Revision extends string = string,
> = DynamicShape<Name, Input, Output, A, U, I, Pool, Revision> & {
  /**
   * Sends a value for one of the run's input families, to the run of an id
   * or of a unique key the run holds. See `Client.send` for revisions.
   */
  readonly send: <F extends keyof I & string>(
    to: Client.SendTo,
    family: F,
    key: string,
    value: SchemaType<I[F]>,
  ) => ReturnType<typeof Client.send>
  /**
   * Types a body from the contract, so it needs no annotations. What it
   * yields may need `Durable` only, as a body given to `.implement` may.
   */
  readonly body: (
    body: (
      input: Input,
      handles: Handles<A, U, I>,
    ) => Generator<Effect.Effect<any, any, Durable>, Output, any>,
  ) => Body<Input, Output, Handles<A, U, I>>
  /** Checks a map of handlers against the activities, keeping its types. */
  readonly of: <H extends ActivityHandlers<A>>(handlers: H) => H
  /** Implements the workflow: its activities' handlers, and its body. */
  readonly implement: {
    <H extends ActivityHandlers<A>>(
      handlers: H,
      body: Body<Input, Output, Handles<A, U, I>>,
    ): Implementation<
      DynamicWorkflow<Name, Input, Output, A, U, I, Pool, Revision>,
      HandlersServices<H>
    >
    (
      body: keyof A extends never
        ? Body<Input, Output, Handles<A, U, I>>
        : never,
    ): Implementation<
      DynamicWorkflow<Name, Input, Output, A, U, I, Pool, Revision>,
      never
    >
  }
}

/** What a dynamic workflow is, but how it is implemented and sent to. */
type DynamicShape<
  Name extends string,
  Input,
  Output,
  A extends Activities,
  U extends Uses,
  I extends InputSchemas,
  Pool extends string,
  Revision extends string,
> = Contract<'workflow', Name, Input, Output, Pool, Revision> &
  ContractMethods<Input, Output> & {
    readonly mode: 'durable'
    readonly activities: A
    /** What the body may start, by key. */
    readonly targets: U
    /** A dynamic workflow has no steps of its own declared. */
    readonly steps: readonly []
    /**
     * What its runs may start, in the order its definition lists them: the
     * targets, then the tasks its activities run as.
     */
    readonly uses: readonly (AnyTask | AnyWorkflowContract)[]
    /** How a sender crosses to stored values, per input family. */
    readonly inputs: { readonly [F in keyof I]: Boundary<SchemaType<I[F]>> }
    readonly onFailure?: OnFailure
    /** This workflow and every child workflow it can start, each once. */
    readonly workflows: readonly AnyWorkflowContract[]
    /** Every task it or its child workflows can start, each once. */
    readonly tasks: readonly AnyTask[]
  }

// Without what is generic in the contract: see `AnyTask`. An interface, as
// the shapes reference each other and TypeScript resolves an alias eagerly.
export interface AnyDynamicWorkflow extends DynamicShape<
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any
> {}

type Target = AnyTask | AnyWorkflowContract

/**
 * A task or child workflow as an operation's program names it, with the
 * tags its contract builds for a run of it.
 */
export const reference = (target: Target) => {
  const { tags, input } = target
  return {
    ...route(target),
    definition: target.definition,
    ...(tags === undefined
      ? {}
      : { tags: (stored: unknown) => tags(input.decode(stored)) }),
  }
}

function assertOperationName(name: unknown) {
  if (typeof name !== 'string' || name === '') {
    throw new Error('A durable operation needs a name')
  }
  if (name.startsWith(ENGINE)) {
    throw new Error(
      `Durable operation [${name}] starts with [${ENGINE}], which starts the names of the engine's own nodes`,
    )
  }
}

/**
 * The failure policy of an operation on a child workflow: a dynamic child's
 * failure is a decision of its body, which a resume could only contradict,
 * so it fails the operation and may not block it.
 */
function policyOf(child: Target, declared: OnFailure | undefined) {
  const dynamicChild = 'mode' in child && child.mode === 'durable'
  if (!dynamicChild) return declared
  if (declared === 'block') {
    throw new Error(
      `Dynamic workflow [${child.name}] cannot block an operation on failure: a dynamic child's failure is final`,
    )
  }
  return 'fail' as const
}

// Inputs are named `@family:key`, so a family holds no colon.
const familyPattern = /^[a-zA-Z_$][a-zA-Z0-9_$-]*$/

/** One handle: an operation on a task, by default named after its key. */
function taskCall(
  key: string,
  task: AnyTask,
  onFailure: OnFailure,
): Call<unknown, unknown, TaskCallOptions> {
  return (value, options = {}) =>
    Effect.suspend(() => {
      const name = options.name ?? key
      assertOperationName(name)
      return operate(
        {
          name,
          kind: 'task',
          task: reference(task),
          input: task.input.encode(value),
          ...(options.retry === undefined ? {} : { retry: options.retry }),
          ...(options.timeout === undefined
            ? {}
            : { timeout: options.timeout }),
        },
        (output) => Effect.sync(() => task.output.decode(output)),
        options.onFailure ?? onFailure,
        task.error,
      )
    })
}

function workflowCall(
  key: string,
  child: AnyWorkflowContract,
  onFailure: OnFailure,
): Call<unknown, unknown, WorkflowCallOptions> {
  return (value, options = {}) =>
    Effect.suspend(() => {
      const name = options.name ?? key
      assertOperationName(name)
      return operate(
        {
          name,
          kind: 'workflow',
          workflow: reference(child),
          input: child.input.encode(value),
          ...(options.cancellation === undefined
            ? {}
            : { cancellation: options.cancellation }),
        },
        (output) => Effect.sync(() => child.output.decode(output)),
        policyOf(child, options.onFailure) ?? onFailure,
      )
    })
}

function inputWait(
  workflow: string,
  boundaries: Readonly<Record<string, Boundary<unknown>>>,
): InputWait<InputSchemas> {
  return ((
    family: string,
    key: string,
    options?: { readonly timeout: DurationString },
  ) =>
    Effect.suspend(() => {
      const schema = Object.hasOwn(boundaries, family)
        ? boundaries[family]
        : undefined
      if (!schema) {
        throw new Error(
          `Dynamic workflow [${workflow}] waits for input [${family}], which it does not declare`,
        )
      }
      if (typeof key !== 'string') {
        throw new Error(
          `Durable input [${workflow}.${family}] needs a string key`,
        )
      }
      const timeoutMs =
        options === undefined ? undefined : parseDurationMs(options.timeout)
      if (options !== undefined && timeoutMs === undefined) {
        throw new Error(
          `Durable input [${workflow}.${family}] has an invalid timeout [${options.timeout}]`,
        )
      }
      const operation: Operation = {
        name: inputName(family, key),
        kind: 'input',
        family,
        key,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }
      return Effect.orDie(
        operate(operation, (output, node) =>
          Effect.sync(() => {
            if (node.operation?.timedOut) return { _tag: 'TimedOut' as const }
            const value = schema.decode(output)
            return options === undefined
              ? value
              : { _tag: 'Received' as const, value }
          }),
        ),
      )
    })) as InputWait<InputSchemas>
}

/**
 * The task an activity of a dynamic workflow runs as: named after both,
 * with a separator no declared task may use, and pinned with the workflow.
 */
function activityTask(
  workflow: {
    readonly name: string
    readonly revision: string
    readonly pool: string
  },
  key: string,
  activity: AnyActivity,
): AnyTask {
  const { input, output, error, tags, retry, timeout, title, description } =
    activity
  return taskContract(`${workflow.name}${ACTIVITY_SEPARATOR}${key}`, {
    revision: workflow.revision,
    pool: workflow.pool,
    input,
    output,
    ...(error === undefined ? {} : { error }),
    ...(tags === undefined ? {} : { tags }),
    ...(retry === undefined ? {} : { retry }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
  })
}

function make<
  const Name extends string,
  Input,
  Output,
  const A extends Activities = {},
  const U extends Uses = {},
  const I extends InputSchemas = {},
  const Pool extends string = string,
  const Revision extends string = string,
>(
  name: Name,
  options: DynamicOptions<Input, Output, A, U, I, Pool, Revision>,
): DynamicWorkflow<Name, Input, Output, A, U, I, Pool, Revision> {
  assertName('workflow', name)
  assertRevision('workflow', { name, revision: options.revision })
  const { revision } = options
  if (revision === undefined) {
    throw new Error(`Dynamic workflow [${name}] needs a revision`)
  }
  const {
    input: from,
    output: to,
    activities = {} as A,
    uses: targets = {} as U,
    inputs: schemas = {} as I,
    ...declared
  } = options
  assertKeys(
    name,
    [...Object.keys(activities), ...Object.keys(targets)],
    RESERVED,
  )

  const used = Object.values(targets) as Target[]
  const named = new Set<string>()
  for (const target of used) {
    if (target.revision === undefined) {
      throw new Error(
        `Dynamic workflow [${name}@${revision}] uses unversioned ${target.kind} [${target.name}]: everything a dynamic workflow starts must declare a revision`,
      )
    }
    // Its graph names what it uses by kind and name, as a step names its
    // target: two revisions of one would be one target there.
    const key = `${target.kind}:${target.name}`
    if (named.has(key)) {
      throw new Error(
        `Dynamic workflow [${name}@${revision}] uses ${target.kind} [${target.name}] more than once: one revision of each, under one key`,
      )
    }
    named.add(key)
  }

  const identity = { name, revision, pool: options.pool }
  const activityTasks: Record<string, AnyTask> = Object.create(null)
  for (const key of Object.keys(activities)) {
    activityTasks[key] = activityTask(identity, key, activities[key]!)
  }
  const uses: readonly Target[] = Object.freeze([
    ...used,
    ...Object.values(activityTasks),
  ])

  const input = boundary(from, `workflow input [${name}]`)
  const output = boundary(to, `workflow output [${name}]`)
  // Null prototype, so no family is mistaken for an inherited member.
  const inputs: Record<string, Boundary<unknown>> = Object.create(null)
  for (const family of Object.keys(schemas)) {
    if (!familyPattern.test(family)) {
      throw new Error(
        `Dynamic workflow [${name}] has an invalid input family [${family}]`,
      )
    }
    inputs[family] = boundary(schemas[family]!, `input [${name}.${family}]`)
  }
  Object.freeze(inputs)

  const onFailure = options.onFailure ?? 'block'
  const handles: Record<string, unknown> = Object.create(null)
  for (const [key, task] of Object.entries(activityTasks)) {
    handles[key] = taskCall(key, task, onFailure)
  }
  for (const [key, target] of Object.entries(targets) as [string, Target][]) {
    handles[key] =
      target.kind === 'task'
        ? taskCall(key, target, onFailure)
        : workflowCall(key, target, onFailure)
  }
  handles.input = inputWait(name, inputs)
  Object.freeze(handles)

  type Self = DynamicWorkflow<Name, Input, Output, A, U, I, Pool, Revision>

  const program = (body: Body<Input, Output, Handles<A, U, I>>) => {
    if (typeof body !== 'function') {
      throw new Error(`Missing dynamic workflow body [${name}]`)
    }
    const durable: DurableProgram = Object.freeze({
      kind: 'workflow',
      mode: 'durable',
      ...route(contract),
      replay: replay(name, (stored) =>
        body(input.decode(stored), handles as Handles<A, U, I>).pipe(
          Effect.map((value) => output.encode(value)),
        ),
      ),
      timeout: contract.timeout,
      references: uses.map(reference),
      definition: contract.definition,
    })
    return durable
  }

  // The lists hold the contract itself, so they are filled once it exists.
  const workflows: AnyWorkflowContract[] = []
  const tasks: AnyTask[] = []
  const contract = Object.freeze({
    ...declared,
    name,
    revision,
    kind: 'workflow' as const,
    mode: 'durable' as const,
    input,
    output,
    activities,
    targets,
    steps: [] as const,
    uses,
    inputs: inputs as Self['inputs'],
    definition: describe({
      ...declared,
      name,
      revision,
      kind: 'workflow',
      steps: [],
      mode: 'durable',
      uses,
      inputs,
    }),
    workflows,
    tasks,
    ...contractMethods<Input, Output>(() => contract),
    send: (to, family, key, value) =>
      Client.send(
        contract as unknown as AnyDynamicWorkflow,
        to,
        family as never,
        key,
        value as never,
      ),
    body: (generator) => (input, handles) =>
      Effect.gen(() => generator(input, handles)),
    of: (handlers) => handlers,
    implement: ((
      ...args:
        | [ActivityHandlers<A>, Body<Input, Output, Handles<A, U, I>>]
        | [Body<Input, Output, Handles<A, U, I>>]
    ) => {
      const [handlers, body] =
        args.length === 1 ? [{} as ActivityHandlers<A>, args[0]] : args
      const programs: Program[] = [program(body)]
      for (const key of Object.keys(activityTasks)) {
        const handler = (handlers as Record<string, Handler<any, any, any>>)[
          key
        ]
        if (typeof handler !== 'function') {
          throw new Error(`Missing activity handler [${name}.${key}]`)
        }
        programs.push(taskProgram(activityTasks[key]!, handler))
      }
      for (const key of Object.keys(handlers)) {
        if (!(key in activityTasks)) {
          throw new Error(
            `Dynamic workflow [${name}] has a handler for [${key}], which is no activity of it`,
          )
        }
      }
      return implementation({ contract, programs })
    }) as Self['implement'],
  }) as unknown as Self

  // Generic here, so it is widened by hand to what lists hold.
  const served = new Set<AnyWorkflowContract>([
    contract as unknown as AnyWorkflowContract,
  ])
  const servedTasks = new Set<AnyTask>()
  for (const target of uses) {
    if (target.kind === 'task') {
      servedTasks.add(target)
      continue
    }
    // A workflow's own list holds it, and every child of it.
    for (const child of target.workflows) served.add(child)
    for (const task of target.tasks) servedTasks.add(task)
  }
  workflows.push(...served)
  tasks.push(...servedTasks)
  Object.freeze(workflows)
  Object.freeze(tasks)

  return contract
}

/**
 * Declares a dynamic workflow: one whose steps are decided as a run goes,
 * by a body the coordinator replays from the start against what the run has
 * stored. The body is the implementation's, with the activities' handlers;
 * it must be pure and synchronous, requiring nothing but `Durable`.
 */
export const DynamicWorkflow = Object.freeze({ make })

/**
 * Reaches an operation in a replay: what its node holds when it is done, a
 * failure when it failed, and otherwise a wait that never ends in this
 * replay, which a pass ends by opening the node or by waiting with it.
 */
function operate<A>(
  operation: Operation,
  read: (output: unknown, node: NodeWithoutInput) => Effect.Effect<A>,
  onFailure: OnFailure = 'fail',
  declared?: Boundary<unknown>,
): Effect.Effect<A, OperationFailed, Durable> {
  return Effect.flatMap(Durable, (replaying) => {
    replaying.reached(operation)
    const node = replaying.history.node(operation.name)
    if (node?.status === 'completed') return read(node.output, node)
    // A failure the target declares is an outcome, so it reaches the body
    // typed, whatever `onFailure` says: there is nothing to resume.
    const stored = node?.status === 'failed' ? node.error?.declared : undefined
    if (declared && stored !== undefined) {
      return Effect.flatMap(
        Effect.sync(() => declared.decode(stored)),
        (error) => Effect.fail(error as OperationFailed),
      )
    }
    // Blocked once, it stays so until resumed, whatever the code says now:
    // the body was never shown the failure, and must not be later. Work
    // that never started has nothing to resume, so it never blocks.
    if (
      node?.status === 'failed' &&
      !node.operation?.unstarted &&
      (onFailure === 'block' || node.operation?.blocked)
    ) {
      replaying.blocks(operation.name)
      replaying.waits()
      return wait(replaying, operation.name, true)
    }
    if (node?.status === 'failed') {
      return Effect.fail(
        new OperationFailed({
          operation: operation.name,
          error: node.error ?? { message: 'Operation failed' },
        }),
      )
    }
    // Not opened yet, still under way, or cancelled: a cancelled node never
    // gives a value, and the pass that finds it cancels the run.
    replaying.waits()
    return wait(replaying, operation.name, false)
  })
}

/** A wait that ends only when the replay lets go of it. */
const wait = (
  replaying: Durable['Service'],
  name: string,
  blocked: boolean,
): Effect.Effect<never> =>
  Effect.onInterrupt(Effect.never, () =>
    Effect.sync(() => replaying.releases(name, blocked)),
  )

/**
 * A body as the engine runs it: replayed whole and synchronously against a
 * history. Every branch the body has runs until it ends or waits on an
 * operation, so a replay comes to everything a run may open now.
 */
function replay(
  workflow: string,
  body: (input: unknown) => Effect.Effect<unknown, unknown, Durable>,
): Replay {
  return (history) => {
    const operations: Operation[] = []
    // Counted, as one name is waited on once, but a branch may wait twice.
    const blocked = new Map<string, number>()
    let waiting = 0
    // Disposing of a replay that waits interrupts it, which runs what it
    // has to run when interrupted: its finalizers, `Effect.ensuring` and
    // the like. That is no end of the body, which goes on in a later pass,
    // so nothing they come to is an operation of the run.
    let over = false
    const exit = Effect.runSyncExit(
      Effect.provideService(
        Effect.suspend(() => body(history.input)),
        Durable,
        {
          history,
          reached: (operation) => {
            if (!over) operations.push(operation)
          },
          // Nor is a wait a finalizer comes to then one the body is in.
          waits: () => {
            if (!over) waiting += 1
          },
          blocks: (name) => {
            if (!over) blocked.set(name, (blocked.get(name) ?? 0) + 1)
          },
          // A wait let go of while the replay runs, not by its disposal.
          releases: (name, block) => {
            if (over) return
            waiting -= 1
            if (!block) return
            const left = (blocked.get(name) ?? 1) - 1
            if (left > 0) blocked.set(name, left)
            else blocked.delete(name)
          },
        },
      ),
    )
    over = true
    const outcome = ((): ReplayOutcome => {
      if (Exit.isSuccess(exit)) {
        return { _tag: 'Completed', output: exit.value }
      }
      const failure = Cause.squash(exit.cause)
      if (!Cause.isAsyncFiberError(failure)) {
        // As a handler's failure is stored: a tagged error, or a value that
        // is none, a declared failure let through say, is said whole.
        // `formatJson` throws where a getter does, which would fail the pass.
        const said = () => {
          if (typeof failure === 'string') return failure
          try {
            return Formatter.formatJson(failure)
          } catch {
            return Formatter.format(failure)
          }
        }
        if (!errorLike(failure)) {
          return { _tag: 'Failed', error: { message: said() } }
        }
        const error = storedError(failure)
        return {
          _tag: 'Failed',
          error: error.message === '' ? { ...error, message: said() } : error,
        }
      }
      // The replay is over, and the fiber left waiting would go on beside it.
      failure.fiber.interruptUnsafe()
      if (waiting > 0) return { _tag: 'Suspended' }
      return {
        _tag: 'Failed',
        error: storedError(
          new Error(
            `Dynamic workflow [${workflow}] waited on something other than its operations: its body is replayed by the coordinator and cannot wait, asynchronous work belongs in an activity`,
            { cause: failure },
          ),
        ),
      }
    })()
    return { outcome, operations, blocked: Array.from(blocked.keys()) }
  }
}
