import * as Context from 'effect/Context'
import * as Layer from 'effect/Layer'

import type { Program } from '../program.ts'
import type { AnyContract } from './declaration.ts'
import { contractKey, contractLabel } from './declaration.ts'

declare const services: unique symbol

/**
 * What a worker runs for one contract: the programs the engine advances and
 * executes. `R` is what its handlers require, carried in the type only:
 * nothing is required to build an implementation, and a worker requires `R`
 * where it runs the handlers, on the contract's pool. Invariant, so no
 * annotation can widen it to `never` and drop a service from the check.
 */
export interface Implementation<
  out C extends AnyContract,
  in out R,
> extends ImplementationShape<C> {
  readonly [services]?: (r: R) => R
}

/** What every implementation is, whatever its handlers require. */
interface ImplementationShape<out C extends AnyContract> {
  readonly contract: C
  readonly programs: readonly Program[]
}

// No services, and `any` as the contract: a layer is contravariant in what
// it provides, so a layer of one contract's implementation is a layer of
// this alone.
export type AnyImplementation = ImplementationShape<any>

/** An implementation as `.toLayer` provides it. */
export type ImplementationLayer<C extends AnyContract, R> = Layer.Layer<
  Implementation<C, R>
>

export type AnyImplementationLayer = Layer.Layer<AnyImplementation, any, any>

/** The services the implementations of these layers require. */
export type ImplementationServices<L> =
  L extends Layer.Layer<infer I, any, any>
    ? I extends Implementation<any, infer R>
      ? R
      : never
    : never

/** The contracts these layers implement. */
export type ImplementedContracts<L> =
  L extends Layer.Layer<infer I, any, any>
    ? I extends Implementation<infer C, any>
      ? C
      : never
    : never

const keys = new Map<
  string,
  Context.Key<AnyImplementation, AnyImplementation>
>()

/** The service an implementation of this contract is provided as. */
export function implementationKey<C extends AnyContract>(
  contract: C,
): Context.Key<Implementation<C, any>, Implementation<C, any>> {
  const key = contractKey(contract)
  let known = keys.get(key)
  if (!known) {
    known = Context.Service<AnyImplementation>(
      `@nmtjs/workflows/Implementation/${key}`,
    )
    keys.set(key, known)
  }
  return known as Context.Key<Implementation<C, any>, Implementation<C, any>>
}

// Workers take implementations as the layers `.toLayer` made, and read what
// they hold without building them: a worker checks what it serves before it
// acquires anything.
const implemented = new WeakMap<object, AnyImplementation>()

export function implementationLayer<C extends AnyContract, R>(
  implementation: Implementation<C, R>,
): ImplementationLayer<C, R> {
  const layer = Layer.succeed(
    implementationKey(implementation.contract),
    Object.freeze(implementation),
  ) as ImplementationLayer<C, R>
  implemented.set(layer, implementation)
  return layer
}

/** What a layer `.toLayer` made implements. Throws for any other layer. */
export function implementationOf(layer: unknown): AnyImplementation {
  const implementation =
    typeof layer === 'object' && layer !== null
      ? implemented.get(layer)
      : undefined
  if (!implementation) {
    throw new Error(
      'Workflow implementations must be the layers a contract’s `.toLayer` returns, as they are',
    )
  }
  return implementation
}

/**
 * The implementations of a list of layers, one per contract. Two for one
 * contract would leave which runs its runs to the order of a merge.
 */
export function implementationsOf(
  layers: readonly unknown[],
): ReadonlyMap<string, AnyImplementation> {
  const byKey = new Map<string, AnyImplementation>()
  const duplicates = new Set<string>()
  for (const layer of layers) {
    const implementation = implementationOf(layer)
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
