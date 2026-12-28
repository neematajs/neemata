import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { resolve } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  assertSafeNeemOutDir,
  buildAndPublish,
} from '../../src/internal/build/clean.ts'
import { createTempDir } from '../support/temp.ts'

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

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename) }
})

it.each([false, true])(
  'rebuilds over a lower-layer directory and restores it on publish failure (fail: %s)',
  async (fail) => {
    const dir = await createTempDir('neem-publish-')
    const out = resolve(dir, 'dist')
    const live = resolve(out, 'runtime')
    await mkdir(live, { recursive: true })
    await writeFile(resolve(live, 'entry.js'), 'old')
    const original =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      )
    const move = vi.mocked(rename).mockImplementation(async (from, to) => {
      if (from === live)
        throw Object.assign(new Error('lower layer'), { code: 'EXDEV' })
      if (fail && to === resolve(out, 'neem.manifest.json'))
        throw new Error('cannot publish')
      await original.rename(from, to)
    })
    try {
      const publish = buildAndPublish(out, async (staging) => {
        await mkdir(resolve(staging, 'runtime'))
        await writeFile(resolve(staging, 'runtime', 'entry.js'), 'new')
        await writeFile(resolve(staging, 'neem.manifest.json'), '{}')
      })
      if (fail) await expect(publish).rejects.toThrow('cannot publish')
      else await publish
      expect(await readFile(resolve(live, 'entry.js'), 'utf8')).toBe(
        fail ? 'old' : 'new',
      )
    } finally {
      move.mockReset()
    }
  },
)
