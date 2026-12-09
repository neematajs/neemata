import type * as Effect from 'effect/Effect'

import type {
  DurationString,
  Route,
  RunUnique,
  RunUniqueBehavior,
  RunUniqueScope,
  StoredRun,
} from '../model.ts'
import type { AttemptInfo, Described } from '../program.ts'
import type { Boundary, EffectSchema } from './codec.ts'
import { WrongRun } from '../errors.ts'

export type Labels = {
  readonly title?: string
  readonly description?: string
}

export type UniqueBuilder<Input> =
  | ((input: Input) => readonly unknown[])
  | {
      readonly key: (input: Input) => readonly unknown[]
      readonly scope?: RunUniqueScope
      readonly behavior?: RunUniqueBehavior
    }

/** The unique key a builder makes of an input, with what it says of it. */
export function buildUnique<Input>(
  builder: UniqueBuilder<Input> | undefined,
  input: Input,
): (Pick<RunUnique, 'key'> & Partial<RunUnique>) | undefined {
  if (builder === undefined) return undefined
  if (typeof builder === 'function') return { key: builder(input) }
  const { key, scope, behavior } = builder
  return {
    key: key(input),
    ...(scope === undefined ? {} : { scope }),
    ...(behavior === undefined ? {} : { behavior }),
  }
}

/** What a contract says about every run started from it, from its input. */
export type StartOptions<Input> = {
  readonly tags?: (input: Input) => Readonly<Record<string, string>>
  readonly idempotency?: (input: Input) => readonly unknown[]
  readonly unique?: UniqueBuilder<Input>
}

export type Identity<
  Name extends string,
  Pool extends string,
  Revision extends string | undefined,
> = Labels & {
  readonly name: Name
  /**
   * Pins runs to this exact code. Opaque and compared for equality only;
   * absent is the unversioned lane.
   */
  readonly revision: Revision
  /** The pool whose workers run the handlers implemented for this contract. */
  readonly pool: Pool
  /** Limits one attempt of a task, and the whole run of a workflow. */
  readonly timeout?: DurationString
}

/** What every contract is declared with, its name aside. */
export type ContractOptions<
  Input,
  Output,
  Pool extends string,
  Revision extends string | undefined,
> = Labels &
  StartOptions<Input> & {
    readonly revision?: Revision
    readonly pool: Pool
    readonly timeout?: DurationString
    readonly input: EffectSchema<Input>
    readonly output: EffectSchema<Output>
  }

/**
 * What a task and a workflow contract share: what a run of it is called and
 * pinned to, how its values cross to storage, and what a start saves. A
 * contract holds no handler: clients import it to start and read runs, and
 * workers pair it with an implementation (`.implement`).
 */
export type Contract<
  Kind extends 'task' | 'workflow',
  Name extends string,
  Input,
  Output,
  Pool extends string = string,
  Revision extends string | undefined = string | undefined,
> = Identity<Name, Pool, Revision> &
  StartOptions<Input> & {
    readonly kind: Kind
    readonly input: Boundary<Input>
    readonly output: Boundary<Output>
    /** What a start saves, and what a worker serving it compares a run with. */
    readonly definition: Described
  }

export type AnyContract = Contract<'task' | 'workflow', string, any, any>

export type InputOf<D> = D extends { readonly input: Boundary<infer Input> }
  ? Input
  : never

export type OutputOf<D> = D extends { readonly output: Boundary<infer Output> }
  ? Output
  : never

/**
 * A task or activity handler: it receives the decoded input and produces the
 * decoded output. Interruption is how it is told to stop.
 */
export type Handler<R, Input, Output> = (
  input: Input,
  attempt: AttemptInfo,
) => Effect.Effect<Output, unknown, R>

/** The services a handler requires, from its type. */
export type HandlerServices<H> = H extends (
  ...args: any[]
) => Effect.Effect<any, any, infer R>
  ? R
  : never

export function assertRevision(
  kind: 'task' | 'workflow',
  { name, revision }: { readonly name: string; readonly revision?: unknown },
) {
  if (revision === undefined) return
  if (typeof revision !== 'string' || revision === '') {
    throw new Error(
      `Invalid ${kind} revision [${name}]: expected a non-empty string`,
    )
  }
}

/** Refuses what is not a name; a contract's name is its route. */
export function assertName(kind: 'task' | 'workflow', name: unknown) {
  if (typeof name !== 'string' || name === '') {
    throw new Error(`Invalid ${kind} name: expected a non-empty string`)
  }
  // Reserved for the tasks a dynamic workflow's activities run as, so no
  // declared task can take a route one of them has.
  if (name.includes(ACTIVITY_SEPARATOR)) {
    throw new Error(
      `Invalid ${kind} name [${name}]: [${ACTIVITY_SEPARATOR}] is reserved for activities`,
    )
  }
}

/** Joins a dynamic workflow's name and an activity key into a task's route. */
export const ACTIVITY_SEPARATOR = '#'

export const route = ({ name, revision }: Route): Route =>
  revision === undefined ? { name } : { name, revision }

export const contractKey = ({
  kind,
  name,
  revision,
}: {
  readonly kind: string
  readonly name: string
  readonly revision?: string
}) => JSON.stringify([kind, name, revision ?? null])

export const contractLabel = ({
  kind,
  name,
  revision,
}: {
  readonly kind: string
  readonly name: string
  readonly revision?: string
}) => `${kind} [${name}${revision === undefined ? '' : `@${revision}`}]`

/** A stored run as its contract types it. */
export type DecodedRun<Input, Output> = Omit<StoredRun, 'input' | 'output'> & {
  readonly input: Input
  /** Present once the run has completed. */
  readonly output?: Output
}

/** Whether a run was started from this contract: its kind, name, revision. */
export const isRunOf = (contract: AnyContract, run: StoredRun) =>
  run.kind === contract.kind &&
  run.name === contract.name &&
  run.revision === contract.revision

/**
 * Decodes a run for a caller. Only the contract a run was started from is
 * known to read its values back right, so any other run is refused with
 * `WrongRun`, thrown.
 */
export function decodeRun<D extends AnyContract>(
  contract: D,
  run: StoredRun,
): DecodedRun<InputOf<D>, OutputOf<D>> {
  if (!isRunOf(contract, run)) {
    throw new WrongRun({
      runId: run.id,
      expected: contractLabel(contract),
      found: contractLabel(run),
    })
  }

  const { input, output, ...rest } = run
  return {
    ...rest,
    input: contract.input.decode(input),
    ...(run.status === 'completed'
      ? { output: contract.output.decode(output) }
      : {}),
  }
}
