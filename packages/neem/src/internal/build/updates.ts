/**
 * Neem's description of one DevEngine update. The compiler maps Rolldown's
 * own type to this at its boundary, so supervision code does not depend on
 * `rolldown/experimental`. Every thread of a runtime gets the same update: it
 * carries no code, and each thread pulls what it lacks over the patch channel
 * (patch-channel.ts).
 */
export type WorkerUpdate =
  | {
      type: 'Changed'
      changedIds: readonly string[]
      staleIds: readonly string[]
      gen: number
    }
  | { type: 'FullReload'; reason?: string }
  | { type: 'Noop' }
