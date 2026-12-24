use crate::{errors, lb, options, router, runtime, server};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use pingora::lb::health_check::TcpHealthCheck;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
#[cfg(unix)]
use std::os::unix::io::IntoRawFd;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Mutex as TokioMutex, Notify, watch};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
enum ProxyState {
    Stopped,
    Starting,
    Running,
    Stopping,
}

#[derive(Debug, Clone)]
enum StartStatus {
    Pending,
    Ready(std::result::Result<(), String>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopStatus {
    Pending,
    Ready,
}

#[derive(Debug, Clone)]
struct DeferredJsError {
    code: &'static str,
    message: String,
}

type DeferredResult<T> = std::result::Result<T, DeferredJsError>;

impl DeferredJsError {
    fn generic(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn type_error(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

struct ProxyInner {
    options: options::ProxyOptionsParsed,
    state: ProxyState,
    listen_address: Option<BoundListenAddress>,
    start_notifier: Option<watch::Sender<StartStatus>>,
    stop_notifier: Option<watch::Sender<StopStatus>>,
    server: server::Server,
    router: Arc<router::Router>,
    // Upstreams are mutable; app definitions are immutable (from `options`).
    upstreams_by_app: HashMap<String, AppUpstreams>,
    // One pool per (app, transport), kept while it has members so backend health survives
    // membership changes.
    pools: HashMap<(String, lb::TransportKind), AppPool>,
}

impl ProxyInner {
    /// Ends a start that failed or was cancelled. A `stop()` that came in meanwhile ends the
    /// stop itself: until it has, the proxy must not look stopped to another caller, who could
    /// start it again only for that stop to shut it down.
    fn abandon_start(&mut self) {
        if self.state == ProxyState::Starting {
            self.state = ProxyState::Stopped;
        }
        self.listen_address = None;
    }
}

/// An application's upstreams and the addresses each resolved to when it was added.
type AppUpstreams = HashMap<PortUpstream, Vec<SocketAddr>>;

#[derive(Clone)]
struct AppPool {
    config: Arc<router::ResolvedPool>,
    members: lb::Members,
    /// Wakes the pool's health task so backends added while running are probed right away.
    probe_now: Arc<Notify>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PortUpstream {
    transport: lb::TransportKind,
    secure: bool,
    hostname: String,
    port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BoundListenAddress {
    hostname: String,
    port: u16,
}

#[napi(object)]
pub struct ProxyAddress {
    pub hostname: String,
    pub port: u32,
}

impl From<SocketAddr> for BoundListenAddress {
    fn from(addr: SocketAddr) -> Self {
        Self {
            hostname: addr.ip().to_string(),
            port: addr.port(),
        }
    }
}

impl From<&BoundListenAddress> for ProxyAddress {
    fn from(address: &BoundListenAddress) -> Self {
        Self {
            hostname: address.hostname.clone(),
            port: address.port as u32,
        }
    }
}

#[napi(object)]
pub struct PortUpstreamOptions {
    #[napi(ts_type = " 'port' ")]
    pub r#type: String,
    #[napi(ts_type = " 'http' | 'http2' | 'ws' ")]
    pub transport: String,
    pub secure: bool,
    pub hostname: String,
    pub port: u32,
}

#[napi(object)]
pub struct UnixSocketUpstreamOptions {
    #[napi(ts_type = " 'unix' ")]
    pub r#type: String,
    #[napi(ts_type = " 'http' | 'http2' | 'ws' ")]
    pub transport: String,
    pub secure: bool,
    pub path: String,
}

#[napi(object)]
pub struct ProxyHealthStatus {
    /// Answers the health path with 200 when true, 503 otherwise.
    pub healthy: bool,
    /// Answers the ready path with 200 when true, 503 otherwise.
    pub ready: bool,
}

#[napi]
pub type UpstreamOptions = Either<PortUpstreamOptions, UnixSocketUpstreamOptions>;

#[napi(object)]
pub struct ApplicationUpstream {
    pub application: String,
    #[napi(ts_type = "UpstreamOptions")]
    pub upstream: UpstreamOptions,
}

#[napi]
pub struct Proxy {
    inner: Arc<Mutex<ProxyInner>>,
    update_lock: Arc<TokioMutex<()>>,
    runtime: Arc<runtime::ProxyRuntime>,
}

#[napi]
impl Proxy {
    #[napi(constructor)]
    pub fn new(env: Env, options: options::ProxyOptions) -> Result<Self> {
        let parsed = options::parse_proxy_options(&env, options)?;

        let router = Arc::new(router::Router::new(
            router::RouterConfig::default(),
            router::StickySessionConfig {
                enabled: parsed.sticky_sessions.enabled,
                cookie_name: parsed.sticky_sessions.cookie_name.clone(),
                header_name: parsed.sticky_sessions.header_name.clone(),
                ttl: Duration::from_millis(parsed.sticky_sessions.ttl_ms as u64),
                max_entries: parsed.sticky_sessions.max_entries,
                cookie_secure: parsed.tls.is_some(),
            },
            parsed.limits,
            parsed.timeouts.clone(),
            parsed.health.clone(),
        ));

        let runtime = runtime::ProxyRuntime::new(parsed.threads)
            .map_err(|e| {
                errors::generic_error(
                    &env,
                    errors::codes::RUNTIME_START_FAILED,
                    format!("Failed to start proxy runtime: {e}"),
                )
            })
            .map(Arc::new)?;

        let mut upstreams_by_app = HashMap::new();
        for app in &parsed.applications {
            upstreams_by_app.insert(app.name.clone(), AppUpstreams::new());
        }

        let inner = ProxyInner {
            options: parsed,
            state: ProxyState::Stopped,
            listen_address: None,
            start_notifier: None,
            stop_notifier: None,
            server: server::Server::new(),
            router,
            upstreams_by_app,
            pools: HashMap::new(),
        };

        // Initial router config: routes known, pools empty.
        let initial_config = build_router_config(&inner.options, &inner.pools);
        inner.router.update(initial_config);

        Ok(Self {
            inner: Arc::new(Mutex::new(inner)),
            update_lock: Arc::new(TokioMutex::new(())),
            runtime,
        })
    }

    #[napi]
    pub fn start<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        let (listen, options, proxy_runtime, server, inner, shared_router, mut start_rx) = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| napi::Error::from_reason("Proxy mutex poisoned"))?;

            match guard.state {
                ProxyState::Starting => {
                    let Some(notifier) = guard.start_notifier.as_ref() else {
                        return Err(napi::Error::from_reason(
                            "Proxy internal error: missing start notifier",
                        ));
                    };

                    let mut rx = notifier.subscribe();
                    return spawn_deferred_result(env, self.runtime.clone(), async move {
                        Self::wait_for_start_ready(&mut rx).await.map(Ok)
                    });
                }
                ProxyState::Running => {
                    return Err(errors::generic_error(
                        env,
                        errors::codes::ALREADY_STARTED,
                        "Proxy is already started",
                    ));
                }
                ProxyState::Stopping => {
                    return Err(errors::generic_error(
                        env,
                        errors::codes::ALREADY_STARTED,
                        "Proxy is stopping",
                    ));
                }
                ProxyState::Stopped => {}
            }

            guard.state = ProxyState::Starting;
            guard.listen_address = None;
            let (start_notifier, start_rx) = watch::channel(StartStatus::Pending);
            guard.start_notifier = Some(start_notifier);

            let listen = guard.options.listen.clone();
            let options = guard.options.clone();
            let proxy_runtime = self.runtime.clone();
            let server = guard.server.clone();
            let inner = self.inner.clone();
            let shared_router =
                router::SharedRouter::new(guard.router.clone(), proxy_runtime.clone());
            (
                listen,
                options,
                proxy_runtime,
                server,
                inner,
                shared_router,
                start_rx,
            )
        };

        let update_lock = self.update_lock.clone();

        // Move listener setup and service start behind the async boundary, then resolve once
        // startup is fully wired.
        let runtime = proxy_runtime.handle().clone();
        spawn_deferred_result(env, proxy_runtime, async move {
            // A failed setup task takes the reset path below, so start and stop waiters settle.
            let setup_result =
                tokio::task::spawn_blocking(move || build_start_resources(&options, shared_router))
                    .await
                    .unwrap_or_else(|e| {
                        Err(DeferredJsError::generic(
                            "GenericFailure",
                            format!("Proxy start task failed during listener setup: {e}"),
                        ))
                    });

            let (std_listener, mut svc, conf, listen_address) = match setup_result {
                Ok(resources) => resources,
                Err(err) => {
                    if let Ok(mut guard) = inner.lock() {
                        guard.abandon_start();
                        if let Some(notifier) = guard.start_notifier.take() {
                            let _ = notifier.send(StartStatus::Ready(Err(err.message.clone())));
                        }
                    }

                    return Ok(Err(err));
                }
            };

            // Upstream updates spawn health tasks only once `Running`, so hold their lock from
            // reading pools until the state flips: each update either lands in this snapshot or
            // sees `Running` and starts its own task.
            let update_guard = update_lock.lock().await;
            let (lb_tasks, health_check_interval) = {
                let guard = inner
                    .lock()
                    .map_err(|_| napi::Error::from_reason("Proxy mutex poisoned"))?;
                let tasks = guard
                    .pools
                    .iter()
                    .map(|((app, transport), pool)| {
                        (lb_service_name(app, *transport), pool.clone())
                    })
                    .collect::<Vec<_>>();
                (tasks, health_check_interval(&guard.options))
            };

            // Start LB health tasks first so pools become ready.
            for (svc_name, pool) in lb_tasks {
                server
                    .upsert_service(
                        svc_name,
                        spawn_pool_health_task(&runtime, &pool, health_check_interval),
                    )
                    .await;
            }

            // Hand the already-bound socket over to Pingora via the `ListenFds` table.
            // This ensures the bind attempt (and any bind errors) happen before Pingora
            // starts, avoiding its internal `expect("Failed to build listeners")` panic.
            #[cfg(unix)]
            let fd = std_listener.into_raw_fd();

            #[cfg(unix)]
            let mut fds = pingora::server::Fds::new();
            #[cfg(unix)]
            fds.add(listen.clone(), fd);

            #[cfg(unix)]
            let listen_fds: pingora::server::ListenFds = Arc::new(fds.into());

            let (shutdown, shutdown_rx) = watch::channel(false);
            // Pingora spawns connection tasks onto the runtime running `start_service`.
            let task = runtime.spawn(async move {
                use pingora::services::Service as _;
                #[cfg(unix)]
                svc.start_service(Some(listen_fds), shutdown_rx, conf.listener_tasks_per_fd)
                    .await;

                #[cfg(windows)]
                {
                    // Windows artifacts are not currently published. This fallback lets
                    // Pingora bind from `listen`, so `listen: ...:0` is not guaranteed to
                    // match `listen_address`; ephemeral-port reporting is supported on Unix.
                    svc.start_service(shutdown_rx, conf.listener_tasks_per_fd)
                        .await;
                }
            });

            server
                .upsert_service(
                    "main_http".to_string(),
                    server::ServiceHandle { shutdown, task },
                )
                .await;

            let start_result = {
                let mut guard = inner
                    .lock()
                    .map_err(|_| napi::Error::from_reason("Proxy mutex poisoned"))?;

                let result = match guard.state {
                    ProxyState::Starting | ProxyState::Running => {
                        guard.state = ProxyState::Running;
                        guard.listen_address = Some(listen_address);
                        Ok(())
                    }
                    ProxyState::Stopping | ProxyState::Stopped => {
                        Err("Proxy start was cancelled while stopping".to_string())
                    }
                };

                if let Some(notifier) = guard.start_notifier.take() {
                    let _ = notifier.send(StartStatus::Ready(result.clone()));
                }

                result
            };

            if start_result.is_err() {
                // Still under `update_lock`, which the cancelling `stop()` waits for, so this
                // cleanup is done before that stop resolves.
                server.stop_all().await;
                inner
                    .lock()
                    .map_err(|_| napi::Error::from_reason("Proxy mutex poisoned"))?
                    .abandon_start();
                return Err(napi::Error::from_reason(
                    "Proxy start was cancelled while stopping",
                ));
            }
            drop(update_guard);

            Self::wait_for_start_ready(&mut start_rx).await?;
            Ok(Ok(()))
        })
    }

    #[napi]
    pub fn stop<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        let (runtime, server, inner, mut start_rx) = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| napi::Error::from_reason("Proxy mutex poisoned"))?;

            match guard.state {
                ProxyState::Stopped => {
                    guard.listen_address = None;
                    return PromiseRaw::resolve(env, ());
                }
                ProxyState::Stopping => {
                    let Some(notifier) = guard.stop_notifier.as_ref() else {
                        return Err(napi::Error::from_reason(
                            "Proxy internal error: missing stop notifier",
                        ));
                    };

                    let mut rx = notifier.subscribe();
                    return spawn_deferred_result(env, self.runtime.clone(), async move {
                        Self::wait_for_stop_ready(&mut rx).await.map(Ok)
                    });
                }
                ProxyState::Starting | ProxyState::Running => {
                    guard.state = ProxyState::Stopping;
                    if guard.stop_notifier.is_none() {
                        let (stop_notifier, _) = watch::channel(StopStatus::Pending);
                        guard.stop_notifier = Some(stop_notifier);
                    }
                }
            }

            (
                self.runtime.clone(),
                guard.server.clone(),
                self.inner.clone(),
                guard.start_notifier.as_ref().map(watch::Sender::subscribe),
            )
        };

        let update_lock = self.update_lock.clone();
        spawn_deferred_result(env, runtime, async move {
            // A pending start holds `update_lock` until it settles, so wait for it first.
            if let Some(rx) = start_rx.as_mut() {
                let _ = Self::wait_for_start_ready(rx).await;
            }

            // An update that saw `Running` before this stop began may still be spawning health
            // tasks; holding its lock lets it finish before they are drained, and any later
            // update sees `Stopped` and spawns none.
            let _update_guard = update_lock.lock().await;
            server.stop_all().await;
            if let Ok(mut guard) = inner.lock() {
                guard.state = ProxyState::Stopped;
                guard.listen_address = None;
                guard.start_notifier = None;
                if let Some(notifier) = guard.stop_notifier.take() {
                    let _ = notifier.send(StopStatus::Ready);
                }
            }
            Ok(Ok(()))
        })
    }

    async fn wait_for_start_ready(rx: &mut watch::Receiver<StartStatus>) -> Result<()> {
        loop {
            let status = rx.borrow().clone();
            match status {
                StartStatus::Pending => {
                    if rx.changed().await.is_err() {
                        return Err(napi::Error::from_reason(
                            "Proxy start channel closed unexpectedly",
                        ));
                    }
                }
                StartStatus::Ready(Ok(())) => return Ok(()),
                StartStatus::Ready(Err(msg)) => return Err(napi::Error::from_reason(msg)),
            }
        }
    }

    async fn wait_for_stop_ready(rx: &mut watch::Receiver<StopStatus>) -> Result<()> {
        loop {
            let status = *rx.borrow();
            match status {
                StopStatus::Pending => {
                    if rx.changed().await.is_err() {
                        return Err(napi::Error::from_reason(
                            "Proxy stop channel closed unexpectedly",
                        ));
                    }
                }
                StopStatus::Ready => return Ok(()),
            }
        }
    }

    /// Sets the status served on the health endpoints. Starts as healthy and not ready.
    #[napi]
    pub fn set_health(&self, status: ProxyHealthStatus) -> Result<()> {
        let router = self
            .inner
            .lock()
            .map_err(|_| napi::Error::from_reason("Proxy mutex poisoned"))?
            .router
            .clone();
        router.set_health(router::HealthStatus {
            healthy: status.healthy,
            ready: status.ready,
        });
        Ok(())
    }

    #[napi]
    pub fn address(&self) -> Result<Option<ProxyAddress>> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| napi::Error::from_reason("Proxy mutex poisoned"))?;

        if guard.state != ProxyState::Running {
            return Ok(None);
        }

        Ok(guard.listen_address.as_ref().map(ProxyAddress::from))
    }

    #[napi]
    pub fn add_upstream<'env>(
        &self,
        env: &'env Env,
        app_name: String,
        upstream: UpstreamOptions,
    ) -> Result<PromiseRaw<'env, ()>> {
        let upstream = parse_port_upstream(env, upstream)?;

        self.update_upstreams(env, move |current| {
            let Some(upstreams) = current.get(&app_name) else {
                return Err(unknown_application(&app_name));
            };
            if upstreams.contains_key(&upstream) {
                return Err(DeferredJsError::generic(
                    errors::codes::UPSTREAM_ALREADY_EXISTS,
                    "Upstream already exists",
                ));
            }

            let mut next = upstreams.keys().cloned().collect::<HashSet<_>>();
            next.insert(upstream);
            Ok(HashMap::from([(app_name, next)]))
        })
    }

    #[napi]
    pub fn remove_upstream<'env>(
        &self,
        env: &'env Env,
        app_name: String,
        upstream: UpstreamOptions,
    ) -> Result<PromiseRaw<'env, ()>> {
        let upstream = parse_port_upstream(env, upstream)?;

        self.update_upstreams(env, move |current| {
            let Some(upstreams) = current.get(&app_name) else {
                return Err(unknown_application(&app_name));
            };
            if !upstreams.contains_key(&upstream) {
                return Err(DeferredJsError::generic(
                    errors::codes::UPSTREAM_NOT_FOUND,
                    "Upstream not found",
                ));
            }

            let mut next = upstreams.keys().cloned().collect::<HashSet<_>>();
            next.remove(&upstream);
            Ok(HashMap::from([(app_name, next)]))
        })
    }

    /// Replaces the upstreams of every application: those not listed are left with none. The
    /// whole list is validated first, so an invalid entry rejects the call and changes nothing.
    /// A valid list then changes the pools one after another, so a request during the call can
    /// see one application's new upstreams and another's old ones.
    #[napi]
    pub fn set_upstreams<'env>(
        &self,
        env: &'env Env,
        upstreams: Vec<ApplicationUpstream>,
    ) -> Result<PromiseRaw<'env, ()>> {
        let entries = upstreams
            .into_iter()
            .map(|entry| Ok((entry.application, parse_port_upstream(env, entry.upstream)?)))
            .collect::<Result<Vec<_>>>()?;

        self.update_upstreams(env, move |current| {
            let mut next = current
                .keys()
                .map(|app| (app.clone(), HashSet::new()))
                .collect::<HashMap<_, _>>();
            for (app_name, upstream) in entries {
                let Some(upstreams) = next.get_mut(&app_name) else {
                    return Err(unknown_application(&app_name));
                };
                if !upstreams.insert(upstream) {
                    return Err(DeferredJsError::generic(
                        errors::codes::UPSTREAM_ALREADY_EXISTS,
                        format!("Upstream is listed twice for application '{app_name}'"),
                    ));
                }
            }
            Ok(next)
        })
    }

    /// Serializes a membership change with other changes and with `start()`. `plan` maps the
    /// current upstreams to the next upstream sets of the applications to change.
    fn update_upstreams<'env, F>(&self, env: &'env Env, plan: F) -> Result<PromiseRaw<'env, ()>>
    where
        F: FnOnce(
                &HashMap<String, AppUpstreams>,
            ) -> DeferredResult<HashMap<String, HashSet<PortUpstream>>>
            + Send
            + 'static,
    {
        let inner = self.inner.clone();
        let update_lock = self.update_lock.clone();
        let runtime = self.runtime.handle().clone();

        spawn_deferred_result(env, self.runtime.clone(), async move {
            let _update_guard = update_lock.lock().await;
            apply_upstreams(&inner, &runtime, plan).await
        })
    }
}

/// Validates the next upstream sets and resolves new upstreams, then changes the affected pools
/// one after another: existing pools in place, each visible to requests at once, and created or
/// removed pools when the router is published at the end. Nothing makes the change atomic across
/// pools. The caller holds `update_lock`.
async fn apply_upstreams<F>(
    inner: &Mutex<ProxyInner>,
    runtime: &tokio::runtime::Handle,
    plan: F,
) -> Result<DeferredResult<()>>
where
    F: FnOnce(
        &HashMap<String, AppUpstreams>,
    ) -> DeferredResult<HashMap<String, HashSet<PortUpstream>>>,
{
    let (server, health_check_interval, next, apps, current, current_pools) = {
        let guard = inner
            .lock()
            .map_err(|_| napi::Error::from_reason("Proxy mutex poisoned"))?;

        let next = match plan(&guard.upstreams_by_app) {
            Ok(next) => next,
            Err(err) => return Ok(Err(err)),
        };

        let mut apps = HashMap::new();
        let mut current = HashMap::new();
        for app_name in next.keys() {
            let (Some(app), Some(upstreams)) = (
                guard
                    .options
                    .applications
                    .iter()
                    .find(|a| &a.name == app_name),
                guard.upstreams_by_app.get(app_name),
            ) else {
                return Ok(Err(unknown_application(app_name)));
            };
            apps.insert(app_name.clone(), app.clone());
            current.insert(app_name.clone(), upstreams.clone());
        }

        let current_pools = guard
            .pools
            .iter()
            .filter(|((app_name, _), _)| next.contains_key(app_name))
            .map(|(key, pool)| (key.clone(), pool.clone()))
            .collect::<HashMap<_, _>>();

        (
            guard.server.clone(),
            health_check_interval(&guard.options),
            next,
            apps,
            current,
            current_pools,
        )
    };

    let mut pool_tls = HashMap::new();
    for (app_name, upstreams) in &next {
        match validate_pool_tls(&apps[app_name], upstreams) {
            Ok(tls) => pool_tls.insert(app_name.clone(), tls),
            Err(err) => return Ok(Err(err)),
        };
    }

    // Retained upstreams keep the addresses they resolved to; only new ones are looked up.
    // IP literals resolve directly in userspace without touching the blocking thread pool.
    let mut resolved = HashMap::new();
    let mut to_dns_resolve = HashSet::new();
    for (app_name, upstreams) in &next {
        for u in upstreams {
            if current[app_name].contains_key(u) || resolved.contains_key(u) {
                continue;
            }
            if let Ok(ip) = u.hostname.parse::<IpAddr>() {
                resolved.insert(u.clone(), vec![SocketAddr::new(ip, u.port)]);
            } else {
                to_dns_resolve.insert(u.clone());
            }
        }
    }
    if !to_dns_resolve.is_empty() {
        let dns_resolved = tokio::task::spawn_blocking(move || resolve_upstreams(to_dns_resolve))
            .await
            .map_err(|e| {
                napi::Error::from_reason(format!("Upstream resolution task failed: {e}"))
            })?;
        match dns_resolved {
            Ok(dns_resolved) => resolved.extend(dns_resolved),
            Err(err) => return Ok(Err(err)),
        }
    }

    let next = next
        .into_iter()
        .map(|(app_name, upstreams)| {
            let upstreams = upstreams
                .into_iter()
                .map(|u| {
                    let addrs = current[&app_name]
                        .get(&u)
                        .unwrap_or_else(|| &resolved[&u])
                        .clone();
                    (u, addrs)
                })
                .collect::<AppUpstreams>();
            (app_name, upstreams)
        })
        .collect::<HashMap<_, _>>();

    // Validation and resolution are done, so the change can no longer be rejected. The `?`s
    // below are internal errors that do not happen in practice: `lb::Members` discovery never
    // fails, and the mutex is poisoned only by a panic. If one did occur, the pools changed
    // before it would stay changed while the other pools, the recorded upstreams and the router
    // stay as they were.
    let mut created = Vec::new();
    let mut removed = Vec::new();
    let mut to_probe = Vec::new();
    for (app_name, upstreams) in &next {
        let old_members = pool_members(&current[app_name]);
        let mut new_members = pool_members(upstreams);
        for transport in [
            lb::TransportKind::Http1,
            lb::TransportKind::Http2,
            lb::TransportKind::Ws,
        ] {
            let key = (app_name.clone(), transport);
            match (current_pools.get(&key), new_members.remove(&transport)) {
                (Some(pool), Some(addrs))
                    if pool.config.secure == pool_tls[app_name][&transport].0 =>
                {
                    let old = old_members.get(&transport);
                    if old == Some(&addrs) {
                        continue;
                    }
                    pool.members.set(&addrs);
                    // Requests holding this pool see the new membership; retained backends keep
                    // their health.
                    update_lb(&pool.config.lb).await?;
                    if old.is_none_or(|old| !addrs.is_subset(old)) {
                        to_probe.push(pool.probe_now.clone());
                    }
                }
                // A new pool, or one whose upstreams switched between plain and TLS.
                (_, Some(addrs)) => {
                    let (secure, verify_hostname) = pool_tls[app_name][&transport].clone();
                    let pool = new_pool(&addrs, transport, secure, verify_hostname).await?;
                    created.push((key, pool));
                }
                (Some(_), None) => removed.push(key),
                (None, None) => {}
            }
        }
    }

    let is_running = {
        let mut guard = inner
            .lock()
            .map_err(|_| napi::Error::from_reason("Proxy mutex poisoned"))?;

        for (app_name, upstreams) in next {
            guard.upstreams_by_app.insert(app_name, upstreams);
        }
        for (key, pool) in &created {
            guard.pools.insert(key.clone(), pool.clone());
        }
        for key in &removed {
            guard.pools.remove(key);
        }

        let cfg = build_router_config(&guard.options, &guard.pools);
        guard.router.update(cfg);

        guard.state == ProxyState::Running
    };

    // While stopped, `start()` spawns every pool's health task, which probes right away.
    if is_running {
        for ((app_name, transport), pool) in created {
            server
                .upsert_service(
                    lb_service_name(&app_name, transport),
                    spawn_pool_health_task(runtime, &pool, health_check_interval),
                )
                .await;
        }
        for (app_name, transport) in removed {
            server
                .remove_service(&lb_service_name(&app_name, transport))
                .await;
        }
        for probe_now in to_probe {
            probe_now.notify_one();
        }
    }

    Ok(Ok(()))
}

/// Runs a control-plane operation on the proxy's runtime and settles its promise from a
/// supervisor task, which turns panics into rejections. The supervisor holds the runtime until
/// the promise is settled, so the runtime cannot shut down under a pending promise.
fn spawn_deferred_result<'env, F>(
    env: &'env Env,
    runtime: Arc<runtime::ProxyRuntime>,
    fut: F,
) -> Result<PromiseRaw<'env, ()>>
where
    F: 'static + Send + Future<Output = Result<DeferredResult<()>>>,
{
    let (deferred, promise) = env.create_deferred()?;
    let handle = runtime.handle().clone();
    let job = handle.spawn(fut);
    handle.spawn(async move {
        match job.await {
            Ok(Ok(result)) => deferred.resolve(move |env| {
                // Built on the JS thread so the rejection carries the proxy error code.
                result.map_err(|err| {
                    JsError::from(napi::Error::new(err.code, err.message))
                        .into_unknown(env)
                        .into()
                })
            }),
            Ok(Err(err)) => deferred.reject(err),
            Err(err) => deferred.reject(napi::Error::from_reason(format!(
                "Proxy operation failed: {err}"
            ))),
        }
        drop(runtime);
    });

    Ok(PromiseRaw::new(env.raw(), promise.raw()))
}

type HttpService =
    pingora::services::listening::Service<pingora::proxy::HttpProxy<router::SharedRouter>>;

/// Blocking: reads the TLS files and the system's root certificates. Pingora panics when it
/// cannot load the latter, which the caller turns into a failed start.
fn build_start_resources(
    options: &options::ProxyOptionsParsed,
    router: router::SharedRouter,
) -> DeferredResult<(
    std::net::TcpListener,
    HttpService,
    Arc<pingora::server::configuration::ServerConf>,
    BoundListenAddress,
)> {
    let listen = options.listen.as_str();
    let std_listener = std::net::TcpListener::bind(listen).map_err(|e| {
        DeferredJsError::generic(
            errors::codes::LISTEN_BIND_FAILED,
            format!("Failed to bind listener on '{listen}': {e}"),
        )
    })?;

    let listen_address = std_listener.local_addr().map_err(|e| {
        DeferredJsError::generic(
            errors::codes::LISTEN_BIND_FAILED,
            format!("Failed to read bound listener address for '{listen}': {e}"),
        )
    })?;

    std_listener.set_nonblocking(true).map_err(|e| {
        DeferredJsError::generic(
            errors::codes::LISTEN_BIND_FAILED,
            format!("Failed to set listener nonblocking: {e}"),
        )
    })?;

    // Scale Pingora's internal shutdown-notify sharding and per-thread upstream keepalive
    // pool budget to match the configured worker threads.
    let conf = Arc::new(pingora::server::configuration::ServerConf {
        threads: options.threads,
        ..Default::default()
    });
    let mut svc =
        pingora::proxy::http_proxy_service_with_name(&conf, router, "Neemata Proxy (HTTP)");
    if let Some(app) = svc.app_logic_mut() {
        let mut server_options = pingora::apps::HttpServerOptions::default();
        // HTTP/1 connections get theirs per request, in the router.
        server_options.h2_idle_timeout = Some(Duration::from_secs(
            options
                .timeouts
                .downstream_keep_alive_timeout_seconds
                .into(),
        ));
        app.server_options = Some(server_options);
        app.h2_options = Some(downstream_h2_options(&options.limits));
    }
    if let Some(tls) = &options.tls {
        svc.add_tls_with_settings(listen, None, tls_settings(tls)?);
    } else {
        svc.add_tcp(listen);
    }

    Ok((std_listener, svc, conf, listen_address.into()))
}

/// Flow-control window of a downstream HTTP/2 connection and of each of its streams, which
/// bounds the upload data buffered for a connection. The protocol's default of 64 KiB would limit
/// all uploads of a connection together to about 1 MiB/s at a round trip of 60 ms.
const DOWNSTREAM_H2_WINDOW_BYTES: u32 = 1024 * 1024;

/// What a request's headers may take when `limits.maxRequestHeaderSize` is disabled.
const UNLIMITED_H2_HEADER_BYTES: usize = 1024 * 1024;

fn downstream_h2_options(
    limits: &options::ProxyLimitsOptionsParsed,
) -> pingora::protocols::http::v2::server::H2Options {
    // HTTP/2 counts 32 bytes more per header than the router does. Leaving room for them, and for
    // the pseudo-headers, lets the router decide about every request within its own limits.
    const HEADER_OVERHEAD: usize = 32;
    const PSEUDO_HEADERS: usize = 8;
    let headers = limits
        .max_request_headers
        .unwrap_or(options::defaults::MAX_REQUEST_HEADERS);
    let header_list_bytes = limits
        .max_request_header_bytes
        .unwrap_or(UNLIMITED_H2_HEADER_BYTES)
        .saturating_add(
            headers
                .saturating_add(PSEUDO_HEADERS)
                .saturating_mul(HEADER_OVERHEAD),
        );

    let mut h2 = pingora::protocols::http::v2::server::default_h2_options();
    h2.max_header_list_size(u32::try_from(header_list_bytes).unwrap_or(u32::MAX))
        .initial_window_size(DOWNSTREAM_H2_WINDOW_BYTES)
        .initial_connection_window_size(DOWNSTREAM_H2_WINDOW_BYTES);
    h2
}

/// Loads the certificate here because Pingora loads it only once the listener starts, where an
/// unusable one panics after `start()` has resolved.
fn tls_settings(
    tls: &options::ListenerTlsOptionsParsed,
) -> DeferredResult<pingora::listeners::tls::TlsSettings> {
    use pingora::tls::{CryptoProvider, sign};

    let invalid = |reason: String| {
        DeferredJsError::type_error(
            errors::codes::INVALID_PROXY_OPTIONS,
            format!(
                "Failed to configure TLS using cert '{}' and key '{}': {reason}",
                tls.cert_path, tls.key_path
            ),
        )
    };

    let (certs, key) = pingora::tls::load_certs_and_key_files(&tls.cert_path, &tls.key_path)
        .map_err(|e| invalid(e.to_string()))?
        .ok_or_else(|| {
            invalid("the files must hold a PEM certificate and an unencrypted PEM key".to_string())
        })?;
    pingora::tls::install_default_crypto_provider();
    let provider = CryptoProvider::get_default().expect("the provider was just installed");
    let certified =
        sign::CertifiedKey::from_der(certs, key, provider).map_err(|e| invalid(e.to_string()))?;

    let mut settings =
        pingora::listeners::tls::TlsSettings::intermediate(&tls.cert_path, &tls.key_path)
            .map_err(|e| invalid(e.to_string()))?;
    settings.set_cert_resolver(Arc::new(sign::SingleCertAndKey::from(certified)));
    if tls.enable_h2 {
        settings.enable_h2();
    }
    Ok(settings)
}

fn build_router_config(
    options: &options::ProxyOptionsParsed,
    pools: &HashMap<(String, lb::TransportKind), AppPool>,
) -> router::RouterConfig {
    let mut subdomain_routes = HashMap::new();
    let mut path_routes = HashMap::new();
    let mut default_app = None;
    let mut apps = Vec::with_capacity(options.applications.len());

    for (app_idx, app) in options.applications.iter().enumerate() {
        let app_name: Arc<str> = Arc::from(app.name.as_str());
        match &app.routing {
            options::ApplicationRoutingParsed::Subdomain { name } => {
                subdomain_routes.insert(name.to_ascii_lowercase(), app_idx);
            }
            options::ApplicationRoutingParsed::Path { name } => {
                path_routes.insert(name.clone(), (app_idx, Arc::from(name.as_str())));
            }
            options::ApplicationRoutingParsed::Default => {
                default_app = Some(app_idx);
            }
        }

        let http1 = pools
            .get(&(app.name.clone(), lb::TransportKind::Http1))
            .map(|pool| Arc::clone(&pool.config));
        let ws = pools
            .get(&(app.name.clone(), lb::TransportKind::Ws))
            .map(|pool| Arc::clone(&pool.config));
        let http2 = pools
            .get(&(app.name.clone(), lb::TransportKind::Http2))
            .map(|pool| Arc::clone(&pool.config));
        apps.push(router::AppEntry {
            name: app_name,
            pools: router::AppPools { http1, ws, http2 },
            max_request_body_bytes: app.max_request_body_bytes,
        });
    }

    router::RouterConfig {
        subdomain_routes,
        path_routes,
        default_app,
        apps: apps.into_boxed_slice(),
    }
}

fn lb_service_name(app: &str, transport: lb::TransportKind) -> String {
    match transport {
        lb::TransportKind::Http1 => format!("lb:{app}:http"),
        lb::TransportKind::Http2 => format!("lb:{app}:http2"),
        lb::TransportKind::Ws => format!("lb:{app}:ws"),
    }
}

fn parse_port_upstream(env: &Env, upstream: UpstreamOptions) -> Result<PortUpstream> {
    match upstream {
        Either::A(port) => {
            if port.r#type != "port" {
                return Err(errors::generic_error(
                    env,
                    errors::codes::UNSUPPORTED_UPSTREAM_TYPE,
                    format!("Unsupported upstream type '{}'", port.r#type),
                ));
            }

            let transport = match port.transport.as_str() {
                "http" => lb::TransportKind::Http1,
                "http2" => lb::TransportKind::Http2,
                "ws" => lb::TransportKind::Ws,
                other => {
                    return errors::throw_type_error(
                        env,
                        errors::codes::INVALID_PROXY_OPTIONS,
                        format!("Unknown upstream transport '{other}'"),
                    );
                }
            };

            if port.port == 0 || port.port > u16::MAX as u32 {
                return errors::throw_type_error(
                    env,
                    errors::codes::INVALID_PROXY_OPTIONS,
                    "PortUpstreamOptions.port must be in range 1..=65535",
                );
            }

            if port.hostname.is_empty() {
                return errors::throw_type_error(
                    env,
                    errors::codes::INVALID_PROXY_OPTIONS,
                    "PortUpstreamOptions.hostname must be non-empty",
                );
            }

            Ok(PortUpstream {
                transport,
                secure: port.secure,
                hostname: port.hostname,
                port: port.port as u16,
            })
        }
        Either::B(unix) => {
            if unix.r#type != "unix" && unix.r#type != "unix_socket" {
                return Err(errors::generic_error(
                    env,
                    errors::codes::UNSUPPORTED_UPSTREAM_TYPE,
                    format!("Unsupported upstream type '{}'", unix.r#type),
                ));
            }
            Err(errors::generic_error(
                env,
                errors::codes::UNSUPPORTED_UPSTREAM_TYPE,
                "unix_socket upstreams are not supported",
            ))
        }
    }
}

fn verify_hostname_for_secure_upstream(
    app: &options::ApplicationOptionsParsed,
) -> DeferredResult<String> {
    match &app.routing {
        options::ApplicationRoutingParsed::Subdomain { name } => Ok(name.clone()),
        options::ApplicationRoutingParsed::Path { .. }
        | options::ApplicationRoutingParsed::Default => {
            let Some(sni) = &app.sni else {
                return Err(DeferredJsError::type_error(
                    errors::codes::INVALID_APPLICATION_OPTIONS,
                    "ApplicationOptions.sni is required when using secure upstreams for path/default routing",
                ));
            };
            Ok(sni.clone())
        }
    }
}

fn unknown_application(app_name: &str) -> DeferredJsError {
    DeferredJsError::generic(
        errors::codes::UNKNOWN_APPLICATION,
        format!("Unknown application '{app_name}'"),
    )
}

fn health_check_interval(options: &options::ProxyOptionsParsed) -> Duration {
    Duration::from_millis(options.health_check_interval_ms as u64)
}

fn spawn_pool_health_task(
    runtime: &tokio::runtime::Handle,
    pool: &AppPool,
    interval: Duration,
) -> server::ServiceHandle {
    lb::spawn_lb_health_task(
        runtime,
        pool.config.lb.clone(),
        pool.probe_now.clone(),
        interval,
    )
}

/// Returns `(secure, verify_hostname)` per transport. A pool must be all TLS or all plain, and
/// TLS pools need a hostname to verify.
fn validate_pool_tls(
    app: &options::ApplicationOptionsParsed,
    upstreams: &HashSet<PortUpstream>,
) -> DeferredResult<HashMap<lb::TransportKind, (bool, String)>> {
    let mut secure_by_transport = HashMap::new();
    for u in upstreams {
        if *secure_by_transport.entry(u.transport).or_insert(u.secure) != u.secure {
            return Err(DeferredJsError::type_error(
                errors::codes::INVALID_PROXY_OPTIONS,
                "Mixing secure and insecure upstreams within the same (app, transport) pool is not supported",
            ));
        }
    }

    secure_by_transport
        .into_iter()
        .map(|(transport, secure)| {
            let verify_hostname = if secure {
                verify_hostname_for_secure_upstream(app)?
            } else {
                String::new()
            };
            Ok((transport, (secure, verify_hostname)))
        })
        .collect()
}

/// Blocking: may look hostnames up in DNS.
fn resolve_upstreams(
    upstreams: HashSet<PortUpstream>,
) -> DeferredResult<HashMap<PortUpstream, Vec<SocketAddr>>> {
    upstreams
        .into_iter()
        .map(|u| {
            let addrs = (u.hostname.as_str(), u.port)
                .to_socket_addrs()
                .map_err(|e| {
                    DeferredJsError::type_error(
                        errors::codes::INVALID_PROXY_OPTIONS,
                        format!(
                            "Failed to resolve upstream '{}:{}': {e}",
                            u.hostname, u.port
                        ),
                    )
                })?
                .collect::<Vec<_>>();
            if addrs.is_empty() {
                return Err(DeferredJsError::type_error(
                    errors::codes::INVALID_PROXY_OPTIONS,
                    format!(
                        "Failed to resolve upstream '{}:{}': no addresses were returned",
                        u.hostname, u.port
                    ),
                ));
            }
            Ok((u, addrs))
        })
        .collect()
}

/// The backend addresses of each of an application's pools. Upstreams resolving to the same
/// address share one backend, which stays while any of them remains.
fn pool_members(upstreams: &AppUpstreams) -> HashMap<lb::TransportKind, BTreeSet<SocketAddr>> {
    let mut members = HashMap::<_, BTreeSet<_>>::new();
    for (u, addrs) in upstreams {
        members
            .entry(u.transport)
            .or_default()
            .extend(addrs.iter().copied());
    }
    members
}

async fn update_lb(lb: &lb::RoundRobinPool) -> Result<()> {
    // `lb::Members` discovery never fails, so this is not reachable in practice.
    lb.update()
        .await
        .map_err(|e| napi::Error::from_reason(format!("Failed to update load balancer: {e}")))
}

async fn new_pool(
    addrs: &BTreeSet<SocketAddr>,
    transport: lb::TransportKind,
    secure: bool,
    verify_hostname: String,
) -> Result<AppPool> {
    let members = lb::Members::default();
    members.set(addrs);
    let mut lb = lb::RoundRobinPool::new(members.clone());
    if secure {
        let mut check = TcpHealthCheck::new_tls(&verify_hostname);
        if transport == lb::TransportKind::Http2 {
            // Offered like for requests: some servers fail the handshake without it.
            check.peer_template.options.set_http_version(2, 2);
        }
        lb.set_health_check(check);
    } else {
        lb.set_health_check(TcpHealthCheck::new());
    }
    // Backends start healthy, so the pool routes to them as soon as it is published. Its health
    // task probes right away, then every interval; one failed or successful probe flips a
    // backend's health.
    update_lb(&lb).await?;

    Ok(AppPool {
        config: Arc::new(router::ResolvedPool {
            lb: Arc::new(lb),
            secure,
            verify_hostname,
            is_http2: transport == lb::TransportKind::Http2,
            transport,
        }),
        members,
        probe_now: Arc::new(Notify::new()),
    })
}

#[cfg(test)]
mod tests {
    use super::{
        AppUpstreams, PortUpstream, ProxyInner, ProxyState, apply_upstreams, build_router_config,
        pool_members,
    };
    use crate::lb::{self, TransportKind};
    use crate::{options, router, server};
    use std::collections::{BTreeSet, HashMap, HashSet};
    use std::net::{SocketAddr, TcpListener};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    /// A stopped proxy with one application, `app`, and no upstreams.
    fn stopped_proxy() -> Mutex<ProxyInner> {
        let limits = options::ProxyLimitsOptionsParsed::default();
        let timeouts = options::ProxyTimeoutOptionsParsed {
            downstream_header_timeout_ms: 10_000,
            downstream_body_idle_timeout_ms: 60_000,
            upstream_connect_timeout_ms: 5_000,
            upstream_read_timeout_ms: 60_000,
            upstream_write_timeout_ms: 60_000,
            downstream_keep_alive_timeout_seconds: 75,
        };
        let options = options::ProxyOptionsParsed {
            listen: "127.0.0.1:0".to_string(),
            tls: None,
            applications: vec![options::ApplicationOptionsParsed {
                name: "app".to_string(),
                routing: options::ApplicationRoutingParsed::Default,
                sni: None,
                max_request_body_bytes: None,
            }],
            threads: 1,
            health_check_interval_ms: 5_000,
            sticky_sessions: options::StickySessionOptionsParsed {
                enabled: false,
                cookie_name: "nmt_affinity".to_string(),
                header_name: "x-nmt-affinity-key".to_string(),
                ttl_ms: 600_000,
                max_entries: 20_000,
            },
            limits,
            timeouts: timeouts.clone(),
            health: None,
        };
        let router = Arc::new(router::Router::new(
            router::RouterConfig::default(),
            router::StickySessionConfig {
                enabled: false,
                cookie_name: options.sticky_sessions.cookie_name.clone(),
                header_name: options.sticky_sessions.header_name.clone(),
                ttl: Duration::from_secs(600),
                max_entries: options.sticky_sessions.max_entries,
                cookie_secure: false,
            },
            limits,
            timeouts,
            None,
        ));
        let inner = ProxyInner {
            options,
            state: ProxyState::Stopped,
            listen_address: None,
            start_notifier: None,
            stop_notifier: None,
            server: server::Server::new(),
            router,
            upstreams_by_app: HashMap::from([("app".to_string(), AppUpstreams::new())]),
            pools: HashMap::new(),
        };
        inner
            .router
            .update(build_router_config(&inner.options, &inner.pools));
        Mutex::new(inner)
    }

    /// Changes the upstreams of `app` the way `addUpstream()` and `removeUpstream()` do.
    async fn change_upstreams(
        proxy: &Mutex<ProxyInner>,
        change: impl FnOnce(&mut HashSet<PortUpstream>),
    ) -> bool {
        let runtime = tokio::runtime::Handle::current();
        let applied = apply_upstreams(proxy, &runtime, |current| {
            let mut next = current["app"].keys().cloned().collect();
            change(&mut next);
            Ok(HashMap::from([("app".to_string(), next)]))
        })
        .await;
        matches!(applied, Ok(Ok(())))
    }

    fn http1_pool(proxy: &Mutex<ProxyInner>) -> Arc<lb::RoundRobinPool> {
        let key = ("app".to_string(), TransportKind::Http1);
        proxy.lock().unwrap().pools[&key].config.lb.clone()
    }

    /// Two different local ports nothing listens on, so a probe of either is refused.
    fn closed_ports() -> (u16, u16) {
        // Both are held until both are known: a port closed first could be handed out again.
        let listeners = [(); 2].map(|()| TcpListener::bind("127.0.0.1:0").unwrap());
        let [first, second] = listeners.map(|listener| listener.local_addr().unwrap().port());
        (first, second)
    }

    #[tokio::test]
    async fn an_upstream_marked_down_stays_down_when_its_pool_gains_another() {
        let proxy = stopped_proxy();
        let (down, added) = closed_ports();
        assert!(
            change_upstreams(&proxy, |upstreams| {
                upstreams.insert(upstream(TransportKind::Http1, "127.0.0.1", down));
            })
            .await
        );
        let pool = http1_pool(&proxy);
        pool.backends().run_health_check(false).await;
        assert!(!pool.backends().ready(&lb::backend(addr(down))));

        assert!(
            change_upstreams(&proxy, |upstreams| {
                upstreams.insert(upstream(TransportKind::Http1, "127.0.0.1", added));
            })
            .await
        );

        let pool = http1_pool(&proxy);
        assert!(!pool.backends().ready(&lb::backend(addr(down))));
        // Not probed yet: a new upstream starts healthy.
        assert!(pool.backends().ready(&lb::backend(addr(added))));
    }

    #[tokio::test]
    async fn an_upstream_that_stays_is_not_resolved_again() {
        let proxy = stopped_proxy();
        // `.invalid` never resolves, so this upstream can only stay if it is not looked up.
        let kept = upstream(TransportKind::Http1, "kept.invalid", 3000);
        proxy
            .lock()
            .unwrap()
            .upstreams_by_app
            .get_mut("app")
            .unwrap()
            .insert(kept.clone(), vec![addr(3000)]);

        assert!(
            change_upstreams(&proxy, |upstreams| {
                upstreams.insert(upstream(TransportKind::Http1, "127.0.0.1", 3001));
            })
            .await
        );

        assert_eq!(
            proxy.lock().unwrap().upstreams_by_app["app"][&kept],
            vec![addr(3000)]
        );
    }

    fn upstream(transport: TransportKind, hostname: &str, port: u16) -> PortUpstream {
        PortUpstream {
            transport,
            secure: false,
            hostname: hostname.to_string(),
            port,
        }
    }

    fn addr(port: u16) -> SocketAddr {
        SocketAddr::from(([127, 0, 0, 1], port))
    }

    #[test]
    fn pool_members_split_by_transport_and_share_addresses() {
        let mut upstreams = AppUpstreams::new();
        upstreams.insert(
            upstream(TransportKind::Http1, "localhost", 3000),
            vec![addr(3000)],
        );
        upstreams.insert(
            upstream(TransportKind::Http1, "127.0.0.1", 3000),
            vec![addr(3000)],
        );
        upstreams.insert(
            upstream(TransportKind::Http1, "127.0.0.1", 3001),
            vec![addr(3001)],
        );
        upstreams.insert(
            upstream(TransportKind::Ws, "127.0.0.1", 3002),
            vec![addr(3002)],
        );

        let members = pool_members(&upstreams);
        assert_eq!(
            members[&TransportKind::Http1],
            BTreeSet::from([addr(3000), addr(3001)])
        );
        assert_eq!(members[&TransportKind::Ws], BTreeSet::from([addr(3002)]));
        assert!(!members.contains_key(&TransportKind::Http2));

        // The shared address stays while one upstream that resolved to it remains.
        upstreams.remove(&upstream(TransportKind::Http1, "localhost", 3000));
        assert_eq!(
            pool_members(&upstreams)[&TransportKind::Http1],
            BTreeSet::from([addr(3000), addr(3001)])
        );
    }
}
