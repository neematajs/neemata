import { SourceMap } from 'node:module'
import { relative, resolve, sep } from 'node:path'

import type { Plugin } from 'rolldown'
import { describe, expect, it } from 'vitest'

import {
  createUnmappedDependenciesPlugin,
  withoutSources,
} from '../../src/internal/build/dependencies.ts'

const dependency = (source: string) => source.includes('node_modules')

describe('a source map without some of its sources', () => {
  // Two generated lines over three sources:
  //   0:0 app.ts 0:0 `a`    0:4 dep 0:0 `b`
  //   1:0 dep 1:0           1:6 other.ts 0:0 `c`
  const map = {
    version: 3,
    sources: ['app.ts', 'node_modules/dep/index.js', 'other.ts'],
    sourcesContent: ['app', 'dep', 'other'],
    names: ['a', 'b', 'c'],
    mappings: 'AAAAA,ICAAC;AACA,MCDAC',
    ignoreList: [1, 2],
  }
  const at = (payload: object, line: number, column: number) => {
    const entry = new SourceMap(payload as never).findEntry(line, column) as {
      originalSource?: string
      name?: string
    }
    return [entry.originalSource, entry.name]
  }

  it('drops their segments and marks where unmapped code begins', () => {
    const rewritten = withoutSources(map, dependency)!

    expect(rewritten.sources).toEqual(['app.ts', 'other.ts'])
    expect(rewritten.sourcesContent).toEqual(['app', 'other'])
    expect(rewritten.names).toEqual(['a', 'c'])
    expect(rewritten.ignoreList).toEqual([1])
    // A segment of one field at 0:4, and none for the code it already covers.
    expect(rewritten.mappings).toBe('AAAAA,I;MCAAC')
    expect(
      withoutSources({ ...map, mappings: 'AAAAA,ICAAC' }, dependency)!.mappings,
    ).toBe('AAAAA,I;')
  })

  // Bun's `SourceMap` resolves a segment of one field to the source before
  // it; it maps stack traces with a consumer of its own.
  it.skipIf(process.versions.bun)(
    'has Node resolve kept code as before and dropped code to no source',
    () => {
      const rewritten = withoutSources(map, dependency)!

      expect(at(rewritten, 0, 0)).toEqual(at(map, 0, 0))
      expect(at(rewritten, 1, 6)).toEqual(at(map, 1, 6))
      // Not the application code before it, on its line or on the next.
      expect(at(rewritten, 0, 4)).toEqual([undefined, undefined])
      expect(at(rewritten, 1, 0)).toEqual([undefined, undefined])

      // Nor where it ends the map.
      const last = withoutSources(
        { ...map, mappings: 'AAAAA,ICAAC' },
        dependency,
      )!
      expect(at(last, 0, 0)).toEqual(['app.ts', 'a'])
      expect(at(last, 0, 4)).toEqual([undefined, undefined])
    },
  )

  it('is left alone when it names none of them', () => {
    expect(withoutSources(map, () => false)).toBeUndefined()
  })
})

describe('unmapped dependencies', () => {
  const app = resolve('/app')
  const outDir = resolve(app, 'dist/runtime')

  /** The files left in a chunk's map, of those given. */
  function remaining(plugin: Plugin, files: string[]): string[] {
    const sources = files.map((file) => relative(outDir, file))
    const bundle = {
      'start.js': { type: 'chunk', sourcemapFileName: 'start.js.map' },
      'start.js.map': {
        type: 'asset',
        source: JSON.stringify({ sources, names: [], mappings: '' }),
      },
    }
    const hook = plugin.generateBundle as (
      this: unknown,
      options: { dir: string },
      bundle: unknown,
    ) => void
    hook.call(undefined, { dir: outDir }, bundle)
    const kept: string[] = JSON.parse(bundle['start.js.map'].source).sources
    return kept.map((source) => resolve(outDir, source))
  }

  const application = resolve(app, 'src/worker.ts')
  const effect = resolve(app, 'node_modules/effect/dist/Effect.js')
  // A file whose name only starts as the directory's does.
  const lookalike = resolve(app, 'src/node_modules_shim.ts')

  it('drops what is inside a node_modules directory', () => {
    expect(
      remaining(createUnmappedDependenciesPlugin(), [
        application,
        effect,
        lookalike,
      ]),
    ).toEqual([application, lookalike])
  })

  it('keeps a package’s own code where it is installed, but not what is nested in it', () => {
    const installed = resolve(app, 'node_modules/@nmtjs/neem')
    const own = resolve(installed, 'dist/internal/worker/entry.js')
    const nested = resolve(installed, 'node_modules/effect/dist/Effect.js')
    const files = [own, nested, effect]

    expect(
      remaining(
        createUnmappedDependenciesPlugin({ ownPackage: `${installed}${sep}` }),
        files,
      ),
    ).toEqual([own])
    expect(remaining(createUnmappedDependenciesPlugin(), files)).toEqual([])
  })
})
