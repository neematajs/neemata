import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { Plugin } from 'rolldown'
import { RolldownMagicString } from 'rolldown'
import { parseSync } from 'rolldown/experimental'

const nodeModules = /[\\/]node_modules[\\/]/

async function dependencyRealpath(id: string) {
  if (!isAbsolute(id) || !nodeModules.test(id)) return
  try {
    return await realpath(id)
  } catch (error) {
    // A plugin may supply a virtual file.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

/** Match the innermost installation, including pnpm's peer-specific store paths. */
async function installedUrl(id: string, exclude: readonly string[]) {
  if (!/\.[cm]?js$/.test(id)) return
  const file = await dependencyRealpath(id)
  if (!file) return
  const path = file.replaceAll('\\', '/')
  const start = path.lastIndexOf('/node_modules/')
  if (start < 0) return
  const pkg = path.slice(start + '/node_modules/'.length)
  if (exclude.some((name) => pkg.startsWith(name + '/'))) return
  return pathToFileURL(file).href
}

/** Only worker DevEngines install this plugin. */
export function externalizeInstalled(exclude: readonly string[] = []): Plugin {
  const dynamicUrls = new Set<string>()
  return {
    name: 'neem:externalize-installed',
    async resolveId(source, importer, options) {
      if (!importer || options.isEntry) return
      if (options.kind === 'dynamic-import' && dynamicUrls.has(source)) {
        return { id: source, external: true }
      }
      if (options.kind !== 'import-statement') return
      // Resolve with this worker's aliases, conditions and plugins. A bare
      // external would resolve from the output directory instead of the importer.
      const resolved = await this.resolve(source, importer, options)
      if (!resolved || resolved.external) return resolved
      const url = await installedUrl(resolved.id, exclude)
      return url ? { id: url, external: true } : resolved
    },
    load: {
      // Register before a worker's own loader can return the module.
      order: 'pre',
      filter: { id: nodeModules },
      async handler(id) {
        // With resolve.symlinks disabled, Rolldown keys a linked workspace
        // by its symlink, but macOS reports edits at the real path.
        const file = await dependencyRealpath(id)
        if (file && !nodeModules.test(file)) this.addWatchFile(file)
        return null
      },
    },
    transform: {
      // Rolldown 1.5 renders external import() calls with the original source
      // text in hot patches. Put the resolved URL in that text before scanning.
      order: 'post',
      filter: { code: /\bimport\s*\(/, moduleType: ['js', 'jsx', 'ts', 'tsx'] },
      async handler(code, id) {
        const { dynamicImports } = parseSync(id, code).module
        let edited: RolldownMagicString | undefined
        for (const {
          moduleRequest: { start, end },
        } of dynamicImports) {
          const specifier = code.slice(start, end)
          // Oxc supplies a span even for computed expressions. Only rewrite
          // plain string literals, leaving interpolation and escapes alone.
          if (!/^(?:'[^'\\]*'|"[^"\\]*"|`[^`$\\]*`)$/.test(specifier)) continue
          const resolved = await this.resolve(specifier.slice(1, -1), id, {
            kind: 'dynamic-import',
          })
          if (!resolved || resolved.external) continue
          const url = await installedUrl(resolved.id, exclude)
          if (!url) continue
          dynamicUrls.add(url)
          edited ??= new RolldownMagicString(code)
          edited.overwrite(start, end, JSON.stringify(url))
        }
        if (edited) return { code: edited }
      },
    },
  }
}
