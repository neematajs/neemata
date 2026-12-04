use std::collections::{BTreeSet, HashMap};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use arc_swap::ArcSwap;
use pingora::lb::discovery::ServiceDiscovery;
use pingora::lb::health_check::HealthCheck;
use pingora::lb::{Backend, Backends};
use pingora::protocols::l4::socket::SocketAddr as PeerAddr;
use tokio::{
    runtime::Handle,
    sync::{Notify, watch},
};

use crate::server::ServiceHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[allow(dead_code)]
pub enum TransportKind {
    Http1,
    Http2,
    Ws,
}

/// The membership of one long-lived load balancer. Pingora's `Static` discovery cannot be
/// changed from outside its crate, so this is the source `LoadBalancer::update` reads.
#[derive(Clone, Default)]
pub struct Members(Arc<ArcSwap<BTreeSet<Backend>>>);

impl Members {
    pub fn set(&self, addrs: &BTreeSet<SocketAddr>) {
        let backends = addrs.iter().copied().map(backend).collect();
        self.0.store(Arc::new(backends));
    }
}

/// The pool member at `addr`. Pingora identifies a backend by address and weight, so this is
/// also how to ask a pool about one of its members.
pub fn backend(addr: SocketAddr) -> Backend {
    Backend {
        addr: PeerAddr::Inet(addr),
        weight: 1,
        ext: http::Extensions::new(),
    }
}

#[async_trait::async_trait]
impl ServiceDiscovery for Members {
    async fn discover(&self) -> pingora::Result<(BTreeSet<Backend>, HashMap<u64, bool>)> {
        Ok((BTreeSet::clone(&self.0.load()), HashMap::new()))
    }
}

/// A long-lived round-robin backend pool backed by Pingora's [`Backends`] for health checks.
///
/// Pingora's `LoadBalancer::select_with` allocates a `HashSet` per selection and advances a
/// shared atomic on every step, causing concurrent selections to collide on down members.
/// Keeping the sorted backend slice alongside a per-request starting cursor avoids per-request
/// heap allocations and guarantees every member is checked once under concurrency.
pub struct RoundRobinPool {
    backends: Backends,
    ordered: ArcSwap<Vec<Backend>>,
    cursor: AtomicUsize,
}

impl RoundRobinPool {
    /// Builds a pool fed by `members`. Its backends keep their health across later
    /// `members.set()` + `update()` calls; only backends new to it start healthy.
    pub fn new(members: Members) -> Self {
        Self {
            backends: Backends::new(Box::new(members)),
            ordered: ArcSwap::from_pointee(Vec::new()),
            cursor: AtomicUsize::new(0),
        }
    }

    pub fn set_health_check(&mut self, hc: Box<dyn HealthCheck + Send + Sync + 'static>) {
        self.backends.set_health_check(hc);
    }

    pub fn backends(&self) -> &Backends {
        &self.backends
    }

    pub async fn update(&self) -> pingora::Result<()> {
        self.backends
            .update(|backends| {
                self.ordered
                    .store(Arc::new(backends.iter().cloned().collect()));
            })
            .await
    }

    /// Selects the next backend in deterministic `BTreeSet` round-robin order approved by `accept`.
    ///
    /// Reserves the chosen slot via CAS on `cursor` so concurrent callers skipping down members
    /// cannot all land on the first healthy backend after them.
    pub fn select_with(
        &self,
        mut accept: impl FnMut(&Backend, bool) -> bool,
    ) -> Option<SocketAddr> {
        let members = self.ordered.load();
        let len = members.len();
        if len == 0 {
            return None;
        }
        let mut cur = self.cursor.load(Ordering::Relaxed);
        loop {
            // Reduce before adding `offset` so rollover past `usize::MAX` cannot skip slots
            // when `(usize::MAX + 1) % len != 0` (e.g. 32-bit targets with 3 backends).
            let base = cur % len;
            let mut chosen = None;
            for offset in 0..len {
                let idx = if base + offset < len {
                    base + offset
                } else {
                    base + offset - len
                };
                let backend = &members[idx];
                if accept(backend, self.backends.ready(backend)) {
                    chosen = backend.addr.as_inet().copied().map(|addr| (offset, addr));
                    break;
                }
            }
            let (offset, addr) = chosen?;
            match self.cursor.compare_exchange_weak(
                cur,
                cur.wrapping_add(offset + 1),
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return Some(addr),
                Err(observed) => cur = observed,
            }
        }
    }
}

/// Probes `pool`'s backends right away, then every `interval` and whenever `probe_now` is
/// notified, until shut down. Replaces `LoadBalancer::start`, which can only probe on its
/// fixed schedule, so backends added to a running pool are checked immediately.
pub fn spawn_lb_health_task(
    runtime: &Handle,
    pool: Arc<RoundRobinPool>,
    probe_now: Arc<Notify>,
    interval: Duration,
) -> ServiceHandle {
    let (shutdown, mut shutdown_rx) = watch::channel(false);

    let task = runtime.spawn(async move {
        loop {
            // Shutdown drops an in-flight pass; unreported backends keep their health.
            tokio::select! {
                biased;
                _ = shutdown_rx.changed() => return,
                () = pool.backends().run_health_check(false) => {}
            }
            tokio::select! {
                biased;
                _ = shutdown_rx.changed() => return,
                () = tokio::time::sleep(interval) => {}
                () = probe_now.notified() => {}
            }
        }
    });

    ServiceHandle { shutdown, task }
}

#[cfg(test)]
mod tests {
    use super::{Members, RoundRobinPool};
    use pingora::lb::Backend;
    use pingora::lb::health_check::HealthCheck;
    use std::collections::BTreeSet;
    use std::net::SocketAddr;

    /// Fails every probe, so any backend it checks is marked down.
    struct FailAll;

    #[async_trait::async_trait]
    impl HealthCheck for FailAll {
        async fn check(&self, _target: &Backend) -> pingora::Result<()> {
            Err(pingora::Error::new_str("down"))
        }

        fn health_threshold(&self, _success: bool) -> usize {
            1
        }
    }

    fn addrs(ports: &[u16]) -> BTreeSet<SocketAddr> {
        ports
            .iter()
            .map(|port| SocketAddr::from(([127, 0, 0, 1], *port)))
            .collect()
    }

    fn backend(port: u16) -> Backend {
        Backend::new(&format!("127.0.0.1:{port}")).unwrap()
    }

    #[tokio::test]
    async fn membership_updates_keep_the_health_of_retained_backends() {
        let members = Members::default();
        members.set(&addrs(&[1, 2]));
        let mut lb = RoundRobinPool::new(members.clone());
        lb.set_health_check(Box::new(FailAll));
        lb.update().await.unwrap();

        lb.backends().run_health_check(false).await;
        assert!(!lb.backends().ready(&backend(1)));
        assert!(!lb.backends().ready(&backend(2)));

        members.set(&addrs(&[1, 3]));
        lb.update().await.unwrap();

        assert!(
            !lb.backends().ready(&backend(1)),
            "retained backend stays down"
        );
        assert!(lb.backends().ready(&backend(3)), "new backend starts up");
        assert!(
            !lb.backends().ready(&backend(2)),
            "removed backend is not ready"
        );
        let selected = lb
            .select_with(|_, ready| ready)
            .map(|addr| addr.to_string());
        assert_eq!(selected.as_deref(), Some("127.0.0.1:3"));
    }

    #[tokio::test]
    async fn select_visits_every_slot_across_cursor_rollover() {
        let members = Members::default();
        members.set(&addrs(&[1, 2, 3]));
        let pool = RoundRobinPool::new(members);
        pool.update().await.unwrap();

        let only_middle = SocketAddr::from(([127, 0, 0, 1], 2));
        for start in [usize::MAX - 2, usize::MAX - 1, usize::MAX] {
            pool.cursor
                .store(start, std::sync::atomic::Ordering::Relaxed);
            let selected = pool.select_with(|b, _| b.addr.as_inet() == Some(&only_middle));
            assert_eq!(selected, Some(only_middle), "cursor start {start}");
        }
    }
}
