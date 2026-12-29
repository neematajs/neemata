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
  source maps by default.

The dev/prod split is done at bundle time: the plugin resolves the
`neem-vite:impl` virtual module to `neem/dev.ts` when the worker is built by
Rolldown's DevEngine (`neem dev`, detected through its `devMode` input option)
or a plain `rolldown.watch`, and to `neem/prod.ts` under `rolldown.build`, so
neither artifact carries the other mode's code or any mode flags.

See `playground/` for a runnable example (`pnpm run playground:dev`,
`pnpm run playground:build`, `pnpm run playground:start`). `pnpm test` builds
and previews a copy of it.

## Browser source maps

`neem build` keeps Vite's default of no maps. Neem's `build.sourcemap`
overrides the default for both build and preview. The app's Vite
[`build.sourcemap`](https://vite.dev/config/build-options.html#build-sourcemap)
takes precedence, and `environments.client.build.sourcemap` overrides it.
Use `true` for linked maps, `'hidden'` for separate maps without a link,
`'inline'` to embed them, or `false` to opt out even in preview.

Move `sourcemap` from `build.rolldownOptions.output` (or the legacy
`build.rollupOptions.output`) to `build.sourcemap` in `vite.config.ts`.
The same change applies inside `environments.client`. Vite 8.4.2–8.4.6
can emit a map with empty sources and mappings for an output-only request
because the TypeScript transform reads the build setting. Preview's default
can hide this problem until a regular build.

The build setting also applies to web workers and all outputs that inherit
it. Neem never promotes an output request to the whole build. For mixed
outputs, Vite 8.4.6 honors an explicit `false` on the output to exclude,
even though Vite does not officially support output-level source maps.

```ts
// vite.config.ts
export default {
  build: {
    sourcemap: 'hidden',
    rolldownOptions: {
      output: [
        { entryFileNames: 'assets/mapped.js' },
        { entryFileNames: 'assets/plain.js', sourcemap: false },
      ],
    },
  },
}
```
