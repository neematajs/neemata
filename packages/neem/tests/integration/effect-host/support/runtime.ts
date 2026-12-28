import { fileURLToPath } from 'node:url'

import * as Effect from 'effect/Effect'
import { pino } from 'pino'
import { onTestFinished } from 'vitest'

import type { HostHooks } from '../../../../src/internal/hooks.ts'
import type {
  Manifest,
  ManifestArtifact,
} from '../../../../src/internal/manifest/manifest.ts'
import type {
  NeemMode,
  NeemRecoveryConfig,
  NeemRuntimePlan,
  NeemWorkerResourceLimits,
} from '../../../../src/shared/types.ts'
import type { AppWorkerData } from '../fixtures/app.worker.ts'
import { createHostHooks } from '../../../../src/internal/hooks.ts'
import { Deadline } from '../../../../src/internal/lifetime.ts'
import { createRuntimeSnapshot } from '../../../../src/internal/manifest/snapshot.ts'
import { RuntimeSupervisor } from '../../../../src/internal/runtime.ts'
import { WorkerRegistry } from '../../../../src/internal/transport.ts'

const path = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url))

const artifact = (id: string, file: string): ManifestArtifact => ({
  id,
  kind: id === 'worker' ? 'worker' : 'module',
  owner: { type: 'runtime', name: 'app' },
  file: path(file),
  outDir: path('../fixtures'),
})

/**
 * A supervisor for runtime `app`, running the package's own worker and runner
 * entries from source against the fixtures, with no build in between.
 */
export function createSupervisor(options: {
  plan: readonly AppWorkerData[] | Record<string, readonly AppWorkerData[]>
  roles?: NeemRuntimePlan['roles']
  // `false` declares no runtime host, like most applications.
  host?: false
  livenessTimeout?: number
  resourceLimits?: NeemWorkerResourceLimits
  stopTimeout?: number
  recoveryAttempts?: number
  recoveryStableAfterMs?: number
  // `lifecycle.recovery`, used instead of the host's own options above.
  recovery?: NeemRecoveryConfig
  prepareRecovery?: () => Promise<void>
  onStateChange?: () => void
  // An Effect it returns stands in for the proxy reconciliation.
  onUpstreamsChange?: () => void | Effect.Effect<void, Error>
  hooks?: HostHooks
  hookTimeout?: number
  // `hang` makes the runtime host's stop never settle.
  hostStop?: 'hang'
  mode?: NeemMode
}) {
  const manifest: Manifest = {
    schemaVersion: 7,
    runtime: {
      entry: 'start.js',
      start: artifact('start', '../../../../src/internal/standalone/entry.ts'),
      worker: artifact(
        'worker-entry',
        '../../../../src/internal/worker/entry.ts',
      ),
      runner: artifact(
        'host-runner-entry',
        '../../../../src/internal/host/runner-entry.ts',
      ),
    },
    config: {
      lifecycle: {
        stopTimeout: options.stopTimeout ?? 5_000,
        hookTimeout: options.hookTimeout,
        recovery: options.recovery,
        livenessTimeout: options.livenessTimeout,
      },
      runtimes: { app: { resourceLimits: options.resourceLimits } },
    },
    runtimes: {
      app: {
        name: 'app',
        worker: artifact('worker', '../fixtures/app.worker.ts'),
        host:
          options.host === false
            ? undefined
            : artifact('host', '../fixtures/host.ts'),
        planner: artifact('planner', '../fixtures/planner.ts'),
      },
    },
  }
  const snapshot = createRuntimeSnapshot({
    mode: options.mode ?? 'production',
    outDir: path('../fixtures'),
    env: {
      NEEM_EFFECT_TEST_PLAN: JSON.stringify(options.plan),
      NEEM_EFFECT_TEST_ROLES: JSON.stringify(options.roles ?? null),
      NEEM_EFFECT_TEST_HOST_STOP: options.hostStop ?? '',
    },
    manifest,
    logger: pino({ enabled: false }),
  })
  const registry = new WorkerRegistry()
  const failures: Error[] = []
  let recovered = 0
  const supervisor = new RuntimeSupervisor({
    context: { hooks: options.hooks ?? createHostHooks(), registry },
    snapshot,
    runtimeName: 'app',
    recovery: options.recovery
      ? undefined
      : {
          attempts: options.recoveryAttempts ?? 0,
          delayMs: 0,
          stableAfterMs: options.recoveryStableAfterMs,
        },
    prepareRecovery: options.prepareRecovery,
    onFailure: (error) => failures.push(error),
    onRecovered: () => recovered++,
    onUpstreamsChange: () =>
      Effect.suspend(() => {
        const change = options.onUpstreamsChange?.()
        return Effect.isEffect(change) ? change : Effect.void
      }),
    onStateChange: () => options.onStateChange?.(),
  })
  // Failed assertions must still release native threads so the test runner can exit.
  onTestFinished(() =>
    Effect.runPromise(supervisor.stop(Deadline.after(5_000))).then(() => {}),
  )
  return {
    snapshot,
    supervisor,
    registry,
    failures,
    recovered: () => recovered,
  }
}

/** Records what the fixture workers report, in order. */
export function listenToWorkers() {
  const events: string[] = []
  const channel = new BroadcastChannel('neem-unit')
  channel.onmessage = (message) => {
    const { id, event } = (message as { data: { id: string; event: string } })
      .data
    events.push(`${id}:${event}`)
  }
  return {
    events,
    crash: (id: string) => channel.postMessage({ crash: id }),
    /** Keeps the worker's thread busy, deaf to the host, for `ms`. */
    busy: (id: string, ms: number) => channel.postMessage({ busy: id, ms }),
    /** Fills the worker's heap until it hits its limit. */
    leak: (id: string) => channel.postMessage({ leak: id }),
    release: (id: string) => channel.postMessage({ release: id }),
    waitFor: async (event: string, timeoutMs = 10_000) => {
      const until = Date.now() + timeoutMs
      while (!events.includes(event)) {
        if (Date.now() > until)
          throw new Error(`No [${event}] in ${events.join(', ')}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    },
    close: () => channel.close(),
  }
}
