import * as Rpc from 'effect/rpc/Rpc'
import * as RpcGroup from 'effect/rpc/RpcGroup'
import * as Schema from 'effect/Schema'
import * as Transferable from 'effect/workers/Transferable'

import type { NeemWorkerErrorOrigin } from '../shared/errors.ts'
import type { SerializedError } from './utils.ts'
import { runtimeUpstreamsSchema } from './schemas/runtime.ts'

export type { HostRunnerData as RunnerWorkerData } from './host/runner-protocol.ts'
export type {
  RuntimeWorkerData as ThreadWorkerData,
  WorkerPatchResult,
} from './worker/protocol.ts'

// Only application-owned data bypasses JSON encoding; its envelope is validated.
const opaque = Transferable.schema(Schema.Unknown, () => [])
// Errors cross threads as JSON-shaped data: Bun's structured clone drops `cause`.
const error = Schema.toCodecJson(Schema.ErrorInstance({ includeStack: true }))
const startFailure = Schema.Struct({
  origin: Schema.Literals(['bootstrap', 'start']),
  error,
})
export type WorkerStartFailure = typeof startFailure.Type

// Fatal reporting must remain synchronous when a thread is about to exit.
export const FATAL_FRAME = 2
export type WorkerFatal = SerializedError & { origin: NeemWorkerErrorOrigin }
export type FatalFrame = readonly [typeof FATAL_FRAME, WorkerFatal]

// Optional fields use `optional`, not `optionalKey`: producers spread values
// that may be undefined, and `optionalKey` rejects a present undefined key.
export const workerUpdateSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('Changed'),
    changedIds: Schema.Array(Schema.String),
    staleIds: Schema.Array(Schema.String),
    gen: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal('FullReload'),
    reason: Schema.optional(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal('Noop') }),
])
const patchResult = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal('applied'),
    patches: Schema.Int,
    upstreams: runtimeUpstreamsSchema,
  }),
  Schema.Struct({
    outcome: Schema.Literals(['rejected', 'unavailable']),
    patches: Schema.Int,
    reason: Schema.String,
  }),
])
const ExitBudget = {
  /** Milliseconds on the clock threads share; see `exitDeadline`. */
  exitBy: Schema.Number,
}

export const ThreadRpcs = RpcGroup.make(
  Rpc.make('start', { success: runtimeUpstreamsSchema, error: startFailure }),
  Rpc.make('patch', {
    payload: { update: workerUpdateSchema },
    success: patchResult,
  }),
  // Answered from the worker's event loop, so no reply means it is blocked.
  Rpc.make('ping'),
  Rpc.make('stop', { payload: ExitBudget }),
)
export type ThreadRpcs = RpcGroup.Rpcs<typeof ThreadRpcs>

export const RunnerRpcs = RpcGroup.make(
  Rpc.make('plan', {
    success: Schema.Struct({
      workers: Schema.Union([
        Schema.Array(opaque),
        Schema.Record(Schema.String, Schema.Array(opaque)),
      ]),
      roles: Schema.optional(
        Schema.Union([
          Schema.Array(Schema.String),
          Schema.Record(Schema.String, Schema.Array(Schema.String)),
        ]),
      ),
      options: Schema.optionalKey(opaque),
    }),
    error,
  }),
  Rpc.make('start', {
    payload: {
      threads: Schema.Array(
        Schema.Struct({ name: Schema.String, port: Transferable.MessagePort }),
      ),
    },
    error,
  }),
  Rpc.make('stop', { error }),
  Rpc.make('shutdown', { payload: ExitBudget }),
)
export type RunnerRpcs = RpcGroup.Rpcs<typeof RunnerRpcs>
