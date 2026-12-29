import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type {
  NeemBuildContext,
  NeemRolldownPlugin,
  RolldownPluginOption,
} from '@nmtjs/neem'

import type { NeemNuxtRoutingKind } from './types.ts'
import { APP_DIR } from './constants.ts'
import {
  assertRoutingBase,
  applyNuxtSourceMaps,
  nuxtSourceMapProbe,
  importKitFrom,
  normalizeBase,
} from './nuxt-loader.ts'

const VIRTUAL_OPTIONS = 'neem-nuxt:options'
const RESOLVED_OPTIONS = '\0neem-nuxt:options'
const VIRTUAL_IMPL = 'neem-nuxt:impl'

export type NeemNuxtArtifactPluginOptions = {
  root: string
  base?: string
  routing?: NeemNuxtRoutingKind
}

type ResolvedAppInfo = {
  base: string
  assetsDir: string
}

/**
 * Rolldown plugin injected into the Nuxt runtime's worker artifact build.
 *
 * Neem compiles the same worker entry with Rolldown's DevEngine in `neem dev`
 * and `rolldown.build` in `neem build` and `neem preview`; a preview is the
 * production build with browser and server maps on unless the app sets them. The DevEngine reports
 * `this.meta.watchMode` as false, so the mode signal is its `devMode` input
 * option (or watch mode for a plain `rolldown.watch` build). Instead of
 * shipping both code paths behind runtime flags, the plugin resolves `neem-nuxt:impl` to the dev or prod implementation, so each
 * artifact only ever contains the code it runs: the dev artifact boots Nuxt's
 * dev pipeline, the prod artifact hosts the built nitro server and never
 * imports nuxt.
 */
export function neemNuxtArtifactPlugin(
  options: NeemNuxtArtifactPluginOptions,
): RolldownPluginOption {
  // createNuxtRuntime already normalizes, but the plugin is exported on its
  // own — normalize here too so restoreBase's trailing-slash invariant holds
  // for direct consumers.
  const explicitBase = options.base ? normalizeBase(options.base) : undefined
  // Needed twice in a build (baked options + nitro build); resolve once.
  let appInfo: Promise<ResolvedAppInfo> | undefined
  const resolveAppInfo = () => {
    appInfo ??= (async () => {
      const kit = await importKitFrom(options.root)
      const config = await kit.loadNuxtConfig({ cwd: options.root })
      return {
        base: explicitBase ?? normalizeBase(config.app?.baseURL ?? '/'),
        assetsDir: config.app?.buildAssetsDir ?? '/_nuxt/',
      }
    })()
    return appInfo
  }

  let dev = false
  let preview = false
  let sourcemap: NeemBuildContext['sourcemap']
  const plugin: NeemRolldownPlugin = {
    name: 'neem-nuxt:artifact',
    configureNeemBuild(context) {
      preview = context.command === 'preview'
      sourcemap = context.sourcemap
    },
    options(input) {
      dev = this.meta.watchMode || input.experimental?.devMode != null
    },
    resolveId(id) {
      if (id === VIRTUAL_OPTIONS) return RESOLVED_OPTIONS
      if (id === VIRTUAL_IMPL) {
        return resolveImplEntry(dev ? 'dev' : 'prod')
      }
      return null
    },
    async load(id) {
      if (id !== RESOLVED_OPTIONS) return null
      if (dev) {
        return bakedOptionsModule({
          root: options.root,
          base: explicitBase,
          routing: options.routing,
          sourcemap,
        })
      }
      const { base, assetsDir } = await resolveAppInfo()
      assertRoutingBase(options.routing, base)
      return bakedOptionsModule({ base, routing: options.routing, assetsDir })
    },
    async writeBundle(output) {
      if (dev) return
      if (!output.dir) {
        throw new Error('neem-nuxt requires a directory-based worker artifact')
      }

      const kit = await importKitFrom(options.root)
      const { base } = await resolveAppInfo()
      const appOutDir = resolve(output.dir, APP_DIR)
      const previewDir = resolve(output.dir, '..', '.nuxt')

      const nuxt = await kit.loadNuxt({
        cwd: options.root,
        dev: false,
        // Maps are applied between loading and the modules' setup.
        ready: false,
        defaults: nuxtSourceMapProbe(sourcemap),
        overrides: {
          telemetry: false,
          nitro: { output: { dir: appOutDir } },
          ...(explicitBase ? { app: { baseURL: base } } : {}),
          // Nuxt 5 keeps generated types in the app's .nuxt even when
          // buildDir moves. Isolate both from a running dev server.
          ...(preview ? { buildDir: previewDir, typesDir: previewDir } : {}),
        },
      })
      try {
        // Wait for Nuxt to load the app's server builder. Earlier, Kit may
        // detect a sibling's hoisted Nitro 3 even for a Nitro 2 app.
        nuxt.hook('nitro:config', (config: { preset?: string }) => {
          // The "node" alias starts its own server on Nitro 3.
          config.preset =
            kit.getNitroVersion?.(nuxt) === 3
              ? 'node-middleware'
              : 'node-listener'
        })
        applyNuxtSourceMaps(nuxt, sourcemap)
        await nuxt.ready()
        await kit.buildNuxt(nuxt)
      } finally {
        await nuxt.close().catch(() => {})
      }

      // Backstop for config/module shapes that redirect output or swap the
      // preset behind the overrides: fail the build, not prod start.
      if (!existsSync(resolve(appOutDir, 'server/index.mjs'))) {
        throw new Error(
          `Nuxt build for [${options.root}] did not produce ${APP_DIR}/server/index.mjs; ` +
            'the Neem worker needs an embeddable Nitro server entry',
        )
      }
    },
  }
  return plugin
}

function bakedOptionsModule(options: {
  root?: string
  base?: string
  routing?: NeemNuxtRoutingKind
  sourcemap?: NeemBuildContext['sourcemap']
  assetsDir?: string
}): string {
  return `export default ${JSON.stringify(options)}`
}

// Same source-or-dist fallback Neem uses for its internal entries: inside the
// workspace the .ts sources exist and rolldown bundles them directly; from a
// published install only the compiled .js files ship.
function resolveImplEntry(name: 'dev' | 'prod'): string {
  const source = new URL(`./neem/${name}.ts`, import.meta.url)
  if (existsSync(source)) return fileURLToPath(source)
  return fileURLToPath(new URL(`./neem/${name}.js`, import.meta.url))
}
