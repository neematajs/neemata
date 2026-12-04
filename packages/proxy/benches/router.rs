use std::collections::HashMap;
use std::hint::black_box;
use std::sync::Arc;

use criterion::{BatchSize, Criterion, criterion_group, criterion_main};
use neemata_proxy::bench::{
    AppEntry, AppPools, BenchStickySessions, RouterConfig, resolve_route_for_bench,
    strip_first_path_segment_for_bench,
};

fn router_config(route_count: usize) -> RouterConfig {
    let mut subdomain_routes = HashMap::with_capacity(route_count);
    let mut path_routes = HashMap::with_capacity(route_count);
    let mut apps = Vec::with_capacity(route_count + 1);

    for index in 0..route_count {
        let app_name: Arc<str> = Arc::from(format!("app-{index}"));
        let path_name = format!("path-{index}");
        subdomain_routes.insert(format!("app-{index}.test"), index);
        path_routes.insert(path_name.clone(), (index, Arc::from(path_name)));
        apps.push(AppEntry {
            name: app_name,
            pools: AppPools::default(),
            max_request_body_bytes: None,
        });
    }

    let default_idx = apps.len();
    apps.push(AppEntry {
        name: Arc::from("default"),
        pools: AppPools::default(),
        max_request_body_bytes: None,
    });

    RouterConfig {
        subdomain_routes,
        path_routes,
        default_app: Some(default_idx),
        apps: apps.into_boxed_slice(),
    }
}

fn bench_route_resolution(c: &mut Criterion) {
    let config = router_config(1_000);
    let mut group = c.benchmark_group("router/route_resolution");

    group.bench_function("subdomain_hit", |b| {
        b.iter(|| {
            black_box(resolve_route_for_bench(
                black_box(&config),
                black_box(Some("app-500.test")),
                black_box(None),
            ))
        });
    });

    group.bench_function("path_hit", |b| {
        b.iter(|| {
            black_box(resolve_route_for_bench(
                black_box(&config),
                black_box(None),
                black_box(Some("path-500")),
            ))
        });
    });

    group.bench_function("default_hit", |b| {
        b.iter(|| {
            black_box(resolve_route_for_bench(
                black_box(&config),
                black_box(Some("missing.test")),
                black_box(Some("missing")),
            ))
        });
    });

    group.finish();
}

fn bench_path_rewrite(c: &mut Criterion) {
    let mut group = c.benchmark_group("router/path_rewrite");

    group.bench_function("borrowed_without_query", |b| {
        b.iter(|| {
            black_box(strip_first_path_segment_for_bench(
                black_box("/app/api/users"),
                black_box("app"),
            ))
        });
    });

    group.bench_function("borrowed_with_query", |b| {
        b.iter(|| {
            black_box(strip_first_path_segment_for_bench(
                black_box("/app/api/users?page=1&limit=25"),
                black_box("app"),
            ))
        });
    });

    group.bench_function("owned_root_with_query", |b| {
        b.iter(|| {
            black_box(strip_first_path_segment_for_bench(
                black_box("/app?page=1&limit=25"),
                black_box("app"),
            ))
        });
    });

    group.bench_function("boundary_miss", |b| {
        b.iter(|| {
            black_box(strip_first_path_segment_for_bench(
                black_box("/application/api/users"),
                black_box("app"),
            ))
        });
    });

    group.finish();
}

fn bench_sticky_sessions(c: &mut Criterion) {
    let mut group = c.benchmark_group("router/sticky_sessions");

    group.bench_function("lookup_hit", |b| {
        let state = BenchStickySessions::new(20_000);
        state.bind("client-1");

        b.iter(|| black_box(state.lookup(black_box("client-1"))));
    });

    group.bench_function("bind", |b| {
        b.iter_batched(
            || BenchStickySessions::new(20_000),
            |state| {
                state.bind(black_box("client-1"));
                black_box(state);
            },
            BatchSize::SmallInput,
        );
    });

    group.bench_function("generate_affinity_key", |b| {
        let state = BenchStickySessions::new(20_000);
        b.iter(|| black_box(state.generate_affinity_key()));
    });

    group.finish();
}

criterion_group!(
    benches,
    bench_route_resolution,
    bench_path_rewrite,
    bench_sticky_sessions
);
criterion_main!(benches);
