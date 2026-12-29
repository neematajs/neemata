import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { SourceMap } from 'node:module'
import { resolve } from 'node:path'

import type { NeemBuildContext } from '@nmtjs/neem'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import { neemViteArtifactPlugin } from '../../src/plugin.ts'

// Real Vite builds through the artifact plugin's hooks, without the Neem CLI:
// `preview.spec.ts` covers how the CLI reaches the plugin, this covers where
// app config shapes and Neem's setting meet.
type ArtifactHooks = {
  configureNeemBuild(context: NeemBuildContext): void
  writeBundle(
    this: { warn(message: string): void },
    output: { dir: string },
  ): Promise<void>
}

type Maps = 'none' | 'hidden' | 'linked'

const cases: readonly {
  name: string
  config: object
  build: Maps
  preview: Maps
}[] = [
  { name: 'no setting', config: {}, build: 'none', preview: 'linked' },
  {
    name: 'top-level build',
    config: { build: { sourcemap: 'hidden' } },
    build: 'hidden',
    preview: 'hidden',
  },
  {
    name: 'top-level opt-out',
    config: { build: { sourcemap: false } },
    build: 'none',
    preview: 'none',
  },
  {
    name: 'client environment',
    config: {
      build: { sourcemap: false },
      environments: { client: { build: { sourcemap: true } } },
    },
    build: 'linked',
    preview: 'linked',
  },
  {
    name: 'client opt-out',
    config: { environments: { client: { build: { sourcemap: false } } } },
    build: 'none',
    preview: 'none',
  },
  {
    name: 'legacy rollup output array opt-out',
    config: { build: { rollupOptions: { output: [{ sourcemap: false }] } } },
    build: 'none',
    preview: 'none',
  },
]

let tmpDir = ''

beforeAll(async () => {
  // Inside the package, so the apps resolve vite from here.
  tmpDir = await mkdtemp(resolve(import.meta.dirname, '../../.tmp-maps-'))
})

afterAll(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
})

it.each(cases)(
  'app maps set through $name: build $build, preview $preview',
  async ({ name, config, build: built, preview }) => {
    const root = await createApp(name, config)
    expect(await buildMaps(root, 'build', undefined)).toBe(built)
    expect(await buildMaps(root, 'preview', true)).toBe(preview)
  },
  60_000,
)

it("follows Neem's explicit setting where the app sets none", async () => {
  const root = await createApp('neem setting', {})
  expect(await buildMaps(root, 'preview', false)).toBe('none')
  expect(await buildMaps(root, 'build', 'hidden')).toBe('hidden')
}, 60_000)

it('keeps an explicit Vite setting when Neem disables maps', async () => {
  const root = await createApp('vite override', { build: { sourcemap: true } })
  expect(await buildMaps(root, 'preview', false)).toBe('linked')
}, 60_000)

it.each([
  {
    name: 'rolldown output',
    config: { build: { rolldownOptions: { output: { sourcemap: 'hidden' } } } },
    expected: 'hidden',
  },
  {
    name: 'client rolldown output',
    config: {
      environments: {
        client: {
          build: { rolldownOptions: { output: { sourcemap: 'hidden' } } },
        },
      },
    },
    expected: 'hidden',
  },
  {
    name: 'legacy rollup output array',
    config: { build: { rollupOptions: { output: [{ sourcemap: true }] } } },
    expected: 'linked',
  },
])(
  'preserves $name when Neem enables TypeScript maps',
  async ({ name, config, expected }) => {
    const root = await createApp(name, config)
    expect(await buildMaps(root, 'build', 'hidden')).toBe(expected)
    expect(await buildMaps(root, 'preview', true)).toBe(expected)
  },
  60_000,
)

it('maps the original TypeScript only for outputs that inherit build.sourcemap', async () => {
  const root = await createApp('mixed outputs', {
    build: {
      sourcemap: 'hidden',
      rolldownOptions: {
        output: [
          { entryFileNames: 'assets/mapped.js' },
          { entryFileNames: 'assets/plain.js', sourcemap: false },
        ],
      },
    },
  })
  const { assets, maps } = await build(root, 'build', undefined)
  expect(maps).toEqual(['mapped.js.map'])
  expect(await readMap(assets, 'mapped.js')).toBe('hidden')
  expect(await readFile(resolve(assets, 'plain.js'), 'utf8')).not.toContain(
    'sourceMappingURL',
  )
}, 60_000)

it.each(['single', 'mixed'])(
  'warns once for a map requested only on a %s output without mapping other bundles',
  async (kind) => {
    const mapped = { entryFileNames: 'assets/mapped.js', sourcemap: true }
    const output =
      kind === 'single'
        ? mapped
        : [mapped, { entryFileNames: 'assets/plain.js' }]
    const root = await createApp(`output only ${kind}`, {
      build: { rolldownOptions: { output } },
    })
    await appendFile(
      resolve(root, 'src/main.ts'),
      'new Worker(new URL("./worker.ts", import.meta.url))',
    )
    await writeFile(resolve(root, 'src/worker.ts'), 'self.postMessage("ready")')

    // Vite can emit an unusable map here. It must direct users to the
    // build setting without Neem duplicating the warning or broadening it.
    using warn = vi.spyOn(console, 'warn')
    const { assets, files, maps } = await build(root, 'build', undefined)
    const worker = files.find((file) => /^worker-.*\.js$/.test(file))
    if (!worker) throw new Error(`No worker in ${assets}`)
    expect(maps).toEqual(['mapped.js.map'])
    for (const script of kind === 'single' ? [worker] : [worker, 'plain.js']) {
      expect(await readFile(resolve(assets, script), 'utf8')).not.toContain(
        'sourceMappingURL',
      )
    }
    const advice = warn.mock.calls.filter(([message]) =>
      String(message).includes('build.sourcemap'),
    )
    expect(advice).toHaveLength(1)
    expect(advice[0]![0]).toContain('output.sourcemap')
  },
  60_000,
)

async function createApp(name: string, config: object): Promise<string> {
  const root = resolve(tmpDir, name.replaceAll(' ', '-'))
  await mkdir(resolve(root, 'src'), { recursive: true })
  await writeFile(
    resolve(root, 'index.html'),
    '<div id="app"></div><script type="module" src="/src/main.ts"></script>',
  )
  await writeFile(
    resolve(root, 'src/main.ts'),
    'const app: Element = document.querySelector("#app")!\napp.textContent = "maps"\n',
  )
  await writeFile(
    resolve(root, 'vite.config.ts'),
    `export default ${JSON.stringify(config)}`,
  )
  return root
}

async function buildMaps(
  root: string,
  command: NeemBuildContext['command'],
  sourcemap: NeemBuildContext['sourcemap'],
): Promise<Maps> {
  const { assets, files, maps } = await build(root, command, sourcemap)
  const script = files.find((file) => file.endsWith('.js'))
  if (!script) throw new Error(`No script in ${assets}`)
  if (maps.length === 0) {
    expect(await readFile(resolve(assets, script), 'utf8')).not.toContain(
      'sourceMappingURL',
    )
    return 'none'
  }
  expect(maps).toEqual([`${script}.map`])
  return readMap(assets, script)
}

async function readMap(assets: string, script: string): Promise<Maps> {
  const source = await readFile(resolve(assets, script), 'utf8')
  const map = new SourceMap(
    JSON.parse(await readFile(resolve(assets, `${script}.map`), 'utf8')),
  )
  // Trace the assignment back to the second TS line, so a map with a
  // sources list but no usable mappings can't pass.
  const index = source.indexOf('textContent')
  expect(index).toBeGreaterThanOrEqual(0)
  const lines = source.slice(0, index).split('\n')
  expect(map.findEntry(lines.length - 1, lines.at(-1)!.length)).toMatchObject({
    originalSource: expect.stringMatching(/src\/main\.ts$/),
    originalLine: 1,
  })
  if (!source.includes('sourceMappingURL')) return 'hidden'
  expect(source).toContain(`//# sourceMappingURL=${script}.map`)
  return 'linked'
}

async function build(
  root: string,
  command: NeemBuildContext['command'],
  sourcemap: NeemBuildContext['sourcemap'],
) {
  const plugin = neemViteArtifactPlugin({ root }) as unknown as ArtifactHooks
  plugin.configureNeemBuild({ command, mode: 'production', sourcemap })
  const dir = resolve(root, `out-${command}-${String(sourcemap)}`)
  await plugin.writeBundle.call({ warn: console.warn }, { dir })

  const assets = resolve(dir, 'app/assets')
  const files = await readdir(assets)
  return { assets, files, maps: files.filter((file) => file.endsWith('.map')) }
}
