import type { MessagePort } from 'node:worker_threads'

import type {
  NeemMode,
  NeemResolvedArtifact,
  NeemRuntimeUpstream,
} from '../../shared/types.ts'
import type { ManifestLogger } from '../manifest/manifest.ts'

export type RuntimeWorkerData = {
  patchClientId: string
  mode: NeemMode
  runtimeName: string
  name: string
  data: unknown
  artifact: NeemResolvedArtifact
  outDir: string
  logger?: ManifestLogger
  port: MessagePort
  // Development only: the `rolldown/experimental/runtime` module, which
  // declares the DevRuntime class the patch client extends. The host resolves
  // it because the worker entry is bundled into outDir, where Rolldown may not
  // be resolvable.
  devRuntimeUrl?: string
}

/**
 * What a patch did to the running worker generation. `rejected` leaves the
 * generation serving; `unavailable` means it was retired and no replacement
 * came up, so the thread has nothing left to serve.
 */
export type PatchOutcome =
  | { outcome: 'applied' }
  | { outcome: 'rejected'; reason: string }
  | { outcome: 'unavailable'; reason: string }

// What the injected DevEngine patch client returns for one update.
export type PatchClientResult = PatchOutcome & {
  // Whether the patch file was imported; DevEngine counts it as delivered.
  delivered: boolean
}

// An applied patch may have replaced the generation, so it reports what the
// thread serves now.
export type WorkerPatchResult = PatchClientResult & { patches: number } & (
    | { outcome: 'applied'; upstreams: readonly NeemRuntimeUpstream[] }
    | { outcome: 'rejected' | 'unavailable' }
  )
