// @ts-check
// The DevEngine patch client for worker threads. Rolldown injects this file as
// text into its runtime chunk (src/internal/build/dev-runtime.ts), so it is a
// script: no imports, and nothing escapes the IIFE except the globals in
// src/internal/worker/patch-globals.ts. It ships verbatim outside src because
// tsc would rewrite it as a module. Pulls go through `__neem_pull_patch__`,
// which the worker entry serves over Neem's patch channel.
/**
 * @import { DevRuntimeConstructor, HotAcceptCallback, HotData, HotDisposer } from './patch-client-types.js'
 * @import { WorkerUpdate } from '../src/internal/build/updates.ts'
 * @import { PatchGlobal } from '../src/internal/worker/patch-globals.ts'
 * @import { PatchOutcome } from '../src/internal/worker/protocol.ts'
 */
;(() => {
  // The worker entry imports Rolldown's DevRuntime class before the artifact,
  // since Rolldown no longer puts it in the runtime chunk.
  const BaseRuntime = /** @type {DevRuntimeConstructor | undefined} */ (
    /** @type {PatchGlobal} */ (globalThis).__neem_dev_runtime__
  )
  if (!BaseRuntime) {
    throw new Error(
      'Neem patch client loaded before the DevRuntime class. Development output runs only under neem dev; use neem build for neem start.',
    )
  }

  class NeemHotContext {
    /**
     * @param {string} moduleId
     * @param {HotData} data
     */
    constructor(moduleId, data) {
      this.moduleId = moduleId
      /** @type {HotAcceptCallback[]} */
      this.callbacks = []
      /** @type {HotDisposer[]} */
      this.disposers = []
      this.data = data
    }

    /** @param {HotDisposer} callback */
    dispose(callback) {
      this.disposers.push(callback)
    }

    prune() {}
    on() {}
    off() {}
    send() {}

    /** @param {unknown} callback */
    accept(callback) {
      if (Array.isArray(callback) || typeof callback === 'string') {
        throw new Error(
          'Neem patching supports only self-accept; dependency accepts are not supported',
        )
      }
      this.callbacks.push({
        deps: [this.moduleId],
        fn:
          typeof callback === 'function'
            ? (modules) => callback(modules[0])
            : () => undefined,
      })
    }

    invalidate() {
      throw new Error(
        'Neem patching does not support import.meta.hot.invalidate()',
      )
    }
  }

  class NeemDevRuntime extends BaseRuntime {
    /** @type {Map<string, NeemHotContext>} */
    hotContexts = new Map()
    // import.meta.hot.data outlives module instances, as in Vite.
    /** @type {Map<string, HotData>} */
    hotData = new Map()
    // The patch channel has no URL to outgrow, so a query is never POSTed
    // first, and it stands in for the URL a pulled payload is keyed by.
    maxQueryLength = Infinity

    /** @param {string} query */
    patchUrl(query) {
      return query
    }

    // Settles after the payload ran, as DevRuntime requires. A reload answer
    // is data, like the body Rolldown's own server sends for it.
    /** @param {string} query */
    async importPatch(query) {
      const pull = patchGlobal.__neem_pull_patch__
      if (!pull) throw new Error('Neem patch channel is not available')
      const { reload } = await pull(query)
      if (reload !== undefined) this.reloadNeeded(reload)
    }

    /** @param {string} moduleId */
    createModuleHotContext(moduleId) {
      let data = this.hotData.get(moduleId)
      if (!data) this.hotData.set(moduleId, (data = {}))
      const context = new NeemHotContext(moduleId, data)
      this.hotContexts.set(moduleId, context)
      return context
    }
  }

  /**
   * @typedef {{ type: 'noop' }
   *   | { type: 'reload', reason: string }
   *   | { type: 'boundaries', boundaries: [string, string][], updateSet: string[] }} PatchPlan
   */

  class NeemPatchClient {
    /** @param {NeemDevRuntime} runtime */
    constructor(runtime) {
      this.runtime = runtime
    }

    /** @param {string} id */
    isSelfAccepted(id) {
      return (
        this.runtime.hotContexts
          .get(id)
          ?.callbacks.some((callback) => callback.deps.includes(id)) ?? false
      )
    }

    /**
     * @param {readonly string[]} changedIds
     * @returns {PatchPlan}
     */
    compute(changedIds) {
      /** @type {[string, string][]} */
      const boundaries = []
      /** @type {Set<string>} */
      const updateSet = new Set()
      /** @type {Set<string>} */
      const traversed = new Set()
      for (const changed of changedIds) {
        // Changed modules that have not run are checked once the pull
        // registered their graph; see unreachedModules.
        if (!this.runtime.isExecuted(changed)) continue
        const rejected = this.bubble(
          changed,
          [changed],
          updateSet,
          boundaries,
          traversed,
        )
        if (rejected) return rejected
      }
      return boundaries.length
        ? { type: 'boundaries', boundaries, updateSet: [...updateSet] }
        : { type: 'noop' }
    }

    /**
     * @param {string} id
     * @param {string[]} stack
     * @param {Set<string>} updateSet
     * @param {[string, string][]} boundaries
     * @param {Set<string>} traversed
     * @returns {{ type: 'reload', reason: string } | undefined}
     */
    bubble(id, stack, updateSet, boundaries, traversed) {
      if (traversed.has(id)) return undefined
      traversed.add(id)
      updateSet.add(id)
      if (this.isSelfAccepted(id)) {
        boundaries.push([id, id])
        return undefined
      }

      const parents = this.runtime
        .getImporters(id)
        .filter((parent) => this.runtime.isExecuted(parent))
      if (parents.length === 0) {
        return { type: 'reload', reason: 'no patch boundary for ' + id }
      }
      for (const parent of parents) {
        if (stack.includes(parent)) {
          return {
            type: 'reload',
            reason: 'circular patch path between ' + id + ' and ' + parent,
          }
        }
        const rejected = this.bubble(
          parent,
          [...stack, parent],
          updateSet,
          boundaries,
          traversed,
        )
        if (rejected) return rejected
      }
      return undefined
    }

    // A changed module that has not run yet executes during this update only
    // when a re-executed module imports it statically (a newly added module).
    // Otherwise it loads later from its chunk on disk, whose scope-hoisted code
    // predates the update and ignores patched factories.
    /**
     * @param {readonly string[]} changedIds
     * @param {readonly string[]} updateSet
     */
    unreachedModules(changedIds, updateSet) {
      const pending = changedIds.filter((id) => !this.runtime.isExecuted(id))
      const reached = new Set(updateSet)
      let grew = true
      while (grew) {
        grew = false
        for (const id of pending) {
          if (reached.has(id)) continue
          const importers = this.runtime.importers.get(id) ?? []
          if ([...importers].some((importer) => reached.has(importer))) {
            reached.add(id)
            grew = true
          }
        }
      }
      return pending.filter((id) => !reached.has(id))
    }

    // Every rejection leaves the running instance serving, so every check
    // that can refuse a patch, the worker's guard included, runs before the
    // first disposer. Once one has run, any failure leaves nothing serving.
    /**
     * @param {WorkerUpdate} update
     * @returns {Promise<PatchOutcome>}
     */
    async apply(update) {
      if (update.type === 'Noop') return { outcome: 'applied' }
      if (update.type === 'FullReload') {
        return rejected(update.reason ?? 'Rolldown requested a full reload')
      }
      const runtime = this.runtime
      // Read before markStale: an update the loaded output already has, or
      // one a catch-up applied, only marks modules stale.
      const applied = update.gen <= runtime.appliedGen
      runtime.markStale([...update.staleIds], update.gen)
      const result = applied
        ? /** @type {PatchOutcome} */ ({ outcome: 'applied' })
        : await this.run(update.changedIds, update.gen)
      // After the update: its own pull already asked for the factories that
      // markStale dropped, so this fetches only what is left. Not awaited, as
      // that code may never run; a thread about to restart needs none of it.
      if (result.outcome === 'applied') void runtime.refetchDropped()
      return result
    }

    // `gen` is the update's own generation, and the only one this marks
    // applied. A pull can also bring the changes of a newer update; its
    // modules that ran are walked here, but DevRuntime does not report the
    // ones that have not run, which only that update's own walk can refuse
    // (see unreachedModules). So its push must not be skipped as applied.
    /**
     * @param {readonly string[]} updated ids the update changed
     * @param {number} gen
     * @returns {Promise<PatchOutcome>}
     */
    async run(updated, gen) {
      const runtime = this.runtime
      /** @type {Set<string>} */
      const changedIds = new Set(updated)
      /** @type {PatchPlan} */
      let computed
      let registered
      // Pulls can bring updates this thread missed, and modules that ran
      // meanwhile can import modules of the update: both need a new walk.
      for (let walks = 0; ; walks++) {
        if (walks === 3) return rejected('patch did not settle after 3 walks')
        computed = this.compute([...changedIds])
        if (computed.type === 'reload') return rejected(computed.reason)
        registered = runtime.registerCount
        let ready
        try {
          ready = await runtime.ensureRunnable(
            new Set(computed.type === 'boundaries' ? computed.updateSet : []),
          )
        } catch (error) {
          return rejected('failed to pull patch: ' + String(error))
        }
        if (ready.type === 'reload') return rejected(ready.reason)
        if (ready.type === 'caught-up') {
          for (const id of ready.changedIds) changedIds.add(id)
          continue
        }
        if (runtime.registerCount !== registered) continue
        break
      }

      if (computed.type === 'noop') {
        if (changedIds.size === 0) {
          runtime.appliedGen = Math.max(runtime.appliedGen, gen)
          return { outcome: 'applied' }
        }
        return rejected(
          'update changes modules that have not run yet: ' +
            [...changedIds].join(', '),
        )
      }
      const unreached = this.unreachedModules(
        [...changedIds],
        computed.updateSet,
      )
      if (unreached.length) {
        return rejected(
          'update changes modules that have not run yet: ' +
            unreached.join(', '),
        )
      }
      const refusal = patchGlobal.__neem_patch_guard__?.()
      if (refusal) return rejected(refusal)

      const applies = computed.boundaries.map(([boundary, acceptedVia]) => ({
        acceptedVia,
        callbacks: runtime.hotContexts.get(boundary)?.callbacks ?? [],
      }))
      try {
        // Release resources of the instances being replaced before their
        // successors execute, handing state over through hot.data.
        for (const id of computed.updateSet) {
          const context = runtime.hotContexts.get(id)
          if (!context) continue
          for (const dispose of context.disposers) await dispose(context.data)
        }
        // The old instance kept serving while its disposers were awaited. A
        // module it ran meanwhile may hold exports this update replaces, and a
        // pull it made may have dropped a factory of the update. The walk
        // cannot run again once disposers ran, so the thread restarts. This
        // check, the eviction and the re-run below are one synchronous step.
        if (
          runtime.registerCount !== registered ||
          !runtime.canRun(new Set(computed.updateSet))
        ) {
          throw new Error('modules changed while the instance was disposing')
        }
        for (const id of computed.updateSet) runtime.removeModuleCache(id)
        for (const { acceptedVia, callbacks } of applies) {
          runtime.initModule(acceptedVia)
          const fresh = runtime.loadExports(acceptedVia)
          for (const callback of callbacks) await callback.fn([fresh])
        }
      } catch (error) {
        return {
          outcome: 'unavailable',
          reason: 'failed to apply patch: ' + String(error),
        }
      } finally {
        // Every change of this update has run, or nothing is left serving to
        // run it.
        runtime.appliedGen = Math.max(runtime.appliedGen, gen)
      }
      return { outcome: 'applied' }
    }
  }

  /**
   * @param {string} reason
   * @returns {PatchOutcome}
   */
  function rejected(reason) {
    return { outcome: 'rejected', reason }
  }

  const patchGlobal =
    /** @type {PatchGlobal & { __rolldown_runtime__?: NeemDevRuntime }} */ (
      globalThis
    )
  const runtime = (patchGlobal.__rolldown_runtime__ ??= new NeemDevRuntime())
  // Before the first push: pulls then ask from the generation the loaded
  // output was rendered at. Without one, DevEngine assumes its last output.
  const outputGeneration = patchGlobal.__neem_output_generation__
  if (outputGeneration === undefined) runtime.knownGen = -1
  else runtime.setOutputGeneration(outputGeneration)
  const client = new NeemPatchClient(runtime)
  runtime.hooks = {
    createModuleHotContext: (id) => runtime.createModuleHotContext(id),
    onModuleCacheRemoval: (id) => runtime.hotContexts.delete(id),
  }
  patchGlobal.__neem_patches__ = { apply: (update) => client.apply(update) }
})()
