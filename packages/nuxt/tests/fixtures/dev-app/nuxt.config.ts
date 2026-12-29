import { defineNuxtConfig } from 'nuxt/config'
import { useLogger } from 'nuxt/kit'

export default defineNuxtConfig({
  telemetry: false,
  devtools: { enabled: false },
  hooks: {
    ready() {
      useLogger('fixture').info('Nuxt ready')
    },
  },
  // Polling keeps the real watcher behavior available under restricted test sandboxes.
  watchers: { chokidar: { usePolling: true, interval: 100 } },
  vite: { server: { watch: { usePolling: true, interval: 100 } } },
})
