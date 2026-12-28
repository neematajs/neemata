import { isBuiltin } from 'node:module'

import type { MaybePromise } from '@nmtjs/common'
import { createFuture } from '@nmtjs/common'
import * as rolldown from 'rolldown'

export type ConfigSignalWatcher = rolldown.RolldownWatcher

export type ConfigSignalWatchOptions = {
  files: readonly string[]
  onInvalidated: () => MaybePromise<void>
  tolerateInitialError?: boolean
}

// Deliberate exception to the "no Rolldown watchers in the CLI main thread"
// rule: this watcher must outlive WatcherService teardown, because a broken
// config kills the service and something has to keep watching config files to
// retry. skipWrite keeps it output-free, and it is closed and recreated on
// every watcher replacement to contain Rolldown watcher resource retention.
export async function watchConfigSignal({
  files,
  onInvalidated,
  tolerateInitialError = false,
}: ConfigSignalWatchOptions): Promise<ConfigSignalWatcher> {
  const watcher = rolldown.watch({
    input: [...files],
    platform: 'node',
    logLevel: 'warn',
    external: (id) => isBuiltin(id),
    output: { minify: false, sourcemap: false },
    experimental: { chunkOptimization: false },
    optimization: { inlineConst: false, pifeForModuleWrappers: false },
    watch: {
      clearScreen: false,
      skipWrite: true,
      // Exclude pnpm's virtual store on absolute POSIX and Windows paths (see
      // the compiler); a relative `'node_modules/**'` glob did not match
      // resolved paths, and a blanket `node_modules` exclude would hide
      // editable packages under `node_modules` or `resolve.symlinks: false`.
      exclude: /(?:^|[/\\])node_modules[/\\]\.pnpm(?:[/\\]|$)/,
      // The bundle watchers' default; see the compiler.
      watcher: { debounceDelay: 10, useDebounce: true },
    },
  })
  const ready = createFuture<void>()
  let initial = true

  watcher.on('event', async (event) => {
    if (event.code === 'BUNDLE_END' && 'result' in event) {
      await event.result?.close?.()
      return
    }

    // Rolldown ends a failed build with `END` too, which reports it below.
    if (event.code === 'ERROR') {
      // Settled before the await: `END` can arrive while the build closes.
      if (initial) {
        if (tolerateInitialError) ready.resolve()
        else ready.reject(event.error)
      }
      if ('result' in event) await event.result?.close?.()
      return
    }

    if (event.code !== 'END') return
    if (initial) {
      initial = false
      ready.resolve()
      return
    }
    void onInvalidated()
  })

  await ready.promise
  return watcher
}
