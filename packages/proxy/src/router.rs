use crate::{lb, options, runtime::ProxyRuntime};
use std::borrow::{Borrow, Cow};
use std::collections::BinaryHeap;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use arc_swap::ArcSwap;
use bytes::Bytes;
use http::header;
use http::{StatusCode, Uri};
use pingora::http::RequestHeader;
use pingora::http::ResponseHeader;
use pingora::protocols::http::ServerSession;
use pingora::protocols::l4::socket::SocketAddr as PeerAddr;
use pingora::proxy::{FailToProxy, ProxyHttp, Session};
use pingora::upstreams::peer::{HttpPeer, Peer};
use pingora::{Error, ErrorSource, ErrorType, OrErr, Result};

const MAX_UPSTREAM_H2_STREAMS: usize = 100;

#[derive(Clone, Default)]
pub struct RouterConfig {
    pub subdomain_routes: HashMap<String, usize>,
    pub path_routes: HashMap<String, (usize, Arc<str>)>,
    pub default_app: Option<usize>,
    pub apps: Box<[AppEntry]>,
}

#[derive(Clone)]
pub struct AppEntry {
    pub name: Arc<str>,
    pub pools: AppPools,
    /// `None` accepts any declared body size.
    pub max_request_body_bytes: Option<u64>,
}

#[derive(Clone, Default)]
pub struct AppPools {
    pub http1: Option<Arc<ResolvedPool>>,
    pub ws: Option<Arc<ResolvedPool>>,
    pub http2: Option<Arc<ResolvedPool>>,
}

impl AppPools {
    /// The pool a request goes to: upgrades to the WebSocket pool, everything else to the
    /// HTTP/2 pool when the application has one, and to the HTTP/1 pool otherwise.
    fn route(&self, is_upgrade: bool) -> Option<&Arc<ResolvedPool>> {
        if is_upgrade {
            self.ws.as_ref()
        } else if self.http2.is_some() {
            self.http2.as_ref()
        } else {
            self.http1.as_ref()
        }
    }
}

/// Pre-resolved pool information cached in context to avoid repeated lookups.
pub struct ResolvedPool {
    pub lb: Arc<lb::RoundRobinPool>,
    pub secure: bool,
    pub verify_hostname: String,
    pub is_http2: bool,
    pub transport: lb::TransportKind,
}

#[derive(Clone)]
pub struct StickySessionConfig {
    pub enabled: bool,
    pub cookie_name: String,
    pub header_name: String,
    pub ttl: Duration,
    pub max_entries: usize,
    pub cookie_secure: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AffinityMapKey {
    app_name: Arc<str>,
    transport: lb::TransportKind,
    affinity_key: String,
}

trait AffinityKeyLookup {
    fn parts(&self) -> (&str, lb::TransportKind, &str);
}

impl AffinityKeyLookup for AffinityMapKey {
    fn parts(&self) -> (&str, lb::TransportKind, &str) {
        (&self.app_name, self.transport, &self.affinity_key)
    }
}

struct AffinityKeyRef<'a>(&'a str, lb::TransportKind, &'a str);

impl AffinityKeyLookup for AffinityKeyRef<'_> {
    fn parts(&self) -> (&str, lb::TransportKind, &str) {
        (self.0, self.1, self.2)
    }
}

impl<'a> Borrow<dyn AffinityKeyLookup + 'a> for AffinityMapKey {
    fn borrow(&self) -> &(dyn AffinityKeyLookup + 'a) {
        self
    }
}

impl PartialEq for dyn AffinityKeyLookup + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.parts() == other.parts()
    }
}

impl Eq for dyn AffinityKeyLookup + '_ {}

impl Hash for dyn AffinityKeyLookup + '_ {
    fn hash<H: Hasher>(&self, state: &mut H) {
        let (app, transport, key) = self.parts();
        app.hash(state);
        transport.hash(state);
        key.hash(state);
    }
}

impl Hash for AffinityMapKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        let (app, transport, key) = self.parts();
        app.hash(state);
        transport.hash(state);
        key.hash(state);
    }
}

#[derive(Debug, Clone)]
struct AffinityEntry {
    backend: SocketAddr,
    expires_at: Instant,
}

/// Candidate entry for bounded max-heap eviction; ordered by `(expires_at, sequence)` so
/// the heap top is the newest among the `overflow` earliest-expiring candidates.
#[derive(Debug, Eq)]
struct EvictionCandidate<'a> {
    expires_at: Instant,
    sequence: u64,
    shard_index: usize,
    key: &'a AffinityMapKey,
}

impl PartialEq for EvictionCandidate<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.expires_at == other.expires_at && self.sequence == other.sequence
    }
}

impl PartialOrd for EvictionCandidate<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for EvictionCandidate<'_> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.expires_at
            .cmp(&other.expires_at)
            .then_with(|| self.sequence.cmp(&other.sequence))
    }
}

struct StickyShardInner {
    entries: HashMap<AffinityMapKey, AffinityEntry>,
    lookups: u64,
    inserts: u64,
}

// Pad each shard to its own cache line to prevent false sharing across worker threads.
#[repr(align(128))]
struct StickyShard {
    inner: Mutex<StickyShardInner>,
}

struct StickySessionState {
    config: StickySessionConfig,
    header_name: Option<http::HeaderName>,
    cookie_prefix: String,
    cookie_suffix: String,
    key_seed_hex: String,
    shards: Box<[StickyShard]>,
    entry_count: AtomicUsize,
    sweep_cursor: AtomicUsize,
    cleanup_running: AtomicBool,
    key_counter: AtomicU64,
}

const STICKY_SHARD_COUNT: usize = 64;
const _: () = assert!(STICKY_SHARD_COUNT.is_power_of_two());
const MAX_AFFINITY_KEY_LEN: usize = 256;
const SHARD_SWEEP_INTERVAL: u64 = 128;
const LOOKUP_SWEEP_INTERVAL: u64 = 512;
const MAX_EVICTION_SLACK: usize = 256;

#[allow(dead_code)]
pub struct Router {
    config: ArcSwap<RouterConfig>,
    sticky: Option<Arc<StickySessionState>>,
    limits: options::ProxyLimitsOptionsParsed,
    timeouts: options::ProxyTimeoutOptionsParsed,
    health: Option<options::ProxyHealthOptionsParsed>,
    health_status: HealthStatusCell,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HealthStatus {
    pub healthy: bool,
    pub ready: bool,
}

/// Both flags live in one atomic so a probe never observes half of an update.
struct HealthStatusCell(AtomicU8);

const HEALTHY_BIT: u8 = 1;
const READY_BIT: u8 = 2;

impl HealthStatusCell {
    // The process is alive once it can answer, but nothing is ready until the owner says so.
    fn new() -> Self {
        Self(AtomicU8::new(HEALTHY_BIT))
    }

    fn load(&self) -> HealthStatus {
        let bits = self.0.load(Ordering::Acquire);
        HealthStatus {
            healthy: bits & HEALTHY_BIT != 0,
            ready: bits & READY_BIT != 0,
        }
    }

    fn store(&self, status: HealthStatus) {
        let mut bits = 0;
        if status.healthy {
            bits |= HEALTHY_BIT;
        }
        if status.ready {
            bits |= READY_BIT;
        }
        self.0.store(bits, Ordering::Release);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HealthProbe {
    Health,
    Ready,
}

impl Router {
    #[allow(dead_code)]
    pub fn new(
        config: RouterConfig,
        sticky_config: StickySessionConfig,
        limits: options::ProxyLimitsOptionsParsed,
        timeouts: options::ProxyTimeoutOptionsParsed,
        health: Option<options::ProxyHealthOptionsParsed>,
    ) -> Self {
        let sticky = if sticky_config.enabled {
            Some(Arc::new(StickySessionState::new(sticky_config)))
        } else {
            None
        };

        Self {
            config: ArcSwap::from_pointee(config),
            sticky,
            limits,
            timeouts,
            health,
            health_status: HealthStatusCell::new(),
        }
    }

    #[allow(dead_code)]
    pub fn update(&self, config: RouterConfig) {
        self.config.store(Arc::new(config));
    }

    pub fn set_health(&self, status: HealthStatus) {
        self.health_status.store(status);
    }

    fn match_health_probe(&self, path: &str) -> Option<HealthProbe> {
        let health = self.health.as_ref()?;
        if path == health.health_path {
            Some(HealthProbe::Health)
        } else if path == health.ready_path {
            Some(HealthProbe::Ready)
        } else {
            None
        }
    }
}

#[derive(Clone)]
struct ResolvedRoute {
    app_idx: usize,
    path_rewrite_segment: Option<Arc<str>>,
}

fn resolve_route_lazy<'a>(
    config: &RouterConfig,
    host: impl FnOnce() -> Option<Cow<'a, str>>,
    path_first_segment: impl FnOnce() -> Option<&'a str>,
) -> Option<ResolvedRoute> {
    if !config.subdomain_routes.is_empty()
        && let Some(host) = host()
        && let Some(&app_idx) = config.subdomain_routes.get(host.as_ref())
    {
        return Some(ResolvedRoute {
            app_idx,
            path_rewrite_segment: None,
        });
    }

    if !config.path_routes.is_empty()
        && let Some(seg) = path_first_segment()
        && let Some((app_idx, segment)) = config.path_routes.get(seg)
    {
        return Some(ResolvedRoute {
            app_idx: *app_idx,
            path_rewrite_segment: Some(Arc::clone(segment)),
        });
    }

    config.default_app.map(|app_idx| ResolvedRoute {
        app_idx,
        path_rewrite_segment: None,
    })
}

fn resolve_route(
    config: &RouterConfig,
    host: Option<&str>,
    path_first_segment: Option<&str>,
) -> Option<ResolvedRoute> {
    resolve_route_lazy(config, || host.map(Cow::Borrowed), || path_first_segment)
}

#[derive(Clone)]
pub struct SharedRouter {
    pub router: Arc<Router>,
    // Connection tasks hold the app that holds this, so the runtime outlives them.
    _runtime: Arc<ProxyRuntime>,
}

#[derive(Clone, Default)]
pub struct RouterCtx {
    pub app_idx: Option<usize>,
    pub app_name: Option<Arc<str>>,
    pub path_rewrite_segment: Option<Arc<str>>,
    pub is_upgrade: bool,
    /// Cached pool resolution from request_filter to avoid re-lookup in upstream_peer.
    pub resolved_pool: Option<Arc<ResolvedPool>>,
    pub affinity_key: Option<String>,
    pub should_set_cookie: bool,
    /// The backend whose connect failed; set once, when the request is retried.
    pub failed_peer: Option<PeerAddr>,
    pub failure_hint: Option<FailureHint>,
}

#[derive(Clone, Copy)]
pub enum FailureHint {
    MissingApplication,
    MissingWsPool,
    MissingUpstreamPool,
    UnhealthyUpstream,
}

impl SharedRouter {
    pub fn new(router: Arc<Router>, runtime: Arc<ProxyRuntime>) -> Self {
        Self {
            router,
            _runtime: runtime,
        }
    }
}

#[async_trait::async_trait]
impl ProxyHttp for SharedRouter {
    type CTX = RouterCtx;

    fn new_ctx(&self) -> Self::CTX {
        RouterCtx::default()
    }

    async fn request_filter(&self, session: &mut Session, ctx: &mut Self::CTX) -> Result<bool> {
        let config = self.router.config.load();
        let limits = &self.router.limits;
        let timeouts = &self.router.timeouts;

        if let Some(status) = request_limit_rejection_status(session, limits) {
            return reject_request(session, status, failure_body(status.as_u16())).await;
        }

        apply_downstream_timeouts(session, timeouts);

        // Answered before routing so no application can shadow or receive a probe.
        if let Some(probe) = self
            .router
            .match_health_probe(session.req_header().uri.path())
        {
            let status = self.router.health_status.load();
            return respond_health(session, probe, status).await;
        }

        let Some(resolved_route) = resolve_route_lazy(
            &config,
            || extract_host(session),
            || extract_first_path_segment(session),
        ) else {
            ctx.failure_hint = Some(FailureHint::MissingApplication);
            return Err(Error::explain(
                ErrorType::HTTPStatus(StatusCode::NOT_FOUND.as_u16()),
                "no application matched",
            ));
        };

        let app = &config.apps[resolved_route.app_idx];

        // Checked after routing because applications may override the proxy-wide limit.
        if let Some(limit) = app.max_request_body_bytes
            && request_content_length(session).is_some_and(|n| n > limit)
        {
            let body = format!("Request body exceeds the {limit}-byte limit\n");
            return reject_request(session, StatusCode::PAYLOAD_TOO_LARGE, body.into()).await;
        }

        let is_upgrade = session.is_upgrade_req();
        ctx.app_idx = Some(resolved_route.app_idx);
        ctx.app_name = Some(Arc::clone(&app.name));
        ctx.path_rewrite_segment = resolved_route.path_rewrite_segment;
        ctx.is_upgrade = is_upgrade;

        // Pre-resolve the pool to avoid repeated lookups in upstream_peer.
        let Some(resolved_pool) = app.pools.route(is_upgrade) else {
            // Deterministic behavior: Upgrade/WebSocket must go to a ws pool.
            if is_upgrade {
                ctx.failure_hint = Some(FailureHint::MissingWsPool);
                return Err(Error::explain(
                    ErrorType::HTTPStatus(StatusCode::SERVICE_UNAVAILABLE.as_u16()),
                    "no ws pool available for upgrade request",
                ));
            }
            ctx.failure_hint = Some(FailureHint::MissingUpstreamPool);
            return Err(Error::explain(
                ErrorType::HTTPStatus(StatusCode::SERVICE_UNAVAILABLE.as_u16()),
                "no upstream pool resolved",
            ));
        };
        ctx.resolved_pool = Some(Arc::clone(resolved_pool));

        if let Some(sticky) = self.router.sticky.as_ref() {
            let affinity_key = extract_cookie_value(session, &sticky.config.cookie_name)
                .or_else(|| {
                    sticky
                        .header_name
                        .as_ref()
                        .and_then(|name| extract_header_value(session, name))
                })
                .unwrap_or_else(|| sticky.generate_affinity_key());

            ctx.affinity_key = Some(affinity_key);
            // Always refresh cookie for sliding expiration.
            ctx.should_set_cookie = true;
        }

        Ok(false)
    }

    async fn upstream_peer(
        &self,
        _session: &mut Session,
        ctx: &mut Self::CTX,
    ) -> Result<Box<HttpPeer>> {
        // The first connect can outlast its pool: when the last upstream goes and then one is
        // added, the application gets a new pool, possibly on another HTTP transport. A retry
        // is therefore routed again, and fails as a connect error when no pool is left.
        if ctx.failed_peer.is_some() {
            let config = self.router.config.load();
            ctx.resolved_pool = ctx
                .app_idx
                .and_then(|idx| config.apps.get(idx))
                .and_then(|app| app.pools.route(ctx.is_upgrade))
                .cloned();
            if ctx.resolved_pool.is_none() {
                return Err(no_retry_upstream());
            }
        }

        // Use pre-resolved pool from request_filter when available.
        let Some(resolved) = ctx.resolved_pool.as_ref() else {
            ctx.failure_hint = Some(FailureHint::MissingUpstreamPool);
            // Fallback: no pool was resolved (no app matched or no pools configured)
            return Err(Error::explain(
                ErrorType::HTTPStatus(StatusCode::SERVICE_UNAVAILABLE.as_u16()),
                "no upstream pool resolved",
            ));
        };

        let sticky_target = match (
            self.router.sticky.as_ref(),
            ctx.app_name.as_ref(),
            ctx.affinity_key.as_deref(),
        ) {
            (Some(sticky), Some(app_name), Some(affinity_key)) => {
                Some((sticky, app_name, affinity_key))
            }
            _ => None,
        };

        // A retry never goes back to the backend that refused it, even when a concurrent
        // request with the same affinity key has bound it again meanwhile.
        let failed_peer = ctx.failed_peer.as_ref();
        // The pool's load balancer is long-lived, so this sees current membership and health.
        let mapped = sticky_target.and_then(|(sticky, app_name, affinity_key)| {
            sticky.lookup(app_name, resolved.transport, affinity_key, |addr| {
                let backend = lb::backend(addr);
                let ready = resolved.lb.backends().ready(&backend);
                usable(&backend.addr, ready, failed_peer)
            })
        });

        let selected_addr = if let Some(mapped) = mapped {
            mapped
        } else {
            let Some(backend) = select_backend(&resolved.lb, failed_peer) else {
                if failed_peer.is_some() {
                    return Err(no_retry_upstream());
                }
                ctx.failure_hint = Some(FailureHint::UnhealthyUpstream);
                return Err(Error::explain(
                    ErrorType::HTTPStatus(StatusCode::SERVICE_UNAVAILABLE.as_u16()),
                    "no healthy upstreams available",
                ));
            };

            if let Some((sticky, app_name, affinity_key)) = sticky_target {
                sticky.bind(app_name, resolved.transport, affinity_key, backend);
            }
            backend
        };

        let mut peer = HttpPeer::new(
            selected_addr,
            resolved.secure,
            resolved.verify_hostname.clone(),
        );
        apply_upstream_timeouts(&mut peer, &self.router.timeouts);
        // For plaintext HTTP/2 upstreams (h2c), Pingora needs the peer's min HTTP version to be 2,
        // otherwise it will assume HTTP/1.1 when no ALPN is present. Pingora defaults
        // `max_h2_streams` to 1, which disables upstream H2 multiplexing unless raised.
        if resolved.is_http2 {
            peer.options.set_http_version(2, 2);
            peer.options.max_h2_streams = MAX_UPSTREAM_H2_STREAMS;
        } else {
            peer.options.set_http_version(1, 1);
        }

        Ok(Box::new(peer))
    }

    async fn response_filter(
        &self,
        _session: &mut Session,
        upstream_response: &mut ResponseHeader,
        ctx: &mut Self::CTX,
    ) -> Result<()> {
        let (Some(sticky), Some(affinity_key)) =
            (self.router.sticky.as_ref(), ctx.affinity_key.as_deref())
        else {
            return Ok(());
        };

        if !ctx.should_set_cookie {
            return Ok(());
        }

        upstream_response
            .append_header(header::SET_COOKIE, sticky.cookie_header_value(affinity_key))
            .map_err(|e| {
                Error::because(
                    ErrorType::InternalError,
                    "failed to append sticky session cookie",
                    e,
                )
            })?;

        Ok(())
    }

    async fn fail_to_proxy(
        &self,
        session: &mut Session,
        e: &Error,
        ctx: &mut Self::CTX,
    ) -> FailToProxy {
        let code = failure_status(ctx.failure_hint, e);

        if code > 0 {
            write_proxy_error_response(session, code, failure_body(code))
                .await
                .unwrap_or_else(|err| {
                    log::error!("failed to send error response to downstream: {err}");
                });
        }

        FailToProxy {
            error_code: code,
            can_reuse_downstream: false,
        }
    }

    fn fail_to_connect(
        &self,
        _session: &mut Session,
        peer: &HttpPeer,
        ctx: &mut Self::CTX,
        mut e: Box<Error>,
    ) -> Box<Error> {
        // The pool this attempt selected from: a retry may have been routed to another
        // transport than the first attempt.
        if let (Some(sticky), Some(app_name), Some(resolved), Some(affinity_key)) = (
            self.router.sticky.as_ref(),
            ctx.app_name.as_deref(),
            ctx.resolved_pool.as_ref(),
            ctx.affinity_key.as_deref(),
        ) {
            sticky.unbind(app_name, resolved.transport, affinity_key, peer.address());
        }

        // Nothing reached the upstream, so any request, whatever its method or body, can be
        // retried once; `upstream_peer` then picks another backend.
        if ctx.failed_peer.is_none() {
            ctx.failed_peer = Some(peer.address().clone());
            e.set_retry(true);
        }

        e
    }

    async fn upstream_request_filter(
        &self,
        _session: &mut Session,
        upstream_request: &mut RequestHeader,
        ctx: &mut Self::CTX,
    ) -> Result<()> {
        join_cookies(upstream_request)?;

        let Some(seg) = ctx.path_rewrite_segment.as_deref() else {
            return Ok(());
        };

        let Some(path_and_query) = upstream_request.uri.path_and_query().map(|pq| pq.as_str())
        else {
            return Ok(());
        };

        let Some(new_path_and_query) = strip_first_path_segment(path_and_query, seg) else {
            return Ok(());
        };

        // The rest of the URI stays: it holds the only copy of an HTTP/2 client's authority.
        let mut parts = upstream_request.uri.clone().into_parts();
        parts.path_and_query = Some(
            new_path_and_query
                .parse()
                .explain_err(ErrorType::InternalError, |e| {
                    format!("failed to rewrite upstream path: {e}")
                })?,
        );
        let uri = Uri::from_parts(parts).map_err(|e| {
            Error::because(
                ErrorType::InternalError,
                "failed to rewrite upstream uri",
                e,
            )
        })?;

        upstream_request.set_uri(uri);
        Ok(())
    }
}

/// HTTP/2 clients may split cookies over several headers, which have to be joined again before
/// they reach anything but HTTP/2 (RFC 9113 section 8.2.3). HTTP/2 upstreams accept both forms.
fn join_cookies(request: &mut RequestHeader) -> Result<()> {
    let mut cookies = request.headers.get_all(header::COOKIE).iter();
    let (Some(first), Some(second)) = (cookies.next(), cookies.next()) else {
        return Ok(());
    };

    let mut joined = first.as_bytes().to_vec();
    for cookie in std::iter::once(second).chain(cookies) {
        joined.extend_from_slice(b"; ");
        joined.extend_from_slice(cookie.as_bytes());
    }
    request.insert_header(header::COOKIE, joined)
}

/// Whether a request may go to the pool member at `addr`: it is healthy, and a retry never
/// goes back to the upstream whose connect just failed.
fn usable(addr: &PeerAddr, ready: bool, failed_peer: Option<&PeerAddr>) -> bool {
    ready && failed_peer.is_none_or(|failed| addr != failed)
}

/// Selects a healthy backend other than `failed_peer`, finding one whenever one exists.
fn select_backend(lb: &lb::RoundRobinPool, failed_peer: Option<&PeerAddr>) -> Option<SocketAddr> {
    lb.select_with(|backend, ready| usable(&backend.addr, ready, failed_peer))
}

/// Retrying a failed connect with no other backend left keeps the 502.
fn no_retry_upstream() -> Box<Error> {
    Error::explain(
        ErrorType::ConnectError,
        "no other healthy upstream to retry on",
    )
    .into_up()
}

impl StickySessionState {
    fn new(config: StickySessionConfig) -> Self {
        let header_name = http::HeaderName::from_bytes(config.header_name.as_bytes()).ok();
        let max_age_seconds = config.ttl.as_secs().max(1);
        let cookie_prefix = format!("{}=", config.cookie_name);
        let cookie_suffix = if config.cookie_secure {
            format!("; Max-Age={max_age_seconds}; Path=/; HttpOnly; SameSite=Lax; Secure")
        } else {
            format!("; Max-Age={max_age_seconds}; Path=/; HttpOnly; SameSite=Lax")
        };
        let seed_nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let key_seed_hex = format!("{seed_nanos:x}");

        let shards = (0..STICKY_SHARD_COUNT)
            .map(|_| StickyShard {
                inner: Mutex::new(StickyShardInner {
                    entries: HashMap::new(),
                    lookups: 0,
                    inserts: 0,
                }),
            })
            .collect::<Vec<_>>()
            .into_boxed_slice();

        Self {
            config,
            header_name,
            cookie_prefix,
            cookie_suffix,
            key_seed_hex,
            shards,
            entry_count: AtomicUsize::new(0),
            sweep_cursor: AtomicUsize::new(0),
            cleanup_running: AtomicBool::new(false),
            key_counter: AtomicU64::new(1),
        }
    }

    /// Amortizes the 64-shard global eviction pass across small bursts above `max_entries`
    /// so steady-state traffic at capacity does not scan every shard on every new bind.
    fn global_cleanup_trigger(&self) -> usize {
        let slack = (self.config.max_entries / 16).min(MAX_EVICTION_SLACK);
        self.config.max_entries.saturating_add(slack)
    }

    fn sub_entry_count(&self, removed: usize) {
        if removed == 0 {
            return;
        }
        let _ = self
            .entry_count
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
                Some(current.saturating_sub(removed))
            });
    }

    /// Non-blocking single-shard expiry sweep rotating across shards so expired entries from
    /// earlier bursts are reclaimed even when traffic settles onto a small set of active keys.
    fn sweep_one_shard_nonblocking(&self, now: Instant) {
        let sweep_idx =
            self.sweep_cursor.fetch_add(1, Ordering::Relaxed) & (STICKY_SHARD_COUNT - 1);
        let Ok(mut shard) = self.shards[sweep_idx].inner.try_lock() else {
            return;
        };
        if shard.entries.is_empty() {
            return;
        }
        let before = shard.entries.len();
        shard.entries.retain(|_, entry| entry.expires_at > now);
        self.sub_entry_count(before - shard.entries.len());
    }

    fn lookup(
        &self,
        app_name: &str,
        transport: lb::TransportKind,
        affinity_key: &str,
        is_usable: impl Fn(SocketAddr) -> bool,
    ) -> Option<SocketAddr> {
        let now = Instant::now();
        let shard_index = self.shard_index(app_name, transport, affinity_key);
        let shard = &self.shards[shard_index];
        let lookup_key = AffinityKeyRef(app_name, transport, affinity_key);

        let (result, run_rotating_sweep) = {
            let mut guard = shard.inner.lock().ok()?;
            guard.lookups = guard.lookups.wrapping_add(1);
            let run_rotating_sweep = guard.lookups.is_multiple_of(LOOKUP_SWEEP_INTERVAL);

            let result = match guard.entries.get_mut(&lookup_key as &dyn AffinityKeyLookup) {
                Some(entry) if entry.expires_at > now && is_usable(entry.backend) => {
                    entry.expires_at = now + self.config.ttl;
                    Some(entry.backend)
                }
                Some(_) => {
                    guard.entries.remove(&lookup_key as &dyn AffinityKeyLookup);
                    self.sub_entry_count(1);
                    None
                }
                None => None,
            };

            (result, run_rotating_sweep)
        };

        if run_rotating_sweep {
            self.sweep_one_shard_nonblocking(now);
        }

        result
    }

    fn bind(
        &self,
        app_name: &Arc<str>,
        transport: lb::TransportKind,
        affinity_key: &str,
        backend: SocketAddr,
    ) {
        let now = Instant::now();
        let shard_index = self.shard_index(app_name, transport, affinity_key);
        let shard = &self.shards[shard_index];
        let expires_at = now + self.config.ttl;
        let lookup_key = AffinityKeyRef(app_name, transport, affinity_key);

        let needs_global_cleanup = {
            let Ok(mut guard) = shard.inner.lock() else {
                return;
            };

            if let Some(existing) = guard.entries.get_mut(&lookup_key as &dyn AffinityKeyLookup) {
                existing.backend = backend;
                existing.expires_at = expires_at;
                return;
            }

            guard.entries.insert(
                AffinityMapKey {
                    app_name: Arc::clone(app_name),
                    transport,
                    affinity_key: affinity_key.to_owned(),
                },
                AffinityEntry {
                    backend,
                    expires_at,
                },
            );

            let mut total = self.entry_count.fetch_add(1, Ordering::Relaxed) + 1;
            guard.inserts = guard.inserts.wrapping_add(1);
            let trigger = self.global_cleanup_trigger();
            let over_trigger = total > trigger;

            // Sweep expired entries in this shard only; avoids locking all 64 shards on routine traffic.
            if guard.inserts.is_multiple_of(SHARD_SWEEP_INTERVAL) || over_trigger {
                let before = guard.entries.len();
                guard.entries.retain(|_, entry| entry.expires_at > now);
                let removed = before - guard.entries.len();
                if removed > 0 {
                    self.sub_entry_count(removed);
                    total = total.saturating_sub(removed);
                }
            }

            total > trigger
        };

        if needs_global_cleanup {
            self.try_cleanup_global(now);
        }
    }

    /// Drops the mapping to `failed`, the upstream a connect just failed to. A mapping that
    /// already points elsewhere stays: another request of the same client got there first and
    /// bound an upstream that works.
    fn unbind(
        &self,
        app_name: &str,
        transport: lb::TransportKind,
        affinity_key: &str,
        failed: &PeerAddr,
    ) {
        let shard_index = self.shard_index(app_name, transport, affinity_key);
        let shard = &self.shards[shard_index];
        let lookup_key = AffinityKeyRef(app_name, transport, affinity_key);

        let Ok(mut guard) = shard.inner.lock() else {
            return;
        };
        if guard
            .entries
            .get(&lookup_key as &dyn AffinityKeyLookup)
            .is_some_and(|entry| failed.as_inet() == Some(&entry.backend))
        {
            guard.entries.remove(&lookup_key as &dyn AffinityKeyLookup);
            self.sub_entry_count(1);
        }
    }

    fn generate_affinity_key(&self) -> String {
        let tick = self.key_counter.fetch_add(1, Ordering::Relaxed);
        let mut buf = [0u8; 16];
        let tick_hex = format_u64_hex(tick, &mut buf);
        let mut out = String::with_capacity(self.key_seed_hex.len() + tick_hex.len());
        out.push_str(&self.key_seed_hex);
        out.push_str(tick_hex);
        out
    }

    fn cookie_header_value(&self, affinity_key: &str) -> String {
        let mut out = String::with_capacity(
            self.cookie_prefix.len() + affinity_key.len() + self.cookie_suffix.len(),
        );
        out.push_str(&self.cookie_prefix);
        out.push_str(affinity_key);
        out.push_str(&self.cookie_suffix);
        out
    }

    fn shard_index(
        &self,
        app_name: &str,
        transport: lb::TransportKind,
        affinity_key: &str,
    ) -> usize {
        let mut hasher = DefaultHasher::new();
        app_name.hash(&mut hasher);
        transport.hash(&mut hasher);
        affinity_key.hash(&mut hasher);
        (hasher.finish() as usize) & (STICKY_SHARD_COUNT - 1)
    }

    /// Runs global eviction only if no other thread is already running it, preventing
    /// multiple workers from piling up on all 64 shard locks simultaneously.
    fn try_cleanup_global(&self, now: Instant) {
        if self
            .cleanup_running
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            return;
        }
        struct ResetGuard<'a>(&'a AtomicBool);
        impl Drop for ResetGuard<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        let _guard = ResetGuard(&self.cleanup_running);
        self.cleanup_global(now);
    }

    fn cleanup_global(&self, now: Instant) {
        let mut shard_guards = self
            .shards
            .iter()
            .filter_map(|shard| shard.inner.lock().ok())
            .collect::<Vec<_>>();

        let mut current_entries = 0usize;
        for shard in &mut shard_guards {
            shard.entries.retain(|_, entry| entry.expires_at > now);
            current_entries += shard.entries.len();
        }

        if current_entries <= self.config.max_entries {
            self.entry_count.store(current_entries, Ordering::Relaxed);
            return;
        }

        let overflow = current_entries - self.config.max_entries;

        // Collect only the `overflow` earliest-expiring keys without cloning non-evicted keys.
        let victims: Vec<(usize, AffinityMapKey)> = if overflow == 1 {
            let mut oldest: Option<(Instant, usize, &AffinityMapKey)> = None;
            for (shard_index, shard) in shard_guards.iter().enumerate() {
                for (key, entry) in shard.entries.iter() {
                    if oldest
                        .as_ref()
                        .is_none_or(|(best_exp, _, _)| entry.expires_at < *best_exp)
                    {
                        oldest = Some((entry.expires_at, shard_index, key));
                    }
                }
            }
            oldest
                .into_iter()
                .map(|(_, shard_index, key)| (shard_index, key.clone()))
                .collect()
        } else {
            let mut heap: BinaryHeap<EvictionCandidate<'_>> = BinaryHeap::with_capacity(overflow);
            let mut sequence = 0u64;
            for (shard_index, shard) in shard_guards.iter().enumerate() {
                for (key, entry) in shard.entries.iter() {
                    let candidate = EvictionCandidate {
                        expires_at: entry.expires_at,
                        sequence,
                        shard_index,
                        key,
                    };
                    sequence += 1;

                    if heap.len() < overflow {
                        heap.push(candidate);
                    } else if let Some(mut top) = heap.peek_mut()
                        && candidate < *top
                    {
                        *top = candidate;
                    }
                }
            }
            heap.into_iter()
                .map(|c| (c.shard_index, c.key.clone()))
                .collect()
        };

        let mut removed = 0usize;
        for (shard_index, key) in victims {
            if let Some(shard) = shard_guards.get_mut(shard_index)
                && shard.entries.remove(&key).is_some()
            {
                removed += 1;
            }
        }

        self.entry_count
            .store(current_entries.saturating_sub(removed), Ordering::Relaxed);
    }
}

fn format_u64_hex(mut value: u64, buf: &mut [u8; 16]) -> &str {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut index = buf.len();
    loop {
        index -= 1;
        buf[index] = HEX[(value & 0xf) as usize];
        value >>= 4;
        if value == 0 {
            break;
        }
    }
    std::str::from_utf8(&buf[index..]).expect("hex digits are ASCII")
}

fn extract_first_path_segment(session: &Session) -> Option<&str> {
    let trimmed = session.req_header().uri.path().trim_start_matches('/');
    if trimmed.is_empty() {
        None
    } else {
        trimmed.split('/').next()
    }
}

// Missing upstreams are expected to be a short restart gap, so clients should come back soon.
const NO_UPSTREAM_RETRY_AFTER_SECONDS: &str = "1";

// Bounds how long a rejected upload can keep a connection open.
const ERROR_RESPONSE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

fn failure_status(hint: Option<FailureHint>, e: &Error) -> u16 {
    match hint {
        Some(FailureHint::MissingApplication) => StatusCode::NOT_FOUND.as_u16(),
        Some(
            FailureHint::MissingWsPool
            | FailureHint::MissingUpstreamPool
            | FailureHint::UnhealthyUpstream,
        ) => StatusCode::SERVICE_UNAVAILABLE.as_u16(),
        // Overriding `fail_to_proxy` replaces Pingora's source-based mapping, so it is kept
        // here; otherwise refused or reset upstream connections surface as a bare 500.
        None => match (e.etype(), e.esource()) {
            (ErrorType::HTTPStatus(status), _) => *status,
            (_, ErrorSource::Upstream) => StatusCode::BAD_GATEWAY.as_u16(),
            (
                ErrorType::WriteError | ErrorType::ReadError | ErrorType::ConnectionClosed,
                ErrorSource::Downstream,
            ) => 0,
            (_, ErrorSource::Downstream) => StatusCode::BAD_REQUEST.as_u16(),
            (_, ErrorSource::Internal | ErrorSource::Unset) => {
                StatusCode::INTERNAL_SERVER_ERROR.as_u16()
            }
        },
    }
}

// Proxy-generated responses carry a body so clients can tell them apart from
// application errors.
fn failure_body(code: u16) -> Cow<'static, str> {
    match StatusCode::from_u16(code) {
        Ok(StatusCode::NOT_FOUND) => "No application matched\n".into(),
        Ok(StatusCode::BAD_GATEWAY) => "Upstream request failed\n".into(),
        Ok(StatusCode::SERVICE_UNAVAILABLE) => "No upstream available\n".into(),
        Ok(status) => format!("{}\n", status.canonical_reason().unwrap_or("Proxy error")).into(),
        Err(_) => "Proxy error\n".into(),
    }
}

/// The proxy cannot know the application's CORS policy, so it echoes the request origin.
/// Otherwise browsers hide proxy errors behind an opaque network error. The bodies are
/// fixed text with no user data, so exposing them to any origin, even with
/// credentials, leaks nothing.
fn proxy_error_response(
    code: u16,
    body: Cow<'static, str>,
    origin: Option<&http::HeaderValue>,
    is_head: bool,
) -> Result<(ResponseHeader, Bytes)> {
    let retry_after = code == StatusCode::SERVICE_UNAVAILABLE.as_u16();

    let mut resp = ServerSession::generate_error(code);
    resp.insert_header(header::CONTENT_TYPE, "text/plain; charset=utf-8")?;
    resp.set_content_length(body.len())?;
    if retry_after {
        resp.insert_header(header::RETRY_AFTER, NO_UPSTREAM_RETRY_AFTER_SECONDS)?;
    }
    if let Some(origin) = origin {
        resp.insert_header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone())?;
        resp.insert_header(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, "true")?;
        resp.insert_header(header::VARY, "Origin")?;
        if retry_after {
            resp.insert_header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "Retry-After")?;
        }
    }

    // Pingora's HTTP/2 writer does not drop bodies for HEAD like its HTTP/1 writer does.
    let body = match body {
        _ if is_head => Bytes::new(),
        Cow::Borrowed(body) => Bytes::from_static(body.as_bytes()),
        Cow::Owned(body) => Bytes::from(body),
    };
    Ok((resp, body))
}

async fn write_proxy_error_response(
    session: &mut Session,
    code: u16,
    body: Cow<'static, str>,
) -> Result<()> {
    let req = session.req_header();
    let (resp, body) = proxy_error_response(
        code,
        body,
        req.headers.get(header::ORIGIN),
        req.method == http::Method::HEAD,
    )?;
    write_error_and_drain(session, resp, body).await
}

async fn write_error_and_drain(
    session: &mut Session,
    resp: ResponseHeader,
    body: Bytes,
) -> Result<()> {
    // Also disables keep-alive: the unread request body leaves the connection unusable.
    session
        .as_downstream_mut()
        .write_error_response(resp, body)
        .await?;

    // Closing an HTTP/1 connection over unread upload bytes makes the kernel reset it, and
    // clients still sending (e.g. fetch) then lose the response. Discarding the rest of the
    // body for a bounded time lets them read it first. HTTP/2 ends the stream on its own.
    let downstream = session.as_downstream_mut();
    if downstream.as_http1().is_some() {
        downstream.set_total_drain_timeout(Some(ERROR_RESPONSE_DRAIN_TIMEOUT));
        // Timeout or EOF is expected once the client reacts to the response.
        let _ = downstream.drain_request_body().await;
    }
    Ok(())
}

fn health_response(
    probe: HealthProbe,
    status: HealthStatus,
    method: &http::Method,
) -> Result<(ResponseHeader, Bytes)> {
    let is_head = method == http::Method::HEAD;
    let (code, body_bytes): (StatusCode, &'static [u8]) = if method != http::Method::GET && !is_head
    {
        (
            StatusCode::METHOD_NOT_ALLOWED,
            br#"{"ok":false,"error":"Method not allowed"}"#,
        )
    } else {
        let ok = match probe {
            HealthProbe::Health => status.healthy,
            HealthProbe::Ready => status.ready,
        };
        let code = if ok {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        };
        // Probes are public on the proxy port, so the body carries no internal detail.
        let body: &'static [u8] = match (ok, status.healthy, status.ready) {
            (true, true, true) => br#"{"ok":true,"healthy":true,"ready":true}"#,
            (true, true, false) => br#"{"ok":true,"healthy":true,"ready":false}"#,
            (true, false, true) => br#"{"ok":true,"healthy":false,"ready":true}"#,
            (true, false, false) => br#"{"ok":true,"healthy":false,"ready":false}"#,
            (false, true, true) => br#"{"ok":false,"healthy":true,"ready":true}"#,
            (false, true, false) => br#"{"ok":false,"healthy":true,"ready":false}"#,
            (false, false, true) => br#"{"ok":false,"healthy":false,"ready":true}"#,
            (false, false, false) => br#"{"ok":false,"healthy":false,"ready":false}"#,
        };
        (code, body)
    };

    let mut resp = ResponseHeader::build(code, Some(4))?;
    resp.insert_header(header::CONTENT_TYPE, "application/json; charset=utf-8")?;
    resp.insert_header(header::CACHE_CONTROL, "no-store")?;
    resp.set_content_length(body_bytes.len())?;
    if code == StatusCode::METHOD_NOT_ALLOWED {
        resp.insert_header(header::ALLOW, "GET, HEAD")?;
    }

    // Pingora's HTTP/2 writer does not drop bodies for HEAD like its HTTP/1 writer does.
    let body = if is_head {
        Bytes::new()
    } else {
        Bytes::from_static(body_bytes)
    };
    Ok((resp, body))
}

async fn respond_health(
    session: &mut Session,
    probe: HealthProbe,
    status: HealthStatus,
) -> Result<bool> {
    let (resp, body) = health_response(probe, status, &session.req_header().method)?;
    if resp.status == StatusCode::METHOD_NOT_ALLOWED {
        write_error_and_drain(session, resp, body).await?;
        return Ok(true);
    }

    session
        .write_response_header(Box::new(resp), body.is_empty())
        .await?;
    if !body.is_empty() {
        session.write_response_body(Some(body), true).await?;
    }
    Ok(true)
}

async fn reject_request(
    session: &mut Session,
    status: StatusCode,
    body: Cow<'static, str>,
) -> Result<bool> {
    write_proxy_error_response(session, status.as_u16(), body).await?;
    Ok(true)
}

fn request_content_length(session: &Session) -> Option<u64> {
    session
        .req_header()
        .headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
}

/// Computes the exact byte length of `http_req_header_to_wire`'s request line and trailing CRLF
/// so non-HTTP/1 (e.g. HTTP/2) requests avoid allocating and serializing headers just to check size.
fn h1_wire_request_line_and_end_len(req: &RequestHeader) -> usize {
    let version_len = match req.version {
        http::Version::HTTP_2 => 6, // "HTTP/2"
        _ => 8,                     // "HTTP/0.9", "HTTP/1.0", "HTTP/1.1"
    };
    // "<method> <raw_path> <version>\r\n" + trailing "\r\n"
    req.method.as_str().len() + 1 + req.raw_path().len() + 1 + version_len + 2 + 2
}

fn request_limit_rejection_status(
    session: &Session,
    limits: &options::ProxyLimitsOptionsParsed,
) -> Option<StatusCode> {
    let req = session.req_header();

    if let Some(limit) = limits.max_uri_bytes
        && req.raw_path().len() > limit
    {
        return Some(StatusCode::URI_TOO_LONG);
    }

    if let Some(limit) = limits.max_request_headers
        && req.headers.len() > limit
    {
        return Some(StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE);
    }

    let check_total_without_raw = limits.max_request_header_bytes.is_some()
        && session.downstream_session.as_http1().is_none();

    if limits.max_single_header_bytes.is_some() || check_total_without_raw {
        let mut total_bytes = if check_total_without_raw {
            h1_wire_request_line_and_end_len(req)
        } else {
            0
        };

        for (name, value) in &req.headers {
            let name_len = name.as_str().len();
            let value_len = value.as_bytes().len();
            if let Some(single_limit) = limits.max_single_header_bytes
                && name_len + value_len > single_limit
            {
                return Some(StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE);
            }
            if check_total_without_raw {
                // Matches Pingora's `header_to_h1_wire`: "<name>: <value>\r\n"
                total_bytes += name_len + 2 + value_len + 2;
                if let Some(total_limit) = limits.max_request_header_bytes
                    && total_bytes > total_limit
                {
                    return Some(StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE);
                }
            }
        }

        if check_total_without_raw
            && let Some(total_limit) = limits.max_request_header_bytes
            && total_bytes > total_limit
        {
            return Some(StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE);
        }
    }

    if !check_total_without_raw
        && let Some(limit) = limits.max_request_header_bytes
        && session.downstream_session.to_h1_raw().len() > limit
    {
        return Some(StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE);
    }

    None
}

fn apply_downstream_timeouts(session: &mut Session, timeouts: &options::ProxyTimeoutOptionsParsed) {
    session
        .downstream_session
        .set_read_timeout(Some(duration_ms(timeouts.downstream_body_idle_timeout_ms)));
    session
        .downstream_session
        .set_keepalive(Some(timeouts.downstream_keep_alive_timeout_seconds as u64));
}

fn apply_upstream_timeouts(peer: &mut HttpPeer, timeouts: &options::ProxyTimeoutOptionsParsed) {
    let upstream_connect = duration_ms(timeouts.upstream_connect_timeout_ms);
    peer.options.connection_timeout = Some(upstream_connect);
    peer.options.total_connection_timeout = Some(upstream_connect);
    peer.options.read_timeout = Some(duration_ms(timeouts.upstream_read_timeout_ms));
    peer.options.write_timeout = Some(duration_ms(timeouts.upstream_write_timeout_ms));
}

fn duration_ms(value: u32) -> Duration {
    Duration::from_millis(value as u64)
}

fn extract_host(session: &Session) -> Option<Cow<'_, str>> {
    let req = session.req_header();
    // HTTP/2 clients usually send `:authority`, which Pingora keeps in the URI, and no `Host`.
    let host_str = req
        .headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .or_else(|| req.uri.authority().map(|authority| authority.as_str()))?;

    let host_without_port = strip_port_str(host_str);

    // Only allocate if lowercase conversion is needed
    if host_without_port.bytes().any(|b| b.is_ascii_uppercase()) {
        Some(Cow::Owned(host_without_port.to_ascii_lowercase()))
    } else {
        Some(Cow::Borrowed(host_without_port))
    }
}

fn extract_cookie_value(session: &Session, cookie_name: &str) -> Option<String> {
    // HTTP/2 clients may split cookies over several headers.
    let mut pairs = session
        .req_header()
        .headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|raw| raw.split(';'));

    pairs.find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        if name == cookie_name {
            let value = value.trim();
            if is_cookie_safe_affinity_key(value) {
                Some(value.to_string())
            } else {
                None
            }
        } else {
            None
        }
    })
}

fn extract_header_value(session: &Session, header_name: &http::HeaderName) -> Option<String> {
    let value = session
        .req_header()
        .headers
        .get(header_name)
        .and_then(|v| v.to_str().ok())?
        .trim();

    if is_cookie_safe_affinity_key(value) {
        Some(value.to_string())
    } else {
        None
    }
}

fn is_cookie_safe_affinity_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_AFFINITY_KEY_LEN
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn strip_first_path_segment<'a>(path_and_query: &'a str, segment: &str) -> Option<Cow<'a, str>> {
    let prefix_len = segment.len() + 1; // "/{segment}".len()

    // Check if path matches "/{segment}" exactly or starts with "/{segment}/" or "/{segment}?"
    if !path_and_query.starts_with('/') || path_and_query.len() < prefix_len {
        return None;
    }

    if !path_and_query[1..].starts_with(segment) {
        return None;
    }

    let remainder = &path_and_query[prefix_len..];
    if remainder.is_empty() {
        // path_and_query == "/{segment}"
        Some(Cow::Borrowed("/"))
    } else if remainder.starts_with('/') {
        // "/{segment}/..." (with or without query) is already a contiguous slice.
        Some(Cow::Borrowed(remainder))
    } else if remainder.starts_with('?') {
        // "/{segment}?query" needs a leading '/'.
        let mut out = String::with_capacity(1 + remainder.len());
        out.push('/');
        out.push_str(remainder);
        Some(Cow::Owned(out))
    } else {
        // "/{segment}xyz" - not a boundary match
        None
    }
}

/// Strip port from host string, returning a slice (zero allocation).
fn strip_port_str(host: &str) -> &str {
    // "example.com:3000" => "example.com"
    // "[::1]:3000" => "[::1]"
    if let Some(stripped) = host.strip_prefix('[') {
        // IPv6 address: find closing bracket
        if let Some(end) = stripped.find(']') {
            return &host[..end + 2]; // Include brackets: "[" + content + "]"
        }
        return host;
    }

    match host.rsplit_once(':') {
        Some((h, port)) if !h.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => host,
    }
}

#[doc(hidden)]
pub mod bench {
    use std::collections::HashSet;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use std::sync::Arc;
    use std::time::Duration;

    pub use super::{AppEntry, AppPools, RouterConfig};
    use super::{StickySessionConfig, StickySessionState, resolve_route};
    use crate::lb;

    const BACKEND: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 3000);

    pub struct BenchStickySessions {
        state: StickySessionState,
        app_name: Arc<str>,
        allowed_backends: HashSet<SocketAddr>,
    }

    impl BenchStickySessions {
        pub fn new(max_entries: usize) -> Self {
            let allowed_backends = HashSet::from([BACKEND]);

            Self {
                state: StickySessionState::new(StickySessionConfig {
                    enabled: true,
                    cookie_name: "nmt_affinity".to_string(),
                    header_name: "x-nmt-affinity-key".to_string(),
                    ttl: Duration::from_secs(600),
                    max_entries,
                    cookie_secure: false,
                }),
                app_name: Arc::from("app"),
                allowed_backends,
            }
        }

        pub fn bind(&self, affinity_key: &str) {
            self.state.bind(
                &self.app_name,
                lb::TransportKind::Http1,
                affinity_key,
                BACKEND,
            );
        }

        pub fn lookup(&self, affinity_key: &str) -> Option<SocketAddr> {
            self.state
                .lookup("app", lb::TransportKind::Http1, affinity_key, |backend| {
                    self.allowed_backends.contains(&backend)
                })
        }

        pub fn generate_affinity_key(&self) -> String {
            self.state.generate_affinity_key()
        }
    }

    pub fn resolve_route_for_bench(
        config: &RouterConfig,
        host: Option<&str>,
        path_first_segment: Option<&str>,
    ) -> Option<(usize, Option<Arc<str>>)> {
        resolve_route(config, host, path_first_segment)
            .map(|route| (route.app_idx, route.path_rewrite_segment))
    }

    pub fn strip_first_path_segment_for_bench<'a>(
        path_and_query: &'a str,
        segment: &str,
    ) -> Option<std::borrow::Cow<'a, str>> {
        super::strip_first_path_segment(path_and_query, segment)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AffinityEntry, AffinityMapKey, AppEntry, AppPools, FailureHint, HealthProbe, HealthStatus,
        HealthStatusCell, StickySessionConfig, StickySessionState, apply_upstream_timeouts,
        failure_body, failure_status, h1_wire_request_line_and_end_len, health_response,
        is_cookie_safe_affinity_key, proxy_error_response, resolve_route, select_backend,
        strip_first_path_segment,
    };
    use crate::lb::{self, RoundRobinPool, TransportKind};
    use crate::options::ProxyTimeoutOptionsParsed;
    use pingora::http::RequestHeader;
    use pingora::lb::Backend;
    use pingora::lb::health_check::HealthCheck;
    use pingora::protocols::l4::socket::SocketAddr as PeerAddr;
    use pingora::upstreams::peer::HttpPeer;
    use pingora::{Error, ErrorType};
    use std::collections::{BTreeSet, HashMap};
    use std::net::SocketAddr;
    use std::sync::{Arc, Barrier};
    use std::time::{Duration, Instant};

    fn sticky_state(max_entries: usize) -> StickySessionState {
        StickySessionState::new(StickySessionConfig {
            enabled: true,
            cookie_name: "nmt_affinity".to_string(),
            header_name: "x-nmt-affinity-key".to_string(),
            ttl: Duration::from_secs(60),
            max_entries,
            cookie_secure: false,
        })
    }

    fn affinity_key(value: &str) -> AffinityMapKey {
        AffinityMapKey {
            app_name: Arc::from("app"),
            transport: TransportKind::Http1,
            affinity_key: value.to_string(),
        }
    }

    /// Passes only the probe of `healthy`.
    struct OnlyHealthy(SocketAddr);

    #[async_trait::async_trait]
    impl HealthCheck for OnlyHealthy {
        async fn check(&self, target: &Backend) -> pingora::Result<()> {
            if target.addr == PeerAddr::Inet(self.0) {
                Ok(())
            } else {
                Err(Error::new_str("down"))
            }
        }

        fn health_threshold(&self, _success: bool) -> usize {
            1
        }
    }

    #[tokio::test]
    async fn selection_finds_the_only_healthy_backend_among_nine() {
        let addrs = (1..=9)
            .map(|port| SocketAddr::from(([127, 0, 0, 1], port)))
            .collect::<BTreeSet<_>>();
        let healthy = SocketAddr::from(([127, 0, 0, 1], 5));
        let members = lb::Members::default();
        members.set(&addrs);
        let mut pool = RoundRobinPool::new(members);
        pool.set_health_check(Box::new(OnlyHealthy(healthy)));
        pool.update().await.unwrap();
        pool.backends().run_health_check(false).await;

        // Round robin starts each selection one member further, so nine selections start from
        // every member once.
        for _ in 0..addrs.len() {
            assert_eq!(select_backend(&pool, None), Some(healthy));
        }
    }

    #[tokio::test]
    async fn round_robin_distributes_evenly_across_healthy_backends_when_one_is_down() {
        /// Fails only the probe of `down`.
        struct OnlyDown(SocketAddr);

        #[async_trait::async_trait]
        impl HealthCheck for OnlyDown {
            async fn check(&self, target: &Backend) -> pingora::Result<()> {
                if target.addr == PeerAddr::Inet(self.0) {
                    Err(Error::new_str("down"))
                } else {
                    Ok(())
                }
            }

            fn health_threshold(&self, _success: bool) -> usize {
                1
            }
        }

        let down = SocketAddr::from(([127, 0, 0, 1], 1));
        let healthy_b = SocketAddr::from(([127, 0, 0, 1], 2));
        let healthy_c = SocketAddr::from(([127, 0, 0, 1], 3));
        let members = lb::Members::default();
        members.set(&BTreeSet::from([down, healthy_b, healthy_c]));
        let mut pool = RoundRobinPool::new(members);
        pool.set_health_check(Box::new(OnlyDown(down)));
        pool.update().await.unwrap();
        pool.backends().run_health_check(false).await;

        let mut counts = HashMap::new();
        for _ in 0..60 {
            let selected = select_backend(&pool, None).expect("healthy backend");
            *counts.entry(selected).or_insert(0usize) += 1;
        }

        assert_eq!(counts.get(&down), None);
        assert_eq!(counts.get(&healthy_b), Some(&30));
        assert_eq!(counts.get(&healthy_c), Some(&30));
    }

    #[tokio::test]
    async fn concurrent_round_robin_distributes_evenly_after_multiple_down_backends() {
        /// Passes probes only for `healthy_a` and `healthy_b`.
        struct TwoHealthy(SocketAddr, SocketAddr);

        #[async_trait::async_trait]
        impl HealthCheck for TwoHealthy {
            async fn check(&self, target: &Backend) -> pingora::Result<()> {
                if target.addr == PeerAddr::Inet(self.0) || target.addr == PeerAddr::Inet(self.1) {
                    Ok(())
                } else {
                    Err(Error::new_str("down"))
                }
            }

            fn health_threshold(&self, _success: bool) -> usize {
                1
            }
        }

        // Seven down backends immediately followed by two healthy ones.
        let healthy_b = SocketAddr::from(([127, 0, 0, 1], 8));
        let healthy_c = SocketAddr::from(([127, 0, 0, 1], 9));
        let addrs = (1..=9)
            .map(|port| SocketAddr::from(([127, 0, 0, 1], port)))
            .collect::<BTreeSet<_>>();
        let members = lb::Members::default();
        members.set(&addrs);
        let mut pool = RoundRobinPool::new(members);
        pool.set_health_check(Box::new(TwoHealthy(healthy_b, healthy_c)));
        pool.update().await.unwrap();
        pool.backends().run_health_check(false).await;

        let pool = Arc::new(pool);
        let start = Arc::new(Barrier::new(8));
        let threads = (0..8)
            .map(|_| {
                let (pool, start) = (pool.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    let mut b_count = 0usize;
                    let mut c_count = 0usize;
                    for _ in 0..2_000 {
                        match select_backend(&pool, None) {
                            Some(addr) if addr == healthy_b => b_count += 1,
                            Some(addr) if addr == healthy_c => c_count += 1,
                            other => panic!("unexpected backend selection: {other:?}"),
                        }
                    }
                    (b_count, c_count)
                })
            })
            .collect::<Vec<_>>();

        let (total_b, total_c) = threads
            .into_iter()
            .map(|t| t.join().unwrap())
            .fold((0usize, 0usize), |(ab, ac), (b, c)| (ab + b, ac + c));
        assert_eq!(total_b, 8_000);
        assert_eq!(total_c, 8_000);
    }

    #[tokio::test]
    async fn a_retry_never_selects_the_upstream_whose_connect_failed() {
        let failed = SocketAddr::from(([127, 0, 0, 1], 1));
        let other = SocketAddr::from(([127, 0, 0, 1], 2));
        let members = lb::Members::default();
        members.set(&BTreeSet::from([failed, other]));
        let pool = RoundRobinPool::new(members);
        // Both are healthy: nothing but the exclusion keeps a retry off the failed one.
        pool.update().await.unwrap();

        // Round robin alternates, so four selections start from each member twice.
        for _ in 0..4 {
            let selected = select_backend(&pool, Some(&PeerAddr::Inet(failed)));
            assert_eq!(selected, Some(other));
        }
    }

    #[test]
    fn a_failed_connect_drops_only_the_mapping_to_that_upstream() {
        let state = sticky_state(8);
        let app: Arc<str> = Arc::from("app");
        let failed = SocketAddr::from(([127, 0, 0, 1], 1));
        let other = SocketAddr::from(([127, 0, 0, 1], 2));
        let mapped = || state.lookup("app", TransportKind::Http1, "client", |_| true);

        // Another request of this client already moved it to an upstream that works.
        state.bind(&app, TransportKind::Http1, "client", other);
        state.unbind(
            "app",
            TransportKind::Http1,
            "client",
            &PeerAddr::Inet(failed),
        );
        assert_eq!(mapped(), Some(other));

        state.unbind(
            "app",
            TransportKind::Http1,
            "client",
            &PeerAddr::Inet(other),
        );
        assert_eq!(mapped(), None);
    }

    #[tokio::test]
    async fn concurrent_selections_all_find_the_healthy_backend() {
        let healthy = SocketAddr::from(([127, 0, 0, 1], 2));
        let members = lb::Members::default();
        members.set(&BTreeSet::from([
            SocketAddr::from(([127, 0, 0, 1], 1)),
            healthy,
        ]));
        let mut pool = RoundRobinPool::new(members);
        pool.set_health_check(Box::new(OnlyHealthy(healthy)));
        pool.update().await.unwrap();
        pool.backends().run_health_check(false).await;

        let pool = Arc::new(pool);
        let start = Arc::new(Barrier::new(8));
        let threads = (0..8)
            .map(|_| {
                let (pool, start) = (pool.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    (0..20_000)
                        .filter(|_| select_backend(&pool, None).is_none())
                        .count()
                })
            })
            .collect::<Vec<_>>();
        let missed: usize = threads.into_iter().map(|t| t.join().unwrap()).sum();
        assert_eq!(missed, 0);
    }

    #[test]
    fn upstream_timeout_options_map_to_pingora_peer_options() {
        let timeouts = ProxyTimeoutOptionsParsed {
            downstream_header_timeout_ms: 10_000,
            downstream_body_idle_timeout_ms: 60_000,
            upstream_connect_timeout_ms: 1_234,
            upstream_read_timeout_ms: 2_345,
            upstream_write_timeout_ms: 3_456,
            downstream_keep_alive_timeout_seconds: 75,
        };
        let mut peer = HttpPeer::new("127.0.0.1:8080", false, String::new());

        apply_upstream_timeouts(&mut peer, &timeouts);

        assert_eq!(
            peer.options.connection_timeout,
            Some(Duration::from_millis(1_234))
        );
        assert_eq!(
            peer.options.total_connection_timeout,
            Some(Duration::from_millis(1_234))
        );
        assert_eq!(
            peer.options.read_timeout,
            Some(Duration::from_millis(2_345))
        );
        assert_eq!(
            peer.options.write_timeout,
            Some(Duration::from_millis(3_456))
        );
    }

    #[test]
    fn missing_or_unhealthy_upstreams_map_to_503() {
        let err = Error::new(ErrorType::HTTPStatus(503));
        for hint in [
            FailureHint::MissingWsPool,
            FailureHint::MissingUpstreamPool,
            FailureHint::UnhealthyUpstream,
        ] {
            assert_eq!(failure_status(Some(hint), &err), 503);
        }
        assert_eq!(
            failure_status(
                Some(FailureHint::MissingApplication),
                &Error::new(ErrorType::HTTPStatus(404))
            ),
            404
        );
    }

    #[test]
    fn upstream_connection_failures_map_to_502() {
        for etype in [
            ErrorType::ConnectRefused,
            ErrorType::ConnectTimedout,
            ErrorType::ConnectionClosed,
            ErrorType::ReadError,
        ] {
            assert_eq!(failure_status(None, &Error::new(etype).into_up()), 502);
        }
    }

    #[test]
    fn non_upstream_failures_keep_pingora_mapping() {
        assert_eq!(
            failure_status(None, &Error::new(ErrorType::InternalError)),
            500
        );
        assert_eq!(
            failure_status(None, &Error::new(ErrorType::InvalidHTTPHeader).into_down()),
            400
        );
        assert_eq!(
            failure_status(None, &Error::new(ErrorType::ConnectionClosed).into_down()),
            0
        );
    }

    #[test]
    fn proxy_error_responses_carry_body_and_retry_hint() {
        let (resp, body) =
            proxy_error_response(503, failure_body(503), None, false).expect("503 response");
        assert_eq!(resp.status.as_u16(), 503);
        assert_eq!(body, "No upstream available\n");
        assert_eq!(resp.headers.get("retry-after").unwrap(), "1");
        assert_eq!(
            resp.headers.get("content-type").unwrap(),
            "text/plain; charset=utf-8"
        );
        assert_eq!(
            resp.headers.get("content-length").unwrap(),
            body.len().to_string().as_str()
        );
        assert!(resp.headers.get("access-control-allow-origin").is_none());

        let (resp, body) =
            proxy_error_response(502, failure_body(502), None, false).expect("502 response");
        assert_eq!(resp.status.as_u16(), 502);
        assert_eq!(body, "Upstream request failed\n");
        assert!(resp.headers.get("retry-after").is_none());

        assert_eq!(failure_body(404), "No application matched\n");
        assert_eq!(failure_body(414), "URI Too Long\n");
    }

    #[test]
    fn proxy_error_responses_echo_request_origin() {
        let origin = http::HeaderValue::from_static("http://client.example");
        let (resp, _) = proxy_error_response(413, "too large\n".into(), Some(&origin), false)
            .expect("413 response");
        assert_eq!(
            resp.headers.get("access-control-allow-origin").unwrap(),
            "http://client.example"
        );
        assert_eq!(
            resp.headers
                .get("access-control-allow-credentials")
                .unwrap(),
            "true"
        );
        assert_eq!(resp.headers.get("vary").unwrap(), "Origin");
        assert!(resp.headers.get("access-control-expose-headers").is_none());

        let (resp, _) = proxy_error_response(503, failure_body(503), Some(&origin), false)
            .expect("503 response");
        assert_eq!(
            resp.headers.get("access-control-expose-headers").unwrap(),
            "Retry-After"
        );
    }

    #[test]
    fn health_status_starts_healthy_and_not_ready() {
        let cell = HealthStatusCell::new();
        assert_eq!(
            cell.load(),
            HealthStatus {
                healthy: true,
                ready: false
            }
        );

        for healthy in [false, true] {
            for ready in [false, true] {
                let status = HealthStatus { healthy, ready };
                cell.store(status);
                assert_eq!(cell.load(), status);
            }
        }
    }

    #[test]
    fn health_responses_follow_the_probed_flag() {
        let status = HealthStatus {
            healthy: true,
            ready: false,
        };

        let (resp, body) =
            health_response(HealthProbe::Health, status, &http::Method::GET).unwrap();
        assert_eq!(resp.status.as_u16(), 200);
        assert_eq!(
            body.as_ref(),
            br#"{"ok":true,"healthy":true,"ready":false}"#
        );
        assert_eq!(
            resp.headers.get("cache-control").unwrap().to_str().unwrap(),
            "no-store"
        );

        let (resp, body) = health_response(HealthProbe::Ready, status, &http::Method::GET).unwrap();
        assert_eq!(resp.status.as_u16(), 503);
        assert_eq!(
            body.as_ref(),
            br#"{"ok":false,"healthy":true,"ready":false}"#
        );
    }

    #[test]
    fn head_health_responses_keep_headers_without_body() {
        let status = HealthStatus {
            healthy: true,
            ready: true,
        };
        let (resp, body) =
            health_response(HealthProbe::Ready, status, &http::Method::HEAD).unwrap();
        assert_eq!(resp.status.as_u16(), 200);
        assert!(body.is_empty());
        assert_eq!(
            resp.headers
                .get("content-length")
                .unwrap()
                .to_str()
                .unwrap(),
            r#"{"ok":true,"healthy":true,"ready":true}"#.len().to_string()
        );
    }

    #[test]
    fn health_paths_reject_other_methods() {
        let status = HealthStatus {
            healthy: true,
            ready: true,
        };
        let (resp, _) = health_response(HealthProbe::Health, status, &http::Method::POST).unwrap();
        assert_eq!(resp.status.as_u16(), 405);
        assert_eq!(
            resp.headers.get("allow").unwrap().to_str().unwrap(),
            "GET, HEAD"
        );
    }

    #[test]
    fn head_error_responses_keep_headers_without_body() {
        let (resp, body) =
            proxy_error_response(503, failure_body(503), None, true).expect("503 response");
        assert!(body.is_empty());
        assert_eq!(resp.headers.get("retry-after").unwrap(), "1");
        assert_eq!(
            resp.headers.get("content-length").unwrap(),
            "No upstream available\n".len().to_string().as_str()
        );
    }

    fn insert_entry(
        state: &StickySessionState,
        key: AffinityMapKey,
        backend: &str,
        expires_at: Instant,
    ) {
        let shard_index = state.shard_index(&key.app_name, key.transport, &key.affinity_key);
        let mut shard = state.shards[shard_index]
            .inner
            .lock()
            .expect("sticky shard mutex should not be poisoned");
        shard.entries.insert(
            key,
            AffinityEntry {
                backend: backend.parse().expect("socket address"),
                expires_at,
            },
        );
    }

    fn contains_entry(state: &StickySessionState, key: &AffinityMapKey) -> bool {
        let shard_index = state.shard_index(&key.app_name, key.transport, &key.affinity_key);
        state.shards[shard_index]
            .inner
            .lock()
            .expect("sticky shard mutex should not be poisoned")
            .entries
            .contains_key(key)
    }

    fn sticky_entry_count(state: &StickySessionState) -> usize {
        state
            .shards
            .iter()
            .map(|shard| {
                shard
                    .inner
                    .lock()
                    .expect("sticky shard mutex should not be poisoned")
                    .entries
                    .len()
            })
            .sum()
    }

    #[test]
    fn route_resolution_prefers_subdomain_then_path_then_default() {
        let config = super::RouterConfig {
            subdomain_routes: HashMap::from([("app.test".to_string(), 0)]),
            path_routes: HashMap::from([("app".to_string(), (1, Arc::from("app")))]),
            default_app: Some(2),
            apps: vec![
                AppEntry {
                    name: Arc::from("subdomain"),
                    pools: AppPools::default(),
                    max_request_body_bytes: None,
                },
                AppEntry {
                    name: Arc::from("path"),
                    pools: AppPools::default(),
                    max_request_body_bytes: None,
                },
                AppEntry {
                    name: Arc::from("default"),
                    pools: AppPools::default(),
                    max_request_body_bytes: None,
                },
            ]
            .into_boxed_slice(),
        };

        let route =
            resolve_route(&config, Some("app.test"), Some("app")).expect("subdomain should match");
        assert_eq!(config.apps[route.app_idx].name.as_ref(), "subdomain");
        assert_eq!(route.path_rewrite_segment, None);

        let route =
            resolve_route(&config, Some("missing.test"), Some("app")).expect("path should match");
        assert_eq!(config.apps[route.app_idx].name.as_ref(), "path");
        assert_eq!(route.path_rewrite_segment.as_deref(), Some("app"));

        let route = resolve_route(&config, Some("missing.test"), Some("missing"))
            .expect("default should match");
        assert_eq!(config.apps[route.app_idx].name.as_ref(), "default");
        assert_eq!(route.path_rewrite_segment, None);
    }

    #[test]
    fn path_rewrite_strips_exact_segment() {
        assert_eq!(
            strip_first_path_segment("/auth", "auth").as_deref(),
            Some("/")
        );
        assert_eq!(
            strip_first_path_segment("/auth/", "auth").as_deref(),
            Some("/")
        );
        assert_eq!(
            strip_first_path_segment("/auth/login", "auth").as_deref(),
            Some("/login")
        );
    }

    #[test]
    fn path_rewrite_preserves_query_string() {
        assert_eq!(
            strip_first_path_segment("/auth/login?x=1", "auth").as_deref(),
            Some("/login?x=1")
        );
    }

    #[test]
    fn path_rewrite_is_boundary_aware() {
        assert_eq!(strip_first_path_segment("/authz", "auth"), None);
        assert_eq!(strip_first_path_segment("/authz/login", "auth"), None);
        assert_eq!(strip_first_path_segment("/a", "auth"), None);
    }

    #[test]
    fn strip_port_handles_ipv4() {
        use super::strip_port_str;
        assert_eq!(strip_port_str("example.com:3000"), "example.com");
        assert_eq!(strip_port_str("example.com"), "example.com");
        assert_eq!(strip_port_str("127.0.0.1:8080"), "127.0.0.1");
    }

    #[test]
    fn strip_port_handles_ipv6() {
        use super::strip_port_str;
        assert_eq!(strip_port_str("[::1]:3000"), "[::1]");
        assert_eq!(strip_port_str("[::1]"), "[::1]");
        assert_eq!(strip_port_str("[2001:db8::1]:443"), "[2001:db8::1]");
    }

    #[test]
    fn strip_port_edge_cases() {
        use super::strip_port_str;
        // Empty string
        assert_eq!(strip_port_str(""), "");
        // Trailing colon - empty "port" is all digits (vacuously true), so strips
        assert_eq!(strip_port_str("host:"), "host");
        // Non-numeric port (should not strip)
        assert_eq!(strip_port_str("host:abc"), "host:abc");
        // Multiple colons without brackets (last segment is port-like)
        assert_eq!(strip_port_str("a:b:80"), "a:b");
        // Only port number - empty host, does not strip
        assert_eq!(strip_port_str(":8080"), ":8080");
        // Malformed IPv6 (no closing bracket)
        assert_eq!(strip_port_str("[::1"), "[::1");
        // IPv6 with trailing content after bracket
        assert_eq!(strip_port_str("[::1]abc"), "[::1]");
    }

    #[test]
    fn path_rewrite_edge_cases() {
        // Root path - no segment to strip
        assert_eq!(strip_first_path_segment("/", "auth"), None);
        // Empty segment name
        assert_eq!(strip_first_path_segment("/auth", ""), None);
        // Deeply nested paths
        assert_eq!(
            strip_first_path_segment("/auth/a/b/c/d", "auth").as_deref(),
            Some("/a/b/c/d")
        );
        // Query string only on root segment
        assert_eq!(
            strip_first_path_segment("/auth?redirect=home", "auth").as_deref(),
            Some("/?redirect=home")
        );
        // Multiple query parameters
        assert_eq!(
            strip_first_path_segment("/auth/login?a=1&b=2&c=3", "auth").as_deref(),
            Some("/login?a=1&b=2&c=3")
        );
        // Path with encoded characters
        assert_eq!(
            strip_first_path_segment("/auth/path%20with%20spaces", "auth").as_deref(),
            Some("/path%20with%20spaces")
        );
        // Segment with special chars (if segment itself has special chars)
        assert_eq!(
            strip_first_path_segment("/auth-service/login", "auth-service").as_deref(),
            Some("/login")
        );
    }

    #[test]
    fn path_rewrite_borrows_contiguous_slices_and_allocates_only_for_root_query() {
        use std::borrow::Cow;
        // Without query string, should return Cow::Borrowed.
        let result = strip_first_path_segment("/auth/login", "auth");
        assert!(matches!(result, Some(Cow::Borrowed("/login"))));

        // Non-root path with query string is already a contiguous slice ("/login?x=1").
        let result = strip_first_path_segment("/auth/login?x=1", "auth");
        assert!(matches!(result, Some(Cow::Borrowed("/login?x=1"))));

        // Trailing slash with query string is also a contiguous slice ("/?x=1").
        let result = strip_first_path_segment("/auth/?x=1", "auth");
        assert!(matches!(result, Some(Cow::Borrowed("/?x=1"))));

        // Root segment directly followed by query must allocate to prepend '/'.
        let result = strip_first_path_segment("/auth?x=1", "auth");
        assert!(matches!(result, Some(Cow::Owned(ref s)) if s == "/?x=1"));
    }

    #[test]
    fn path_rewrite_no_match_cases() {
        // Completely different segment
        assert_eq!(strip_first_path_segment("/users/login", "auth"), None);
        // Segment is prefix but not at boundary
        assert_eq!(strip_first_path_segment("/authorization", "auth"), None);
        // Case sensitive - should not match
        assert_eq!(strip_first_path_segment("/Auth/login", "auth"), None);
        assert_eq!(strip_first_path_segment("/AUTH/login", "auth"), None);
        // Missing leading slash
        assert_eq!(strip_first_path_segment("auth/login", "auth"), None);
    }

    #[test]
    fn lowercase_host_helper() {
        use super::strip_port_str;
        use std::borrow::Cow;

        // Helper to test the lowercase Cow logic (extracted from extract_host)
        fn normalize_host(host: &str) -> Cow<'_, str> {
            let host_without_port = strip_port_str(host);
            if host_without_port.chars().any(|c| c.is_ascii_uppercase()) {
                Cow::Owned(host_without_port.to_ascii_lowercase())
            } else {
                Cow::Borrowed(host_without_port)
            }
        }

        // Already lowercase - should borrow
        let result = normalize_host("example.com");
        assert!(matches!(result, Cow::Borrowed(_)));
        assert_eq!(result, "example.com");

        // Uppercase - should allocate and lowercase
        let result = normalize_host("Example.COM");
        assert!(matches!(result, Cow::Owned(_)));
        assert_eq!(result, "example.com");

        // Mixed case with port
        let result = normalize_host("Example.com:8080");
        assert!(matches!(result, Cow::Owned(_)));
        assert_eq!(result, "example.com");

        // Lowercase with port - should borrow
        let result = normalize_host("example.com:8080");
        assert!(matches!(result, Cow::Borrowed(_)));
        assert_eq!(result, "example.com");

        // IPv6 uppercase (rare but possible)
        let result = normalize_host("[::1]:8080");
        assert!(matches!(result, Cow::Borrowed(_)));
        assert_eq!(result, "[::1]");
    }

    #[test]
    fn affinity_keys_must_be_cookie_safe() {
        assert!(is_cookie_safe_affinity_key("client-A_1.alpha"));
        assert!(is_cookie_safe_affinity_key("generated-123"));

        assert!(!is_cookie_safe_affinity_key(""));
        assert!(!is_cookie_safe_affinity_key("bad key"));
        assert!(!is_cookie_safe_affinity_key("bad;Domain=evil.test"));
        assert!(!is_cookie_safe_affinity_key("bad/value"));
    }

    #[test]
    fn sticky_cleanup_removes_expired_entries_without_overflow() {
        let state = sticky_state(8);
        let now = Instant::now();
        let expired = affinity_key("expired");
        let live = affinity_key("live");

        insert_entry(
            &state,
            expired.clone(),
            "127.0.0.1:3001",
            now - Duration::from_secs(1),
        );
        insert_entry(
            &state,
            live.clone(),
            "127.0.0.1:3002",
            now + Duration::from_secs(30),
        );

        state.cleanup_global(now);

        assert!(!contains_entry(&state, &expired));
        assert!(contains_entry(&state, &live));
        assert_eq!(sticky_entry_count(&state), 1);
    }

    #[test]
    fn sticky_cleanup_evicts_oldest_live_entries_when_over_capacity() {
        let state = sticky_state(2);
        let now = Instant::now();
        let oldest = affinity_key("oldest");
        let newer = affinity_key("newer");
        let newest = affinity_key("newest");

        insert_entry(
            &state,
            oldest.clone(),
            "127.0.0.1:3001",
            now + Duration::from_secs(5),
        );
        insert_entry(
            &state,
            newer.clone(),
            "127.0.0.1:3002",
            now + Duration::from_secs(10),
        );
        insert_entry(
            &state,
            newest.clone(),
            "127.0.0.1:3003",
            now + Duration::from_secs(15),
        );

        state.cleanup_global(now);

        assert!(!contains_entry(&state, &oldest));
        assert!(contains_entry(&state, &newer));
        assert!(contains_entry(&state, &newest));
        assert_eq!(sticky_entry_count(&state), 2);
    }

    #[test]
    fn sticky_cleanup_bounded_heap_evicts_multiple_oldest_entries() {
        let state = sticky_state(2);
        let now = Instant::now();
        let keys = ["k1", "k2", "k3", "k4", "k5"].map(affinity_key);
        let offsets = [20u64, 5, 30, 10, 15];

        for (key, secs) in keys.iter().zip(offsets) {
            insert_entry(
                &state,
                key.clone(),
                "127.0.0.1:3001",
                now + Duration::from_secs(secs),
            );
        }

        state.cleanup_global(now);

        // Two newest (t+20 and t+30) survive; three oldest (t+5, t+10, t+15) are evicted.
        assert!(contains_entry(&state, &keys[0]));
        assert!(!contains_entry(&state, &keys[1]));
        assert!(contains_entry(&state, &keys[2]));
        assert!(!contains_entry(&state, &keys[3]));
        assert!(!contains_entry(&state, &keys[4]));
        assert_eq!(sticky_entry_count(&state), 2);
    }

    #[test]
    fn sticky_bind_updates_in_place_and_enforces_capacity() {
        let state = sticky_state(2);
        let app: Arc<str> = Arc::from("app");
        let b1 = SocketAddr::from(([127, 0, 0, 1], 3001));
        let b2 = SocketAddr::from(([127, 0, 0, 1], 3002));

        state.bind(&app, TransportKind::Http1, "a", b1);
        state.bind(&app, TransportKind::Http1, "a", b2);
        assert_eq!(sticky_entry_count(&state), 1);
        assert_eq!(
            state.lookup("app", TransportKind::Http1, "a", |_| true),
            Some(b2)
        );

        state.bind(&app, TransportKind::Http1, "b", b1);
        state.bind(&app, TransportKind::Http1, "c", b1);
        assert_eq!(sticky_entry_count(&state), 2);
    }

    #[test]
    fn sticky_lookups_reclaim_expired_entries_across_other_shards() {
        let state = sticky_state(1_000);
        let app: Arc<str> = Arc::from("app");
        let backend = SocketAddr::from(([127, 0, 0, 1], 3001));
        let past = Instant::now() - Duration::from_secs(1);

        // Seed expired entries across many shards, then settle into hits on a single active key.
        for i in 0..128 {
            insert_entry(
                &state,
                affinity_key(&format!("expired-{i}")),
                "127.0.0.1:3001",
                past,
            );
        }
        state.bind(&app, TransportKind::Http1, "active", backend);

        for _ in 0..(super::LOOKUP_SWEEP_INTERVAL * super::STICKY_SHARD_COUNT as u64) {
            assert_eq!(
                state.lookup("app", TransportKind::Http1, "active", |_| true),
                Some(backend)
            );
        }

        assert_eq!(sticky_entry_count(&state), 1);
    }

    #[test]
    fn h1_wire_length_matches_pingora_serialization_for_http2() {
        let mut req = RequestHeader::build("POST", b"/api/items?limit=10", None).unwrap();
        req.set_version(http::Version::HTTP_2);
        req.insert_header("host", "example.com").unwrap();
        req.insert_header("x-custom-token", "abcdef123456").unwrap();
        req.insert_header("content-type", "application/json")
            .unwrap();

        let expected = pingora::protocols::http::v1::client::http_req_header_to_wire(&req)
            .expect("valid h2 request header")
            .len();

        let computed = h1_wire_request_line_and_end_len(&req)
            + req
                .headers
                .iter()
                .map(|(n, v)| n.as_str().len() + 2 + v.as_bytes().len() + 2)
                .sum::<usize>();

        assert_eq!(computed, expected);
    }
}
