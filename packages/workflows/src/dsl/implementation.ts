import type { Pipeable } from 'effect/Pipeable'
import type * as Tracer from 'effect/Tracer'
import { dual } from 'effect/Function'
import * as Layer from 'effect/Layer'
import { pipeArguments } from 'effect/Pipeable'

import type { Program } from '../program.ts'
import type { AnyContract } from './declaration.ts'
import { contractKey, contractLabel } from './declaration.ts'

declare const services: unique symbol
declare const failures: unique symbol

/**
 * What a worker runs for one contract: the programs the engine advances and
 * executes. A plain value, as a contract is: a worker reads what it serves
 * and checks it before it acquires anything.
 *
 * `R` is what its handlers require of the worker that runs them, on the
 * contract's pool, carried in the type only. Invariant, so no annotation can
 * widen it to `never` and drop a service from the check. `E` is what
 * building the layers it was given with `Implementation.provide` can fail
 * with, as that worker starts.
 */
export interface Implementation<
  out C extends AnyContract,
  in out R,
  out E = never,
>
  extends ImplementationShape<C>, Pipeable {
  // Required, though no value holds it: optional, a value of any services
  // would be one of none, by way of `AnyImplementation`.
  readonly [services]: (r: R) => R
  readonly [failures]: () => E
}

/** What every implementation is, whatever its handlers require. */
interface ImplementationShape<out C extends AnyContract> {
  readonly contract: C
  readonly programs: readonly Program[]
  /**
   * The services its handlers are given beside the worker's, as a layer the
   * worker that runs them builds as it starts. See `Implementation.provide`.
   */
  readonly provided?: Layer.Layer<any, any, any>
}

/**
 * An implementation of any contract, with what its handlers require erased:
 * a worker given one by this type requires `unknown`.
 */
export type AnyImplementation = ImplementationShape<any>

/** The services the handlers of these implementations require. */
export type ImplementationServices<I> =
  I extends Implementation<any, infer R, any> ? R : never

/** The contracts these implementations are of. */
export type ImplementedContracts<I> =
  I extends Implementation<infer C, any, any> ? C : never

// What `.implement` made, so anything else given to a worker is refused by
// name rather than failing wherever its programs are first read.
const made = new WeakSet<object>()

export function implementation<C extends AnyContract, R, E = never>(
  value: ImplementationShape<C>,
): Implementation<C, R, E> {
  const pipeable = Object.freeze({
    ...value,
    pipe() {
      // oxlint-disable-next-line prefer-rest-params
      return pipeArguments(this, arguments)
    },
  })
  made.add(pipeable)
  // `R` and `E` are the caller's to state: the types of its handlers and of
  // the layers it was given.
  return pipeable as unknown as Implementation<C, R, E>
}

/**
 * What is still required once a layer is given. Not only what the layer
 * does not provide: what an attempt has of its own a worker leaves as it is
 * (`src/worker/provided.ts`), so a handler that requires one still requires
 * it of its worker, whatever the layer provides, a layer of `any` included.
 */
type Remaining<R, ROut> =
  | Exclude<R, ROut>
  | Extract<R, Tracer.ParentSpan | Layer.CurrentMemoMap>

/**
 * Gives the handlers of an implementation services of their own, as
 * `Effect.provide` would around each handler, but for when the layer is
 * built: once by each worker that runs those handlers, as it starts, and
 * released when it has stopped. A coordinator runs no handler and builds
 * none; an execution worker builds those of its pool alone.
 *
 * The handlers see these services before the worker's, so one handler can
 * have another instance of a service the others share. What the layer
 * requires is the worker's to provide. Given again, the layer given first
 * is the nearer one, as with `Effect.provide`: its services come first, and
 * what it requires may come from the next. One layer given to several
 * implementations is built once by a worker, and shared.
 */
const provide: {
  <ROut, E2, RIn>(
    layer: Layer.Layer<ROut, E2, RIn>,
  ): <C extends AnyContract, R, E>(
    self: Implementation<C, R, E>,
  ) => Implementation<C, Remaining<R, ROut> | RIn, E | E2>
  <C extends AnyContract, R, E, ROut, E2, RIn>(
    self: Implementation<C, R, E>,
    layer: Layer.Layer<ROut, E2, RIn>,
  ): Implementation<C, Remaining<R, ROut> | RIn, E | E2>
} = dual(2, (given: AnyImplementation, layer: Layer.Layer<any, any, any>) => {
  // Of what `.implement` made alone: a copy made by hand must not become
  // one a worker takes by being given a layer.
  const self = implementationOf(given)
  return implementation({
    contract: self.contract,
    programs: self.programs,
    provided: self.provided ? Layer.provideMerge(self.provided, layer) : layer,
  })
})

/** What is done with an implementation a contract's `.implement` made. */
export const Implementation = Object.freeze({ provide })

/** An implementation `.implement` made. Throws for anything else. */
export function implementationOf(value: unknown): AnyImplementation {
  if (typeof value !== 'object' || value === null || !made.has(value)) {
    throw new Error(
      'Workflow implementations must be what a contract’s `.implement` returns',
    )
  }
  return value as AnyImplementation
}

/**
 * The implementations of a list, one per contract. Two for one contract
 * would leave which runs its runs to their order.
 */
export function implementationsOf(
  values: readonly unknown[],
): ReadonlyMap<string, AnyImplementation> {
  const byKey = new Map<string, AnyImplementation>()
  const duplicates = new Set<string>()
  for (const value of values) {
    const implementation = implementationOf(value)
    const key = contractKey(implementation.contract)
    if (byKey.has(key)) duplicates.add(contractLabel(implementation.contract))
    byKey.set(key, implementation)
  }
  if (duplicates.size > 0) {
    throw new Error(
      `Implementations of [${Array.from(duplicates).join(', ')}] are given more than once`,
    )
  }
  return byKey
}
