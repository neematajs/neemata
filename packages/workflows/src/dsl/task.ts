import * as Effect from 'effect/Effect'

import type { RetryPolicy } from '../model.ts'
import type { Execute, TaskProgram } from '../program.ts'
import type { Boundary } from './codec.ts'
import type {
  Contract,
  ContractOptions,
  Handler,
  HandlerServices,
} from './declaration.ts'
import type { ImplementationLayer } from './implementation.ts'
import type { ContractMethods } from './methods.ts'
import { describe } from '../graph/revision.ts'
import { boundary } from './codec.ts'
import { assertName, assertRevision, route } from './declaration.ts'
import { implementationLayer } from './implementation.ts'
import { contractMethods } from './methods.ts'

/**
 * A task: a handler that runs as a run of its own, declared without the
 * handler. `.toLayer(handler)` implements it for a worker.
 */
export type Task<
  Name extends string = string,
  Input = unknown,
  Output = unknown,
  Pool extends string = string,
  Revision extends string | undefined = string | undefined,
> = TaskShape<Name, Input, Output, Pool, Revision> & {
  /** Implements the task: its handler, whose services a worker provides. */
  readonly toLayer: <H extends Handler<any, Input, Output>>(
    handler: H,
  ) => ImplementationLayer<
    Task<Name, Input, Output, Pool, Revision>,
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
> = Contract<'task', Name, Input, Output, Pool, Revision> &
  ContractMethods<Input, Output> & {
    readonly retry?: RetryPolicy
  }

// Without `toLayer`: a layer is contravariant in what it provides, so no
// task's `toLayer` is one of any other task's.
export type AnyTask = TaskShape<any, any, any, any, any>

/**
 * A handler between its two boundaries. A stored input that does not decode
 * and an output that does not encode fail the attempt, as the handler would.
 */
export function execution<Input, Output>(
  input: Boundary<Input>,
  output: Boundary<Output>,
  handler: Handler<any, Input, Output>,
): Execute {
  return (stored, attempt) =>
    Effect.suspend(() =>
      Effect.map(handler(input.decode(stored), attempt), (value) =>
        output.encode(value),
      ),
    )
}

export type TaskOptions<
  Input,
  Output,
  Pool extends string,
  Revision extends string | undefined,
> = ContractOptions<Input, Output, Pool, Revision> & {
  readonly retry?: RetryPolicy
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
    execute: execution(task.input, task.output, handler),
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
>(
  name: Name,
  options: TaskOptions<Input, Output, Pool, Revision>,
): Task<Name, Input, Output, Pool, Revision> {
  assertRevision('task', { name, revision: options.revision })
  const { input: from, output: to, ...declared } = options
  const input = boundary(from, `task input [${name}]`)
  const output = boundary(to, `task output [${name}]`)
  const contract: Task<Name, Input, Output, Pool, Revision> = Object.freeze({
    ...declared,
    revision: options.revision as Revision,
    name,
    kind: 'task' as const,
    input,
    output,
    definition: describe({ ...declared, name, kind: 'task' }),
    ...contractMethods<Input, Output>(() => contract),
    toLayer: (handler) =>
      implementationLayer({
        contract,
        programs: [taskProgram(contract, handler)],
      }),
  })
  return contract
}

function make<
  const Name extends string,
  Input,
  Output,
  const Pool extends string,
  const Revision extends string | undefined = undefined,
>(
  name: Name,
  options: TaskOptions<Input, Output, Pool, Revision>,
): Task<Name, Input, Output, Pool, Revision> {
  assertName('task', name)
  return taskContract(name, options)
}

/**
 * Declares a task: its name, the pool whose workers run it, its schemas and
 * policies. The schemas alone decide its types.
 */
export const Task = Object.freeze({ make })
