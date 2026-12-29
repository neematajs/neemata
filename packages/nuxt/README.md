# @nmtjs/nuxt

Host a Nuxt app behind the Neem proxy with one runtime declaration for
development, preview and production.

```ts
// neem.runtime.ts
import { createNuxtRuntime } from '@nmtjs/nuxt'

export default createNuxtRuntime({
  name: 'web',
  root: import.meta.dirname,
  proxy: { routing: { type: 'default' } },
})
```

For path-routed proxies pass `base` (applied as Nuxt's `app.baseURL`) matching
the route, e.g. `base: '/admin/'`.

## Routing requests to other runtimes

Skip `nitro.devProxy` for services that Neem already routes. Neem can serve
Nuxt and your API on the same origin and route both HTTP and WebSocket
requests to the appropriate runtime.

For example, keep Nuxt as the default runtime above and set
`proxy: { routing: { type: 'path' } }` on a backend runtime named `api`.
In the browser, call `fetch('/api/users')`. Neem strips the `/api` prefix
and forwards `/users` to the backend without going through Nuxt. Choose a
different prefix if Nuxt needs to serve its own `/api` routes.

Use `nitro.devProxy` if you need Nuxt to forward requests during development
to a service outside Neem.

## Nuxt versions

Nuxt is an optional peer so installing the preset does not install a second
copy of Nuxt. Each app needs its own Nuxt installation for dev, build and
preview. Neem loads Nuxt Kit from that installation and detects the Nitro
version automatically. The same import works for Nuxt 4 and Nuxt 5.

**Nuxt 4** is the stable baseline. On Nuxt 4.7, installing `nitro` in
the app opts into Nitro 3, which runs separately from Vite.

**Nuxt 5 support is experimental** and
tested with [5.0.0-alpha.1](https://github.com/nuxt/nuxt/releases/tag/v5.0.0-alpha.1).
Choose one server engine in the Nuxt 5 app and install its dependencies
alongside Vue and Vue Router.

```sh
# Nitro 3
pnpm add nuxt@5.0.0-alpha.1 nitro@3.0.26122300 vue@3 vue-router@5

# Or keep Nitro 2
pnpm add nuxt@5.0.0-alpha.1 nitropack@2.14.0 @nuxt/nitropack-server@5.0.0-alpha.1 vue@3 vue-router@5
```

Nuxt 5 disables server utility auto-imports by default. Import helpers such
as `defineEventHandler` explicitly from `nuxt/server`.

## Runtime behavior

- `neem dev` boots Nuxt's dev pipeline (`loadNuxt` and `buildNuxt`) behind a
  worker-owned listener. SSR, module transforms and Vite HMR share one origin.
  Nuxt owns the app's module graph and watchers.
- `neem build` runs the Nuxt build into the worker artifact's `app/` directory.
  The worker serves client assets and delegates SSR to Nitro's
  `node-listener` preset on Nitro 2 or `node-middleware` on Nitro 3.
  The artifact stays self-contained and relocatable.
- `neem preview` uses the production build and server under `.neem/preview/`.
  Preview and dev enable linked browser and server source maps by default.
  Regular builds keep Nuxt's production defaults unless Neem's
  `build.sourcemap` is set.

Neem applies its map setting separately to each side that the app, its
layers and `.nuxtrc` leave unset in Nuxt's `sourcemap`. It also respects
lower-level settings in `nitro.sourceMap` (Nitro 2), `nitro.sourcemap`
(Nitro 3), Nitro Rollup output and Vite build options. Nuxt 5 runs Nitro 3
inside Vite by default. To hide browser maps and disable server maps,
use `sourcemap: { client: 'hidden', server: false }` in Nuxt.

Dev and build share Nuxt's intermediate directory, so avoid building an app
while its dev server runs. Preview keeps both build intermediates and
generated types next to the preview artifact under
`.neem/preview/<config name>/runtime/<runtime>/.nuxt`.

## Limitations

Use Nuxt's default Vite builder. App-level WebSocket routes in production
and `nuxt generate` static output are unsupported. A hard dev restart fails
the worker so the host restart policy can recycle it.

When Nuxt 5 runs Nitro 3 inside Vite and only `devProxy` enables WebSockets,
an upgrade outside the configured proxy routes can stay open without a
response. Nitro's Vite plugin handles those upgrades.
