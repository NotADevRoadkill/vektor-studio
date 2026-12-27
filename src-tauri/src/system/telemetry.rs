use crate::media::cache::CacheManager;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemTelemetry {
    pub total_ram_mb: u64,
    pub used_ram_mb: u64,
    pub free_ram_mb: u64,
    pub app_ram_mb: u64,
    pub cpu_usage_pct: f32,
    pub cache_used_mb: u64,
    pub cache_max_mb: u64,
    pub active_proxies: usize,
    pub memory_pressure: String, // "normal" | "elevated" | "critical"
}

pub fn spawn_telemetry_loop(
    app: AppHandle,
    cache: Arc<CacheManager>,
    active_proxies: Arc<AtomicUsize>,
    proxy_paused: Arc<AtomicBool>,
) {
    tauri::async_runtime::spawn(async move {
        let mut sys = System::new();
        let own_pid = Pid::from_u32(std::process::id());
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(2));
        let proc_refresh = ProcessRefreshKind::nothing().with_memory();
        let mut tick_count: u64 = 0;
        let mut cached_cache_stats = cache.stats();

        loop {
            interval.tick().await;
            sys.refresh_memory();
            sys.refresh_cpu_usage();
            // Memory-only process refresh avoids reading cmdlines/env/disk I/O for 200+ Windows processes
            sys.refresh_processes_specifics(ProcessesToUpdate::All, true, proc_refresh);
            if tick_count % 5 == 0 {
                cached_cache_stats = cache.stats();
            }
            tick_count = tick_count.wrapping_add(1);

            let total_ram_mb = sys.total_memory() / (1024 * 1024);
            let used_ram_mb = sys.used_memory() / (1024 * 1024);
            let free_ram_mb = sys.available_memory() / (1024 * 1024);

            // Sum Vektor main process + child WebView2/FFmpeg processes
            let mut app_bytes = 0u64;
            if let Some(p) = sys.process(own_pid) {
                app_bytes += p.memory();
            }
            for proc_info in sys.processes().values() {
                if proc_info.parent() == Some(own_pid) {
                    app_bytes += proc_info.memory();
                } else {
                    let name = proc_info.name().to_string_lossy().to_lowercase();
                    if name.contains("msedgewebview2") && proc_info.parent().is_some() {
                        // Attribute child WebView2 helpers under our process tree
                        if let Some(parent_pid) = proc_info.parent() {
                            if let Some(parent) = sys.process(parent_pid) {
                                if parent.parent() == Some(own_pid) || parent_pid == own_pid {
                                    app_bytes += proc_info.memory();
                                }
                            }
                        }
                    }
                }
            }

            let app_ram_mb = app_bytes / (1024 * 1024);
            let cpu_usage_pct = (sys.global_cpu_usage() * 10.0).round() / 10.0;
            let cache_stats = &cached_cache_stats;

            // Memory Pressure Guard tailored to 8 GB Windows 11 systems
            let memory_pressure = if free_ram_mb < 400 {
                proxy_paused.store(true, Ordering::Relaxed);
                "critical"
            } else if free_ram_mb < 850 {
                proxy_paused.store(false, Ordering::Relaxed);
                "elevated"
            } else {
                proxy_paused.store(false, Ordering::Relaxed);
                "normal"
            };

            let payload = SystemTelemetry {
                total_ram_mb,
                used_ram_mb,
                free_ram_mb,
                app_ram_mb,
                cpu_usage_pct,
                cache_used_mb: cache_stats.used_bytes / (1024 * 1024),
                cache_max_mb: cache_stats.max_bytes / (1024 * 1024),
                active_proxies: active_proxies.load(Ordering::Relaxed),
                memory_pressure: memory_pressure.to_string(),
            };

            let _ = app.emit("system:telemetry", payload);
        }
    });
}
