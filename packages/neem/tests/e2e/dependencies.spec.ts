import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  createNeemFixture,
  runNeem,
  spawnNode,
  updateFileAtomically,
} from './support/e2e.ts'

type Built = {
  /** The worker's chunks, by file name. */
  chunks: ReadonlyMap<string, string>
  /** The sources every map of a directory names. */
  sources: (dir: 'worker' | 'infra') => Promise<string[]>
  entry: string
  entryFile: string
}

/** Builds the `dependencies` case, whose worker uses two fake packages. */
async function build(
  edit: { config?: string; worker?: string } = {},
): Promise<Built> {
  const fixture = await createNeemFixture({ config: 'dependencies' })
  const caseDir = dirname(fixture.configFile)
  for (const name of ['eager', 'lazy']) {
    const dir = resolve(caseDir, `node_modules/${name}-dependency`)
    await mkdir(dir, { recursive: true })
    await writeFile(
      resolve(dir, 'package.json'),
      JSON.stringify({
        name: `${name}-dependency`,
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
      }),
    )
    await writeFile(
      resolve(dir, 'index.js'),
      [
        `export const ${name} = 'the-${name}-dependency'`,
        'export function fail(reason) {',
        `  throw new Error('${name}-dependency failed: ' + reason)`,
        '}',
        '',
      ].join('\n'),
    )
  }
  if (edit.config) {
    await updateFileAtomically(fixture.configFile, (source) =>
      source.replace('defineConfig({', `defineConfig({ ${edit.config},`),
    )
  }
  if (edit.worker) {
    await updateFileAtomically(resolve(caseDir, 'api.runtime.ts'), (source) =>
      source.replace(
        "entry: './api.worker.ts'",
        `entry: './api.worker.ts', ${edit.worker}`,
      ),
    )
  }
  await runNeem([
    'build',
    '--config',
    fixture.configFile,
    '--out-dir',
    fixture.outDir,
  ])

  const manifest = JSON.parse(
    await readFile(resolve(fixture.outDir, 'neem.manifest.json'), 'utf8'),
  )
  const entryFile = resolve(fixture.outDir, manifest.runtimes.api.worker.file)
  const dirs = {
    worker: dirname(entryFile),
    infra: resolve(fixture.outDir, 'runtime'),
  }
  const chunks = new Map<string, string>()
  for (const file of await readdir(dirs.worker)) {
    if (!file.endsWith('.js')) continue
    chunks.set(file, await readFile(resolve(dirs.worker, file), 'utf8'))
  }
  return {
    chunks,
    entry: entryFile.slice(dirs.worker.length + 1),
    entryFile,
    async sources(dir) {
      const sources: string[] = []
      for (const file of await readdir(dirs[dir])) {
        if (!file.endsWith('.map')) continue
        const map = JSON.parse(await readFile(resolve(dirs[dir], file), 'utf8'))
        sources.push(...(map.sources as string[]))
      }
      return sources
    },
  }
}

/** The chunks a chunk loads before it runs: its static imports, and theirs. */
function loadedWith(built: Built, file: string): Set<string> {
  const loaded = new Set<string>()
  const visit = (name: string) => {
    if (loaded.has(name)) return
    loaded.add(name)
    const code = built.chunks.get(name)
    if (code === undefined) throw new Error(`Missing chunk [${name}]`)
    // A dynamic import is `import(`, which the quote after `import` or
    // `from` rules out.
    for (const [, imported] of code.matchAll(
      /(?:\bimport|\bfrom)\s*["']\.\/([^"']+)["']/g,
    )) {
      visit(imported!)
    }
  }
  visit(file)
  return loaded
}

const chunkWith = (built: Built, text: string) => {
  const found = [...built.chunks].filter(([, code]) => code.includes(text))
  expect(found).toHaveLength(1)
  return found[0]![0]
}

// The dependency the infrastructure bundles most of, however its map names
// the package: by its path, or by its name and version.
const ofEffect = (source: string) => /(?:^|\/)effect[@/]/.test(source)

describe('dependencies of a built worker', () => {
  it('still bundles installed dependencies with dev externalization enabled', async () => {
    const built = await build({
      worker: "build: { dev: { externalize: 'installed' } }",
    })
    const code = [...built.chunks.values()].join('\n')
    expect(code).toContain('the-eager-dependency')
    expect(code).toContain('the-lazy-dependency')
  })

  it('loads one reached only through a dynamic import with that import', async () => {
    const built = await build()
    const loaded = loadedWith(built, built.entry)

    expect(loaded).toContain(chunkWith(built, 'the-eager-dependency'))
    expect(loaded).not.toContain(chunkWith(built, 'the-lazy-dependency'))
  })

  it('leaves them out of source maps, and Neem’s own code in', async () => {
    const built = await build()

    const worker = await built.sources('worker')
    expect(worker.some((source) => source.endsWith('api.worker.ts'))).toBe(true)
    expect(worker.filter((source) => source.includes('node_modules'))).toEqual(
      [],
    )
    const infra = await built.sources('infra')
    expect(infra.some((source) => source.startsWith('@nmtjs/neem/'))).toBe(true)
    expect(infra.filter(ofEffect)).toEqual([])
  })

  // Bun applies its own maps.
  it.skipIf(process.versions.bun)(
    'reports their frames unmapped in a chunk they share with the application',
    async () => {
      const built = await build({ worker: 'build: { chunks: false }' })
      const node = spawnNode([
        '--enable-source-maps',
        '--input-type=module',
        '--eval',
        `const worker = await import(${JSON.stringify(pathToFileURL(built.entryFile).href)})
        try { worker.probe() } catch (error) { console.log(error.stack) }`,
      ])
      expect((await node.waitForExit()).code).toBe(0)

      const [failed, probed] = node
        .stdout()
        .split('\n')
        .filter((line) => line.trimStart().startsWith('at '))
      // The dependency's frame is where it was bundled, and not the
      // application code before it in the chunk.
      expect(failed).toContain(`${built.entry}:`)
      expect(probed).toMatch(/api\.worker\.ts:\d+:\d+/)
    },
  )

  it('maps them when the config includes them', async () => {
    const built = await build({
      config: "build: { sourcemapDependencies: 'include' }",
    })

    expect(
      (await built.sources('worker')).some((source) =>
        source.includes('node_modules/eager-dependency'),
      ),
    ).toBe(true)
    expect((await built.sources('infra')).some(ofEffect)).toBe(true)
  })
})

describe('output options of a runtime', () => {
  it('writes the worker in the charset its build asks for', async () => {
    const greeting = 'привет'
    const utf8 = await build()
    const ascii = await build({
      worker: "build: { rolldown: { output: { charset: 'ascii' } } }",
    })

    expect(chunkWith(utf8, greeting)).toBe(utf8.entry)
    for (const code of ascii.chunks.values()) {
      // oxlint-disable-next-line no-control-regex
      expect(code).toMatch(/^[\x00-\x7f]*$/)
    }
  })
})
