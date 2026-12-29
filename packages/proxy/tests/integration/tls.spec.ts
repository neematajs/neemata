import type net from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import http from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'

import type {
  ListenerTlsOptions,
  PortUpstreamOptions,
  ProxyOptions,
} from '../../dist/index.js'
import { Proxy as NeemataProxy } from '../../dist/index.js'
import {
  expectRejectCode,
  listenOnEphemeralPort,
  waitFor,
} from '../_helpers.ts'
import { createPki } from '../_pki.ts'

const pki = createPki()
const tls = { certPath: pki.leaf.certPath, keyPath: pki.leaf.keyPath }
const ca = pki.ca.cert

type Response = {
  status: number
  headers: http.IncomingHttpHeaders
  trailers?: http2.IncomingHttpHeaders
  body: Buffer
}

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})
afterAll(() => rmSync(pki.directory, { recursive: true }))

async function listen(
  server: net.Server,
  transport: PortUpstreamOptions['transport'] = 'http',
  secure = false,
): Promise<PortUpstreamOptions> {
  const sockets = new Set<net.Socket>()
  server.on(secure ? 'secureConnection' : 'connection', (socket) =>
    sockets.add(socket),
  )
  const port = await listenOnEphemeralPort(server)
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return { type: 'port', transport, secure, hostname: '127.0.0.1', port }
}

/** The upstream answers with the request as it received it. */
function echoRequest(
  req: http.IncomingMessage | http2.Http2ServerRequest,
  res: http.ServerResponse | http2.Http2ServerResponse,
) {
  const { url, httpVersion, rawHeaders } = req
  const authority = req.headers[':authority'] ?? req.headers.host
  ;(res as http.ServerResponse).end(
    JSON.stringify({ url, httpVersion, authority, rawHeaders }),
  )
}

async function startProxy(
  upstream: PortUpstreamOptions | PortUpstreamOptions[],
  options: Partial<Omit<ProxyOptions, 'tls'>> & {
    tls?: Partial<ListenerTlsOptions> | null
  } = {},
) {
  const { tls: tlsOptions, ...rest } = options
  const proxy = new NeemataProxy({
    listen: '127.0.0.1:0',
    applications: [{ name: 'app', routing: { type: 'default' } }],
    ...rest,
    tls: tlsOptions === null ? undefined : { ...tls, ...tlsOptions },
  })
  for (const entry of [upstream].flat()) await proxy.addUpstream('app', entry)
  await proxy.start()
  cleanups.push(() => proxy.stop())
  return { proxy, port: proxy.address()!.port }
}

async function httpsGet(port: number, path = '/'): Promise<Response> {
  return await new Promise((resolve, reject) => {
    const request = https.get(
      {
        host: '127.0.0.1',
        servername: 'localhost',
        port,
        path,
        ca,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        )
      },
    )
    request.on('error', reject)
  })
}

function connect(port: number, options: http2.SecureClientSessionOptions = {}) {
  const session = http2.connect(`https://localhost:${port}`, { ca, ...options })
  session.on('error', () => {})
  cleanups.push(() => session.destroy())
  return session
}

async function request(
  session: http2.ClientHttp2Session,
  headers: http2.OutgoingHttpHeaders = {},
  body?: Buffer,
): Promise<Response> {
  return await new Promise((resolve, reject) => {
    const stream = session.request(headers, { endStream: !body })
    let response: Omit<Response, 'body'>
    const chunks: Buffer[] = []
    stream.on('response', ({ ':status': status, ...headers }) => {
      response = { status: status!, headers }
    })
    stream.on('trailers', (trailers) => (response.trailers = trailers))
    stream.on('data', (chunk) => chunks.push(chunk))
    stream.on('error', reject)
    stream.on('end', () =>
      resolve({ ...response, body: Buffer.concat(chunks) }),
    )
    if (body) stream.end(body)
  })
}

const json = (response: Response) => JSON.parse(response.body.toString())

describe('TLS listener', () => {
  it('negotiates HTTP/2 by default and still serves HTTP/1.1', async () => {
    const { port } = await startProxy(
      await listen(http.createServer(echoRequest)),
    )

    const session = connect(port)
    expect((await request(session)).status).toBe(200)
    expect(session.alpnProtocol).toBe('h2')
    expect((await httpsGet(port)).status).toBe(200)
  })

  it('serves only HTTP/1.1 with enableH2: false', async () => {
    const { port } = await startProxy(
      await listen(http.createServer(echoRequest)),
      { tls: { enableH2: false } },
    )

    await expect(request(connect(port))).rejects.toThrow()
    expect((await httpsGet(port)).status).toBe(200)
  })

  it('accepts WebSockets next to HTTP/2', async () => {
    const server = http.createServer()
    new WebSocketServer({ server }).on('connection', (ws) =>
      ws.on('message', (message) => ws.send(message, { binary: false })),
    )
    const { port } = await startProxy(await listen(server, 'ws'))

    const ws = new WebSocket(`wss://localhost:${port}`, { ca })
    cleanups.push(() => ws.terminate())
    const reply = await new Promise((resolve, reject) => {
      ws.on('error', reject)
      ws.on('open', () => ws.send('hi'))
      ws.on('message', (message) => resolve((message as Buffer).toString()))
    })

    expect(reply).toBe('hi')
  })

  it.each([
    ['is missing', { certPath: '/missing.pem' }],
    ['holds no certificate', { certPath: pki.leaf.keyPath }],
    ['does not match the key', { keyPath: pki.ca.keyPath }],
  ])('fails to start when the certificate %s', async (_, override) => {
    const proxy = new NeemataProxy({
      listen: '127.0.0.1:0',
      tls: { ...tls, ...override },
      applications: [{ name: 'app', routing: { type: 'default' } }],
    })

    await expectRejectCode(
      () => proxy.start(),
      'InvalidProxyOptions',
      /Failed to configure TLS/,
    )
    expect(proxy.address()).toBeNull()
  })
})

describe('HTTP/2 clients', () => {
  it('reach applications routed by subdomain', async () => {
    const { port } = await startProxy(
      await listen(http.createServer(echoRequest)),
      {
        applications: [
          {
            name: 'app',
            routing: { type: 'subdomain', name: 'app.localhost' },
          },
        ],
      },
    )
    const session = connect(port)

    const routed = await request(session, { ':authority': 'app.localhost:443' })
    expect(routed.status).toBe(200)
    expect(json(routed).authority).toBe('app.localhost:443')
    expect((await request(session)).status).toBe(404)
  })

  it.each(['http', 'http2'] as const)(
    'reach applications routed by path over %s',
    async (transport) => {
      const server =
        transport === 'http'
          ? http.createServer(echoRequest)
          : http2.createServer(echoRequest)
      const { port } = await startProxy(await listen(server, transport), {
        applications: [{ name: 'app', routing: { type: 'path', name: 'app' } }],
      })

      const response = await request(connect(port), {
        ':path': '/app/users?a=1',
      })

      expect(response.status).toBe(200)
      expect(json(response)).toMatchObject({
        url: '/users?a=1',
        authority: `localhost:${port}`,
      })
    },
  )

  it('have split cookies joined for HTTP/1 upstreams', async () => {
    const { port } = await startProxy(
      await listen(http.createServer(echoRequest)),
    )

    const response = await request(connect(port), { cookie: ['a=1', 'b=2'] })

    const { rawHeaders } = json(response) as { rawHeaders: string[] }
    const cookies = rawHeaders.filter(
      (_, i) => rawHeaders[i - 1]?.toLowerCase() === 'cookie' && i % 2 === 1,
    )
    expect(cookies).toEqual(['a=1; b=2'])
  })

  it('stick to one upstream with the affinity cookie split off', async () => {
    const upstreams = await Promise.all(
      ['a', 'b'].map((name) =>
        listen(http.createServer((_, res) => res.end(name))),
      ),
    )
    const { port } = await startProxy(upstreams, {
      stickySessions: { enabled: true },
    })
    const session = connect(port)

    const bodies = new Set<string>()
    for (let i = 0; i < 4; i++) {
      const cookie = ['theme=dark', 'nmt_affinity=client-1']
      bodies.add((await request(session, { cookie })).body.toString())
    }

    expect(bodies.size).toBe(1)
  })

  it('stream large bodies both ways on one connection', async () => {
    const { port } = await startProxy(
      await listen(http.createServer((req, res) => req.pipe(res))),
    )
    const session = connect(port)
    const digest = (data: Buffer) =>
      createHash('sha256').update(data).digest('hex')

    await Promise.all(
      [1, 2, 3].map(async () => {
        const body = randomBytes(3 * 1024 * 1024)
        const response = await request(session, { ':method': 'POST' }, body)
        expect(digest(response.body)).toBe(digest(body))
      }),
    )
  })

  it('receive the trailers of HTTP/2 upstreams', async () => {
    const server = http2.createServer()
    server.on('stream', (stream) => {
      stream.respond({ ':status': 200 }, { waitForTrailers: true })
      stream.on('wantTrailers', () =>
        stream.sendTrailers({ 'grpc-status': '0' }),
      )
      stream.end('ok')
    })
    const { port } = await startProxy(await listen(server, 'http2'))

    const response = await request(connect(port))

    expect(response.trailers).toMatchObject({ 'grpc-status': '0' })
  })

  it('end the upstream request when they cancel', async () => {
    let closed = false
    const server = http.createServer((_, res) => {
      res.on('close', () => (closed = true))
      res.write('partial')
    })
    const { port } = await startProxy(await listen(server))

    const stream = connect(port).request()
    await new Promise((resolve) => stream.once('data', resolve))
    stream.close(http2.constants.NGHTTP2_CANCEL)

    await waitFor(async () => closed, Boolean)
  })

  it('get an oversized upload refused without losing the connection', async () => {
    const { port } = await startProxy(
      await listen(http.createServer(echoRequest)),
      { limits: { maxRequestBodySize: 1000 } },
    )
    const session = connect(port)

    const refused = await request(
      session,
      { ':method': 'POST', 'content-length': 500_000 },
      Buffer.alloc(500_000),
    )

    expect(refused.status).toBe(413)
    expect((await request(session)).status).toBe(200)
  })

  it.each([
    ['the default header limit', undefined, 60_000, 200],
    ['the default header limit', undefined, 70_000, 431],
    ['a raised header limit', 256 * 1024, 200_000, 200],
    ['a disabled header limit', null, 200_000, 200],
  ])('are held to %s', async (_, maxRequestHeaderSize, bytes, status) => {
    const server = http.createServer({ maxHeaderSize: 1024 * 1024 }, (_, res) =>
      res.end(),
    )
    const { port } = await startProxy(await listen(server), {
      limits: { maxRequestHeaderSize },
    })
    const session = connect(port, { maxSendHeaderBlockLength: 1024 * 1024 })
    const headers: http2.OutgoingHttpHeaders = {}
    for (let i = 0; i < bytes / 5000; i++) headers[`x-${i}`] = 'a'.repeat(4990)

    expect((await request(session, headers)).status).toBe(status)
  })

  it('are disconnected once idle, but not while a request runs', async () => {
    const server = http.createServer((_, res) =>
      setTimeout(() => res.end('late'), 2000),
    )
    const { port } = await startProxy(await listen(server), {
      timeouts: { downstreamKeepAlive: 1 },
    })
    const session = connect(port)

    expect((await request(session)).body.toString()).toBe('late')
    expect(session.closed).toBe(false)
    await waitFor(async () => session.closed, Boolean, 3000)
  })

  it('finish running requests after stop()', async () => {
    let arrived!: () => void
    const onArrival = new Promise<void>((resolve) => (arrived = resolve))
    const server = http.createServer((_, res) => {
      arrived()
      setTimeout(() => res.end('done'), 500)
    })
    const { proxy, port } = await startProxy(await listen(server))
    const session = connect(port)

    const running = request(session)
    await onArrival
    await proxy.stop()

    expect((await running).body.toString()).toBe('done')
    await waitFor(async () => session.closed, Boolean)
  })
})

describe('TLS upstreams', () => {
  const applications: ProxyOptions['applications'] = [
    { name: 'app', routing: { type: 'default' }, sni: 'localhost' },
  ]
  const servers = {
    http: () => https.createServer(pki.leaf, echoRequest),
    http2: () => http2.createSecureServer(pki.leaf, echoRequest),
  }

  it.each(['http', 'http2'] as const)(
    'are reached over %s when a trusted authority signed them',
    async (transport) => {
      vi.stubEnv('SSL_CERT_FILE', pki.ca.certPath)
      const upstream = await listen(servers[transport](), transport, true)
      const { port } = await startProxy(upstream, {
        applications,
        healthCheckIntervalMs: 50,
      })
      const session = connect(port)

      expect(json(await request(session))).toMatchObject({
        httpVersion: transport === 'http' ? '1.1' : '2.0',
      })
      // The TLS health probes must not take the upstream out of rotation.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect((await request(session)).status).toBe(200)
    },
  )

  it('are refused when no trusted authority signed them', async () => {
    const upstream = await listen(servers.http(), 'http', true)
    const { port } = await startProxy(upstream, { applications })

    const { status } = await request(connect(port))
    // 503 once the first health probe has failed as well.
    expect([502, 503]).toContain(status)
  })
})
