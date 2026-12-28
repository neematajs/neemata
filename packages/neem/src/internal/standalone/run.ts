import { resolve } from 'node:path'

import * as Effect from 'effect/Effect'

import type { StandaloneStartOptions } from './entry.ts'
import { runHostUntilClosed } from '../../bootstrap.ts'
import { MANIFEST_FILE } from '../manifest/manifest.ts'
import { loadSnapshot } from '../snapshot.ts'
import { toFilePath } from '../utils.ts'

export async function runStandalone(
  options: StandaloneStartOptions,
): Promise<void> {
  const outDir = toFilePath(options.outDir)
  const snapshot = await Effect.runPromise(
    loadSnapshot({
      mode: 'production',
      outDir,
      manifestFile: resolve(outDir, MANIFEST_FILE),
      env: options.env,
      runtimes: options.runtimes,
    }),
  )
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await runHostUntilClosed(snapshot, { signal: controller.signal })
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
