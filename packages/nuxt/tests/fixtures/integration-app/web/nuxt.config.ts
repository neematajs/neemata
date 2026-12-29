import { resolve } from 'node:path'

export default defineNuxtConfig({
  telemetry: false,
  devtools: { enabled: false },
  nitro:
    process.env.NEEM_TEST_NITRO === '3'
      ? {
          features: { websocket: true },
          handlers: [
            {
              route: '/_ws',
              handler: resolve(import.meta.dirname, 'socket.ts'),
            },
          ],
        }
      : {},
  // Polling keeps the real watcher behavior available under restricted test sandboxes.
  watchers: { chokidar: { usePolling: true, interval: 100 } },
  vite: { server: { watch: { usePolling: true, interval: 100 } } },
  routeRules: { '/about': { prerender: true } },
})
