/** Types for patch-client.js. */
import type { DevRuntime } from 'rolldown/experimental/runtime'

// The DevRuntime class from `rolldown/experimental/runtime`, which the client
// extends.
export type DevRuntimeConstructor = typeof DevRuntime

// `import.meta.hot.data`: survives module instances, as in Vite.
export type HotData = Record<string, unknown>

export type HotAcceptCallback = {
  deps: string[]
  fn: (modules: unknown[]) => unknown
}

export type HotDisposer = (data: HotData) => unknown
