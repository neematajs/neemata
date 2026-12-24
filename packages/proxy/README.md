# Neemata Proxy

This package lives in the Neemata workspace. Its source was imported from
`neematajs/neemata-proxy` at `87c2f1860e50145033aedc253639de18735fa82c`
(Pingora 0.9.0).

From the workspace root, run `pnpm --filter @nmtjs/proxy build:debug` for a local
debug binding or `pnpm --filter @nmtjs/proxy build` for a release binding. The
rest of the workspace uses the published package, not this build. `pnpm test:proxy`
runs Rust tests, builds the binding, checks TypeScript usage, and runs integration
tests. Generated bindings live in `dist`; platform package manifests live in
`npm`. Binaries and Cargo build output are not committed.

## What is this?

Neemata Proxy is a Rust reverse proxy exposed via N-API. It sits alongside [Neemata](https://github.com/neematajs/neemata) runtime workers, accepts incoming traffic, and routes requests to the right worker based on routing rules.

It is built on top of [Pingora](https://github.com/cloudflare/pingora) for its proxying and load-balancing core, while keeping a small JavaScript-facing surface for integration into the [Neemata](https://github.com/neematajs/neemata) runtime.

The Node.js integration is implemented with [napi-rs](https://github.com/napi-rs/napi-rs), which builds [Pingora](https://github.com/cloudflare/pingora) the native addon layer used by the runtime.

## Why does it exist?

The proxy separates request routing and transport work from application logic so that [Neemata](https://github.com/neematajs/neemata) servers can stay focused on RPC handling. This makes the runtime simpler and keeps the networking concerns in a dedicated component that can evolve independently.

It also provides a single place to manage upstreams and routing for multiple runtime workers, which keeps orchestration consistent across transports.

## Routing

Each application declares exactly one routing strategy:

```ts
type ProxyApplicationRouting =
  | { type: 'path'; name?: string }
  | { type: 'subdomain'; name?: string }
  | { type: 'default' }
```

- `type: 'path'` routes by the first path segment, then strips that segment before proxying upstream.
- `type: 'subdomain'` routes by host/subdomain.
- `type: 'default'` is the catch-all app used when no subdomain or path route matches.

Only one application may use `type: 'default'`.

Migration: replace old default routing objects:

```ts
{ routing: { default: true } }
```

with:

```ts
{
  routing: {
    type: 'default'
  }
}
```

## Health endpoints

With the `health` option, the proxy answers two exact paths itself, before routing, so platforms that probe the public port (Railway, Render, Fly) reach a probe that no application can shadow:

```ts
const proxy = new Proxy({
  listen: '0.0.0.0:8080',
  applications,
  health: { healthPath: '/health', readyPath: '/ready' }, // the defaults
})

proxy.setHealth({ healthy: true, ready: true })
```

The proxy holds no health logic of its own: its owner pushes status with `setHealth()` whenever it changes. Until then the proxy reports healthy and not ready. `GET` and `HEAD` answer `200` when the probed flag is true and `503` otherwise, with a `no-store` JSON body of `{ ok, healthy, ready }`; other methods get `405`. Query strings are ignored and every other path, including sub-paths, is routed as usual. A health path that equals a path route's root is rejected as `InvalidProxyOptions`.

## TLS and HTTP/2

With the `tls` option the listener serves HTTPS, over HTTP/2 to clients that support it and over HTTP/1.1 to all others:

```ts
const proxy = new Proxy({
  listen: '0.0.0.0:443',
  tls: { certPath, keyPath }, // `enableH2: false` leaves only HTTP/1.1
  applications,
})
```

- TLS 1.2 and 1.3 are supported. The files are PEM, the certificate file holds the whole chain, and the key is not encrypted. `start()` rejects with `InvalidProxyOptions` when they cannot be used, and reads them again on every start.
- Without `tls` the listener speaks HTTP/1.1 only: HTTP/2 is negotiated during the TLS handshake.
- Clients open WebSockets over HTTP/1.1, next to their HTTP/2 connection.
- The client's protocol does not decide the upstream's: that depends on the upstream's `transport`.
- `secure` upstreams need a certificate for the application's subdomain or `sni`, signed by an authority the system trusts. `SSL_CERT_FILE` and `SSL_CERT_DIR` replace the system's authorities. They are loaded for every proxy, so one that cannot be read makes `addUpstream()` and `start()` reject.

## Related projects

- Neemata framework: https://github.com/neematajs/neemata
- Pingora: https://github.com/cloudflare/pingora
- N-API bindings: https://github.com/napi-rs/napi-rs

## Operational notes

- Each proxy runs all of its work, including traffic, health checks, and the operations behind its promises, on its own Tokio runtime with `threads` async worker threads (default `1`). The addon starts no shared Tokio runtime; the only shared thread is Pingora's process-wide timer thread, started on first use. Short-lived blocking threads for binding the listener, loading TLS files, and resolving upstreams are added on demand and share the `neemata-proxy` thread name. The runtime lives until the proxy object is collected and its draining connections finish, so connections still open after `stop()` keep being served.
- Call `stop()` and await it before the Node environment shuts down. Ending a worker thread or reloading an Electron window with a proxy still running is not supported.
- After `start()`, `proxy.address()` returns the bound listener address as `{ hostname, port }`. This includes the OS-assigned port when `listen` uses port `0`; it returns `null` when the proxy is not running.
- `setUpstreams([{ application, upstream }, ...])` replaces the upstreams of every application in one call; applications it does not list are left with none. It validates the whole list first (with the same error codes as `addUpstream()`, and `UpstreamAlreadyExists` for an upstream listed twice), so an invalid entry rejects the call and changes nothing. A valid call then changes the pools one after another, not all at once: a request made during the call can see one application's new upstreams and another's old ones. `addUpstream()` and `removeUpstream()` change one upstream at a time. Calls to all three run one after another, never interleaved.
- Each application has one pool per transport, which lives while it has upstreams. Adding or removing upstreams changes that pool's membership in place: requests already routed to it see the change, and the upstreams it keeps keep their health, so one marked down stays down until a probe succeeds.
- An upstream's hostname is resolved when the upstream is added, and its addresses are kept while it stays, including through `setUpstreams()` calls that list it again. To pick up a DNS change, remove the upstream and add it again; the application is without that upstream in between, so one whose only upstream it is answers `503` until it is back.
- New upstreams start healthy. `addUpstream()`, `setUpstreams()`, and `start()` put an upstream into rotation without waiting for a health check, so a running proxy routes to it as soon as it is added.
- While the proxy is running, it probes each upstream with a TCP connect (a TLS handshake for `secure` upstreams) every `healthCheckIntervalMs` (default 5000), and when `start()` runs or a pool gains an address it did not have (an upstream whose addresses are all in the pool already causes no probe); that probe covers every upstream of the pool, and starts right away unless a probe of the pool is already running, in which case it starts when that one ends. The first probe is not awaited, so it can mark a dead upstream down before `addUpstream()`, `setUpstreams()`, or `start()` resolves, or after requests have already reached it.
- One failed probe takes an upstream out of rotation: new requests go to the pool's other upstreams, or get `503` when none is left. One successful probe brings it back. Failed requests do not mark an upstream down, and a recovered upstream gets no requests until a probe succeeds. Probes of a pool's upstreams run one after another and each can wait up to 1 second to connect, so a change can take longer than `healthCheckIntervalMs` to be noticed.
- When connecting to the selected upstream fails (for example connection refused), nothing has been sent, so the request, whatever its method or body, is retried once on another healthy upstream of the application, as its upstreams are at the time of the retry. The client gets `502` when no other one is left or when that attempt fails to connect too; a refused connection gets no second retry. Two attempts can each take up to `timeouts.upstreamConnect` (default 5 seconds) when the upstreams do not answer at all. Pingora's own retries of idempotent requests after protocol errors that guarantee nothing was processed (an HTTP/2 `REFUSED_STREAM`, a reused connection that closed first) are unchanged and not limited by this.
- Sticky sessions send a client to its mapped upstream only while that upstream is healthy and still in the pool; otherwise the client is mapped to a newly selected upstream. A client is not moved back when its earlier upstream recovers. A failed connection also drops the mapping to that upstream before the retry.
- Proxy-generated errors are stable. Each has a `text/plain` body and, when the request carries an `Origin`, echoes it in `Access-Control-Allow-Origin` (with `Access-Control-Allow-Credentials: true`) so browsers on other origins can read the status:
  - no application matches the request: `404`;
  - the matched application has no upstream for the request (none registered, or all unhealthy): `503` with `Retry-After: 1`;
  - connecting fails and the one retry has no other healthy upstream or fails as well, or proxying through the upstream fails (for example a reset connection): `502`;
  - a request limit is exceeded: `414`, `431`, or `413`.

  On HTTP/1, the proxy then discards the unread request body for up to 2 seconds before closing, so clients still uploading can read the response instead of seeing a connection reset.

- `limits.maxRequestBodySize` (default 16 MiB) is checked against the declared `Content-Length` only. An application's `maxRequestBodySize` overrides it; `null` disables the check so the upstream can enforce its own limit.
