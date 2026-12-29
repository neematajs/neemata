# CLI

Neem's ESM CLI builds, watches, and starts named runtimes. The package exports
`@nmtjs/neem` and `@nmtjs/neem/cli`; it has no separate CommonJS entry. The
installed `neem` executable has a Node shebang. Bun is also exercised by the
Neem e2e suite; to choose Bun explicitly, run the CLI script with Bun:

```bash
bun node_modules/@nmtjs/neem/bin/neem.js dev
```

## Commands and Defaults

```bash
neem build [runtime[,runtime...]] [--config neem.config.ts] [--outDir <dir>]
neem dev [runtime[,runtime...]] [--config neem.config.ts] [--outDir <dir>]
neem start [runtime[,runtime...]] [--config <file>] [--outDir <dir>]
```

- Build/dev default `--config` to `neem.config.ts`.
- `--config` and `--outDir` resolve from the working directory. Config
  `outDir` and runtime paths resolve from the config file's directory.
- Build output precedence: `--outDir`, config `outDir`, then `dist` next to
  the config.
- Dev defaults to `.neem/<config file name without extension>` next to the
  config, e.g. `.neem/neem.config`, so configs sharing a directory get separate
  dev output and `neem build` never touches a running dev session.
- Start defaults to `dist` in the working directory. With `--config`, it
  evaluates that config (not its runtime declarations) and starts the config's
  build output; `--outDir` overrides it without evaluating the config.
- Dev enables Node's compile cache when the API is available. Use `--no-cache`
  to disable it or `--cacheDir` to choose its directory.
- In production, set `NODE_COMPILE_CACHE` to a directory that survives restarts
  to give the server and its workers the cache. It lowers startup time and
  memory only once it is warm.
- A build that fails puts the previous output back. While it runs, that output
  waits in `.neem-previous` inside the output directory; a killed build leaves
  it there, and the next build restores it or replaces it. Leave that directory
  alone until then: it may hold the only whole output.

## Runtime Selection

Selection is a comma-separated positional argument, for example
`neem build api,worker` or `neem start api`. Names are trimmed, empty names are
ignored, and duplicates removed. Omitted/empty selection includes all runtimes;
unknown names fail. Names are declaration names, not paths/globs.

Build/dev resolve and validate declarations before filtering the build graph.
Build selection determines manifest contents. Start filters the built manifest;
it cannot start runtimes omitted from that build and reads source config only
to locate the output with `--config`.

## Build and Output

Build imports config with cache busting, resolves declarations, compiles runtime
worker/host/planner, plugin and logger artifacts, writes `neem.manifest.json`,
and generates start wrappers. A typical output is:

```text
dist/neem.manifest.json
dist/start.js
dist/runtimes/<runtime-directory>/start.js
dist/runtime/start.js
dist/runtime/worker-entry.js
dist/runtime/runner-entry.js
dist/runtime/<sanitized-name>/{worker,host,planner}/...
dist/config/plugins/...
dist/config/logger/...
```

Worker, plugin, and logger directories exist only when configured. Artifact
filenames come from the manifest; do not guess them. Per-runtime wrapper
folder names preserve simple alphanumeric/underscore/hyphen names; other names
are encoded. A package name such as `@app/api` is not a literal wrapper path.

Every artifact gets a source map; maps leave `node_modules` code out unless
`build.sourcemapDependencies: 'include'` or the maps are inline. Node's source-map support, which
maps stack traces and holds each loaded map parsed in every thread, is on by
default for `dev` and `preview` and off for `start`. `--enable-source-maps`
or `--no-enable-source-maps`, on the command line or in `NODE_OPTIONS`,
overrides it for any command.

Build/dev clean Neem-owned `runtime`, `runtimes`, `config`, manifest, and start
files in the output directory. The output cannot equal or contain the config
directory. Deploy the output together, including shared infrastructure/chunks
and any external dependencies needed by the artifacts.

## Dev Reload

Dev uses a watcher service worker for config/builds and a runtime service
worker for the controller. Each runtime has a host-runner thread, which
ends after planning when there is no custom host, and its
planned application worker threads.

- Initial watcher readiness starts the runtime service.
- Config or selected runtime declaration changes restart watcher and runtime.
- Worker edits are patched into the running threads through Rolldown DevEngine:
  each thread stops its current runtime instance (`stop()` is awaited), then
  creates and starts the updated worker in the same thread. Modules on the
  import path from the edited module to the worker entry re-execute; other
  module state survives. Every restart of a patched runtime, including host
  recovery after a crash, first rewrites the worker output so it loads the
  accepted patches. A replacement may report other upstreams, such as a port
  the system assigned: the proxy routes to them before the runtime is ready
  again, and `runtime:reload` hooks receive them.
- A worker update restarts the whole runtime (all its worker threads and its
  host runner) from fresh output instead when a patch is rejected or fails,
  the worker declares
  `reload: 'thread'`, a thread reaches `build.updates.maxPatches` accepted
  patches (default `50`; `0` restarts on every update), a thread is not
  registered for the update (none running, or started while it was built),
  or the update changes a module that has not run yet, such as one reached
  only through a pending dynamic `import()`. The fallback is logged with its
  reason.
- Planner or runtime host artifact changes restart that runtime.
- Plugin or logger artifact changes restart the runtime service.
- Rebuild errors are reported without automatically exiting. A worker syntax
  error leaves the last good instance running; the fix is patched in. A
  restart never loads worker output older than the running code: when
  Neem cannot write the latest output, it logs that the restart is deferred and
  runs it after the worker's next successful build.
- An invalid config edit stops the runtime; fixing the watched
  config/declaration restarts it.
- A failed runtime reload leaves that runtime stopped and readiness unavailable;
  dev remains available for a subsequent edit to recover it. Reloading another
  runtime does not make the server ready again meanwhile.
- Initial startup failures, service worker failures, and fatal runtime service
  errors close the command. A worker failure after readiness first goes through
  runtime recovery (see below).

### Environment Files

```bash
neem dev --env-files ../../.env
neem dev --env-files .env.local,../../.env
```

- Use plural `--env-files`; Node/pnpm can consume singular `--env-file` before
  Neem sees it. Pass one comma-separated value, not repeated flags.
- Paths are relative to cwd even with `--config` elsewhere. Paths are trimmed;
  empty paths, missing files, and decryption errors fail startup.
- Dotenvx loads into `process.env` before config evaluation and service creation.
  Existing process values win, then the first file defining a variable.
  Variable expansion and encrypted values are supported.
- Loading is opt-in and runs once. Restart dev after editing env files;
  config/runtime reloads do not reload them. Build/start have no such option.
- Bun loads its own env files before Neem, so those values are existing process
  values and win over explicit files. Bun loads `.env.local` in development
  and skips it with `NODE_ENV=test`; explicitly listing it still loads it via
  Dotenvx, without overriding values already loaded from `.env` or the shell.

`NeemConfig.env` is an inline string map, not a file list. See
[runtime env precedence](runtimes.md#environment).

## Start, Failure, and Shutdown

`neem start` loads the built manifest via a runtime service. Generated wrappers
start the controller directly; per-runtime wrappers select one runtime:

```bash
node dist/start.js
node dist/runtimes/api/start.js
```

Manifest settings/artifacts remain the source of truth, with the documented
[network env overrides](runtimes.md#server-and-health) and
[metrics env overrides](metrics.md#deploy-time-overrides) resolved at start.

- A worker start failure rejects initial boot, cleans up already-started
  workers, and exits the command unsuccessfully. Server readiness is not
  published. Each worker has 30,000 ms to become ready during startup.
- After readiness, production replaces a failed worker on its own when the
  runtime declares no custom host: its siblings keep serving, and `/ready`
  stays 200 while every role still has a ready worker, a role being a planner
  group unless the plan names `roles`. A runtime with
  a custom host restarts as a whole, including its sibling workers, because
  the host holds a port to each of them; so does every runtime in dev.
- Production allows six restarts, waiting 1 s, 2 s, 4 s and so on up to 30 s
  before each. A worker replaced on its own, or a runtime restarted as a
  whole, gets its attempts back once it stayed ready for a minute. Exhaustion
  is fatal: the whole server stops with an error. `lifecycle.recovery`
  (`attempts`, `delay`, `maxDelay`, `stableAfter`, in ms) tunes this and is
  baked in at build time; `attempts: 0` disables recovery. CLI dev restarts a
  runtime once, at once, for every failure after it was ready.
- A failed worker's upstreams leave the proxy immediately. Before a runtime
  restarts as a whole, the rest leave too; until recovery re-attaches them the
  proxy answers that route with 503 and `Retry-After: 1`. Successful recovery
  updates proxy upstreams and restores readiness.
- A worker whose event loop is blocked still accepts connections, so nothing
  notices it by default. `lifecycle.livenessTimeout` (ms, production only)
  makes Neem terminate and recover a worker that did not respond for that
  long. Set it well above the longest synchronous work a worker does.
- `SIGINT`/`SIGTERM` request shutdown in dev, start, and standalone wrappers.
  Stop reaches workers while startup is pending, including an asynchronous
  factory. Once a factory resolves, Neem calls the runtime's stop once even
  if start never ran, and suppresses late readiness.
- One stop deadline, `lifecycle.stopTimeout` (default 15,000 ms), covers the
  whole shutdown, including unfinished factory work and finalizers in workers;
  after it Neem terminates the thread. Workflow `cleanupTimeoutMs` cannot
  extend it.
- Runtime `finished` completion/rejection before a requested stop is a failure.
  After stop is requested it does not trigger recovery. Resource cleanup must
  be cooperative and bounded; shutdown does not promise finalizers past the
  thread deadline.

Health and readiness are separate; see [probes](runtimes.md#server-and-health).
