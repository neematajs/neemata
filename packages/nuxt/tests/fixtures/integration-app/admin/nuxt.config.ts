import nuxt from 'nuxt/package.json' with { type: 'json' }

const nitro3 = process.env.NEEM_TEST_NITRO === '3'
const sharedBuild = nitro3 && nuxt.version.startsWith('5.')

export default defineNuxtConfig({
  telemetry: false,
  devtools: { enabled: false },
  // Polling keeps the real watcher behavior available under restricted test sandboxes.
  watchers: { chokidar: { usePolling: true, interval: 100 } },
  // Nuxt 5 runs Nitro 3 inside Vite. Scope hidden maps to the client
  // there and exercise the lower-level overrides for separate builds.
  sourcemap: { client: sharedBuild ? 'hidden' : true },
  nitro: nitro3
    ? { sourcemap: false }
    : { sourceMap: false, rollupConfig: { output: { sourcemap: false } } },
  vite: {
    build: sharedBuild
      ? undefined
      : {
          sourcemap: 'hidden',
          rolldownOptions: { output: { sourcemap: 'hidden' } },
        },
    server: { watch: { usePolling: true, interval: 100 } },
  },
})
