# Neem

An application host built on Effect 4: build and watch applications, supervise
worker threads, route traffic, and shut resources down within a shared deadline.
The CLI and package name remain `neem` and `@nmtjs/neem`.

## Install

```sh
pnpm add @nmtjs/neem '@nmtjs/proxy@^1.0.0-beta.13' effect @effect/platform-node
```

`@nmtjs/proxy` is Neem's native server and a required peer.

`effect` and `@effect/platform-node` are peer dependencies (`^4.1.4`), so Neem's
host runs on the application's Effect instead of carrying a second copy. Keep
both on the same version: each `@effect/platform-node` release requires
`effect` at its own version or newer, so an application that pins `effect`
adds `@effect/platform-node` at that same version. pnpm and npm install missing
peers automatically, so an application that has neither package needs no extra
setup.

## Run

```sh
neem dev --config neem.config.ts
neem build --config neem.config.ts
neem start --out-dir dist
neem preview --config neem.config.ts
# Or run the built application directly:
node dist/start.js
```

Existing configuration, planner, worker, Nuxt, and Vite imports stay the same.
Application presets may return values or Promises; applications do not need to
use Effect. `@nmtjs/effect` remains the preset for applications that use Effect
services and scoped resources themselves.

## Migration

The Effect host replaces the previous implementation; `@nmtjs/neem-effect` is
removed. Change imports from that package to `@nmtjs/neem`, including `/host`,
and replace the `neem-effect` executable with `neem`. The Promise facade is now
named `HostController`. Remove old build output and run `neem build` again:
manifest schema version 4 is deliberately rejected, since its bundled worker
transport is incompatible with this host.

The worker option `reload: 'generation'` is now `reload: 'in-place'`. It is
still the default, so only a worker that sets it explicitly needs the change.

Run `neem build` again before starting: manifest schema version 7 replaces 6,
and output of either version is refused by a Neem that expects the other.

A runtime that declares no custom host changes in three ways:

- The thread that runs its planner ends once it planned. A planner can no
  longer leave a timer, a connection or a server running there; declare a host
  for that. The manifest lists no `host` artifact for such a runtime.
- In production, a worker that fails is replaced on its own. That fires its
  `worker:*` hooks and then `runtime:reload` with the current upstreams, and not
  `runtime:fail`, `runtime:stop`, `runtime:start` and `runtime:ready`. When its
  recovery attempts run out, `runtime:fail` follows and the server stops.
- `/ready` stays 200 meanwhile while a worker of the same role is ready.
  Workers of one planner group, or of a planned array, share a role. Give those
  that cannot stand in for each other groups of their own, or name their
  `roles` in the plan:

  ```ts
  defineRuntimePlanner(() => ({
    workers: { jobs: [mail, reports, reports] },
    roles: { jobs: ['mail', 'reports', 'reports'] },
  }))
  ```

Runtimes with a custom host, and every runtime in `neem dev`, still restart as a
whole.

The default production logger, which `neem start`, `neem preview`, and a built
`start.js` use, writes one JSON object per line instead of coloured text. Set
`logger: { format: 'pretty' }` to keep the text.
`neem dev` still prints coloured text.

A plugin now has a time limit to start: `lifecycle.hookTimeout`, 5 seconds by
default, for importing its entry and again for its factory. One that takes longer
fails the server's start, where Neem used to wait for it. Raise the limit for a
plugin that needs more; it applies to every hook as well.

Pino, the native proxy, runtime declarations, and Promise-based presets remain.
Hooks may additionally return Effects, and plugin factories may acquire scoped
Effect resources. Embedded hooks use `createHostHooks()` from `@nmtjs/neem/host`.

## CLI

The command tree uses Effect's `effect/cli`, with Node platform services and
signal handling. Effect currently marks that CLI API unstable.

```sh
neem --help
neem dev --help
neem --version
neem --completions bash # also zsh, fish, sh
neem dev api,jobs --no-cache --env-files .env,.env.local
```

`--outDir` and `--cacheDir` remain aliases for `--out-dir` and `--cache-dir`.
Flags are validated before running a command. On SIGINT/SIGTERM the CLI waits
for cleanup; failed cleanup exits unsuccessfully. Diagnostics go to stderr.

## Preview

`neem preview` builds production artifacts and serves them, for checking
production behavior locally with mapped stack traces. There is no watcher;
run it again after edits. It accepts the `build` arguments and `--env-files`,
loaded before the build so config evaluation and runtime workers both see them.

- Output defaults to `.neem/preview/<config name>` next to the config, apart from
  deployment (`outDir`) and development (`.neem/<config name>`) output.
  `--out-dir` overrides it under the same safety checks as `build`.
- Build settings apply as configured, including `build.sourcemap`; see
  [Source maps](#source-maps-and-memory) for the defaults.
- The build, including framework builders, runs in a child process with this
  process's runtime flags, minus inspector options (also removed from
  `NODE_OPTIONS`). Rolldown keeps native threads and memory after a build, so
  the CLI waits for that process to exit, then serves from its own process,
  which never loads the compiler.
- On POSIX the build process leads its own process group. Helpers it starts
  in that group are stopped once it exits, after success too, and on
  cancellation: SIGTERM, then SIGKILL after 5 seconds. If the CLI dies without
  cleaning up (SIGKILL, SIGHUP, a crash) while the build process still runs,
  that process notices through an IPC channel and kills its own group. A
  helper that moves to its own process group or session is outside this
  cleanup. On Windows only the build process stops itself.
- The build process gets no stdin: reading it, or a helper reading it inherited,
  ends at once.
- A failed build exits unsuccessfully without serving earlier output.
  SIGINT/SIGTERM during the build stops the build and exits without serving;
  while serving, they stop the server like `neem start`.

### Build context for custom pipelines

A runtime or plugin whose Rolldown plugin builds beyond the bundle (for
example a framework's own server and client output in `writeBundle`) can
receive the command before Neem starts any build:

```ts
import type { NeemRolldownPlugin } from '@nmtjs/neem'

let sourcemap: boolean | 'inline' | 'hidden' | undefined
const plugin: NeemRolldownPlugin = {
  name: 'my-framework',
  configureNeemBuild(context) {
    // command: 'build' | 'preview' | 'dev'; mode: 'production' | 'development'
    sourcemap = context.sourcemap
  },
  async writeBundle(output) {
    // Build the framework into output.dir, using `sourcemap` only where the
    // app's own config sets no maps.
  },
}
```

`sourcemap` is the config's explicit `build.sourcemap`, else `true` for `dev`
and `preview`, and `undefined` for `build`, where the framework keeps its own
production default.

`preview` runs in production mode like `build`: artifacts, planners, and
workers see `mode: 'production'`, so only pipelines that opt in can tell them
apart. Each artifact's own output directory is Rolldown's `output.dir`.

## Source maps and memory

Neem generates source maps for both application and host infrastructure, in
every command. Framework apps (`@nmtjs/vite`, `@nmtjs/nuxt`) get maps by
default in `dev` and `preview`; their own map settings win, at any level the
framework reads, and in `build` they keep the framework's production default.
An explicit `build.sourcemap` applies to Neem's bundles and is the default for
framework apps that set none.

Node's source-map support, which maps stack traces and costs memory, is on by
default for `dev` and `preview` and off for `start`, including a standalone
`node dist/start.js`. A Node flag overrides the default for any command:
`--enable-source-maps` or `--no-enable-source-maps`, on the command line or in
`NODE_OPTIONS` (the command line wins). For example,
`NODE_OPTIONS=--enable-source-maps neem start`. Preview's build process gets the
same setting. A programmatic caller of `dev` or `preview` gets its previous
setting back when the command returns. Only modules loaded after the command
starts are mapped; workers that application code starts itself follow Node's
flags.

Bun 1.4.3 reports generated locations in the tested error stacks for these external
Rolldown maps; mapped-stack guarantees below apply to Node.

Maps leave dependency code out: modules under `node_modules` report their
bundled position and function name, and application frames map to their
source. Node parses a file's map the first time a stack trace has a frame in
that file and keeps it for the life of the thread; Effect reads a stack trace
as it loads, so with source maps enabled every thread holds the map of the
chunk that bundles it, and dependency code is most of that map. Set
`build.sourcemapDependencies: 'include'` to map dependency code too, in
application and infrastructure maps alike. Inline maps
(`build.sourcemap: 'inline'`) always cover it. Framework apps build their own
output and are not affected.

Application maps embed their original source text. Neem's own runtime
infrastructure (`runtime/start.js`, `worker-entry.js`, `runner-entry.js`) is
pre-bundled with `@nmtjs/neem` using preserved function/class names and copied
into output on `build`, `preview`, and `dev` without running Rolldown, falling
back automatically when `build.sourcemap: 'inline'`,
`build.sourcemapSources: 'include'`, `build.sourcemapDependencies: 'include'`,
or direct runtime dependency versions that
differ from the ones the package was built with require a local rebuild. Since
`effect` and `@effect/platform-node` are peers, an application on another Effect
version rebuilds the infrastructure once per build or dev start against its own
Effect. Set `NEEM_REBUILD_INFRA=1` when overriding a transitive dependency or
applying same-version patches. `build.minify`
(defaults to `false` in `dev` and minifying with preserved function/class names
in `build` and `preview`) and `build.define` apply to application artifacts
only.
Infrastructure maps cover Neem's own code and omit embedded sources by
default, since each worker otherwise caches another copy when source maps are
enabled at startup. Stack locations in Neem's code still map to the original
files; a debugger needs those files to display infrastructure source.
Set `build.sourcemapSources: 'include'` to embed sources in every map, or
`'exclude'` to omit them from application maps as well. `build.sourcemap: false`
disables generated maps and gives up mapped application stack traces.

See [RAM and CPU benchmarking](../../docs/benchmarking.md#neem-ram-and-cpu)
for repeatable development, production runtime, and build measurements.

## Ownership and transport

The host serializes mutations with `Semaphore`; shutdown interrupts the active
operation and closes its resources. Each start of a runtime owns a run scope, which
owns its planner/host runner and parallel worker scopes. A run's failure
`Deferred` cannot restart a newer run. Without a custom host, the runner stops
after planning, and a production worker that fails is replaced inside the run,
each with a recovery budget of its own. Application replacement is serialized
inside each worker, and a cancelled queued patch cannot release another patch's permit.

Effect `RpcClient` / `RpcServer`, schemas, `Transferable`, and
`NodeWorkerRunner` provide requests, replies, cancellation, and MessagePort
transfer. Host-side `Worker.makePlatform` owns readiness buffering and the
receive loop's response-handler fibers. A single-worker `RpcClient.Protocol`
bridge connects it to RPC; a Node adapter supplies events and deadline-aware
native cleanup. It intentionally has no transparent respawn: Neem's runtime
supervisor owns restart policy, backoff, and exhaustion (`lifecycle.recovery`). Fatal exit reports use
a separate synchronous frame so they survive an immediate process exit.

The receive scope is registered before native acquisition. Finalizers therefore
send the stop request, close the RPC client, wait for native exit (or terminate
at the deadline), and finally close the receive scope. That order lets a stop
buffered before readiness reach the worker. Interrupting the receive loop first
would discard that opportunity and force termination. The native worker belongs
to the outer lifetime even though `makePlatform` manages its receive loop.

Every shutdown step spends one absolute deadline. Worker scopes stop together;
a stuck finalizer cannot prevent sibling cleanup. Workers still alive at the
deadline are terminated and shutdown reports failure. Promise-based application
factories remain supported, including ones that finish after shutdown begins.

The compiler, watcher, DevEngine freshness rules, native proxy, and application
contracts remain in Neem. There is one host implementation. Workflows and
distributed cluster scheduling are outside this package's scope.

## First-party services and custom policy

Effect owns background fibers (`FiberSet` / `FiberHandle`), scopes, serialization,
monotonic deadlines, and retry schedules. Callback fibers capture the caller's
Effect services, including its clock and tracing context. Cancelling a queued
host operation removes it before it can mutate the running server.

Lifecycle hooks execute sequentially as Effects. Hooks may return an Effect, a
Promise, or nothing; an interrupted hook cannot continue invoking later callbacks.
Each dispatch (every callback of one hook) is bounded by `lifecycle.hookTimeout`
(milliseconds, default `5000`). A start or ready hook that runs out fails its
start; a stop or fail hook that runs out is logged and the lifecycle goes on, so
a hung plugin cannot stall a recovery. A dispatch that runs out is interrupted:
an Effect callback stops and later callbacks do not run, while a promise
already returned cannot be cancelled and is only no longer waited for. A
plugin's cleanup (`dispose` plus the resources of an Effect factory) has the
same bound.
The import of a plugin's entry and the call of its factory have that bound too,
each for itself. An Effect factory that runs out is interrupted, and its cleanup
finishes before its resources are released. A promise goes on, and what it
returns late is disposed at once.
Plugin acquisitions register disposal immediately, including partial startup.
`definePluginHooks` from this package also accepts Effect factories using
`acquireRelease`; their resources belong to a plugin scope closed within the
host's shutdown budget.
Plugins dispose in reverse acquisition order. Embedded hosts use the native
`HostHooks` registry; Hookable registries are no longer accepted.
`createHostHooks` and `PluginHooks` are exported from `@nmtjs/neem/host`.

The proxy controller uses Effect serialization and scheduled retries. The native
proxy still forwards traffic. Neem retains route selection, readiness policy,
restart decisions, run identity, and the single shared shutdown budget.
A native call or Promise that cannot be cancelled may finish after the caller's
budget; its cleanup remains owned and workers can still be forcibly terminated.

Effect Schema validates manifests, runtime upstreams, and RPC envelopes. Normal
RPC failures use Effect's error codec; opaque application values retain structured
clone support (including Maps, BigInts, and typed arrays). Diagnostics therefore
use Effect's schema errors instead of Zod's. The compiler writes manifest
schema version 7. Output of an earlier version must be rebuilt before starting
it with this version: version 6 lists a host for every runtime, version 5 bundles worker entries that expect a stop
budget where the host now sends a deadline, and version 4 is from the previous
host.

Effect Config resolves runtime environment overrides and host settings. Invalid
`NEEM_HOST_RUNNER_REQUEST_TIMEOUT_MS` values now fail startup instead of accepting
partial numbers. `NEEM_EFFECT_TRACING=true` enables RPC tracing; host operations
and recovery attempts also expose Effect spans to an installed tracer. No tracing
exporter is installed automatically. **Pino remains the logger.**

Plain dotenv files use Effect FileSystem and ConfigProvider, preserving file order
and existing environment values. Files using variable expansion or dotenvx
encryption retain the dotenvx adapter. The compiler, artifact watcher, and
DevEngine retain their existing build and module-update engines.

`Deadline.make(ms)` captures the active Effect clock. `Deadline.after(ms)` is the
synchronous live-clock convenience. `Deadline.at` is monotonic time, not a Unix
timestamp; pass relative budgets through the factories.

## Embed in an Effect application

```ts
import { loadSnapshot, serve } from '@nmtjs/neem/host'
import * as Effect from 'effect/Effect'

const program = Effect.scoped(
  Effect.gen(function* () {
    const snapshot = yield* loadSnapshot({
      mode: 'production',
      outDir: './dist',
      manifestFile: './dist/neem.manifest.json',
    })
    const host = yield* serve(snapshot)
    console.log(host.getHealth())
    yield* Effect.never
  }),
)
```

Run `program` with your application's Effect runtime and signal handling.
Closing its scope stops the host; acquisition failure or interruption also
cleans up resources already acquired. The `Host` methods return Effects.
`HostController` is the Promise facade used by the development CLI.

`host.reloadRuntime(name, snapshot)` replaces one runtime. When that fails, the
others go on serving, but the host stays `failed` and not ready, whatever else is
reloaded, until the runtime that failed reloads. To recover, either

- call `reloadRuntime` for it again with a snapshot that works, or
- replace everything, with `reload(snapshot)`, or with `stop` and then `start`.

`start` alone is no way out: it now rejects while the host still runs anything, where
it used to start a second set of workers beside the first.

Conventional runtime and planner lookup recognizes `.ts`, `.mts`, `.js` and
`.mjs` files.

## Reducing worker memory in development

Each runtime has its own incremental worker build. When several runtimes
import large packages, each build can keep a copy of the dependency graph.
Set `worker.build.dev.externalize` to `'installed'` on the runtimes where
the JavaScript runtime can load those packages directly.

```ts
import { defineRuntime } from '@nmtjs/neem'

export default defineRuntime({
  name: 'api',
  planner: './neem.planner.ts',
  worker: {
    entry: './neem.worker.ts',
    build: { dev: { externalize: 'installed' } },
  },
})
```

In `neem dev`, Neem adds installed `.js`, `.mjs` and `.cjs` files to the
worker's Rolldown `external` option once they are resolved, so the worker loads
them from `node_modules` by path, in the version the importer resolves.
Linked workspace sources outside `node_modules` stay bundled and editable.
Explicit `rolldown.external` settings still apply.

External packages run without Rolldown transforms or hot updates. Restart dev
after changing them, and leave the option off for a runtime that transforms
its dependencies. With `resolve.symlinks: false`, a linked workspace resolves
inside `node_modules`, so its JavaScript files are external too.

After an edit, Rolldown restores the original package name in the edited
module's `import()` and `require()` calls, which then resolve from the generated
worker instead of the module. If a linked workspace loads a package this way,
the call can fail, or load the application's version of it. Use a static
`import`, or give the application the same version.

The default is `false`, which also overrides a runtime preset's opt-in.
This setting leaves other roles, hosts, planners, `neem build` and
`neem preview` unchanged.

## Runtime restart

`neem dev` builds runtime workers with Rolldown DevEngine. An edit to a worker
or its bundled dependencies stops the thread's current runtime instance and
creates and starts the updated one in the same thread. Neem awaits cleanup before
starting the replacement; planners and hosts keep their existing rebuild and
reload behavior. The replacement may report other upstreams, such as a port
the system assigned: the proxy routes to them before the runtime is ready
again, and `runtime:reload` hooks receive them. Requests arriving between the
old instance's stop and that update fail. Every restart of a patched runtime,
including host recovery after a crash, first rewrites the worker output so it
loads the accepted patches.

A rejected or failed patch, an update to a module that has not run yet (such as
one reached only through a pending dynamic `import()`), or a worker declaring
`reload: 'thread'` falls back to restarting the runtime: all of its worker
threads and its host runner start again from fresh output. Fallback logs
include the reason. Syntax errors are logged and leave the last good instance
running until the source is fixed. A restart never loads output older than the
running code; when the latest worker output cannot be written, the
restart is deferred until the worker builds again.

Each thread reports one of three patch outcomes: `applied`; `rejected`, which
retired nothing, so the old instance keeps serving and the runtime falls back
to the restart above; or `unavailable`, when the patch failed after it began
disposing the old instance (a throwing dispose callback, an updated worker
that declares `reload: 'thread'`, a replacement that failed to start) or the
worker never answered it, so recovery restarts the
runtime from the current output at once. If
that restart fails too, the runtime stays failed and unready without ending
`neem dev` until its next successful build restarts it. A crashed watcher
restarts on its own and restarts the runtimes from its fresh build.

Plugin entries and the logger run in the `neem dev` process, and ESM never
evicts a loaded module, so development builds emit them under content-hashed
file names: a restart imports the rebuilt file by its new path, while the
previous instances stay in memory until the process exits.

Watching uses native file-system events. Set `build.watch.usePolling: true` in
`neem.config.ts` (with an optional `pollInterval`, milliseconds, Rolldown's
default is 100) to poll instead; it costs CPU per watched module but has no
gap in which an edit can go unreported, which native watching on macOS
currently has right after a rebuild.

Modules re-executed by a patch can register `import.meta.hot.dispose(callback)`
to release module-level timers or listeners; the callback receives
`import.meta.hot.data`, which the next instance of the module sees. Only
self-accepting boundaries are supported.

Use `defineRuntimeWorker({ definition, createRuntime, reload: 'thread' })` when
every edit needs that runtime restart with fresh threads. The default is
`reload: 'in-place'`; `stop()` must release the runtime's resources before its
replacement can start.

`build.updates.maxPatches` limits accepted patches per thread (default `50`).
After that many patches, the next update restarts the runtime from fresh
output. Set it to `0` to restart on every update. Production workers are
created directly and their bundles contain no DevEngine instrumentation.

## Shutdown

`neem start`, `neem dev` and a built `start.js` stop within one total budget,
`lifecycle.stopTimeout` in `neem.config.ts` (milliseconds, default `15000`).
Host `stop()` hooks, runtime hosts, workers and plugins share it: each step
gets what earlier steps left over. Anything still running when the budget runs
out is terminated.

A stopping runtime first stops routing to its workers, so they drain instead of
receiving new requests; a recovering runtime does the same for the workers it
replaces. A runtime host's `stop()` runs before its workers stop and gets at
most half of the remaining budget, so a slow host cannot leave the workers
without time to drain.

A worker runtime's `stop({ signal })` should finish in-flight work gracefully;
`signal` aborts once two thirds of the worker's stop budget are spent, when
anything still waiting should be force-closed. The last third is shared by the
worker's logger flush and exit and by the hooks, proxy and plugins that stop
after it. When a
development reload replaces a runtime, `signal` is already aborted: the old
runtime makes way at once. `closeHttpServer(server, { signal })` from
`@nmtjs/neem` does this for a Node HTTP server: it refuses new connections,
lets in-flight responses finish, closes keep-alive connections once idle, and
when `signal` aborts closes the rest and resolves. It cannot close upgraded
connections (WebSockets); their owner should. The Vite and Nuxt production
presets use it.

A stop that could not confirm a runtime's routes were withdrawn, because the
proxy update failed or did not finish in time, still stops the workers and
reports the failure.

Before a worker, host runner or the host itself exits, it flushes its logger
within what is left of that budget, so asynchronous destinations keep the
shutdown logs. A crashing thread gets a best-effort flush of up to one second.

A shutdown that fails exits with a non-zero code: a cleanup step that throws,
or a worker or host runner that had to be terminated. `lifecycle.startTimeout`
(default `30000`) bounds how long a worker may take to become ready.

## Development environment files

Load an environment file before evaluating `neem.config.ts` and starting workers:

```sh
neem dev --env-files ../../.env
```

For multiple files, use a comma-separated list:

```sh
neem dev --env-files .env.local,../../.env
```

Paths are relative to the working directory, including when using `--config`.
Existing process environment variables take precedence, followed by the first
file defining a variable. Files are loaded using
[@dotenvx/dotenvx](https://dotenvx.com/docs/sdk/config), which supports variable
expansion and encrypted values. Missing files or decryption errors fail startup.

Files are loaded once; restart `neem dev` after changing them. Without
`--env-files`, Neem does not load environment files automatically. This option is
only available on `dev`; `build` and `start` use their existing environment.

When launched with Bun, Bun loads environment files before Neem starts. Those
values count as existing process variables and take precedence over `--env-files`.
Bun also loads `.env.local` in development, but skips it with `NODE_ENV=test`.

`NeemConfig.env` remains an inline environment map included in the manifest.

## Verification

```sh
vp env exec -- pnpm --filter @nmtjs/neem run test:unit --reporter=agent
vp env exec -- pnpm --filter @nmtjs/neem run test:integration --reporter=agent
vp env exec -- pnpm --filter @nmtjs/neem run test:e2e --reporter=agent
vp env exec -- pnpm --filter @nmtjs/neem run test:stress --reporter=agent
```

Unit tests cover shared build contracts and Effect ownership, clocks, schemas,
and patching in memory. Integration tests run real Rolldown builds, worker
threads, child processes, and files: the compiler, manifests, transport
cancellation, supervision, and recovery. End-to-end tests exercise the canonical CLI,
packaged applications, reloads, proxy readiness, and shutdown. Stress tests exercise
repeated reloads and resource cleanup.
