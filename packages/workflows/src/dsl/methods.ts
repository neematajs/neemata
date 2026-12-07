import * as Effect from 'effect/Effect'

import type {
  ListFilter,
  StartOptions as ClientStartOptions,
  WatchOptions,
} from '../client.ts'
import type {
  RunCancelled,
  RunConflict,
  RunFailed,
  RunNotFound,
  RunNotRoot,
  RunNotTerminal,
  StorageError,
} from '../errors.ts'
import type { StartError } from '../plan/start.ts'
import type { ListedRun, Store } from '../store.ts'
import type { AnyContract, DecodedRun } from './declaration.ts'
import * as Client from '../client.ts'
import { WrongRun } from '../errors.ts'
import { contractLabel } from './declaration.ts'

type ContractFilter = Omit<ListFilter, 'kind' | 'name' | 'revision'>

/**
 * What a client does with the runs of one contract, typed by it. Each is an
 * Effect that requires `Store`, and so takes part in whatever transaction
 * the store is in. Calls by run id alone, as an operator makes them, are
 * `Client`'s.
 */
export type ContractMethods<Input, Output, Error = never> = {
  /**
   * Starts a run, or answers with the run its keys name. One commit: the
   * run, what starts it and the definitions it is pinned to.
   */
  readonly start: (
    input: Input,
    options?: ClientStartOptions,
  ) => Effect.Effect<
    DecodedRun<Input, Output>,
    StartError | StorageError,
    Store
  >
  /**
   * Waits for a run of this contract to end, and has its output; a failure
   * the contract declares, typed, when the run ended with one. A blocked
   * run has not ended: bound the wait with `Effect.timeout`. Never inside
   * the transaction that started the run, which no worker sees until it
   * commits.
   */
  readonly wait: (
    runId: string,
    options?: WatchOptions,
  ) => Effect.Effect<
    Output,
    Error | RunFailed | RunCancelled | RunNotFound | WrongRun | StorageError,
    Store
  >
  /** `start`, then `wait`: never inside a transaction, as `wait`. */
  readonly run: (
    input: Input,
    options?: ClientStartOptions & WatchOptions,
  ) => Effect.Effect<
    Output,
    Error | StartError | RunFailed | RunCancelled | RunNotFound | StorageError,
    Store
  >
  /** The run, `undefined` when it does not exist; `WrongRun` for another's. */
  readonly get: (
    runId: string,
  ) => Effect.Effect<
    DecodedRun<Input, Output> | undefined,
    WrongRun | StorageError,
    Store
  >
  /** Runs of this contract, of its revision only. */
  readonly list: (filter?: ContractFilter) => Effect.Effect<
    {
      readonly runs: readonly DecodedRun<Input, Output>[]
      readonly nextCursor?: string
    },
    StorageError,
    Store
  >
  /** As `list`, without payloads. */
  readonly listSummaries: (filter?: ContractFilter) => Effect.Effect<
    {
      readonly runs: readonly ListedRun[]
      readonly nextCursor?: string
    },
    StorageError,
    Store
  >
  /**
   * Starts a new run with the input, tags and unique key of an ended root
   * run of this contract. `WrongRun` for a run of another.
   */
  readonly restart: (
    runId: string,
    options?: ClientStartOptions,
  ) => Effect.Effect<
    DecodedRun<Input, Output>,
    | StartError
    | RunConflict
    | RunNotFound
    | RunNotRoot
    | RunNotTerminal
    | WrongRun
    | StorageError,
    Store
  >
  /**
   * The idempotency key the contract builds from an input, for a caller
   * that derives its own from it. Throws when the contract declares none.
   */
  readonly idempotencyKey: (input: Input) => readonly unknown[]
}

/**
 * The client methods of a contract. Given a thunk, as they are made before
 * the contract they belong to exists.
 */
export function contractMethods<Input, Output, Error = never>(
  self: () => AnyContract,
): ContractMethods<Input, Output, Error> {
  return {
    start: (input, options) => Client.start(self(), input, options),
    wait: (runId, options) => Client.wait(self(), runId, options),
    run: (input, options) => Client.run(self(), input, options),
    get: (runId) => Client.read(self(), runId),
    list: (filter) => Client.listOf(self(), filter),
    listSummaries: (filter) => Client.listSummariesOf(self(), filter),
    restart: (runId, options = {}) => {
      const contract = self()
      return Client.restart(runId, {
        ...options,
        definitions: [contract],
      }).pipe(
        Effect.catchTag('UnknownDefinition', (unknown) =>
          Effect.fail(
            new WrongRun({
              runId,
              expected: contractLabel(contract),
              found: contractLabel(unknown),
            }),
          ),
        ),
      )
    },
    idempotencyKey: (input) => {
      const contract = self()
      if (!contract.idempotency) {
        throw new Error(
          `${contractLabel(contract)} declares no idempotency key to build`,
        )
      }
      return contract.idempotency(input)
    },
  } as ContractMethods<Input, Output, Error>
}
