import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'

import type {
  AnyImplementationLayer,
  AnyStaticWorkflow,
  AnyTask,
  AnyWorkflowContract,
  InputOf,
} from '../src/dsl/index.ts'
import type { RunRecords } from '../src/model.ts'
import type { StartInput } from '../src/plan/start.ts'
import type { Program, Registry } from '../src/program.ts'
import type { PoolServices, Served } from '../src/worker/serve.ts'
import { implementationOf } from '../src/dsl/implementation.ts'
import { begin, coordinate, settle, start } from '../src/engine.ts'
import { makeInMemoryStore } from '../src/memory.ts'
import { isTerminal, storedError } from '../src/model.ts'
import { registry } from '../src/program.ts'
import { Store } from '../src/store.ts'
import { serving, verify } from '../src/worker/serve.ts'

const LEASE = 30_000
const LIMIT = 100

/**
 * The context a worker of these implementations is given: required when
 * their handlers require something, so a missing service is a type error.
 */
type ContextOf<R> = [R] extends [never]
  ? [context?: Context.Context<never>]
  : [context: Context.Context<R>]

/**
 * Serves contracts on an in-memory store of their own, as a deployment
 * would: checked with `verify`, then run by the programs their
 * implementations give, handlers provided with `context`.
 */
export function serve<const L extends AnyImplementationLayer = never>(
  served: Served<L>,
  ...[context]: ContextOf<PoolServices<L, string>>
) {
  verify(served)
  return engine(serving(served), context ?? Context.empty())
}

/** Serves programs as they are, written by hand or taken from a contract. */
export function servePrograms<R = never>(
  programs: readonly Program[],
  context: Context.Context<R> = Context.empty() as Context.Context<R>,
) {
  return engine(registry(programs), context)
}

/**
 * The one program a worker runs for a contract: its implementation's, or
 * the one a static workflow without activities carries.
 */
export function programOf(
  source: AnyImplementationLayer | AnyStaticWorkflow,
): Program {
  const implementation = Layer.isLayer(source)
    ? implementationOf(source)
    : (source as AnyStaticWorkflow).builtIn
  const [program, ...rest] = implementation?.programs ?? []
  if (!program || rest.length > 0) {
    throw new Error('Expected exactly one program')
  }
  return program
}

/**
 * Coordination passes by the engine, handlers run here with `context`, as a
 * worker would.
 */
function engine<R>(served: Registry, context: Context.Context<R>) {
  const { store, inspect } = makeInMemoryStore()
  const provide = <A, E>(effect: Effect.Effect<A, E, Store>) =>
    Effect.provideService(effect, Store, store)

  /** One pass of every run that is due one; answers how many. */
  const pass = provide(
    Effect.gen(function* () {
      const claims = yield* store.claim({
        lanes: [{ kind: 'continueRun', routes: served.workflows }],
        limit: LIMIT,
        leaseMs: LEASE,
      })
      for (const claim of claims) yield* coordinate(served, claim)
      return claims.length
    }),
  )

  /** Runs the handler of every due attempt and settles what it came to. */
  const execute = provide(
    Effect.gen(function* () {
      const claims = yield* store.claim({
        lanes: [
          { kind: 'runAttempt', routes: served.workflows },
          { kind: 'runTask', routes: served.tasks },
        ],
        limit: LIMIT,
        leaseMs: LEASE,
      })

      for (const claim of claims) {
        const begun = yield* begin(served, claim)
        if (begun._tag !== 'Begun') {
          return yield* Effect.die(`Attempt was not begun: ${begun._tag}`)
        }
        const exit = yield* Effect.exit(
          Effect.provideContext(
            begun.executable.execute(claim.command.input, begun.attempt),
            context as Context.Context<never>,
          ),
        )
        yield* settle(
          served,
          claim,
          Exit.isSuccess(exit)
            ? { _tag: 'Completed', output: exit.value }
            : { _tag: 'Failed', error: storedError(Cause.squash(exit.cause)) },
        )
      }
      return claims.length
    }),
  )

  const load = (runId: string) =>
    Effect.map(store.load(runId), (records) => records!)

  /** Passes and executes until the run has ended. */
  const drain = (runId: string) =>
    Effect.gen(function* () {
      for (let round = 0; round < 20; round++) {
        yield* pass
        yield* execute
        const records = yield* load(runId)
        if (isTerminal(records.run.status)) return records
      }
      return yield* Effect.die(`Run [${runId}] did not settle`)
    })

  /** Starts a run from what is stored for it, as the engine takes it. */
  const startStored = (input: StartInput) =>
    Effect.map(provide(start(input)), ({ run }) => run)

  /** Starts a run as a typed caller would: with the encoded input. */
  const startTyped = <D extends AnyTask | AnyWorkflowContract>(
    contract: D,
    input: InputOf<D>,
  ) => {
    const { kind, name, revision } = contract
    return startStored({
      kind,
      name,
      ...(revision === undefined ? {} : { revision }),
      input: contract.input.encode(input),
    })
  }

  return {
    inspect,
    pass,
    execute,
    load,
    drain,
    start: startTyped,
    startStored,
    /** Starts a run and works it to its end. */
    run: <D extends AnyTask | AnyWorkflowContract>(
      contract: D,
      input: InputOf<D>,
    ) => Effect.flatMap(startTyped(contract, input), ({ id }) => drain(id)),
  }
}

/** The stored node of a run, by name. */
export const node = (records: RunRecords, name: string) =>
  records.nodes.find((candidate) => candidate.name === name)

const erased = (value: unknown): unknown =>
  typeof value === 'function'
    ? 'function'
    : value !== null && typeof value === 'object'
      ? Array.isArray(value)
        ? value.map(erased)
        : Object.fromEntries(
            Object.entries(value).flatMap(([key, member]) =>
              key === 'definition' ? [] : [[key, erased(member)]],
            ),
          )
      : value

/**
 * A program without its functions, which no two declarations share, and
 * without the descriptions it carries, which `revisions.spec.ts` asserts.
 */
export const shape = (program: Program) => erased(program)
