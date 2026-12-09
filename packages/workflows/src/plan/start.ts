import type { DefinitionConflict } from '../errors.ts'
import type {
  Headers,
  Route,
  RunKind,
  RunUnique,
  StoredRun,
  Timestamp,
} from '../model.ts'
import type { Described } from '../program.ts'
import type { ReadScope, Plan } from '../store.ts'
import type { Draft } from './draft.ts'
import { IdempotencyConflict, RunConflict } from '../errors.ts'
import { continueRun } from '../model.ts'
import { conflicting, described, save } from './definitions.ts'
import { planning, Refused } from './draft.ts'
import { canonical, idempotencyKey, uniqueKey } from './keys.ts'
import { startTask } from './task.ts'

export type StartInput = Route & {
  /** What the route names; a workflow when omitted. */
  readonly kind?: RunKind
  /**
   * The description of the program the route names. Its records are saved
   * with the run; without one the run names no graph and nothing is saved.
   */
  readonly definition?: Described
  readonly input: unknown
  readonly tags?: Readonly<Record<string, string>>
  /** Kept with a run this start creates; one it joins keeps its own. */
  readonly headers?: Headers
  readonly idempotencyKey?: readonly unknown[]
  readonly unique?: Pick<RunUnique, 'key'> & Partial<RunUnique>
  /**
   * What starts the run, a workflow's first pass or a task's first attempt,
   * is not delivered before this time.
   */
  readonly startAt?: Timestamp
}

export type Started = {
  readonly run: StoredRun
  /** False when an existing run answered the start. */
  readonly created: boolean
}

export type StartError = DefinitionConflict | IdempotencyConflict | RunConflict

/** A unique constraint with what it leaves unsaid filled in. */
export function resolveUnique(
  unique: StartInput['unique'],
): RunUnique | undefined {
  if (!unique) return undefined
  const { key, scope = 'active', behavior = 'reject' } = unique
  return { key, scope, behavior }
}

/** The most a run's headers may take, as compact JSON in UTF-8 bytes. */
export const HEADERS_LIMIT = 8_192

/**
 * Headers as a run keeps them: a copy, which the caller's later changes do
 * not reach. Anything but a string map, or one past `HEADERS_LIMIT`, is the
 * caller's mistake and a defect: nothing is written.
 */
export function storedHeaders(headers: Headers): Headers {
  if (
    typeof headers !== 'object' ||
    headers === null ||
    Array.isArray(headers)
  ) {
    throw new TypeError('Run headers are not a string map')
  }
  const entries = Object.entries(headers)
  for (const [key, value] of entries) {
    if (typeof value !== 'string') {
      throw new TypeError(`Run header [${key}] is not a string`)
    }
  }
  // Defined, not assigned: a key such as `__proto__` is kept as given.
  const copy = Object.fromEntries(entries)
  const size = new TextEncoder().encode(JSON.stringify(copy)).byteLength
  if (size > HEADERS_LIMIT) {
    throw new RangeError(
      `Run headers take ${size} bytes, more than the ${HEADERS_LIMIT} allowed`,
    )
  }
  return copy
}

export function startScope(input: StartInput): ReadScope {
  const unique = resolveUnique(input.unique)
  return {
    keys: [
      ...(input.idempotencyKey ? [idempotencyKey(input.idempotencyKey)] : []),
      ...(unique ? [uniqueKey(unique)] : []),
    ],
    definitions: (input.definition?.records ?? []).map(({ key }) => key),
  }
}

/**
 * Creates a root run with the keys it holds and what starts it: a workflow's
 * first pass or a task's first attempt. Its keys were seen free.
 */
export function createRoot(
  draft: Draft,
  root: Route &
    Pick<StoredRun, 'kind' | 'input' | 'graphHash' | 'presentation'> &
    Partial<Pick<StoredRun, 'tags' | 'headers' | 'idempotencyKey' | 'unique'>> &
    Pick<StartInput, 'startAt'>,
): StoredRun {
  const { startAt, kind, graphHash, presentation, ...rest } = root
  const { idempotencyKey: idempotency, unique } = root
  const id = draft.id('run')
  const fields = {
    ...rest,
    id,
    rootRunId: id,
    ...(graphHash === undefined ? {} : { graphHash }),
    ...(presentation === undefined ? {} : { presentation }),
  }
  if (idempotency) draft.acquire(idempotencyKey(idempotency), id)
  if (unique) draft.acquire(uniqueKey(unique), id)

  if (kind === 'task') return startTask(draft, fields, { startAt })
  const run = draft.createRun({ ...fields, kind })
  draft.enqueue(continueRun(run), startAt)
  return run
}

/** What a start is of, its revision absent on the unversioned lane. */
type Target = {
  readonly kind: RunKind
  readonly name: string
  readonly revision: string | undefined
}

const sameRunnable = (run: StoredRun, { kind, name, revision }: Target) =>
  run.kind === kind && run.name === name && run.revision === revision

/**
 * The run that holds a unique key, if any. An `active` key is released in
 * the commit that ends its run, so a key that is held is held by a run that
 * counts.
 */
export function uniqueHolder(
  draft: Draft,
  unique: RunUnique,
): StoredRun | undefined {
  const holderId = draft.holder(uniqueKey(unique))
  return holderId === undefined ? undefined : draft.head(holderId)
}

/**
 * How a start of `route` is answered when its unique key is held: with the
 * holder when it joins it, else with the conflict. `undefined` when the key
 * is free.
 */
export function answerHeld(
  draft: Draft,
  unique: RunUnique,
  route: Target,
): Started | Refused<RunConflict> | undefined {
  const holder = uniqueHolder(draft, unique)
  if (!holder) return undefined
  const joining = unique.behavior === 'join'
  // Two unversioned runs join whatever they are. Once either side is
  // pinned, joining must hand the caller a run of the contract it
  // asked for, never one that merely shares the key.
  const unpinned = holder.revision === undefined && route.revision === undefined
  if (joining && (unpinned || sameRunnable(holder, route))) {
    return { run: holder, created: false }
  }
  const { id: runId, status } = holder
  const { key, scope } = unique
  return new Refused(
    new RunConflict({
      runId,
      status,
      key,
      scope,
      ...(joining
        ? {
            holder: {
              kind: holder.kind,
              name: holder.name,
              ...(holder.revision === undefined
                ? {}
                : { revision: holder.revision }),
            },
          }
        : {}),
    }),
  )
}

export function planStart(input: StartInput): Plan<Started, StartError> {
  const { kind = 'workflow', name, revision, definition } = input
  const unique = resolveUnique(input.unique)
  const headers =
    input.headers === undefined ? undefined : storedHeaders(input.headers)
  const records = definition?.records ?? []
  const target = { kind, name, revision }

  return planning<Started, StartError>((draft) => {
    // A definition changed under a saved revision starts nothing, not even
    // as the replay of a request that once did.
    const conflict = conflicting(draft, records)
    if (conflict) return new Refused(conflict)

    const idempotency =
      input.idempotencyKey && idempotencyKey(input.idempotencyKey)
    if (idempotency !== undefined) {
      const holderId = draft.holder(idempotency)
      const holder = holderId === undefined ? undefined : draft.head(holderId)
      if (holder) {
        // The key names one request: the same request again is answered with
        // its run, anything else under the key is a caller's mistake.
        const replay =
          sameRunnable(holder, target) &&
          canonical(holder.input) === canonical(input.input)
        return replay
          ? { run: holder, created: false }
          : new Refused(new IdempotencyConflict({ name, runId: holder.id }))
      }
    }

    if (unique) {
      const held = answerHeld(draft, unique, target)
      if (held) return held
    }

    save(draft, records)
    const run = createRoot(draft, {
      kind,
      name,
      ...(revision === undefined ? {} : { revision }),
      ...described(definition),
      input: input.input,
      ...(input.tags === undefined ? {} : { tags: input.tags }),
      ...(headers === undefined ? {} : { headers }),
      ...(input.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: input.idempotencyKey }),
      ...(unique === undefined ? {} : { unique }),
      ...(input.startAt === undefined ? {} : { startAt: input.startAt }),
    })
    return { run, created: true }
  })
}
