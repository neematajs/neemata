import { EventEmitter } from 'node:events'

import type { BuildOptions } from 'rolldown'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { watchConfigSignal } from '../../src/internal/services/config-signal.ts'

const rolldownMock = vi.hoisted(() => ({ watch: vi.fn() }))

vi.mock('rolldown', () => rolldownMock)

beforeEach(() => {
  rolldownMock.watch.mockReset()
})

describe('Neem config signal watcher', () => {
  it('can stay alive after an initial signal build error', async () => {
    const watcher = createWatcher()
    rolldownMock.watch.mockReturnValue(watcher)
    const onInvalidated = vi.fn()

    const signalWatcherPromise = watchConfigSignal({
      files: ['/app/neem.config.ts'],
      tolerateInitialError: true,
      onInvalidated,
    })
    watcher.emit('event', {
      code: 'ERROR',
      error: new Error('config is broken'),
    })
    // Rolldown ends the failed build too; reported as an edit, it would replace
    // the watcher service over and over while the config stays broken.
    watcher.emit('event', { code: 'END' })

    await expect(signalWatcherPromise).resolves.toBe(watcher)
    expect(onInvalidated).not.toHaveBeenCalled()

    watcher.emit('event', { code: 'END' })
    expect(onInvalidated).toHaveBeenCalledTimes(1)
  })

  it('emits invalidation when a watched rebuild fails after ready', async () => {
    const watcher = createWatcher()
    rolldownMock.watch.mockReturnValue(watcher)
    const onInvalidated = vi.fn()

    const signalWatcherPromise = watchConfigSignal({
      files: ['/app/neem.config.ts', '/app/api.runtime.ts'],
      onInvalidated,
    })
    watcher.emit('event', { code: 'END' })
    await signalWatcherPromise

    watcher.emit('event', {
      code: 'ERROR',
      error: new Error('config is broken'),
    })
    watcher.emit('event', { code: 'END' })

    expect(onInvalidated).toHaveBeenCalledTimes(1)
    const options = rolldownMock.watch.mock.calls[0]?.[0] as BuildOptions
    expect(options.input).toEqual([
      '/app/neem.config.ts',
      '/app/api.runtime.ts',
    ])
    expect(options.treeshake).toBeUndefined()
    const watch = options.watch
    if (!watch) throw new Error('watch options missing')
    expect(watch).toMatchObject({ skipWrite: true })
    const exclude = watch.exclude
    expect(exclude).toBeInstanceOf(RegExp)
    expect(
      (exclude as RegExp).test('/app/node_modules/.pnpm/pkg/index.js'),
    ).toBe(true)
    expect(
      (exclude as RegExp).test('C:\\app\\node_modules\\.pnpm\\pkg\\index.js'),
    ).toBe(true)
    expect((exclude as RegExp).test('/app/node_modules/pkg/index.js')).toBe(
      false,
    )
    expect((exclude as RegExp).test('/app/src/node_modules_helper.ts')).toBe(
      false,
    )
  })
})

function createWatcher(): EventEmitter & { close: () => Promise<void> } {
  const watcher = new EventEmitter() as EventEmitter & {
    close: () => Promise<void>
  }
  watcher.close = vi.fn(async () => {})
  return watcher
}
