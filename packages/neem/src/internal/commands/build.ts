import { dirname, resolve } from 'node:path'

import { consola } from 'consola'
import { colorize } from 'consola/utils'

import type { NeemConfig } from '../../shared/types.ts'
import type { Manifest } from '../manifest/manifest.ts'
import { assertSafeNeemOutDir, buildAndPublish } from '../build/clean.ts'
import { compileGraph } from '../build/compiler.ts'
import { resolveNeemRuntimeDeclarations } from '../build/declarations.ts'
import { createBuildGraph } from '../build/graph.ts'
import {
  createManifest,
  MANIFEST_FILE,
  preloadManifestSchema,
  writeManifest,
} from '../manifest/manifest.ts'
import { importDefault } from '../utils.ts'
import { resolveBuildOutDir } from './out-dir.ts'

export type NeemBuildOptions = {
  config?: string
  outDir?: string
  cwd?: string
  runtimes?: readonly string[]
  /** The preview parent owns publication and cleanup of this directory. */
  previewStaging?: string
}

export type NeemBuildResult = {
  configFile: string
  outDir: string
  manifestFile: string
  manifest: Manifest
}

const logger = consola.create({
  level: process.env.NODE_ENV === 'test' ? 0 : 4,
})

export async function buildNeem(
  options: NeemBuildOptions = {},
): Promise<NeemBuildResult> {
  const cwd = options.cwd ?? process.cwd()
  const configFile = resolve(cwd, options.config ?? 'neem.config.ts')
  const config = await importDefault<NeemConfig>(configFile)
  const outDir = resolveBuildOutDir({
    cwd,
    configFile,
    config,
    outDir: options.outDir,
  })

  const command = options.previewStaging ? 'preview' : 'build'
  logger.start(
    command === 'preview' ? 'Building Neem preview' : 'Building Neem bundle',
  )
  logger.debug(`  config: ${colorize('green', configFile)}`)
  logger.debug(`  outDir: ${colorize('green', outDir)}`)

  const resolvedConfig = await resolveNeemRuntimeDeclarations(
    configFile,
    config,
  )
  assertSafeNeemOutDir({ outDir, configDir: dirname(configFile) })
  const compile = async (staging: string) => {
    const graph = createBuildGraph({
      configFile,
      outDir: staging,
      config: resolvedConfig,
      runtimes: options.runtimes,
    })

    preloadManifestSchema()
    const compiled = await compileGraph(graph, command)
    const manifest = createManifest(compiled)
    await writeManifest(staging, manifest)
    return manifest
  }
  const manifest = options.previewStaging
    ? await compile(options.previewStaging)
    : await buildAndPublish(outDir, compile)
  const manifestFile = resolve(outDir, MANIFEST_FILE)

  logger.success('Neem build complete')
  logger.info(`manifest: ${colorize('green', manifestFile)}`)
  logger.info(
    `runtimes: ${colorize('green', Object.keys(manifest.runtimes).length)}`,
  )

  return { configFile, outDir, manifestFile, manifest }
}
