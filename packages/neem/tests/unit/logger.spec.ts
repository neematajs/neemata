import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { threadId } from 'node:worker_threads'

import { pino } from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  childLogger,
  createDefaultLogger,
  flushLogger,
} from '../../src/internal/logger.ts'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('Neem logger', () => {
  it('selects development and production defaults and accepts a level override', () => {
    vi.stubEnv('NODE_ENV', 'production')

    expect(createDefaultLogger('development').level).toBe('debug')
    expect(createDefaultLogger('production').level).toBe('info')
    expect(
      createDefaultLogger('production', { pinoOptions: { level: 'trace' } })
        .level,
    ).toBe('trace')
  })

  it('routes levels independently and preserves labels, headers, and error causes', () => {
    vi.stubEnv('NODE_ENV', 'production')
    const debugLines: string[] = []
    const errorLines: string[] = []
    const logger = createDefaultLogger('production', {
      destinations: [
        { level: 'debug', stream: { write: (line) => debugLines.push(line) } },
        { level: 'error', stream: { write: (line) => errorLines.push(line) } },
      ],
    })
    const child = childLogger(logger, 'runtime:api')

    child.debug({ headers: new Headers({ 'x-neem-test': 'value' }) }, 'ready')
    child.error(new Error('outer', { cause: new Error('inner') }))

    expect(debugLines).toHaveLength(2)
    expect(errorLines).toHaveLength(1)
    expect(JSON.parse(debugLines[0])).toMatchObject({
      $label: 'runtime:api',
      $threadId: threadId,
      headers: { 'x-neem-test': 'value' },
      msg: 'ready',
    })
    expect(JSON.parse(errorLines[0])).toMatchObject({
      err: { message: 'outer', cause: { message: 'inner' } },
    })
    // Repeated keys are not portable JSON.
    expect(errorLines[0].match(/"\$label"/g)).toHaveLength(1)

    logger.error('root')
    expect(JSON.parse(errorLines[1])).toMatchObject({ $label: 'neem' })
  })

  it('accepts a plain destination stream using the info threshold', () => {
    vi.stubEnv('NODE_ENV', 'production')
    const lines: string[] = []
    const logger = createDefaultLogger('production', {
      destinations: [{ write: (line) => lines.push(line) }],
    })

    logger.debug('hidden')
    logger.info('visible')

    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]).msg).toBe('visible')
  })

  it('writes JSON lines in production and text in development, unless told otherwise', async () => {
    const script = `
      const { createDefaultLogger } = await import(${JSON.stringify(
        new URL('../../src/internal/logger.ts', import.meta.url).href,
      )})
      const [mode, format] = process.argv.slice(1)
      const logger = createDefaultLogger(mode, format ? { format } : {})
      logger.error({ err: new Error('boom') }, 'failed')
      process.exit(0)
    `
    const print = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--input-type=module', '-e', script, '--', ...args],
        { env: { ...process.env, NODE_ENV: 'production' } },
      )
      return stdout.trimEnd().split('\n')
    }
    const [production, development, chosenText, chosenJson] = await Promise.all(
      [
        print('production'),
        print('development'),
        print('production', 'pretty'),
        print('development', 'json'),
      ],
    )
    for (const lines of [production, chosenJson]) {
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0])).toMatchObject({
        level: 50,
        msg: 'failed',
        err: { message: 'boom' },
      })
    }
    for (const lines of [development, chosenText]) {
      expect(lines[0]).toContain('[neem]')
      expect(() => JSON.parse(lines[0])).toThrow()
    }
  })

  it('disables the default logger during tests', () => {
    vi.stubEnv('NODE_ENV', 'test')
    expect(createDefaultLogger().isLevelEnabled('fatal')).toBe(false)
  })

  it('flushes every multistream destination of a child logger, waiting for a late one', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.useFakeTimers()
    const flushed: string[] = []
    const delayed = (name: string, ms: number) => ({
      write: () => {},
      flush: (callback: () => void) =>
        setTimeout(() => {
          flushed.push(name)
          callback()
        }, ms),
    })
    const logger = createDefaultLogger('production', {
      destinations: [
        { level: 'info', stream: delayed('fast', 10) },
        { level: 'error', stream: delayed('slow', 500) },
        // No flush(cb): nothing to wait for.
        { level: 'info', stream: { write: () => {} } },
      ],
    })
    let settled = false
    const flush = flushLogger(childLogger(logger, 'runtime:api'), 1_000).then(
      () => {
        settled = true
      },
    )

    await vi.advanceTimersByTimeAsync(499)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await flush
    expect(flushed).toEqual(['fast', 'slow'])
  })

  it('resolves at the cap when a destination never reports its flush', async () => {
    vi.useFakeTimers()
    const stream = { write: () => {}, flush: () => {} }
    const logger = pino({}, stream)
    let settled = false
    const flush = flushLogger(logger, 1_000).then(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await flush
    expect(settled).toBe(true)
  })
})
