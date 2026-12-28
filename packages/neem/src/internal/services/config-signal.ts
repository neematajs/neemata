import { isBuiltin } from 'node:module'

import type { MaybePromise } from '@nmtjs/common'
import { createFuture } from '@nmtjs/common'
import * as rolldown from 'rolldown'

// Source of every config module by id, or undefined while they fail to build.
type ConfigContents = ReadonlyMap<string, string | null | undefined> | undefined

export type ConfigSignalWatcher = rolldown.RolldownWatcher & {
  /** What the latest signal build read. */
  contents: () => ConfigContents
}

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
  let contents: ConfigContents
  const watcher = rolldown.watch({
    input: [...files],
    platform: 'node',
    logLevel: 'warn',
    external: (id) => isBuiltin(id),
    output: { minify: false, sourcemap: false },
    experimental: { chunkOptimization: false },
    optimization: { inlineConst: false, pifeForModuleWrappers: false },
    plugins: [
      {
        name: 'neem:config-contents',
        buildEnd(error) {
          contents = error
            ? undefined
            : new Map(
                Array.from(this.getModuleIds(), (id) => [
                  id,
                  this.getModuleInfo(id)?.code,
                ]),
              )
        },
      },
    ],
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
      if ('result' in event) await event.result?.close?.()
      if (!initial) return
      if (tolerateInitialError) ready.resolve()
      else ready.reject(event.error)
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
  return Object.assign(watcher, { contents: () => contents })
}

/**
 * Whether the config differs between two signal builds. The builds may start
 * from different declarations, so only modules both read are compared: a module
 * joins or leaves one entry's graph only when its importer changed.
 */
export function configChanged(
  before: ConfigContents,
  after: ConfigContents,
): boolean {
  if (!before || !after) return before !== after
  for (const [id, code] of after) {
    if (before.has(id) && before.get(id) !== code) return true
  }
  return false
}
