import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type { RetryPolicy } from '../model.ts'
import type { Execute, TaskProgram } from '../program.ts'
import type { Boundary, EffectSchema } from './codec.ts'
import type {
  Contract,
  ContractOptions,
  Handler,
  HandlerServices,
} from './declaration.ts'
import type { Implementation } from './implementation.ts'
import type { ContractMethods } from './methods.ts'
import { describe } from '../graph/revision.ts'
import { DeclaredFailure } from '../program.ts'
import { boundary } from './codec.ts'
import { assertName, assertRevision, route } from './declaration.ts'
import { implementation } from './implementation.ts'
import { contractMethods } from './methods.ts'

/**
 * A task: a handler that runs as a run of its own, declared without the
 * handler. `.implement(handler)` implements it for a worker.
 */
export type Task<
  Name extends string = string,
  Input = unknown,
  Output = unknown,
  Pool extends string = string,
  Revision extends string | undefined = string | undefined,
  Error = never,
> = TaskShape<Name, Input, Output, Pool, Revision, Error> & {
  /** Implements the task: its handler, whose services a worker provides. */
  readonly implement: <H extends Handler<any, Input, Output>>(
    handler: H,
  ) => Implementation<
    Task<Name, Input, Output, Pool, Revision, Error>,
    HandlerServices<H>
  >
}

/** What a task is, but how it is implemented. */
type TaskShape<
  Name extends string,
  Input,
  Output,
  Pool extends string,
  Revision extends string | undefined,
  Error,
> = Contract<'task', Name, Input, Output, Pool, Revision> &
  ContractMethods<Input, Output, Error> & {
    readonly retry?: RetryPolicy
    /** How the failures the task declares cross to storage. */
    readonly error?: Boundary<Error>
  }

// A task of any types, as a list of contracts holds one: what it is,
// without `implement`, which only the task's own type needs.
export type AnyTask = TaskShape<any, any, any, any, any, any>

/** The failures a contract declares, by their schema. */
export type ErrorOf<D> = D extends { readonly error?: Boundary<infer E> }
  ? E
  : never

/**
 * A handler between its two boundaries. A stored input that does not decode
 * and an output that does not encode fail the attempt, as the handler would.
 */
export function execution<Input, Output>(
  input: Boundary<Input>,
  output: Boundary<Output>,
  handler: Handler<any, Input, Output>,
  error?: Boundary<unknown>,
): Execute {
  const declares = error && Schema.is(error.schema)
  return (stored, attempt) =>
    Effect.suspend(() =>
      Effect.map(handler(input.decode(stored), attempt), (value) =>
        output.encode(value),
      ),
    ).pipe(
      Effect.mapError((failure) => {
        if (!error || !declares!(failure)) return failure
        // A failure its schema cannot encode is stored as any other is.
        try {
          return new DeclaredFailure(error.encode(failure), failure)
        } catch {
          return failure
        }
      }),
    )
}

export type TaskOptions<
  Input,
  Output,
  Pool extends string,
  Revision extends string | undefined,
  Error = never,
> = ContractOptions<Input, Output, Pool, Revision> & {
  readonly retry?: RetryPolicy
  /**
   * The failures the task declares, a union of tagged errors say. One its
   * handler fails with is the task's outcome: it is not tried again, it is
   * stored encoded, and a caller gets it typed.
   */
  readonly error?: EffectSchema<Error>
}

/** The program of a task, with a handler. */
export function taskProgram(
  task: AnyTask,
  handler: Handler<any, any, any>,
): TaskProgram {
  // Types rule this out; untyped callers get a build error, not a run failure.
  if (typeof handler !== 'function') {
    throw new Error(`Missing task handler [${task.name}]`)
  }
  return Object.freeze({
    kind: 'task',
    ...route(task),
    execute: execution(task.input, task.output, handler, task.error),
    retry: task.retry,
    timeout: task.timeout,
    definition: task.definition,
  })
}

/**
 * A task contract under a name checked elsewhere: a declared task's, or the
 * reserved one of a dynamic workflow's activity.
 */
export function taskContract<
  Name extends string,
  Input,
  Output,
  Pool extends string,
  Revision extends string | undefined,
  Error = never,
>(
  name: Name,
  options: TaskOptions<Input, Output, Pool, Revision, Error>,
): Task<Name, Input, Output, Pool, Revision, Error> {
  assertRevision('task', { name, revision: options.revision })
  const { input: from, output: to, error: failure, ...declared } = options
  const input = boundary(from, `task input [${name}]`)
  const output = boundary(to, `task output [${name}]`)
  const contract: Task<Name, Input, Output, Pool, Revision, Error> =
    Object.freeze({
      ...declared,
      revision: options.revision as Revision,
      name,
      kind: 'task' as const,
      input,
      output,
      ...(failure === undefined
        ? {}
        : { error: boundary(failure, `task error [${name}]`) }),
      definition: describe({ ...declared, name, kind: 'task' }),
      ...contractMethods<Input, Output, Error>(() => contract),
      implement: (handler) =>
        implementation({
          contract,
          programs: [taskProgram(contract, handler)],
        }),
    })
  return contract
}

// Two signatures: without `error`, `Error` has no source in the options, and
// a task written inline in a contract's `uses` would take `any` from it.
function make<
  const Name extends string,
  Input,
  Output,
  const Pool extends string,
  const Revision extends string | undefined = undefined,
>(
  name: Name,
  options: TaskOptions<Input, Output, Pool, Revision> & {
    readonly error?: undefined
  },
): Task<Name, Input, Output, Pool, Revision>
function make<
  const Name extends string,
  Input,
  Output,
  const Pool extends string,
  const Revision extends string | undefined = undefined,
  Error = never,
>(
  name: Name,
  options: TaskOptions<Input, Output, Pool, Revision, Error>,
): Task<Name, Input, Output, Pool, Revision, Error>
function make(
  name: string,
  options: TaskOptions<any, any, string, string | undefined, any>,
): AnyTask {
  assertName('task', name)
  return taskContract(name, options)
}

/**
 * Declares a task: its name, the pool whose workers run it, its schemas and
 * policies. The schemas alone decide its types.
 */
export const Task = Object.freeze({ make })
