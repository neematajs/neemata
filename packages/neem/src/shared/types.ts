import type { MessagePort, ResourceLimits } from 'node:worker_threads'

import type { MaybePromise } from '@nmtjs/common'
import type * as Effect from 'effect/Effect'
import type * as Scope from 'effect/Scope'
import type {
  DestinationStream,
  Level,
  Logger,
  LoggerOptions,
  StreamEntry,
} from 'pino'
import type {
  OutputOptions,
  Plugin as RolldownPlugin,
  RolldownOptions,
} from 'rolldown'

import type { HostHooks } from '../internal/hooks.ts'

export type {
  Plugin as RolldownPlugin,
  RolldownOptions,
  RolldownPluginOption,
} from 'rolldown'

export type NeemArtifactKind = 'worker' | 'module'

export type NeemArtifactEntry = string | URL

export type NeemRolldownResolveOptions = Pick<
  NonNullable<RolldownOptions['resolve']>,
  | 'alias'
  | 'conditionNames'
  | 'extensionAlias'
  | 'exportsFields'
  | 'extensions'
  | 'mainFields'
  | 'mainFiles'
  | 'modules'
  | 'symlinks'
>

export type NeemRolldownTransformOptions = Pick<
  NonNullable<RolldownOptions['transform']>,
  'define' | 'inject' | 'dropLabels' | 'jsx'
>

/**
 * The output options an application may set: how the emitted text is
 * written. Where it goes and how it is split stay Neem's.
 */
export type NeemRolldownOutputOptions = Pick<
  OutputOptions,
  'charset' | 'comments'
>

export type NeemRolldownOptions = Pick<
  RolldownOptions,
  'plugins' | 'external' | 'moduleTypes' | 'checks' | 'tsconfig'
> & {
  resolve?: NeemRolldownResolveOptions
  transform?: NeemRolldownTransformOptions
  output?: NeemRolldownOutputOptions
}

type NeemCodeSplittingOptions = Extract<
  NonNullable<OutputOptions['codeSplitting']>,
  object
>

export type NeemChunkGroup = NonNullable<
  NeemCodeSplittingOptions['groups']
>[number]

export type NeemChunkingOptions = false | { groups?: readonly NeemChunkGroup[] }

export type NeemArtifactOwner =
  | { type: 'config' }
  | { type: 'runtime'; name: string }

export type NeemResolvedArtifact = {
  id: string
  kind: NeemArtifactKind
  owner: NeemArtifactOwner
  file: string
  outDir: string
  /**
   * Development worker output only: the DevEngine HMR generation the output
   * was rendered at, which its threads start from.
   */
  hmrGeneration?: number
}

export type NeemArtifactRegistry = {
  resolve: (id: string) => NeemResolvedArtifact | undefined
  list: () => readonly NeemResolvedArtifact[]
}

export type NeemEntryInput = NeemArtifactEntry

export type NeemLoggerOptions = {
  /**
   * What the console gets when there are no `destinations`: one JSON object per
   * line, or coloured text. Defaults to `json` in production and `pretty` in
   * development.
   */
  format?: 'json' | 'pretty'
  destinations?: Array<DestinationStream | StreamEntry<Level>>
  pinoOptions?: LoggerOptions
}

export type NeemLoggerInput = NeemLoggerOptions | string | URL

export type NeemEnv = Record<string, string>

export type NeemBuildConfig = {
  /**
   * Maps for Neem's bundles, on by default, and for framework apps whose own
   * config sets none (see `NeemBuildContext.sourcemap`).
   */
  sourcemap?: OutputOptions['sourcemap']
  /** Defaults to include for application artifacts, exclude for Neem infrastructure. */
  sourcemapSources?: 'include' | 'exclude'
  /**
   * Whether maps cover dependency code: modules under `node_modules`.
   * Defaults to `'exclude'`, which keeps application frames mapped and leaves
   * dependency frames at their bundled position. With source maps enabled,
   * every thread holds the parsed map of the code it loaded, and dependency
   * code is most of it.
   */
  sourcemapDependencies?: 'include' | 'exclude'
  /**
   * Minification for application artifacts (`worker`, `host`, `planner`,
   * `plugin`, `logger`). Defaults to `false` in `dev` and minifying with
   * preserved function/class names in `build` and `preview`.
   */
  minify?: boolean | 'dce-only'
  /** Compile-time replacements for application artifacts (not Neem infrastructure). */
  define?: Record<string, string>
  watch?: NeemBuildWatchConfig
  /** Restart the runtime once a thread has accepted this many development patches. */
  updates?: { maxPatches?: number }
}

export type NeemBuildWatchConfig = {
  buildDelay?: number
  debounceDelay?: number
  /**
   * Poll the file system instead of subscribing to native events. Native
   * watching is the default; polling costs CPU per watched module and adds up
   * to one interval of latency, but has no gaps in which an edit can be lost.
   */
  usePolling?: boolean
  /** Poll interval in milliseconds; only used with `usePolling`. Rolldown's default is 100. */
  pollInterval?: number
}

export type NeemPluginBuild = { rolldown?: NeemRolldownOptions }

/**
 * The CLI command a build serves. `preview` is a production build that Neem
 * serves locally right after it completes; its artifacts run in production
 * mode, so it differs from `build` only where a pipeline opts into it.
 */
export type NeemBuildCommand = 'build' | 'preview' | 'dev'

export type NeemBuildContext = {
  command: NeemBuildCommand
  /** Mode the artifacts run in: `development` only for `dev`. */
  mode: NeemMode
  /**
   * Source maps for output a pipeline builds itself: the config's explicit
   * `build.sourcemap`, else `true` for `dev` and `preview`, and `undefined`
   * for `build`, where the framework's own production default applies. A
   * pipeline uses it only where the app's own config sets no maps.
   */
  sourcemap: NeemBuildConfig['sourcemap']
}

/**
 * A Rolldown plugin that also receives Neem's build context, for pipelines
 * that build beyond the bundle (for example a framework's own server and
 * client output in `writeBundle`).
 */
export type NeemRolldownPlugin = RolldownPlugin & {
  /**
   * Called before Neem starts the Rolldown builds or watchers that include
   * this plugin. Every artifact of one command gets the same context, so a
   * plugin shared by several artifacts may be called more than once.
   */
  configureNeemBuild?: (context: NeemBuildContext) => void
}

export type NeemPluginInput = {
  name: string
  entry?: NeemEntryInput
  build?: NeemPluginBuild
  options?: unknown
}

export type NeemRuntimeBuildConfig = {
  rolldown?: NeemRolldownOptions
  chunks?: NeemChunkingOptions
  /** Applies only to this runtime's worker in `neem dev`. */
  dev?: {
    /**
     * Load installed JavaScript dependencies from their resolved files to
     * keep them out of the incremental build. They skip Rolldown transforms.
     * Defaults to false.
     */
    externalize?: false | 'installed'
  }
}

export type NeemRuntimeWorkerDeclaration = {
  entry: NeemEntryInput
  build?: NeemRuntimeBuildConfig
  /**
   * V8 heap limits of each worker thread, in MiB. A worker that exceeds them
   * fails like one that crashed; without them every worker may use as much as
   * the whole process, so a leak can get the process killed instead. They do
   * not cover memory outside the V8 heap, such as buffers. Bun ignores them.
   */
  resourceLimits?: NeemWorkerResourceLimits
}

export type NeemWorkerResourceLimits = Pick<
  ResourceLimits,
  'maxOldGenerationSizeMb' | 'maxYoungGenerationSizeMb'
>

export type NeemMode = 'development' | 'production'

export type NeemRuntimeUpstreamType = 'http' | 'http2' | 'ws'

export type NeemRuntimeUpstream = { type: NeemRuntimeUpstreamType; url: string }

export type NeemRuntimeServerState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'reloading'
  | 'failed'
  | 'stopping'
  | 'stopped'

export type NeemRuntimeServerSnapshot = {
  mode: NeemMode
  outDir: string
  runtimeNames: readonly string[]
  artifactCount: number
  state: NeemRuntimeServerState
  revision: number
  lastError?: Error
}

export type NeemWorkerPoolState =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'degraded'
  | 'stopping'
  | 'stopped'
  | 'failed'

export type NeemWorkerPoolHealth = {
  name: string
  state: NeemWorkerPoolState
  size: number
  ready: number
  failed: number
  stopped: number
  starting: number
}

export type NeemManagedWorkerHealth = {
  id: string
  name: string
  artifactId: string
  state: NeemWorkerState
  failureCount: number
  startedAt?: number
  readyAt?: number
  stoppedAt?: number
  lastError?: Error
}

export type NeemStartedRuntimeThreadHealth = NeemManagedWorkerHealth & {
  runtimeName: string
  artifact: NeemResolvedArtifact
  upstreams: readonly NeemRuntimeUpstream[]
}

export type NeemProxyUpstream = {
  type: 'port'
  transport: 'http' | 'http2' | 'ws'
  secure: boolean
  hostname: string
  port: number
}

export type NeemProxyUpstreamSnapshot = {
  runtimeName: string
  upstream: NeemRuntimeUpstream
  proxyUpstream: NeemProxyUpstream
  count: number
}

export type NeemProxyHealth = {
  running: boolean
  ready: boolean
  upstreams: readonly NeemProxyUpstreamSnapshot[]
  appliedUpstreams: readonly NeemProxyUpstreamSnapshot[]
  pending: number
  failedUpstreams: readonly NeemProxyUpstreamFailure[]
  lastError?: Error
}

export type NeemProxyUpstreamFailure = {
  operation: 'add' | 'remove'
  upstream: NeemProxyUpstreamSnapshot
  error: Error
}

export type NeemRuntimeState =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'recovering'
  | 'failed'
  | 'stopping'
  | 'stopped'

export type NeemRuntimeServerRuntimeHealth = {
  name: string
  ready: boolean
  /** Lifecycle state of the runtime; `ready` is true only in the `ready` state. */
  state?: NeemRuntimeState
  pool: NeemWorkerPoolHealth
  threads: readonly NeemStartedRuntimeThreadHealth[]
}

export type NeemRuntimeServerHealth = NeemRuntimeServerSnapshot & {
  ready: boolean
  runtimes: readonly NeemRuntimeServerRuntimeHealth[]
  proxy: NeemProxyHealth
}

export type NeemRuntimeStopOptions = {
  /**
   * Aborts once two thirds of the worker's stop budget are spent: a graceful
   * stop that is still waiting (e.g. on in-flight requests) should then
   * force-close what remains, or the worker is terminated and the shutdown
   * fails. Already aborted when a development reload replaces the runtime.
   */
  signal: AbortSignal
}

export type NeemRuntime = {
  start: () => MaybePromise<readonly NeemRuntimeUpstream[] | undefined>
  /** Neem always passes `options`; other callers may omit them. */
  stop: (options?: NeemRuntimeStopOptions) => MaybePromise<void>
  /**
   * Settles when long-lived runtime work ends. Completion before a requested
   * stop is treated as a runtime failure so a ready worker cannot become a
   * silent zombie.
   */
  readonly finished?: PromiseLike<void>
}

export type NeemRuntimePlan<Options = unknown, Data = unknown> = {
  workers: readonly Data[] | Record<string, readonly Data[]>
  /**
   * What each worker does, in the layout of `workers`. The runtime is ready
   * while one worker of every role is, so workers that cannot stand in for each
   * other need roles of their own. Those of one group, or of an array, share a
   * role unless told otherwise.
   */
  roles?: readonly string[] | Record<string, readonly string[]>
  options?: Options
}

export type NeemRuntimePlannerContext = {
  mode: NeemMode
  name: string
  logger: Logger
}

export type NeemRuntimePlanner<Options = unknown, Data = unknown> = (
  ctx: NeemRuntimePlannerContext,
) => MaybePromise<NeemRuntimePlan<Options, Data>>

export type NeemRuntimeHostDeclaration = {
  entry?: NeemEntryInput
  build?: Omit<NeemRuntimeBuildConfig, 'dev'>
}

export type NeemRuntimeDeclaration = {
  name?: string
  planner?: NeemEntryInput
  env?: NeemEnv
  proxy?: NeemRuntimeProxyConfig
  worker?: NeemRuntimeWorkerDeclaration
  host?: NeemRuntimeHostDeclaration
}

export type NeemRuntimeDeclarationLayer = Omit<
  NeemRuntimeDeclaration,
  'worker' | 'host'
> & {
  worker?: Partial<NeemRuntimeWorkerDeclaration>
  host?: Partial<NeemRuntimeHostDeclaration>
}

export type NeemMarkedRuntimeDeclaration<
  TDeclaration extends NeemRuntimeDeclaration = NeemRuntimeDeclaration,
> = Readonly<TDeclaration>

export type NeemRuntimeProjectEntry = string

export type NeemRuntimeProjectEntries = readonly NeemRuntimeProjectEntry[]

export type NeemProxyRoutingOptions =
  | { type: 'path'; name?: string }
  | { type: 'subdomain'; name?: string }
  | { type: 'default' }

export type NeemRuntimeProxyConfig = {
  routing?: NeemProxyRoutingOptions
  sni?: string
  /**
   * Maximum declared `Content-Length` for requests routed to this runtime, in
   * bytes. Overrides `server.limits.maxRequestBodySize`; `null` lets any size
   * through so the runtime can enforce its own limit.
   */
  maxRequestBodySize?: number | null
}

/**
 * Server-wide request limits. Sizes are bytes; `null` disables a single check,
 * and `limits: null` disables them all.
 */
export type NeemServerLimits = {
  /** @default 8192 */
  maxUriSize?: number | null
  /** @default 100 */
  maxRequestHeaders?: number | null
  /** @default 8192 */
  maxSingleHeaderSize?: number | null
  /** @default 65536 */
  maxRequestHeaderSize?: number | null
  /**
   * Checked against the declared `Content-Length` only; chunked bodies are
   * not limited by the proxy.
   * @default 16777216 (16 MiB)
   */
  maxRequestBodySize?: number | null
}

/**
 * The native server neem always runs. It answers the health probe on every
 * deployment and routes to the runtimes that opt in with their own `proxy`
 * config.
 *
 * Values are baked into the manifest at build time. Deploy-time env vars,
 * resolved when the server starts, override them: `NEEM_SERVER_PORT` (or the
 * platform-conventional `PORT` as a fallback), `NEEM_SERVER_HOSTNAME`,
 * `NEEM_SERVER_TLS_KEY_PATH` and `NEEM_SERVER_TLS_CERT_PATH` (both required to
 * enable TLS when not configured here).
 */
export type NeemServerConfig = {
  /** @default '0.0.0.0' in production, '127.0.0.1' in development */
  hostname?: string
  /** @default 3000 */
  port?: number
  /**
   * The server answers these paths itself, before routing, so they never
   * reach a runtime. `health` answers 503 once the server failed or began
   * stopping; `ready` answers 503 until every runtime is ready and routed.
   * Bodies carry only `{ ok, healthy, ready }`.
   */
  health?: { paths?: { health?: string; ready?: string } }
  /** How often routed upstreams are checked, in milliseconds. */
  upstreamChecks?: { interval?: number }
  /**
   * Async worker threads the server uses for proxying and upstream checks.
   * They are separate from the threads that run runtimes. Short-lived
   * blocking threads are added on demand. At most 1024.
   * @default 1
   */
  threads?: number
  stickySessions?: {
    enabled?: boolean
    cookieName?: string
    headerName?: string
    ttlMs?: number
    maxEntries?: number
  }
  limits?: NeemServerLimits | null
  tls?: { keyPath: string; certPath: string }
}

/**
 * Lifecycle deadlines, in milliseconds, and crash recovery. Values are baked
 * into the manifest at build time.
 */
export type NeemLifecycleConfig = {
  /**
   * Total budget for shutting the server down (default `15000`): host stop,
   * runtime hosts, workers and plugins share it. Anything still running when
   * it runs out is terminated and the shutdown fails.
   */
  stopTimeout?: number
  /** How long a worker may take to become ready (default `30000`). */
  startTimeout?: number
  /**
   * How long each plugin import, factory call or host hook dispatch may take
   * (default `5000`). A start or ready hook that runs out fails its start;
   * a stop or fail hook that runs out is reported and the lifecycle goes on.
   */
  hookTimeout?: number
  /**
   * Opt-in: how long a production worker's event loop may stay blocked before
   * Neem terminates the thread and recovers from it like from a crash. Set it
   * well above the longest synchronous work the workers do.
   */
  livenessTimeout?: number
  recovery?: NeemRecoveryConfig
}

/**
 * How a production server recovers from failures after readiness. A runtime
 * without a custom host replaces each failed worker on its own, and every
 * worker has these attempts to itself; a runtime with one restarts as a whole.
 * Once a worker's or a runtime's attempts run out, the server stops and exits
 * with an error. `neem dev` ignores these: every failure of a ready runtime
 * gets one immediate restart. Times are in milliseconds.
 */
export type NeemRecoveryConfig = {
  /** Attempts before the server gives up (default `6`); `0` disables recovery. */
  attempts?: number
  /** Wait before the first attempt (default `1000`), doubled for each further one. */
  delay?: number
  /** Longest wait before one attempt (default `30000`). */
  maxDelay?: number
  /**
   * How long a recovered worker or runtime must stay ready before its attempts
   * are restored (default `60000`).
   */
  stableAfter?: number
}

export type NeemConfig = {
  /**
   * Logger configuration for Neem host/runtime logs.
   *
   * Use a plain options object for simple JSON-compatible settings in
   * NeemLoggerOptions. Neem can serialize these settings into build
   * metadata and create the default logger at runtime.
   *
   * Use a string or URL module specifier when logging setup needs runtime logic,
   * custom transports, streams, env-sensitive setup, or non-serializable values.
   * The module must default-export a Pino Logger.
   *
   * Do not create logger instances or open runtime resources directly in
   * neem.config.ts; config is build/dev declaration only.
   */
  logger?: NeemLoggerInput
  env?: NeemEnv
  build?: NeemBuildConfig
  runtimes: NeemRuntimeProjectEntries
  server?: NeemServerConfig
  lifecycle?: NeemLifecycleConfig
  // commands?: Record<string, NeemCommandInput>
  plugins?: readonly NeemPluginInput[]
  outDir?: string
}

export type NeemResolvedRuntimeDeclaration = {
  name: string
  file: string
  directory: string
  declaration: NeemMarkedRuntimeDeclaration
  planner: NeemEntryInput
}

export type NeemResolvedRuntimeDeclarations = Record<
  string,
  NeemResolvedRuntimeDeclaration
>

export type NeemResolvedConfig = Omit<NeemConfig, 'runtimes'> & {
  runtimes: NeemResolvedRuntimeDeclarations
}

export type NeemRuntimeThreadHandle = { name: string; port: MessagePort }

export type NeemRuntimeHostFactoryParams<Options = unknown> = {
  mode: NeemMode
  name: string
  logger: Logger
  threads: readonly NeemRuntimeThreadHandle[]
  options: Options
}

export type NeemRuntimeHost = {
  start?: () => MaybePromise<void>
  stop?: () => MaybePromise<void>
}

export type NeemRuntimeHostFactory<
  Options = unknown,
  THost extends NeemRuntimeHost = NeemRuntimeHost,
> = (params: NeemRuntimeHostFactoryParams<Options>) => MaybePromise<THost>

export type NeemWorkerState =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'stopping'
  | 'stopped'
  | 'failed'

export type NeemRuntimeWorkerContext<Data = unknown, Definition = unknown> = {
  mode: NeemMode
  name: string
  data: Data
  logger: Logger
  definition: Definition
  port: MessagePort
}

export type NeemRuntimeWorker<Data = unknown, Definition = unknown> = {
  readonly _?: { data: Data; definition: Definition }
  reload?: 'in-place' | 'thread'
  definition: Definition
  createRuntime: (
    ctx: NeemRuntimeWorkerContext<Data, Definition>,
  ) => MaybePromise<NeemRuntime>
}

export type InferNeemRuntimeWorkerData<TWorker> = TWorker extends {
  readonly _?: { data: infer TData }
}
  ? TData
  : unknown

export type NeemHostHookEvent = { mode: NeemMode; error?: Error }

export type NeemHostRuntimeHookEvent = NeemHostHookEvent & {
  name: string
  upstreams?: readonly NeemRuntimeUpstream[]
}

export type NeemHostWorkerHookEvent = NeemHostHookEvent & {
  id: string
  name: string
  artifactId: string
  owner: NeemArtifactOwner
}

export type NeemHostHookMap = {
  initialize: (event: NeemHostHookEvent) => MaybePromise<void>
  dispose: (event: NeemHostHookEvent) => MaybePromise<void>
  'server:start': (event: NeemHostHookEvent) => MaybePromise<void>
  'server:ready': (event: NeemHostHookEvent) => MaybePromise<void>
  'server:reload': (event: NeemHostHookEvent) => MaybePromise<void>
  'server:stop': (event: NeemHostHookEvent) => MaybePromise<void>
  'server:fail': (event: NeemHostHookEvent) => MaybePromise<void>
  'runtime:start': (event: NeemHostRuntimeHookEvent) => MaybePromise<void>
  'runtime:ready': (event: NeemHostRuntimeHookEvent) => MaybePromise<void>
  'runtime:reload': (event: NeemHostRuntimeHookEvent) => MaybePromise<void>
  'runtime:stop': (event: NeemHostRuntimeHookEvent) => MaybePromise<void>
  'runtime:fail': (event: NeemHostRuntimeHookEvent) => MaybePromise<void>
  'worker:start': (event: NeemHostWorkerHookEvent) => MaybePromise<void>
  'worker:ready': (event: NeemHostWorkerHookEvent) => MaybePromise<void>
  'worker:stop': (event: NeemHostWorkerHookEvent) => MaybePromise<void>
  'worker:fail': (event: NeemHostWorkerHookEvent) => MaybePromise<void>
}

export type NeemHostHooks = HostHooks

export type NeemPluginHooks = {
  [K in keyof NeemHostHookMap]?: (
    ...args: Parameters<NeemHostHookMap[K]>
  ) => MaybePromise<void> | Effect.Effect<void, Error>
}

export type NeemPluginHooksContext<Options = unknown> = {
  name: string
  mode: NeemMode
  options: Options
  logger: Logger
  getHealth: () => NeemRuntimeServerHealth
}

export type NeemPluginHooksFactory<Options = unknown> = (
  ctx: NeemPluginHooksContext<Options>,
) =>
  | MaybePromise<NeemPluginHooks>
  | Effect.Effect<NeemPluginHooks, Error, Scope.Scope>
