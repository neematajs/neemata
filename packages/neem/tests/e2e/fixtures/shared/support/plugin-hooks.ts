import { definePluginHooks } from '@nmtjs/neem'

import { record } from '../support/_events.ts'

export default definePluginHooks((ctx) => {
  record({
    event: 'plugin-setup',
    name: ctx.name,
    mode: ctx.mode,
    options: ctx.options,
  })

  return {
    initialize(event) {
      record({ event: 'plugin-initialize', mode: event.mode })
    },
    'server:start'(event) {
      record({ event: 'plugin-server-start', mode: event.mode })
    },
    'runtime:start'(event) {
      record({ event: 'plugin-runtime-start', name: event.name })
    },
    async 'runtime:ready'(event) {
      const { marker } = await import('./plugin-marker.ts')
      record({
        event: 'plugin-runtime-ready',
        marker,
        name: event.name,
        upstreams: event.upstreams?.length ?? 0,
      })
    },
    'runtime:reload'(event) {
      record({
        event: 'plugin-runtime-reload',
        name: event.name,
        upstreams: event.upstreams?.map((upstream) => upstream.url),
      })
    },
    'runtime:fail'(event) {
      record({
        event: 'plugin-runtime-fail',
        name: event.name,
        message: event.error?.message,
      })
    },
    dispose(event) {
      record({ event: 'plugin-dispose', mode: event.mode })
    },
  }
})
