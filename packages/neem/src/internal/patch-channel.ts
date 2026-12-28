import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { BroadcastChannel } from 'node:worker_threads'

/**
 * Runtime threads pull DevEngine patches straight from the watcher thread of
 * the same `neem dev` process: a pull is answered from the thread's own
 * module state (Rolldown's `renderPatch(query)`), so neither the host nor the
 * session relays it. Every thread of a dev session shares one channel, named
 * after its output directory; replies carry the request id.
 *
 * A restarted watcher serves the same channel with a new DevEngine, whose
 * epoch differs from the one the threads' output came from, so Rolldown
 * answers their pulls with a reload.
 */
type PatchRequest = PatchPull & { id: string }

export type PatchPull = {
  runtimeName: string
  /** The runtime run of the pulling thread; a later run has a higher one. */
  run: number
  query: string
}

export type RenderedPatch =
  | { type: 'Patch'; file: string }
  | { type: 'Reload'; reason: string }

type PatchResult = RenderedPatch | { type: 'Error'; message: string }
type PatchReply = { id: string } & PatchResult

const channelName = (outDir: string) => `neem:patches:${resolve(outDir)}`

/** Serves pulls until the returned function closes the channel. */
export function servePatches(
  outDir: string,
  render: (pull: PatchPull) => Promise<RenderedPatch>,
): () => void {
  const channel = new BroadcastChannel(channelName(outDir))
  channel.unref()
  let closed = false
  channel.onmessage = (event) => {
    const request = (event as MessageEvent).data as PatchRequest | PatchReply
    // Threads see each other's requests and the watcher's replies to them.
    if (!('query' in request)) return
    // A render still pending when the watcher stops has nowhere to reply.
    const reply = (result: PatchResult) => {
      if (!closed) channel.postMessage({ ...result, id: request.id })
    }
    render(request).then(reply, (error) =>
      reply({ type: 'Error', message: String(error?.message ?? error) }),
    )
  }
  return () => {
    closed = true
    channel.close()
  }
}

/**
 * The thread's end. A pull no watcher answers within `timeout` rejects, so
 * a dynamic `import()` in patched code cannot hang on a watcher that is gone.
 */
export function createPatchPuller(
  outDir: string,
  runtimeName: string,
  run: number,
  timeout: number,
): (query: string) => Promise<RenderedPatch> {
  let channel: BroadcastChannel | undefined
  const pending = new Map<
    string,
    { resolve: (reply: PatchReply) => void; timer: NodeJS.Timeout }
  >()
  const open = () => {
    const opened = new BroadcastChannel(channelName(outDir))
    opened.unref()
    opened.onmessage = (event) => {
      const reply = (event as MessageEvent).data as PatchRequest | PatchReply
      if ('query' in reply) return
      const waiter = pending.get(reply.id)
      if (!waiter) return
      pending.delete(reply.id)
      clearTimeout(waiter.timer)
      waiter.resolve(reply)
    }
    return opened
  }
  return async (query) => {
    channel ??= open()
    const id = randomUUID()
    const reply = await new Promise<PatchReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`No patch from the Neem watcher within ${timeout}ms`))
      }, timeout)
      pending.set(id, { resolve, timer })
      channel!.postMessage({
        id,
        runtimeName,
        run,
        query,
      } satisfies PatchRequest)
    })
    if (reply.type === 'Error') throw new Error(reply.message)
    return reply
  }
}
