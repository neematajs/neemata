import { existsSync, rmSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { parentPort } from 'node:worker_threads'

import { defineRuntimeWorker } from '@nmtjs/neem'

export type AppWorkerData = {
  id: string
  payload?: Map<bigint, Uint8Array>
  createDelayMs?: number
  // Crashes once if this file exists, deleting it first.
  crashOnceFile?: string
  // `hang` never settles; `block` never yields the thread again; `drain`
  // settles once the stop signal aborts, like a server with an open request.
  stop?: 'hang' | 'block' | 'throw' | 'drain'
  // Patches wait until the test releases them, then are rejected.
  holdPatch?: boolean
  // Advertised as this worker's upstream; nothing listens on it.
  upstream?: string
  // A patch replaces the runtime instance with one advertising this upstream.
  patchUpstream?: string
  crashOnPatchProbe?: boolean
}

// Every event reaches the test through this channel.
const channel = new BroadcastChannel('neem-unit')
const emit = (id: string, event: string) => channel.postMessage({ id, event })

export default defineRuntimeWorker<AppWorkerData, { app: true }>({
  definition: { app: true },
  async createRuntime({ data }) {
    if (data.id === 'structured' && data.payload?.get(5n)?.[0] !== 42)
      throw new Error('invalid planner payload')
    emit(data.id, 'create')
    if (data.createDelayMs) await wait(data.createDelayMs)
    emit(data.id, 'created')
    if (data.holdPatch) {
      // Stands in for the patch client a DevEngine build installs.
      ;(globalThis as { __neem_patches__?: unknown }).__neem_patches__ = {
        apply: () => {
          // Its own channel: `start` takes over the shared one's handler.
          const releases = new BroadcastChannel('neem-unit')
          emit(data.id, 'patch')
          return new Promise((resolve) => {
            releases.onmessage = (event) => {
              if (event.data?.release !== data.id) return
              releases.close()
              resolve({ outcome: 'rejected', reason: 'held' })
            }
          })
        },
      }
    }
    if (data.patchUpstream) {
      const accept = (
        globalThis as {
          __neem_accept_worker__?: (worker: unknown) => Promise<void>
        }
      ).__neem_accept_worker__!
      ;(globalThis as { __neem_patches__?: unknown }).__neem_patches__ = {
        // What the DevEngine client does once the worker module re-ran.
        apply: async () => {
          await accept(
            defineRuntimeWorker<AppWorkerData, { app: true }>({
              definition: { app: true },
              createRuntime: () => ({
                start: () => [
                  { type: 'http' as const, url: data.patchUpstream! },
                ],
                stop() {},
              }),
            }),
          )
          // After the patch response, the next host request is the route
          // probe. Exit before replying so the test needs no timing race.
          if (data.crashOnPatchProbe)
            parentPort!.once('message', () => {
              throw new Error('crash during probe')
            })
          return { outcome: 'applied' }
        },
      }
    }
    return {
      start() {
        emit(data.id, 'start')
        // Crash only after the test has observed readiness of every worker.
        // A short timer could instead crash during sibling startup on a busy runner.
        channel.onmessage = (event) => {
          if (event.data?.busy === data.id) {
            // Holds the thread, so whatever the host sends meanwhile queues.
            emit(data.id, 'busy')
            const until = Date.now() + event.data.ms
            while (Date.now() < until);
            return
          }
          if (
            event.data?.crash === data.id &&
            data.crashOnceFile &&
            existsSync(data.crashOnceFile)
          ) {
            rmSync(data.crashOnceFile)
            throw new Error(`crash ${data.id}`)
          }
        }
        return data.upstream
          ? [{ type: 'http' as const, url: data.upstream }]
          : []
      },
      async stop(options) {
        emit(data.id, 'stop')
        if (data.stop === 'drain') {
          await new Promise((resolve) =>
            options?.signal.addEventListener('abort', resolve),
          )
          emit(data.id, 'forced')
        }
        if (data.stop === 'hang') await new Promise(() => {})
        // oxlint-disable-next-line no-empty
        if (data.stop === 'block') for (;;) {}
        if (data.stop === 'throw') throw new Error(`stop failed ${data.id}`)
      },
    }
  },
})
