import type { AddressInfo } from 'node:net'
import { existsSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { threadId } from 'node:worker_threads'

import { defineRuntimeWorker } from '@nmtjs/neem'

import { record, wait } from '../../shared/support/_events.ts'
import { definition, failStart } from './definition.ts'
import { nextInstance } from './state.ts'

export default defineRuntimeWorker({
  definition,
  createRuntime(ctx) {
    const instance = nextInstance()
    const { marker, upstream, startDelayMs } = ctx.definition
    const crashFile = process.env.NEEM_RESTART_CRASH_FILE
    const retiredFile = process.env.NEEM_RESTART_RETIRED_FILE
    const lazyFile = process.env.NEEM_RESTART_LAZY_FILE
    const holdFile = process.env.NEEM_RESTART_HOLD_FILE
    let crashTimer: NodeJS.Timeout | undefined
    let lazyTimer: NodeJS.Timeout | undefined
    // Listens on a port the system picks, so every instance binds another.
    const server = upstream
      ? createServer((request, response) => {
          response.setHeader('content-type', 'application/json')
          response.end(
            JSON.stringify({ marker, port: request.socket.localPort }),
          )
        })
      : undefined
    return {
      async start() {
        record({
          event: 'worker-instance-start',
          name: ctx.name,
          threadId,
          instance,
          marker,
        })
        // Stands for a service the first definition used and that is gone now.
        if (retiredFile && marker === 'v1' && existsSync(retiredFile)) {
          throw new Error('The v1 dependency is retired')
        }
        if (startDelayMs) await wait(startDelayMs)
        if (
          failStart === 'always' ||
          (failStart === 'patched' && instance > 1)
        ) {
          throw new Error(`Worker start failed for ${marker}`)
        }
        // Keeps a replacement instance starting until the test releases it.
        while (holdFile && instance > 1 && !existsSync(holdFile)) {
          await wait(25)
        }
        // One thread consumes the signal; host recovery restarts the pool.
        if (crashFile) {
          crashTimer = setInterval(() => {
            if (!existsSync(crashFile)) return
            try {
              unlinkSync(crashFile)
            } catch {
              return
            }
            process.exit(1)
          }, 25)
        }
        if (lazyFile) {
          lazyTimer = setInterval(() => {
            if (!existsSync(lazyFile)) return
            clearInterval(lazyTimer)
            void import('./lazy-value.ts').then(({ lazyValue }) =>
              record({ event: 'lazy-loaded', threadId, value: lazyValue }),
            )
          }, 25)
        }
        if (!server) return undefined
        await new Promise<void>((listening, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', listening)
        })
        const { port } = server.address() as AddressInfo
        record({ event: 'worker-bound', threadId, instance, marker, port })
        return [{ type: 'http' as const, url: `http://127.0.0.1:${port}` }]
      },
      async stop() {
        clearInterval(crashTimer)
        clearInterval(lazyTimer)
        if (server?.listening) {
          server.closeAllConnections()
          await new Promise((closed) => server.close(closed))
        }
        record({
          event: 'worker-instance-stop',
          name: ctx.name,
          threadId,
          instance,
          marker,
        })
      },
    }
  },
})
