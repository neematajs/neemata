import { execFileSync } from 'node:child_process'
import http from 'node:http'
import http2 from 'node:http2'
import net from 'node:net'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'

import { Proxy as NeemataProxy } from '../../dist/index.js'
import {
  expectRejectCode,
  getFreePort,
  httpGet,
  httpRequest,
  waitFor,
} from '../_helpers.ts'

function trackConnections(server: net.Server) {
  const sockets = new Set<net.Socket>()

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => {
      sockets.delete(socket)
    })
  })

  return () => {
    for (const socket of sockets) {
      socket.destroy()
    }
  }
}

async function waitForWsFailure(
  ws: WebSocket,
  timeoutMs = 1000,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('timeout waiting for ws failure'))
    }, timeoutMs)

    ws.once('open', () => {
      clearTimeout(timer)
      reject(new Error('unexpected open'))
    })
    // Bun treats a removed once listener as unhandled after dispatching the error.
    ws.on('error', () => {
      clearTimeout(timer)
      resolve()
    })
    ws.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function closeWs(ws: WebSocket, timeoutMs = 1000): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), timeoutMs)
    ws.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      ws.terminate()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

describe('Proxy wiring', () => {
  let upstreamHttp1Port = 0
  let upstreamHttp1AltPort = 0
  let upstreamHttp2Port = 0
  let upstreamWsPort = 0

  let proxyHttp1Port = 0
  let proxyHttp2Port = 0
  let proxyWsPort = 0
  let proxyPathRewritePort = 0

  const toClose: Array<() => Promise<void>> = []

  beforeAll(async () => {
    // HTTP/1 upstream
    upstreamHttp1Port = await getFreePort()
    const http1 = http.createServer((req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'text/plain')
      res.end(`h1:${req.url ?? ''}`)
    })
    const closeHttp1Sockets = trackConnections(http1)
    await new Promise<void>((resolve) =>
      http1.listen(upstreamHttp1Port, '127.0.0.1', resolve),
    )
    toClose.push(async () => {
      closeHttp1Sockets()
      await new Promise((resolve) => http1.close(() => resolve(undefined)))
    })

    // Second HTTP/1 upstream (used to verify routing/preference/dynamic update)
    upstreamHttp1AltPort = await getFreePort()
    const http1b = http.createServer((req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'text/plain')
      res.end(`h1b:${req.url ?? ''}`)
    })
    const closeHttp1bSockets = trackConnections(http1b)
    await new Promise<void>((resolve) =>
      http1b.listen(upstreamHttp1AltPort, '127.0.0.1', resolve),
    )
    toClose.push(async () => {
      closeHttp1bSockets()
      await new Promise((resolve) => http1b.close(() => resolve(undefined)))
    })

    // HTTP/2 (h2c) upstream
    upstreamHttp2Port = await getFreePort()
    const h2 = http2.createServer()
    h2.on('stream', (stream, headers) => {
      const path = String(headers[':path'] ?? '')
      stream.respond({ ':status': 200, 'content-type': 'text/plain' })
      stream.end(`h2:${path}`)
    })
    const closeH2Sockets = trackConnections(h2)
    await new Promise<void>((resolve) =>
      h2.listen(upstreamHttp2Port, '127.0.0.1', resolve),
    )
    toClose.push(async () => {
      closeH2Sockets()
      await new Promise((resolve) => h2.close(() => resolve(undefined)))
    })

    // WebSocket upstream
    upstreamWsPort = await getFreePort()
    const wsHttp = http.createServer()
    const wss = new WebSocketServer({ server: wsHttp })
    const closeWsHttpSockets = trackConnections(wsHttp)
    wss.on('connection', (socket) => {
      // With the default binaryType, ws delivers every message as a Buffer.
      socket.on('message', (msg) => {
        socket.send(`echo:${(msg as Buffer).toString()}`)
      })
    })
    await new Promise<void>((resolve) =>
      wsHttp.listen(upstreamWsPort, '127.0.0.1', resolve),
    )
    toClose.push(async () => {
      for (const client of wss.clients) {
        client.terminate()
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      closeWsHttpSockets()
      await new Promise<void>((resolve) => wsHttp.close(() => resolve()))
    })
  })

  afterAll(async () => {
    for (const close of toClose.reverse()) {
      await close()
    }
  })

  it('proxies to an HTTP/1 upstream', async () => {
    proxyHttp1Port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${proxyHttp1Port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })
    await proxy.start()
    try {
      const res = await httpGet(proxyHttp1Port, '/hello')
      expect(res.status).toBe(200)
      expect(res.body).toBe('h1:/hello')
    } finally {
      await proxy.stop()
    }
  })

  it('strips hop-by-hop and Connection-nominated headers upstream', async () => {
    const upstreamPort = await getFreePort()
    let received: http.IncomingHttpHeaders | undefined
    const upstream = http.createServer((req, res) => {
      received = req.headers
      res.end('ok')
    })
    const closeSockets = trackConnections(upstream)
    await new Promise<void>((resolve) =>
      upstream.listen(upstreamPort, '127.0.0.1', resolve),
    )
    toClose.push(async () => {
      closeSockets()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    })

    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })
    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamPort,
    })
    await proxy.start()
    try {
      const res = await waitFor(
        () =>
          httpGet(port, '/', {
            connection: 'keep-alive, x-remove',
            'x-remove': 'private',
            'keep-alive': 'timeout=5',
            'proxy-connection': 'keep-alive',
            'x-forward': 'retained',
          }),
        (res) => res.status === 200,
      )
      expect(res.body).toBe('ok')
      expect(received?.['x-forward']).toBe('retained')
      expect(received?.connection).toBeUndefined()
      expect(received?.['x-remove']).toBeUndefined()
      expect(received?.['keep-alive']).toBeUndefined()
      expect(received?.['proxy-connection']).toBeUndefined()
    } finally {
      await proxy.stop()
    }
  })

  it('exposes the bound listener address while running', async () => {
    const ephemeralProxy = new NeemataProxy({
      listen: '127.0.0.1:0',
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    expect(ephemeralProxy.address()).toBeNull()

    await ephemeralProxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await ephemeralProxy.start()
    try {
      const address = ephemeralProxy.address()
      expect(address?.hostname).toBe('127.0.0.1')
      expect(address?.port).toBeGreaterThan(0)

      const res = await httpGet(address?.port ?? 0, '/hello')
      expect(res.status).toBe(200)
      expect(res.body).toBe('h1:/hello')
    } finally {
      await ephemeralProxy.stop()
    }
    expect(ephemeralProxy.address()).toBeNull()

    const fixedPort = await getFreePort()
    const fixedProxy = new NeemataProxy({
      listen: `127.0.0.1:${fixedPort}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await fixedProxy.start()
    try {
      expect(fixedProxy.address()).toEqual({
        hostname: '127.0.0.1',
        port: fixedPort,
      })
    } finally {
      await fixedProxy.stop()
    }
  })

  it('rejects calling start() twice with AlreadyStarted', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      await expectRejectCode(() => proxy.start(), 'AlreadyStarted')
    } finally {
      await proxy.stop()
    }
  })

  it('concurrent start() calls do not spawn multiple listeners', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    // Fire multiple start() calls concurrently
    // Wrap each call to catch sync throws and convert to rejected promises
    const wrapStart = () => {
      try {
        return proxy.start()
      } catch (e) {
        return Promise.reject(e)
      }
    }

    const results = await Promise.allSettled([
      wrapStart(),
      wrapStart(),
      wrapStart(),
    ])

    // At least one should succeed, others may succeed or get AlreadyStarted
    const successes = results.filter((r) => r.status === 'fulfilled')
    const failures = results.filter(
      (r) => r.status === 'rejected' && r.reason?.code === 'AlreadyStarted',
    )

    // All calls should either succeed or fail with AlreadyStarted (no crashes, no bind conflicts)
    expect(successes.length + failures.length).toBe(3)
    expect(successes.length).toBeGreaterThanOrEqual(1)

    // Proxy should be functional
    const res = await httpGet(port, '/hello')
    expect(res.status).toBe(200)
    expect(res.body).toBe('h1:/hello')

    await proxy.stop()
  })

  it('stop() is idempotent (safe to call when stopped)', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    // stop before start
    await proxy.stop()

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    await proxy.stop()
    await proxy.stop()
  })

  it('starts again right after a stop() that cancelled a start in flight', async () => {
    const proxy = new NeemataProxy({
      listen: '127.0.0.1:0',
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    // The cancelled start cleans up after stop() has what it needs; a stop()
    // resolving before that let the cleanup undo the next start.
    for (let i = 0; i < 20; i++) {
      const cancelled = proxy.start().catch(() => {})
      await proxy.stop()
      await proxy.start()
      await cancelled
      expect(proxy.address()).not.toBeNull()
      await proxy.stop()
    }
  })

  it('does not look stopped until a stop() that cancelled a start is done', async () => {
    const proxy = new NeemataProxy({
      listen: '127.0.0.1:0',
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })
    const upstream = (port: number) =>
      ({
        type: 'port',
        transport: 'http',
        secure: false,
        hostname: 'localhost',
        port,
      }) as const

    for (let i = 0; i < 10; i++) {
      const cancelled = proxy.start().catch(() => {})
      // Membership changes run one at a time and in order, so these hold the
      // stop back after the start it cancelled has given up.
      const changes = Array.from({ length: 16 }, (_, n) =>
        proxy.addUpstream('app', upstream(40_000 + n)),
      )
      const stopping = proxy.stop()
      await cancelled

      // To a second caller the proxy is still stopping: this resolves with
      // the first stop, so the start after it is not shut down by that stop.
      await proxy.stop()
      await proxy.start()
      await stopping
      expect(proxy.address()).not.toBeNull()

      await Promise.all(changes)
      await proxy.stop()
      await proxy.setUpstreams([])
    }
  })

  it('concurrent stop() callers resolve after the listener is released', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()

    const stop1 = proxy.stop()
    const stop2 = proxy.stop()

    await stop2

    await expect(httpGet(port, '/hello')).rejects.toThrow()

    const testServer = net.createServer()
    await new Promise<void>((resolve, reject) => {
      testServer.once('error', reject)
      testServer.listen(port, '127.0.0.1', () => resolve())
    })
    await new Promise<void>((resolve) => testServer.close(() => resolve()))

    await stop1
  })

  it(
    'concurrent start/stop leaves listener released and restartable',
    { timeout: 15000 },
    async () => {
      const port = await getFreePort()
      const proxy = new NeemataProxy({
        listen: `127.0.0.1:${port}`,
        applications: [{ name: 'app', routing: { type: 'default' } }],
      })

      await proxy.addUpstream('app', {
        type: 'port',
        transport: 'http',
        secure: false,
        hostname: '127.0.0.1',
        port: upstreamHttp1Port,
      })

      for (let i = 0; i < 5; i++) {
        const startPromise = proxy.start()
        const stopPromise = proxy.stop()
        await Promise.allSettled([startPromise, stopPromise])

        // Ensure final state is fully stopped.
        await proxy.stop()

        // Listener must be released.
        const testServer = net.createServer()
        await new Promise<void>((resolve, reject) => {
          testServer.once('error', reject)
          testServer.listen(port, '127.0.0.1', () => resolve())
        })
        await new Promise<void>((resolve) => testServer.close(() => resolve()))

        // Proxy must still be restartable after a raced start/stop cycle.
        await proxy.start()
        const res = await httpGet(port, '/hello')
        expect(res.status).toBe(200)
        expect(res.body).toBe('h1:/hello')
        await proxy.stop()
      }
    },
  )

  it('stops promptly between long health-check intervals', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      healthCheckIntervalMs: 60_000,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })
    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })
    await proxy.start()
    try {
      await waitFor(
        () => httpGet(port, '/hello'),
        (res) => res.status === 200,
      )
    } finally {
      const started = Date.now()
      await proxy.stop()
      expect(Date.now() - started).toBeLessThan(2000)
    }
    expect(proxy.address()).toBeNull()
    await expect(httpGet(port, '/hello')).rejects.toThrow()
  })

  it('actually releases the listener port after stop()', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    await proxy.stop()

    // Verify port is actually released: requests should fail
    await expect(httpGet(port, '/hello')).rejects.toThrow()

    // And we should be able to bind to the same port
    const testServer = net.createServer()
    await new Promise<void>((resolve, reject) => {
      testServer.once('error', reject)
      testServer.listen(port, '127.0.0.1', () => resolve())
    })
    testServer.close()
  })

  it('rejects addUpstream for unknown application with stable code', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await expectRejectCode(
      () =>
        proxy.addUpstream('nope', {
          type: 'port',
          transport: 'http',
          secure: false,
          hostname: '127.0.0.1',
          port: upstreamHttp1Port,
        }),
      'UnknownApplication',
    )
  })

  it('rejects duplicate upstreams with stable code', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    const u = {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    } as const

    await proxy.addUpstream('app', u)
    await expectRejectCode(
      () => proxy.addUpstream('app', u),
      'UpstreamAlreadyExists',
    )
  })

  it('rejects removing missing upstreams with stable code', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await expectRejectCode(
      () =>
        proxy.removeUpstream('app', {
          type: 'port',
          transport: 'http',
          secure: false,
          hostname: '127.0.0.1',
          port: upstreamHttp1Port,
        }),
      'UpstreamNotFound',
    )
  })

  it('rejects unix_socket upstreams with stable code', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await expectRejectCode(
      () =>
        proxy.addUpstream('app', {
          type: 'unix',
          transport: 'http',
          secure: false,
          path: '/tmp/does-not-matter.sock',
        }),
      'UnsupportedUpstreamType',
    )
  })

  it('surfaces bind failures with ListenBindFailed', async () => {
    const port = await getFreePort()
    const blocker = net.createServer()
    await new Promise<void>((resolve) =>
      blocker.listen(port, '127.0.0.1', resolve),
    )

    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    try {
      await expectRejectCode(() => proxy.start(), 'ListenBindFailed')
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  it('rejects duplicate application names with stable code', async () => {
    const port = await getFreePort()

    await expectRejectCode(
      () =>
        new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [
            { name: 'app', routing: { type: 'default' } },
            { name: 'app', routing: { type: 'path', name: 'auth' } },
          ],
        }),
      'InvalidApplicationOptions',
    )
  })

  it('rejects duplicate subdomain routes case-insensitively', async () => {
    const port = await getFreePort()

    await expectRejectCode(
      () =>
        new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [
            {
              name: 'first',
              routing: { type: 'subdomain', name: 'Example.com' },
            },
            {
              name: 'second',
              routing: { type: 'subdomain', name: 'example.com' },
            },
          ],
        }),
      'InvalidApplicationOptions',
    )
  })

  it('rejects duplicate path routes with stable code', async () => {
    const port = await getFreePort()

    await expectRejectCode(
      () =>
        new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [
            { name: 'first', routing: { type: 'path', name: 'auth' } },
            { name: 'second', routing: { type: 'path', name: 'auth' } },
          ],
        }),
      'InvalidApplicationOptions',
    )
  })

  it('rejects multiple default routes with stable code', async () => {
    const port = await getFreePort()

    await expectRejectCode(
      () =>
        new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [
            { name: 'first', routing: { type: 'default' } },
            { name: 'second', routing: { type: 'default' } },
          ],
        }),
      'InvalidApplicationOptions',
      /At most one application may use routing\.type='default'/,
    )
  })

  it('rejects invalid ApplicationOptions.sni values', async () => {
    const port = await getFreePort()

    await expectRejectCode(
      () =>
        new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [
            { name: 'app', routing: { type: 'default' }, sni: 'bad/value' },
          ],
        }),
      'InvalidApplicationOptions',
    )
  })

  it('rejects zero limit option values with stable code', async () => {
    const port = await getFreePort()

    await expectRejectCode(
      () =>
        new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [{ name: 'app', routing: { type: 'default' } }],
          limits: { maxUriSize: 0 },
        } as any),
      'InvalidProxyOptions',
      'limits.maxUriSize must be greater than 0',
    )

    await expectRejectCode(
      () =>
        new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [
            {
              name: 'app',
              routing: { type: 'default' },
              maxRequestBodySize: 0,
            },
          ],
        }),
      'InvalidApplicationOptions',
      'ApplicationOptions.maxRequestBodySize must be greater than 0',
    )
  })

  it('rejects zero timeout option values with stable code', async () => {
    const port = await getFreePort()

    await expectRejectCode(
      () =>
        new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [{ name: 'app', routing: { type: 'default' } }],
          timeouts: { upstreamConnect: 0 },
        } as any),
      'InvalidProxyOptions',
      'timeouts.upstreamConnect must be greater than 0',
    )
  })

  it('rejects out-of-range threads with stable code', async () => {
    const port = await getFreePort()

    // -1 covers napi wrapping negative numbers to huge u32 values.
    for (const threads of [0, -1, 1025]) {
      await expectRejectCode(
        () =>
          new NeemataProxy({
            listen: `127.0.0.1:${port}`,
            applications: [{ name: 'app', routing: { type: 'default' } }],
            threads,
          }),
        'InvalidProxyOptions',
        'threads must be between 1 and 1024',
      )
    }
  })

  it.runIf(process.platform === 'linux')(
    'runs each proxy on its own runtime with the configured worker threads and no global runtime',
    () => {
      const output = execFileSync(
        process.execPath,
        [join(import.meta.dirname, 'fixtures/thread-count.ts'), '3'],
        { timeout: 10_000 },
      )
      expect(JSON.parse(output.toString())).toEqual({
        proxy: 3,
        tokioDefault: 0,
      })
    },
  )

  it('keeps serving in-flight requests after stop() and collection', () => {
    const output = execFileSync(
      process.execPath,
      ['--expose-gc', join(import.meta.dirname, 'fixtures/drain-after-gc.ts')],
      { timeout: 10_000 },
    )
    expect(output.toString()).toBe('200')
  })

  it('requires ApplicationOptions.sni for secure upstreams on default routing', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await expectRejectCode(
      () =>
        proxy.addUpstream('app', {
          type: 'port',
          transport: 'http',
          secure: true,
          hostname: '127.0.0.1',
          port: upstreamHttp1Port,
        }),
      'InvalidApplicationOptions',
    )
  })

  it('proxies to an HTTP/2 upstream (h2c)', async () => {
    proxyHttp2Port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${proxyHttp2Port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http2',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp2Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(proxyHttp2Port, '/hello')
      expect(res.status).toBe(200)
      expect(res.body).toBe('h2:/hello')
    } finally {
      await proxy.stop()
    }
  })

  it('multiplexes concurrent requests onto an HTTP/2 upstream connection', async () => {
    const h2Port = await getFreePort()
    const activeBySession = new Map<http2.Http2Session, number>()
    let maxConcurrentOnOneSession = 0
    let arrivedCount = 0
    const arrivalResolvers = new Map<string, () => void>()
    let releaseStreams!: () => void
    const allArrived = new Promise<void>((resolve) => {
      releaseStreams = resolve
    })
    const concurrency = 6

    const h2 = http2.createServer()
    h2.on('stream', (stream, headers) => {
      const path = String(headers[':path'] ?? '')
      if (path === '/warm') {
        stream.respond({ ':status': 200 })
        stream.end('warm')
        return
      }

      const session = stream.session
      if (!session) return
      const next = (activeBySession.get(session) ?? 0) + 1
      activeBySession.set(session, next)
      if (next > maxConcurrentOnOneSession) {
        maxConcurrentOnOneSession = next
      }

      arrivalResolvers.get(path)?.()
      arrivalResolvers.delete(path)

      arrivedCount++
      if (arrivedCount === concurrency) {
        releaseStreams()
      }
      void allArrived.then(() => {
        const remaining = (activeBySession.get(session) ?? 1) - 1
        activeBySession.set(session, remaining)
        if (!stream.closed && !stream.destroyed) {
          stream.respond({ ':status': 200 })
          stream.end(`mux:${path}`)
        }
      })
    })
    const closeH2Sockets = trackConnections(h2)
    await new Promise<void>((resolve) =>
      h2.listen(h2Port, '127.0.0.1', resolve),
    )

    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })
    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http2',
      secure: false,
      hostname: '127.0.0.1',
      port: h2Port,
    })

    await proxy.start()
    try {
      expect((await httpGet(port, '/warm')).status).toBe(200)

      // Wait for each stream to arrive on the upstream before issuing the next request so
      // Pingora has returned the connection to its in-use pool while earlier streams stay open.
      const requests: Array<ReturnType<typeof httpGet>> = []
      for (let i = 0; i < concurrency; i++) {
        const path = `/req-${i}`
        const arrived = new Promise<void>((resolve) => {
          arrivalResolvers.set(path, resolve)
        })
        const req = httpGet(port, path)
        requests.push(req)
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            arrived,
            req.then((res) => {
              throw new Error(
                `Request ${path} finished early with status ${res.status}`,
              )
            }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error(`Timed out waiting for upstream stream ${path}`),
                  ),
                3000,
              )
            }),
          ])
        } finally {
          clearTimeout(timer)
        }
      }

      let responseTimer: ReturnType<typeof setTimeout> | undefined
      const responses = await (async () => {
        try {
          return await Promise.race([
            Promise.all(requests),
            new Promise<never>((_, reject) => {
              responseTimer = setTimeout(
                () =>
                  reject(
                    new Error('Timed out waiting for multiplexed H2 responses'),
                  ),
                3000,
              )
            }),
          ])
        } finally {
          clearTimeout(responseTimer)
        }
      })()
      for (let i = 0; i < concurrency; i++) {
        expect(responses[i]).toMatchObject({
          status: 200,
          body: `mux:/req-${i}`,
        })
      }
      expect(maxConcurrentOnOneSession).toBe(concurrency)
    } finally {
      releaseStreams()
      await proxy.stop()
      closeH2Sockets()
      await new Promise<void>((resolve) => h2.close(() => resolve()))
    }
  })

  it('rewrites path routes by stripping the first segment', async () => {
    proxyPathRewritePort = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${proxyPathRewritePort}`,
      applications: [{ name: 'auth', routing: { type: 'path', name: 'auth' } }],
    })

    await proxy.addUpstream('auth', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(proxyPathRewritePort, '/auth/login?x=1')
      expect(res.status).toBe(200)
      expect(res.body).toBe('h1:/login?x=1')
    } finally {
      await proxy.stop()
    }
  })

  it('returns 404 when no route matches', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'auth', routing: { type: 'path', name: 'auth' } }],
    })

    await proxy.addUpstream('auth', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(port, '/nope')
      expect(res.status).toBe(404)
    } finally {
      await proxy.stop()
    }
  })

  describe('health endpoints', () => {
    async function startDefaultProxy(health: {
      healthPath?: string
      readyPath?: string
    }) {
      const port = await getFreePort()
      const proxy = new NeemataProxy({
        listen: `127.0.0.1:${port}`,
        applications: [{ name: 'app', routing: { type: 'default' } }],
        health,
      })
      await proxy.addUpstream('app', {
        type: 'port',
        transport: 'http',
        secure: false,
        hostname: '127.0.0.1',
        port: upstreamHttp1Port,
      })
      await proxy.start()
      return { port, proxy }
    }

    it('answers health paths itself from the status set by setHealth()', async () => {
      const { port, proxy } = await startDefaultProxy({})
      try {
        const health = await httpGet(port, '/health')
        expect(health.status).toBe(200)
        expect(health.headers['cache-control']).toBe('no-store')
        expect(JSON.parse(health.body)).toEqual({
          ok: true,
          healthy: true,
          ready: false,
        })
        expect((await httpGet(port, '/ready')).status).toBe(503)

        proxy.setHealth({ healthy: true, ready: true })
        const ready = await httpGet(port, '/ready?probe=1')
        expect(ready.status).toBe(200)
        expect(JSON.parse(ready.body)).toEqual({
          ok: true,
          healthy: true,
          ready: true,
        })

        proxy.setHealth({ healthy: false, ready: false })
        expect((await httpGet(port, '/health')).status).toBe(503)
        expect((await httpGet(port, '/ready')).status).toBe(503)
      } finally {
        await proxy.stop()
      }
    })

    it('forwards everything but the exact health paths', async () => {
      const { port, proxy } = await startDefaultProxy({
        healthPath: '/healthz',
        readyPath: '/readyz',
      })
      try {
        expect((await httpGet(port, '/healthz')).status).toBe(200)
        for (const path of ['/health', '/healthz/deep', '/ready']) {
          const res = await httpGet(port, path)
          expect(res.status).toBe(200)
          expect(res.body).toBe(`h1:${path}`)
        }
      } finally {
        await proxy.stop()
      }
    })

    it('serves HEAD without a body and rejects other methods', async () => {
      const { port, proxy } = await startDefaultProxy({})
      const request = (method: string) =>
        new Promise<http.IncomingMessage & { body: string }>(
          (resolve, reject) => {
            const req = http.request(
              {
                host: '127.0.0.1',
                port,
                method,
                path: '/health',
                agent: false,
              },
              (res) => {
                let body = ''
                res.on('data', (chunk) => (body += chunk))
                res.on('end', () => resolve(Object.assign(res, { body })))
              },
            )
            req.on('error', reject)
            req.end()
          },
        )
      try {
        const head = await request('HEAD')
        expect(head.statusCode).toBe(200)
        expect(head.body).toBe('')

        const post = await request('POST')
        expect(post.statusCode).toBe(405)
        expect(post.headers.allow).toBe('GET, HEAD')
      } finally {
        await proxy.stop()
      }
    })

    it('leaves health paths to applications when not configured', async () => {
      const port = await getFreePort()
      const proxy = new NeemataProxy({
        listen: `127.0.0.1:${port}`,
        applications: [{ name: 'app', routing: { type: 'default' } }],
      })
      await proxy.addUpstream('app', {
        type: 'port',
        transport: 'http',
        secure: false,
        hostname: '127.0.0.1',
        port: upstreamHttp1Port,
      })
      await proxy.start()
      try {
        expect((await httpGet(port, '/health')).body).toBe('h1:/health')
      } finally {
        await proxy.stop()
      }
    })

    it('rejects invalid or conflicting health paths with stable code', async () => {
      const port = await getFreePort()
      const create = (
        health: { healthPath?: string; readyPath?: string },
        pathRoute = 'auth',
      ) =>
        new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [
            { name: 'auth', routing: { type: 'path', name: pathRoute } },
          ],
          health,
        })

      await expectRejectCode(
        () => create({ healthPath: 'health' }),
        'InvalidProxyOptions',
      )
      await expectRejectCode(
        () => create({ readyPath: '/ready?x=1' }),
        'InvalidProxyOptions',
      )
      for (const healthPath of ['/health check', '/health\n', '/здоровье']) {
        await expectRejectCode(
          () => create({ healthPath }),
          'InvalidProxyOptions',
        )
      }
      await expectRejectCode(
        () => create({ healthPath: '/probe', readyPath: '/probe' }),
        'InvalidProxyOptions',
      )
      await expectRejectCode(() => create({}, 'ready'), 'InvalidProxyOptions')
    })
  })

  it('rejects URI over configured maxUriSize with 414', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxUriSize: 32 },
    } as any)

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(port, `/${'a'.repeat(64)}`)
      expect(res.status).toBe(414)
    } finally {
      await proxy.stop()
    }
  })

  it('counts the full absolute-form request target toward maxUriSize', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxUriSize: 48 },
    })
    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })
    await proxy.start()
    try {
      const target = 'http://example.com/hello'
      const res = await waitFor(
        () => httpGet(port, target, { host: 'example.com' }),
        (res) => res.status === 200,
      )
      expect(res.body).toBe(`h1:${target}`)

      const host = `${'a'.repeat(40)}.example.com`
      const oversized = await httpGet(port, `http://${host}/hello`, { host })
      expect(oversized.status).toBe(414)
    } finally {
      await proxy.stop()
    }
  })

  it('allows over-limit requests when limits is null', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: null,
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(port, `/${'a'.repeat(9000)}`)
      expect(res.status).toBe(200)
    } finally {
      await proxy.stop()
    }
  })

  it('allows a request when a specific limit is null', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxUriSize: null },
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(port, `/${'a'.repeat(9000)}`)
      expect(res.status).toBe(200)
    } finally {
      await proxy.stop()
    }
  })

  it('rejects too many request headers with 431', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxRequestHeaders: 4 },
    } as any)

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(port, '/hello', {
        'x-test-1': '1',
        'x-test-2': '2',
        'x-test-3': '3',
        'x-test-4': '4',
        'x-test-5': '5',
      })
      expect(res.status).toBe(431)
    } finally {
      await proxy.stop()
    }
  })

  it('rejects request headers over configured maxRequestHeaderSize with 431', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxRequestHeaderSize: 64 },
    } as any)

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(port, '/hello', {
        'x-large-header': 'x'.repeat(256),
      })
      expect(res.status).toBe(431)
    } finally {
      await proxy.stop()
    }
  })

  it('rejects a single request header over configured maxSingleHeaderSize with 431', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxSingleHeaderSize: 16 },
    } as any)

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(port, '/hello', {
        'x-large-header': 'x'.repeat(32),
      })
      expect(res.status).toBe(431)
    } finally {
      await proxy.stop()
    }
  })

  it('rejects Content-Length over configured maxRequestBodySize with 413', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxRequestBodySize: 8 },
    } as any)

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpRequest(port, {
        method: 'POST',
        path: '/upload',
        headers: {
          'content-length': String(Buffer.byteLength('larger-than-eight')),
        },
        body: 'larger-than-eight',
      })
      expect(res.status).toBe(413)
    } finally {
      await proxy.stop()
    }
  })

  it('returns a readable cross-origin 413 body', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxRequestBodySize: 8 },
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpRequest(port, {
        method: 'POST',
        path: '/upload',
        headers: { origin: 'http://client.example' },
        body: 'larger-than-eight',
      })
      expect(res.status).toBe(413)
      expect(res.body).toBe('Request body exceeds the 8-byte limit\n')
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
      expect(res.headers['access-control-allow-origin']).toBe(
        'http://client.example',
      )
      expect(res.headers['access-control-allow-credentials']).toBe('true')
      expect(res.headers.vary).toBe('Origin')
    } finally {
      await proxy.stop()
    }
  })

  it('delivers 413 to clients still uploading the rejected body', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxRequestBodySize: 1024 },
    })

    await proxy.start()
    try {
      // fetch keeps writing after the early response, so without draining the
      // proxy closes over unread bytes and the client sees a reset instead.
      const body = Buffer.alloc(20 * 1024 * 1024)
      for (let attempt = 0; attempt < 5; attempt++) {
        const res = await fetch(`http://127.0.0.1:${port}/upload`, {
          method: 'POST',
          body,
        })
        expect(res.status).toBe(413)
        expect(await res.text()).toBe(
          'Request body exceeds the 1024-byte limit\n',
        )
      }
    } finally {
      await proxy.stop()
    }
  })

  it('applies per-application maxRequestBodySize overrides', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [
        { name: 'strict', routing: { type: 'path', name: 'strict' } },
        {
          name: 'relaxed',
          routing: { type: 'path', name: 'relaxed' },
          maxRequestBodySize: 64,
        },
        {
          name: 'unlimited',
          routing: { type: 'path', name: 'unlimited' },
          maxRequestBodySize: null,
        },
        {
          name: 'tighter',
          routing: { type: 'path', name: 'tighter' },
          maxRequestBodySize: 4,
        },
      ],
      limits: { maxRequestBodySize: 8 },
    })

    for (const app of ['strict', 'relaxed', 'unlimited', 'tighter']) {
      await proxy.addUpstream(app, {
        type: 'port',
        transport: 'http',
        secure: false,
        hostname: '127.0.0.1',
        port: upstreamHttp1Port,
      })
    }

    await proxy.start()
    try {
      const post = (path: string, body: string) =>
        waitFor(
          () => httpRequest(port, { method: 'POST', path, body }),
          (res) => res.status !== 503,
        )

      expect((await post('/strict/upload', 'x'.repeat(16))).status).toBe(413)
      expect((await post('/relaxed/upload', 'x'.repeat(16))).status).toBe(200)
      expect((await post('/relaxed/upload', 'x'.repeat(128))).status).toBe(413)
      expect((await post('/unlimited/upload', 'x'.repeat(4096))).status).toBe(
        200,
      )
      expect((await post('/tighter/upload', 'x'.repeat(6))).status).toBe(413)
    } finally {
      await proxy.stop()
    }
  })

  it('applies per-application maxRequestBodySize when global limits are null', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [
        {
          name: 'app',
          routing: { type: 'default' },
          maxRequestBodySize: 8,
        },
      ],
      limits: null,
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      const res = await httpRequest(port, {
        method: 'POST',
        path: '/upload',
        body: 'larger-than-eight',
      })
      expect(res.status).toBe(413)
    } finally {
      await proxy.stop()
    }
  })

  it('accepts maxRequestBodySize values above 4 GiB', async () => {
    const port = await getFreePort()
    const limit = 8 * 1024 ** 3
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      limits: { maxRequestBodySize: limit },
    })

    await proxy.start()
    try {
      // Upstreams are not needed: a declared length above the limit is refused
      // before routing reaches an upstream.
      const oversized = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => {
          socket.write(
            `POST /upload HTTP/1.1\r\nhost: localhost\r\ncontent-length: ${limit + 1}\r\n\r\n`,
          )
        })
        let data = ''
        socket.on('data', (chunk) => {
          data += chunk.toString('utf8')
          if (data.includes('\r\n\r\n')) {
            socket.destroy()
            resolve(data.split('\r\n', 1)[0])
          }
        })
        socket.on('error', reject)
      })
      expect(oversized).toBe('HTTP/1.1 413 Payload Too Large')
    } finally {
      await proxy.stop()
    }
  })

  it('proxies WebSocket upgrades to an HTTP/1 upstream using ws', async () => {
    proxyWsPort = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${proxyWsPort}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'ws',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamWsPort,
    })

    await proxy.start()
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${proxyWsPort}/ws`)
      const msg = await new Promise<string>((resolve, reject) => {
        ws.on('open', () => ws.send('ping'))
        ws.on('message', (data) => resolve((data as Buffer).toString()))
        ws.on('error', reject)
      })
      await closeWs(ws)

      expect(msg).toBe('echo:ping')
    } finally {
      await proxy.stop()
    }
  })

  it('supports http, http2, and ws on the same app', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'ws',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamWsPort,
    })
    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http2',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp2Port,
    })

    await proxy.start()
    try {
      const res = await httpGet(port, '/hello')
      expect(res.status).toBe(200)
      expect(res.body).toBe('h2:/hello')

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
      const msg = await new Promise<string>((resolve, reject) => {
        ws.on('open', () => ws.send('ping'))
        ws.on('message', (data) => resolve((data as Buffer).toString()))
        ws.on('error', reject)
      })
      await closeWs(ws)

      expect(msg).toBe('echo:ping')
    } finally {
      await proxy.stop()
    }
  })

  it('routes ws upgrades only to ws pool', async () => {
    const nonWsPort = await getFreePort()
    const nonWsUpgradeSpy = vi.fn()
    const nonWsServer = http.createServer((req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'text/plain')
      res.end('ok')
    })
    nonWsServer.on('upgrade', (_req, socket) => {
      nonWsUpgradeSpy()
      socket.destroy()
    })
    const closeNonWsSockets = trackConnections(nonWsServer)
    await new Promise<void>((resolve) =>
      nonWsServer.listen(nonWsPort, '127.0.0.1', resolve),
    )

    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'ws',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamWsPort,
    })
    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: nonWsPort,
    })

    await proxy.start()
    try {
      const res = await httpGet(port, '/hello')
      expect(res.status).toBe(200)
      expect(res.body).toBe('ok')

      for (let i = 0; i < 6; i++) {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
        const msg = await new Promise<string>((resolve, reject) => {
          ws.on('open', () => ws.send('ping'))
          ws.on('message', (data) => resolve((data as Buffer).toString()))
          ws.on('error', reject)
        })
        await closeWs(ws)
        expect(msg).toBe('echo:ping')
      }

      expect(nonWsUpgradeSpy).not.toHaveBeenCalled()
    } finally {
      await proxy.stop()
      closeNonWsSockets()
      await new Promise<void>((resolve) => nonWsServer.close(() => resolve()))
    }
  })

  it('routes with precedence subdomain > path', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [
        { name: 'sub', routing: { type: 'subdomain', name: 'example.com' } },
        { name: 'path', routing: { type: 'path', name: 'auth' } },
      ],
    })

    await proxy.addUpstream('sub', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1AltPort,
    })
    await proxy.addUpstream('path', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    })

    await proxy.start()
    try {
      // Host matches subdomain route; should ignore path route.
      const res1 = await httpGet(port, '/auth/login?x=1', {
        Host: 'example.com',
      })
      expect(res1.status).toBe(200)
      expect(res1.body).toBe('h1b:/auth/login?x=1')

      // Host does not match; should match path route and rewrite.
      const res2 = await httpGet(port, '/auth/login?x=1', { Host: 'other.com' })
      expect(res2.status).toBe(200)
      expect(res2.body).toBe('h1:/login?x=1')
    } finally {
      await proxy.stop()
    }
  })

  it('fails WebSocket upgrade when only an http2 pool exists', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http2',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp2Port,
    })

    await proxy.start()
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
      await expect(waitForWsFailure(ws)).resolves.toBeUndefined()
      await closeWs(ws)
    } finally {
      await proxy.stop()
    }
  })

  it('can swap upstreams while running (no listener restart)', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    const u1 = {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    } as const
    const u2 = {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1AltPort,
    } as const

    await proxy.addUpstream('app', u1)
    await proxy.start()
    try {
      const res1 = await httpGet(port, '/hello')
      expect(res1.status).toBe(200)
      expect(res1.body).toBe('h1:/hello')

      await proxy.removeUpstream('app', u1)
      await proxy.addUpstream('app', u2)

      const res2 = await httpGet(port, '/hello')
      expect(res2.status).toBe(200)
      expect(res2.body).toBe('h1b:/hello')
    } finally {
      await proxy.stop()
    }
  })

  it('supports dynamically adding and removing upstreams while running', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    const u = {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamHttp1Port,
    } as const

    await proxy.start()
    try {
      // No upstreams yet => service unavailable
      await waitFor(
        async () => await httpGet(port, '/hello'),
        (r) => r.status === 503,
      )

      // Add upstream and wait for it to become usable.
      await proxy.addUpstream('app', u)
      await waitFor(
        async () => await httpGet(port, '/hello'),
        (r) => r.status === 200 && r.body === 'h1:/hello',
      )

      // Remove upstream and wait for proxy to fail again.
      await proxy.removeUpstream('app', u)
      await waitFor(
        async () => await httpGet(port, '/hello'),
        (r) => r.status === 503,
      )
    } finally {
      await proxy.stop()
    }
  })

  describe('upstream availability errors', () => {
    const expectNoUpstream = (res: Awaited<ReturnType<typeof httpGet>>) => {
      expect(res.status).toBe(503)
      expect(res.headers['retry-after']).toBe('1')
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
      expect(res.body).toBe('No upstream available\n')
    }

    it('answers 503 with Retry-After while a path route has no upstream', async () => {
      const port = await getFreePort()
      const proxy = new NeemataProxy({
        listen: `127.0.0.1:${port}`,
        applications: [{ name: 'api', routing: { type: 'path', name: 'api' } }],
      })
      const u = {
        type: 'port',
        transport: 'http',
        secure: false,
        hostname: '127.0.0.1',
        port: upstreamHttp1Port,
      } as const

      await proxy.start()
      try {
        expectNoUpstream(await httpGet(port, '/api/hello'))

        const head = await httpRequest(port, {
          method: 'HEAD',
          path: '/api/hello',
        })
        expect(head.status).toBe(503)
        expect(head.headers['retry-after']).toBe('1')
        expect(head.body).toBe('')

        await proxy.addUpstream('api', u)
        await waitFor(
          async () => await httpGet(port, '/api/hello'),
          (r) => r.status === 200,
        )

        await proxy.removeUpstream('api', u)
        expectNoUpstream(await httpGet(port, '/api/hello'))

        // Unmatched routes stay a plain 404.
        const unmatched = await httpGet(port, '/other')
        expect(unmatched.status).toBe(404)
        expect(unmatched.headers['retry-after']).toBeUndefined()
      } finally {
        await proxy.stop()
      }
    })

    it('answers 502 when a registered upstream refuses connections', async () => {
      const upstreamPort = await getFreePort()
      const upstream = http.createServer((_req, res) => res.end('alive'))
      await new Promise<void>((resolve) =>
        upstream.listen(upstreamPort, '127.0.0.1', resolve),
      )

      const port = await getFreePort()
      const proxy = new NeemataProxy({
        listen: `127.0.0.1:${port}`,
        applications: [{ name: 'api', routing: { type: 'path', name: 'api' } }],
        // Keep the dead upstream marked healthy so the request reaches it.
        healthCheckIntervalMs: 60_000,
      })

      await proxy.addUpstream('api', {
        type: 'port',
        transport: 'http',
        secure: false,
        hostname: '127.0.0.1',
        port: upstreamPort,
      })
      await proxy.start()
      try {
        await waitFor(
          async () => await httpGet(port, '/api/hello'),
          (r) => r.status === 200 && r.body === 'alive',
        )

        upstream.closeAllConnections()
        await new Promise<void>((resolve) => upstream.close(() => resolve()))

        const res = await httpGet(port, '/api/hello')
        expect(res.status).toBe(502)
        expect(res.headers['retry-after']).toBeUndefined()
        expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
        expect(res.body).toBe('Upstream request failed\n')
      } finally {
        await proxy.stop()
      }
    })

    it('answers 503 with Retry-After once health checks mark the upstream down', async () => {
      const port = await getFreePort()
      const proxy = new NeemataProxy({
        listen: `127.0.0.1:${port}`,
        applications: [{ name: 'api', routing: { type: 'path', name: 'api' } }],
        healthCheckIntervalMs: 100,
      })

      await proxy.addUpstream('api', {
        type: 'port',
        transport: 'http',
        secure: false,
        hostname: '127.0.0.1',
        port: await getFreePort(),
      })
      await proxy.start()
      try {
        expectNoUpstream(
          await waitFor(
            async () => await httpGet(port, '/api/hello'),
            (r) => r.status === 503,
          ),
        )
      } finally {
        await proxy.stop()
      }
    })

    it('health-checks upstreams added while start() is in flight', async () => {
      // The race window is short, so repeat it to make a regression likely to show.
      for (let i = 0; i < 10; i++) {
        const port = await getFreePort()
        const deadPort = await getFreePort()
        const proxy = new NeemataProxy({
          listen: `127.0.0.1:${port}`,
          applications: [
            { name: 'api', routing: { type: 'path', name: 'api' } },
          ],
          healthCheckIntervalMs: 100,
        })

        // Nothing is awaited between the calls, so the upstream lands while start() runs.
        const started = proxy.start()
        await proxy.addUpstream('api', {
          type: 'port',
          transport: 'http',
          secure: false,
          hostname: '127.0.0.1',
          port: deadPort,
        })
        await started
        try {
          // Without a health task the dead upstream stays selectable and answers 502.
          expectNoUpstream(
            await waitFor(
              async () => await httpGet(port, '/api/hello'),
              (r) => r.status === 503,
              2000,
            ),
          )
        } finally {
          await proxy.stop()
        }
      }
    })
  })

  it('fails over to healthy upstream when one becomes unavailable', async () => {
    // Create spies to track which upstream receives requests
    const upstream1Spy = vi.fn()
    const upstream2Spy = vi.fn()
    let upstream2Connections = 0

    // Create two HTTP/1 upstreams
    const upstream1Port = await getFreePort()
    const upstream2Port = await getFreePort()

    const http1a = http.createServer((req, res) => {
      upstream1Spy()
      res.statusCode = 200
      res.setHeader('content-type', 'text/plain')
      res.end('upstream1')
    })
    await new Promise<void>((resolve) =>
      http1a.listen(upstream1Port, '127.0.0.1', resolve),
    )

    const http1b = http.createServer((req, res) => {
      upstream2Spy()
      res.statusCode = 200
      res.setHeader('content-type', 'text/plain')
      res.end('upstream2')
    })
    http1b.on('connection', () => {
      upstream2Connections++
    })
    await new Promise<void>((resolve) =>
      http1b.listen(upstream2Port, '127.0.0.1', resolve),
    )

    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      // Fast health checks for testing
      healthCheckIntervalMs: 200,
    })

    const u1 = {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstream1Port,
    } as const
    const u2 = {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstream2Port,
    } as const

    await proxy.addUpstream('app', u1)
    await proxy.addUpstream('app', u2)
    await proxy.start()

    try {
      // Both upstreams should be reachable (round-robin)
      for (let i = 0; i < 10; i++) {
        const res = await httpGet(port, '/hello')
        expect(res.status).toBe(200)
      }
      expect(upstream1Spy).toHaveBeenCalled()
      expect(upstream2Spy).toHaveBeenCalled()

      // Also drop the proxy's pooled connections, which would keep serving requests.
      http1a.closeAllConnections()
      await new Promise<void>((resolve) => http1a.close(() => resolve()))
      upstream1Spy.mockClear()
      upstream2Spy.mockClear()

      // Each pass probes every upstream of the pool, and without requests only probes connect
      // to upstream2. Three more of its probes span a whole pass that started after upstream1
      // closed, so upstream1 has been probed since.
      const probedSinceClose = upstream2Connections + 3
      await waitFor(
        async () => upstream2Connections,
        (n) => n >= probedSinceClose,
        10000,
      )

      for (let i = 0; i < 20; i++) {
        const res = await httpGet(port, '/hello')
        expect(res).toMatchObject({ status: 200, body: 'upstream2' })
      }
      expect(upstream1Spy).not.toHaveBeenCalled()

      // A refused connect to upstream1 is retried on upstream2, so the requests above succeed
      // either way. With upstream2 gone, a still-selectable upstream1 would answer 502; one
      // taken out of rotation by its failed probe leaves no upstream and answers 503.
      await proxy.removeUpstream('app', u2)
      expect((await httpGet(port, '/hello')).status).toBe(503)
    } finally {
      await proxy.stop()
      if (http1a.listening) {
        http1a.closeAllConnections()
        await new Promise<void>((resolve) => http1a.close(() => resolve()))
      }
      await new Promise<void>((resolve) => http1b.close(() => resolve()))
    }
  })

  it('brings an upstream back into rotation after a successful health check', async () => {
    const upstreamPort = await getFreePort()
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
      healthCheckIntervalMs: 100,
    })

    await proxy.addUpstream('app', {
      type: 'port',
      transport: 'http',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamPort,
    })
    await proxy.start()
    const upstream = http.createServer((_req, res) => res.end('recovered'))
    try {
      await waitFor(
        async () => await httpGet(port, '/hello'),
        (r) => r.status === 503,
      )

      // No membership change follows, so only a later probe can restore it.
      await new Promise<void>((resolve) =>
        upstream.listen(upstreamPort, '127.0.0.1', resolve),
      )
      await waitFor(
        async () => await httpGet(port, '/hello'),
        (r) => r.status === 200 && r.body === 'recovered',
      )
    } finally {
      await proxy.stop()
      upstream.closeAllConnections()
      await new Promise<void>((resolve) =>
        upstream.close(() => resolve()),
      ).catch(() => {})
    }
  })

  it('maintains existing WebSocket connections when upstream is removed', async () => {
    const port = await getFreePort()
    const proxy = new NeemataProxy({
      listen: `127.0.0.1:${port}`,
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    const u = {
      type: 'port',
      transport: 'ws',
      secure: false,
      hostname: '127.0.0.1',
      port: upstreamWsPort,
    } as const

    await proxy.addUpstream('app', u)
    await proxy.start()

    try {
      // Establish WebSocket connection
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
      await new Promise<void>((resolve, reject) => {
        ws.on('open', resolve)
        ws.on('error', reject)
      })

      // Verify connection works
      const msg1 = await new Promise<string>((resolve, reject) => {
        ws.on('message', (data) => resolve((data as Buffer).toString()))
        ws.on('error', reject)
        ws.send('ping1')
      })
      expect(msg1).toBe('echo:ping1')

      // Remove the upstream while connection is active
      await proxy.removeUpstream('app', u)

      // Existing connection should still work
      const msg2 = await new Promise<string>((resolve, reject) => {
        ws.once('message', (data) => resolve((data as Buffer).toString()))
        ws.once('error', reject)
        ws.send('ping2')
      })
      expect(msg2).toBe('echo:ping2')

      await closeWs(ws)

      // New connections should fail (no upstreams)
      const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws`)
      await expect(waitForWsFailure(ws2)).resolves.toBeUndefined()
      await closeWs(ws2)
    } finally {
      await proxy.stop()
    }
  })
})
