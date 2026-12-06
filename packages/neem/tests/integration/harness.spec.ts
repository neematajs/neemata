import * as fs from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  createNeemFixture,
  getDistinctFreePorts,
  getFreePort,
  readRuntimeEvents,
  spawnNode,
  waitFor,
} from '../e2e/support/e2e.ts'
import { createTempDir } from '../support/temp.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, cp: vi.fn(fs.cp) }
})

describe('Neem e2e process harness', () => {
  it('stops children before removing their temporary files', async () => {
    // These assertions run after the cleanup hooks registered below them.
    onTestFinished(async () => {
      await expect(fs.access(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    })
    const dir = await createTempDir('neem-harness-')
    const marker = resolve(dir, 'stopped')
    onTestFinished(async () => {
      expect(neem.child.exitCode).toBe(0)
      await expect(fs.readFile(marker, 'utf8')).resolves.toBe('stopped')
    })
    const neem = spawnNode([
      '--input-type=module',
      '-e',
      `
        import { writeFileSync } from 'node:fs'
        process.on('SIGTERM', () => {
          writeFileSync(${JSON.stringify(marker)}, 'stopped')
          process.exit(0)
        })
        process.stdout.write('ready')
        setInterval(() => {}, 1000)
      `,
    ])

    await waitFor(() => neem.stdout().includes('ready'), 1_000)
    // Deliberately leave the process running to exercise test-owned shutdown.
  })

  it('removes a partially copied fixture when setup rejects', async () => {
    let dir = ''
    onTestFinished(async () => {
      expect(dir).not.toBe('')
      await expect(fs.access(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    })
    const copy = vi.mocked(fs.cp).mockImplementationOnce(async (_, target) => {
      dir = dirname(String(target))
      await fs.writeFile(resolve(dir, 'partial-copy'), 'partial')
      throw new Error('Fixture copy failed')
    })

    try {
      await expect(createNeemFixture()).rejects.toThrow('Fixture copy failed')
    } finally {
      copy.mockRestore()
    }
  })

  it('force-kills a child that ignores SIGTERM', async () => {
    const neem = spawnNode([
      '-e',
      [
        "process.on('SIGTERM', () => {})",
        "process.stdout.write('ready')",
        'setInterval(() => {}, 1000)',
      ].join(';'),
    ])

    await waitFor(() => neem.stdout().includes('ready'), 1_000)

    const exit = await neem.stop({ killAfterMs: 50 })

    expect(exit).toEqual({ code: null, signal: 'SIGKILL' })

    await expect(
      neem.waitForEvent((event) => event.event === 'never', 1),
    ).rejects.toThrow('Process was force-killed after 50ms')
  })

  it('adds sequence and timestamp metadata to probe events', async () => {
    const neem = spawnNode([
      '-e',
      [
        "process.send({ source: 'neem:test-probe', event: 'first' })",
        "process.send({ source: 'neem:test-probe', event: 'second' })",
      ].join(';'),
    ])

    await neem.waitForExit()

    expect(neem.events()).toEqual([
      expect.objectContaining({
        event: 'first',
        pid: expect.any(Number),
        sequence: 1,
        timestamp: expect.any(String),
      }),
      expect.objectContaining({
        event: 'second',
        pid: expect.any(Number),
        sequence: 2,
        timestamp: expect.any(String),
      }),
    ])
    expect(Date.parse(String(neem.events()[0]?.timestamp))).not.toBeNaN()
  })

  it('ignores an incomplete trailing runtime event line', async () => {
    const dir = await createTempDir('neem-harness-')
    const eventsFile = resolve(dir, 'events.jsonl')
    await fs.writeFile(eventsFile, '{"event":"complete"}\n{"event":"partial"')

    await expect(readRuntimeEvents(eventsFile)).resolves.toEqual([
      { event: 'complete' },
    ])
  })

  it('allocates distinct free ports partitioned by Vitest worker ID', async () => {
    const previousWorkerId = process.env.VITEST_WORKER_ID
    try {
      process.env.VITEST_WORKER_ID = '1'
      const firstWorker = [
        ...(await Promise.all([getFreePort(), getFreePort()])),
        ...(await getDistinctFreePorts(3)),
      ]
      process.env.VITEST_WORKER_ID = '2'
      const secondWorker = [
        ...(await Promise.all([getFreePort(), getFreePort()])),
        ...(await getDistinctFreePorts(3)),
      ]

      expect(new Set(firstWorker).size).toBe(5)
      expect(new Set(secondWorker).size).toBe(5)
      const firstResidues = new Set(
        firstWorker.map((port) => {
          expect(port).toBeGreaterThanOrEqual(20_000)
          expect(port).toBeLessThan(32_000)
          return (port - 20_000) % 128
        }),
      )
      const secondResidues = new Set(
        secondWorker.map((port) => {
          expect(port).toBeGreaterThanOrEqual(20_000)
          expect(port).toBeLessThan(32_000)
          return (port - 20_000) % 128
        }),
      )
      expect(firstResidues.size).toBe(1)
      expect(secondResidues.size).toBe(1)
      expect([...firstResidues][0]).not.toBe([...secondResidues][0])
      await expect(getDistinctFreePorts(94)).rejects.toThrow(RangeError)
    } finally {
      if (previousWorkerId === undefined) delete process.env.VITEST_WORKER_ID
      else process.env.VITEST_WORKER_ID = previousWorkerId
    }
  })
})
