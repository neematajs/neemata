import type { AddressInfo } from 'node:net'
import { createServer } from 'node:http'
import { getCompileCacheDir } from 'node:module'
import { resourceLimits } from 'node:worker_threads'

import { defineRuntimeWorker } from '@nmtjs/neem'

import { record } from '../../shared/support/_events.ts'

export default defineRuntimeWorker({
  definition: {},
  createRuntime({ name }) {
    const server = createServer((request, response) => {
      response.end(name)
      if (request.url === '/crash') {
        response.once('close', () => {
          throw new Error(`crash ${name}`)
        })
      }
    })
    return {
      async start() {
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        )
        record({
          event: 'replace-worker-start',
          name,
          heapLimitMb: resourceLimits.maxOldGenerationSizeMb,
          compileCache: getCompileCacheDir?.(),
        })
        const { port } = server.address() as AddressInfo
        return [{ type: 'http' as const, url: `http://127.0.0.1:${port}` }]
      },
      async stop() {
        record({ event: 'replace-worker-stop', name })
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      },
    }
  },
})
