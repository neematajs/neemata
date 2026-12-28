import * as module from 'node:module'

/**
 * Turns on the on-disk compile cache for what this process loads from now on
 * and for the workers it starts, and returns its directory. A warm cache saves every thread most of
 * the compilation of what it loads, in time and memory. The environment
 * decides first: `NODE_COMPILE_CACHE` names the directory, and
 * `NODE_DISABLE_COMPILE_CACHE` turns it off.
 */
export function enableCompileCache(directory?: string): string | undefined {
  // Not every supported runtime has it.
  if (!('enableCompileCache' in module)) return undefined
  const { ENABLED, ALREADY_ENABLED } = module.constants.compileCacheStatus
  // Node before 24.12 throws on the object form.
  const result = module.enableCompileCache(directory)
  if (result.status !== ENABLED && result.status !== ALREADY_ENABLED) {
    return undefined
  }
  // Workers enable it from their own environment only.
  process.env.NODE_COMPILE_CACHE ??= result.directory
  return result.directory
}
