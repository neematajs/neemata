import { enableCompileCache } from '../compile-cache.ts'

export type StandaloneStartOptions = {
  // The build output root holding the manifest. Generated launchers pass it
  // relative to themselves: this module's own location says nothing about it
  // once chunking or a copied layout moves it.
  outDir: string | URL
  env?: NodeJS.ProcessEnv
  runtimes?: readonly string[]
}

export async function startStandalone(
  options: StandaloneStartOptions,
): Promise<void> {
  enableCompileCache()
  // Loaded only now: the cache covers no module compiled before it was on.
  const { runStandalone } = await import('./run.ts')
  await runStandalone(options)
}
