# @nmtjs/vite

Prototype Neem runtime preset for hosting Vite-powered apps behind the Neem
proxy, with a single declaration covering both dev and production.

```ts
// neem.runtime.ts
import { createViteRuntime } from '@nmtjs/vite'

export default createViteRuntime({
  name: 'web',
  root: import.meta.dirname,
  proxy: { routing: { type: 'default' } },
})
```

- `neem dev` — the runtime worker boots Vite's own dev server (HMR included)
  and registers it as an upstream; Neem's watcher never rebuilds on app source
  changes, Vite owns that module graph.
- `neem build` — a rolldown plugin on the worker artifact runs `vite build`
  into the artifact's `app/` directory; the prod worker serves it with an
  srvx-based static server (bundled into the artifact) and never imports vite.
- `neem preview` — the same production build and server with linked browser
  source maps, unless the app sets its own: `build.sourcemap`, or one Vite
  ranks higher (`environments.client.build`, a Rolldown output's `sourcemap`).
  Regular builds keep Vite's default of no maps unless Neem's
  `build.sourcemap` is set.

With Vite 8.4.2 through 8.4.6, setting `sourcemap` only on a Rolldown
output can leave TypeScript sources out of the map. For a single output,
set `build.sourcemap` in the app's Vite config instead.

The dev/prod split is done at bundle time: the plugin resolves the
`neem-vite:impl` virtual module to `neem/dev.ts` when the worker is built by
Rolldown's DevEngine (`neem dev`, detected through its `devMode` input option)
or a plain `rolldown.watch`, and to `neem/prod.ts` under `rolldown.build`, so
neither artifact carries the other mode's code or any mode flags.

See `playground/` for a runnable example (`pnpm run playground:dev`,
`pnpm run playground:build`, `pnpm run playground:start`). `pnpm test` builds
and previews a copy of it.
