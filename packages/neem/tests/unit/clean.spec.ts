import { dirname, relative, resolve } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  assertSafeNeemOutDir,
  replaceNeemOutput,
} from '../../src/internal/build/clean.ts'
import { createTempDir } from '../support/temp.ts'

type Fs = typeof import('node:fs/promises')

// Every operation passes through `intercept` first.
const disk = vi.hoisted(() => ({
  intercept: undefined as
    | ((
        operation: string,
        args: string[],
        run: () => Promise<unknown>,
      ) => Promise<unknown>)
    | undefined,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<Fs>()
  const operations = ['cp', 'mkdir', 'rename', 'rm', 'writeFile'] as const
  const mocked = operations.map((operation) => [
    operation,
    (...args: string[]) => {
      const run = () => (fs[operation] as (...args: string[]) => any)(...args)
      return disk.intercept ? disk.intercept(operation, args, run) : run()
    },
  ])
  return { ...fs, ...Object.fromEntries(mocked) }
})

describe('assertSafeNeemOutDir', () => {
  it('rejects an output directory that contains the config directory', () => {
    const workspace = '/workspace/app'

    expect(() =>
      assertSafeNeemOutDir({
        outDir: workspace,
        configDir: resolve(workspace, 'config'),
      }),
    ).toThrow('Neem output directory must not contain the config directory')
  })

  it('allows output directories outside the config directory', () => {
    expect(() =>
      assertSafeNeemOutDir({
        outDir: '/workspace/app/dist',
        configDir: '/workspace/app/config',
      }),
    ).not.toThrow()
  })
})

describe('replaceNeemOutput', () => {
  const files = ['start.js', 'runtime/a.js', 'runtime/b.js', 'config/c.js']
  let fs: Fs
  beforeEach(async () => {
    fs = await vi.importActual<Fs>('node:fs/promises')
  })
  afterEach(() => {
    disk.intercept = undefined
  })

  const write = async (outDir: string, text: string, names = files) => {
    for (const name of names) {
      await fs.mkdir(dirname(resolve(outDir, name)), { recursive: true })
      await fs.writeFile(resolve(outDir, name), text)
    }
  }
  const read = async (outDir: string) => {
    const entries = await fs.readdir(outDir, {
      recursive: true,
      withFileTypes: true,
    })
    const found = entries
      .filter((entry) => entry.isFile())
      .map(async ({ parentPath, name }) => {
        const file = resolve(parentPath, name)
        return [relative(outDir, file), await fs.readFile(file, 'utf8')]
      })
    return Object.fromEntries(await Promise.all(found))
  }
  const output = (text: string) =>
    Object.fromEntries(files.map((name) => [name, text]))
  const failing = (outDir: string) =>
    replaceNeemOutput(outDir, async () => {
      await write(outDir, 'partial', ['start.js', 'runtime/a.js'])
      throw new Error('broken')
    })
  const succeeding = (outDir: string) =>
    replaceNeemOutput(outDir, () => write(outDir, 'new'))
  // As Docker does for the directories of an earlier image layer.
  const refuseRename = (from: string) =>
    /[\\/]dist[\\/](runtime|config)$/.test(from)

  describe.each([
    { place: 'a plain directory', layered: false },
    { place: 'a Docker image layer', layered: true },
  ])('over an output in $place', ({ layered }) => {
    const rename = async (from: string, run: () => Promise<unknown>) => {
      if (layered && refuseRename(from)) {
        throw Object.assign(new Error('image layer'), { code: 'EXDEV' })
      }
      return run()
    }
    beforeEach(() => {
      disk.intercept = (operation, [from], run) =>
        operation === 'rename' ? rename(from, run) : run()
    })

    it('replaces it, or restores it when the build fails', async () => {
      const outDir = resolve(await createTempDir('neem-output-'), 'dist')
      await write(outDir, 'old')
      await expect(failing(outDir)).rejects.toThrow('broken')
      expect(await read(outDir)).toEqual(output('old'))
      await succeeding(outDir)
      expect(await read(outDir)).toEqual(output('new'))
    })

    it.each([
      { build: 'failing', run: failing, left: ['old'] },
      { build: 'succeeding', run: succeeding, left: ['old', 'new'] },
    ])(
      'keeps a whole output wherever a $build build is killed',
      async ({ run, left }) => {
        const root = await createTempDir('neem-killed-')
        // The build killed at its first operation, its second, and so on,
        // until one gets through.
        for (let at = 0, killed = true; killed; at++) {
          const outDir = resolve(root, String(at), 'dist')
          await write(outDir, 'old')
          killed = false
          let operations = 0
          const before = disk.intercept!
          disk.intercept = async (operation, args, next) => {
            if (killed) throw new Error('killed')
            if (operations++ < at) return before(operation, args, next)
            killed = true
            // Not one step for the disk: a part of it is done.
            const [from, to] = args
            if (operation === 'cp') {
              await fs.mkdir(to, { recursive: true })
            }
            if (operation === 'rm') {
              await fs.rm(resolve(from, 'a.js'), { force: true })
            }
            throw new Error('killed')
          }
          await run(outDir).catch(() => {})
          disk.intercept = before

          // The next build finds what was left, and fails as well.
          await expect(failing(outDir)).rejects.toThrow('broken')
          const found = await read(outDir)
          expect(left.map(output), `killed at ${at}`).toContainEqual(found)
        }
      },
    )
  })
})
