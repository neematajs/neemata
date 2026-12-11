import type { WorkerUpdate } from '../build/updates.ts'
import type { PatchOutcome } from './protocol.ts'

/**
 * The globals shared by the worker entry and the patch client Rolldown
 * injects into development worker artifacts (lib/patch-client.js). The
 * entry sets the DevRuntime class, output generation, pull, guard and accept
 * hook before importing the artifact; the client installs `__neem_patches__`
 * while the artifact evaluates.
 */
export type PatchGlobal = typeof globalThis & {
  // Rolldown's DevRuntime class from `rolldown/experimental/runtime`, which
  // the client extends.
  __neem_dev_runtime__?: unknown
  // The DevEngine HMR generation of the artifact being loaded.
  __neem_output_generation__?: number
  // Pulls and runs the patch for a DevRuntime query; a reason means the
  // DevEngine can no longer patch this thread.
  __neem_pull_patch__?: (query: string) => Promise<{ reload?: string }>
  // Called before the client disposes anything: a reason refuses the patch
  // while the running runtime instance is still intact.
  __neem_patch_guard__?: () => string | undefined
  // Called from the worker definition's accept callback, after disposal: any
  // failure leaves no instance serving.
  __neem_accept_worker__?: (worker: unknown) => Promise<void>
  __neem_patches__?: PatchClient
}

export type PatchClient = {
  apply: (update: WorkerUpdate) => Promise<PatchOutcome>
}
