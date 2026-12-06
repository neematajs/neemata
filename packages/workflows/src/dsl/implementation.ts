import type { Program } from '../program.ts'
import type { AnyContract } from './declaration.ts'
import { contractKey, contractLabel } from './declaration.ts'

declare const services: unique symbol

/**
 * What a worker runs for one contract: the programs the engine advances and
 * executes. A plain value, as a contract is: a worker reads what it serves
 * and checks it before it acquires anything. `R` is what its handlers
 * require, carried in the type only: a worker requires `R` where it runs the
 * handlers, on the contract's pool, and is given it as any Effect is.
 * Invariant, so no annotation can widen it to `never` and drop a service
 * from the check.
 */
export interface Implementation<
  out C extends AnyContract,
  in out R,
> extends ImplementationShape<C> {
  // Required, though no value holds it: optional, a value of any services
  // would be one of none, by way of `AnyImplementation`.
  readonly [services]: (r: R) => R
}

/** What every implementation is, whatever its handlers require. */
interface ImplementationShape<out C extends AnyContract> {
  readonly contract: C
  readonly programs: readonly Program[]
}

/**
 * An implementation of any contract, with what its handlers require erased:
 * a worker given one by this type requires `unknown`.
 */
export type AnyImplementation = ImplementationShape<any>

/** The services the handlers of these implementations require. */
export type ImplementationServices<I> =
  I extends Implementation<any, infer R> ? R : never

/** The contracts these implementations are of. */
export type ImplementedContracts<I> =
  I extends Implementation<infer C, any> ? C : never

// What `.implement` made, so anything else given to a worker is refused by
// name rather than failing wherever its programs are first read.
const made = new WeakSet<object>()

export function implementation<C extends AnyContract, R>(
  value: ImplementationShape<C>,
): Implementation<C, R> {
  made.add(Object.freeze(value))
  // `R` is the caller's to state: the type of its handlers.
  return value as Implementation<C, R>
}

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
