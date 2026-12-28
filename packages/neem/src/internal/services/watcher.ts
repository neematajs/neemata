import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { MaybePromise } from '@nmtjs/common'
import type { Logger } from 'pino'
import { OperationQueue } from '@nmtjs/common'

import type { NeemConfig } from '../../shared/types.ts'
import type { GraphWatcher, TargetChange } from '../build/compiler.ts'
import type { BuildGraph, BuildTarget } from '../build/graph.ts'
import type {
  WatcherEvent,
  WatcherManifestIdentity,
  WatcherStartResult,
} from './protocol.ts'
import { assertSafeNeemOutDir, cleanNeemOutDir } from '../build/clean.ts'
import { watchGraph } from '../build/compiler.ts'
import { resolveNeemRuntimeDeclarations } from '../build/declarations.ts'
import { createBuildGraph } from '../build/graph.ts'
import { resolveGraphEntries } from '../build/resolver.ts'
import { createLoggerFromConfigInput } from '../logger.ts'
import {
  createManifest,
  preloadManifestSchema,
  writeManifest,
} from '../manifest/manifest.ts'
import { servePatches } from '../patch-channel.ts'
import { importDefault, serializeError } from '../utils.ts'

export type WatcherServiceOptions = {
  configFile: string
  outDir: string
  runtimes?: readonly string[]
  emit: (event: WatcherEvent) => MaybePromise<void>
}

type WatcherManifestChangeInput =
  | { type: 'runtime-changed'; runtimeName: string }
  | { type: 'runtime-host-changed'; runtimeName: string }
  | { type: 'plugin-changed' }
  | { type: 'logger-changed' }

export class WatcherService {
  private readonly changes = new OperationQueue()
  private graphWatcher: GraphWatcher | undefined
  private manifestRevision = 0
  // Refreshes in flight per runtime. They overlap when a restart asks again
  // after its first request timed out.
  private readonly refreshing = new Map<string, number>()
  private logger: Logger | undefined
  private stopped = false
  private closePatches: (() => void) | undefined

  constructor(private readonly options: WatcherServiceOptions) {}

  async start(): Promise<WatcherStartResult> {
    const graph = await this.createGraph()
    const manifest = await this.startWatchers(graph)
    this.logger?.info('Neem watcher ready')
    this.logger?.trace(
      {
        manifestFile: manifest.manifestFile,
        manifestRevision: manifest.manifestRevision,
        manifestHash: manifest.manifestHash,
        targets: graph.targets.length,
      },
      'Neem watcher manifest',
    )
    await this.emit({ type: 'ready', ...manifest })
    return {
      manifestFile: manifest.manifestFile,
      configSignalFiles: this.getConfigSignalFiles(graph),
    }
  }

  async ensureWorkerOutput(
    runtimeName: string,
  ): Promise<WatcherManifestIdentity> {
    const watcher = this.graphWatcher
    if (!watcher) throw new Error('Neem watcher is not started')
    // This output is already owned by a pending restart. Do not announce a
    // second reload when DevEngine publishes the refreshed bundle.
    this.refreshing.set(
      runtimeName,
      (this.refreshing.get(runtimeName) ?? 0) + 1,
    )
    try {
      await watcher.ensureWorkerOutput(runtimeName)
      return await this.changes.run(() =>
        this.writeManifestSnapshot(watcher.snapshot()),
      )
    } finally {
      const others = this.refreshing.get(runtimeName)! - 1
      if (others > 0) this.refreshing.set(runtimeName, others)
      else this.refreshing.delete(runtimeName)
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.logger?.debug('Neem watcher stopping')
    const graphWatcher = this.graphWatcher
    this.graphWatcher = undefined
    this.closePatches?.()

    await graphWatcher?.close()
    await this.changes.waitIdle()
    this.logger?.debug('Neem watcher stopped')
  }

  private async createGraph(): Promise<BuildGraph> {
    // A config change replaces this thread, so the import is fresh by construction.
    const config = await importDefault<NeemConfig>(this.options.configFile)
    this.logger = createLoggerFromConfigInput('development', config.logger)
    this.logger.info('Neem watcher starting')
    this.logger.trace(
      {
        configFile: this.options.configFile,
        outDir: this.options.outDir,
        runtimes: this.options.runtimes,
      },
      'Neem watcher options',
    )
    this.logger.trace({ config }, 'Neem source config')

    const resolvedConfig = await resolveNeemRuntimeDeclarations(
      this.options.configFile,
      config,
    )
    const graph = await resolveGraphEntries(
      createBuildGraph({
        configFile: this.options.configFile,
        outDir: this.options.outDir,
        config: resolvedConfig,
        runtimes: this.options.runtimes,
      }),
    )
    this.logger?.debug('Neem build graph ready')
    this.logger?.trace(
      {
        runtimes: graph.runtimes.map((runtime) => runtime.name),
        plugins: graph.plugins.map((plugin) => plugin.name),
        targets: graph.targets.map(toLogTarget),
      },
      'Neem build graph',
    )
    return graph
  }

  private async startWatchers(
    graph: BuildGraph,
  ): Promise<WatcherManifestIdentity> {
    assertSafeNeemOutDir({
      outDir: this.options.outDir,
      configDir: dirname(this.options.configFile),
    })
    await cleanNeemOutDir(this.options.outDir)
    preloadManifestSchema()
    const graphWatcher = await watchGraph(graph, {
      onChange: (change) => this.handleChange(change),
      onError: (error) => this.reportError(error),
      onUpdates: (runtimeName, update) =>
        this.emit({ type: 'worker-patch', runtimeName, update }),
      onUpdateError: async (runtimeName, error) => {
        this.logger?.error(
          { err: error, runtimeName },
          'Neem runtime restart build failed',
        )
        await this.emit({
          type: 'worker-patch-failed',
          runtimeName,
          reason: error.message,
        })
      },
    })

    const compiled = await graphWatcher.ready
    this.graphWatcher = graphWatcher
    this.closePatches = servePatches(this.options.outDir, (pull) =>
      graphWatcher.renderPatch(pull),
    )
    return this.writeManifestSnapshot(compiled)
  }

  private async handleChange(change: TargetChange): Promise<void> {
    if (this.stopped || !this.graphWatcher) return
    if (
      change.target.kind === 'runtime-worker' &&
      this.refreshing.has(getRuntimeName(change))
    )
      return
    await this.changes.run(() => this.applyChange(change))
  }

  private async applyChange(change: TargetChange): Promise<void> {
    if (this.stopped || !this.graphWatcher) return
    try {
      const compiled = this.graphWatcher.snapshot()
      const manifest = await this.writeManifestSnapshot(compiled)
      const event = classifyChange(change)
      this.logger?.debug('Neem watcher rebuild applied')
      this.logger?.trace(
        {
          event,
          target: toLogTarget(change.target),
          manifestFile: manifest.manifestFile,
          manifestRevision: manifest.manifestRevision,
          manifestHash: manifest.manifestHash,
        },
        'Neem watcher rebuild',
      )
      await this.emit({ ...event, ...manifest })
    } catch (error) {
      await this.reportError(error)
    }
  }

  private async reportError(error: unknown): Promise<void> {
    this.logger?.error({ err: error }, 'Neem watcher build failed')
    await this.emit({ type: 'error', error: serializeError(error) })
  }

  private async emit(event: WatcherEvent): Promise<void> {
    if (!this.stopped) await this.options.emit(event)
  }

  private getConfigSignalFiles(graph: BuildGraph): string[] {
    return [
      this.options.configFile,
      ...graph.runtimes.map((runtime) => runtime.declaration.file),
    ]
  }

  private async writeManifestSnapshot(
    compiled: ReturnType<GraphWatcher['snapshot']>,
  ): Promise<WatcherManifestIdentity> {
    const manifestFile = await writeManifest(
      this.options.outDir,
      createManifest(compiled),
    )
    const manifestRevision = ++this.manifestRevision
    const manifestHash = await hashFile(manifestFile)
    return { manifestFile, manifestRevision, manifestHash }
  }
}

function classifyChange(change: TargetChange): WatcherManifestChangeInput {
  switch (change.target.kind) {
    case 'runtime-worker':
    case 'runtime-planner':
      return { type: 'runtime-changed', runtimeName: getRuntimeName(change) }
    case 'runtime-host':
      return {
        type: 'runtime-host-changed',
        runtimeName: getRuntimeName(change),
      }
    case 'plugin-entry':
      return { type: 'plugin-changed' }
    case 'logger':
      return { type: 'logger-changed' }
    case 'start-entry':
    case 'worker-entry':
    case 'host-runner-entry':
      // Infra entries only change when Neem itself changes under a running
      // dev session; reuse the conservative full-restart policy instead of
      // introducing a dedicated event.
      return { type: 'plugin-changed' }
  }
}

async function hashFile(file: string): Promise<string> {
  const contents = await readFile(file)
  return createHash('sha256').update(contents).digest('hex')
}

function getRuntimeName(change: TargetChange): string {
  const owner = change.target.owner
  return owner.type === 'runtime' ? owner.name : 'unknown'
}

function toLogTarget(target: BuildTarget) {
  return {
    key: target.key,
    kind: target.kind,
    owner: target.owner,
    artifactId: target.artifact.id,
    outDir: target.outDir,
  }
}
