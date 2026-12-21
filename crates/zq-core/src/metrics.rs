use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppResourceMetrics {
    pub cpu_percent: f32,
    pub memory_bytes: u64,
    pub backend_memory_bytes: u64,
    pub webview_memory_bytes: u64,
    pub process_count: usize,
}

#[derive(Default)]
pub struct MetricsSampler {
    prev_at: Option<Instant>,
    prev_cpu_ticks_100ns: HashMap<u32, u64>,
    last_sample: Option<(Instant, AppResourceMetrics)>,
}

const MIN_POLL_INTERVAL: Duration = Duration::from_millis(800);
const MIN_DELTA_WINDOW: Duration = Duration::from_millis(10);
const MAX_DELTA_WINDOW: Duration = Duration::from_secs(15);

fn collect_descendants(root_pid: u32, pairs: &[(u32, u32)]) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for &(pid, ppid) in pairs {
        if pid != ppid {
            children.entry(ppid).or_default().push(pid);
        }
    }
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    let mut out = Vec::new();
    if visited.insert(root_pid) {
        queue.push_back(root_pid);
        out.push(root_pid);
    }
    while let Some(pid) = queue.pop_front() {
        if let Some(kids) = children.get(&pid) {
            for &kid in kids {
                if visited.insert(kid) {
                    queue.push_back(kid);
                    out.push(kid);
                }
            }
        }
    }
    out
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn compute_delta_cpu_percent(
    prev_at: Option<Instant>,
    prev_ticks: &HashMap<u32, u64>,
    now: Instant,
    curr_ticks: &HashMap<u32, u64>,
) -> f32 {
    let Some(prev) = prev_at else {
        return 0.0;
    };
    let elapsed = now.saturating_duration_since(prev);
    if elapsed < MIN_DELTA_WINDOW || elapsed > MAX_DELTA_WINDOW {
        return 0.0;
    }
    let mut delta_ticks = 0u64;
    for (&pid, &curr) in curr_ticks {
        if let Some(&old) = prev_ticks.get(&pid) {
            delta_ticks = delta_ticks.saturating_add(curr.saturating_sub(old));
        }
    }
    let elapsed_100ns = elapsed.as_nanos() as f64 / 100.0;
    if elapsed_100ns <= 0.0 {
        return 0.0;
    }
    let num_cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1) as f64;
    let raw_pct = ((delta_ticks as f64 / elapsed_100ns) / num_cpus * 100.0).clamp(0.0, 100.0);
    ((raw_pct * 10.0).round() / 10.0) as f32
}

impl MetricsSampler {
    pub fn sample(&mut self) -> AppResourceMetrics {
        let now = Instant::now();
        if let Some((last_at, ref cached)) = self.last_sample {
            if now.saturating_duration_since(last_at) < MIN_POLL_INTERVAL {
                return cached.clone();
            }
        }

        let root_pid = std::process::id();
        let metrics = self.sample_platform(root_pid, now);
        self.last_sample = Some((now, metrics.clone()));
        metrics
    }

    #[cfg(target_os = "windows")]
    fn sample_platform(&mut self, root_pid: u32, now: Instant) -> AppResourceMetrics {
        use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };
        use windows_sys::Win32::System::ProcessStatus::{
            K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
        };
        use windows_sys::Win32::System::Threading::{
            GetCurrentProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };

        #[inline]
        fn filetime_to_u64(ft: FILETIME) -> u64 {
            ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
        }

        let mut pairs: Vec<(u32, u32)> = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap != INVALID_HANDLE_VALUE && !snap.is_null() {
                let mut entry: PROCESSENTRY32W = std::mem::zeroed();
                entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
                if Process32FirstW(snap, &mut entry) != 0 {
                    loop {
                        pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
                        if Process32NextW(snap, &mut entry) == 0 {
                            break;
                        }
                    }
                }
                CloseHandle(snap);
            }
        }

        let tree_pids = collect_descendants(root_pid, &pairs);
        let mut total_bytes = 0u64;
        let mut backend_bytes = 0u64;
        let mut curr_ticks: HashMap<u32, u64> = HashMap::with_capacity(tree_pids.len());

        for &pid in &tree_pids {
            unsafe {
                let opened = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                let (handle, should_close) = if !opened.is_null() {
                    (opened, true)
                } else if pid == root_pid {
                    (GetCurrentProcess(), false)
                } else {
                    continue;
                };

                let mut mem: PROCESS_MEMORY_COUNTERS_EX = std::mem::zeroed();
                mem.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
                if K32GetProcessMemoryInfo(
                    handle,
                    &mut mem as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
                    mem.cb,
                ) != 0
                {
                    let bytes = if mem.PrivateUsage > 0 {
                        mem.PrivateUsage as u64
                    } else {
                        mem.WorkingSetSize as u64
                    };
                    total_bytes = total_bytes.saturating_add(bytes);
                    if pid == root_pid {
                        backend_bytes = bytes;
                    }
                }

                let mut creation: FILETIME = std::mem::zeroed();
                let mut exit: FILETIME = std::mem::zeroed();
                let mut kernel: FILETIME = std::mem::zeroed();
                let mut user: FILETIME = std::mem::zeroed();
                if GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) != 0 {
                    let ticks = filetime_to_u64(kernel).saturating_add(filetime_to_u64(user));
                    curr_ticks.insert(pid, ticks);
                }

                if should_close {
                    CloseHandle(handle);
                }
            }
        }

        let cpu_percent =
            compute_delta_cpu_percent(self.prev_at, &self.prev_cpu_ticks_100ns, now, &curr_ticks);
        self.prev_at = Some(now);
        self.prev_cpu_ticks_100ns = curr_ticks;

        AppResourceMetrics {
            cpu_percent,
            memory_bytes: total_bytes,
            backend_memory_bytes: backend_bytes,
            webview_memory_bytes: total_bytes.saturating_sub(backend_bytes),
            process_count: tree_pids.len().max(1),
        }
    }

    #[cfg(target_os = "linux")]
    fn sample_platform(&mut self, root_pid: u32, now: Instant) -> AppResourceMetrics {
        let mut pairs: Vec<(u32, u32)> = Vec::new();
        let mut raw_ticks: HashMap<u32, u64> = HashMap::new();

        if let Ok(entries) = std::fs::read_dir("/proc") {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                let Ok(pid) = name_str.parse::<u32>() else {
                    continue;
                };
                let stat_path = entry.path().join("stat");
                let Ok(stat) = std::fs::read_to_string(stat_path) else {
                    continue;
                };
                let Some(close_idx) = stat.rfind(')') else {
                    continue;
                };
                let rest = &stat[close_idx + 1..];
                let fields: Vec<&str> = rest.split_whitespace().collect();
                // After ')': [0]=state, [1]=ppid, [11]=utime, [12]=stime
                if fields.len() > 12 {
                    if let Ok(ppid) = fields[1].parse::<u32>() {
                        pairs.push((pid, ppid));
                    }
                    let utime = fields[11].parse::<u64>().unwrap_or(0);
                    let stime = fields[12].parse::<u64>().unwrap_or(0);
                    raw_ticks.insert(pid, utime.saturating_add(stime).saturating_mul(100_000));
                }
            }
        }

        let tree_pids = collect_descendants(root_pid, &pairs);
        let mut total_bytes = 0u64;
        let mut backend_bytes = 0u64;
        let mut curr_ticks: HashMap<u32, u64> = HashMap::with_capacity(tree_pids.len());

        for &pid in &tree_pids {
            if let Some(&ticks) = raw_ticks.get(&pid) {
                curr_ticks.insert(pid, ticks);
            }
            let status_path = format!("/proc/{pid}/status");
            if let Ok(status) = std::fs::read_to_string(status_path) {
                for line in status.lines() {
                    if let Some(val) = line.strip_prefix("VmRSS:") {
                        if let Some(kb_str) = val.split_whitespace().next() {
                            if let Ok(kb) = kb_str.parse::<u64>() {
                                let bytes = kb.saturating_mul(1024);
                                total_bytes = total_bytes.saturating_add(bytes);
                                if pid == root_pid {
                                    backend_bytes = bytes;
                                }
                            }
                        }
                        break;
                    }
                }
            }
        }

        let cpu_percent =
            compute_delta_cpu_percent(self.prev_at, &self.prev_cpu_ticks_100ns, now, &curr_ticks);
        self.prev_at = Some(now);
        self.prev_cpu_ticks_100ns = curr_ticks;

        AppResourceMetrics {
            cpu_percent,
            memory_bytes: total_bytes,
            backend_memory_bytes: backend_bytes,
            webview_memory_bytes: total_bytes.saturating_sub(backend_bytes),
            process_count: tree_pids.len().max(1),
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    fn sample_platform(&mut self, root_pid: u32, _now: Instant) -> AppResourceMetrics {
        let output = std::process::Command::new("ps")
            .args(["-axo", "pid=,ppid=,rss=,%cpu="])
            .output();
        let Ok(out) = output else {
            return AppResourceMetrics {
                process_count: 1,
                ..Default::default()
            };
        };
        let stdout = String::from_utf8_lossy(&out.stdout);
        let mut pairs: Vec<(u32, u32)> = Vec::new();
        let mut proc_stats: HashMap<u32, (u64, f64)> = HashMap::new();
        for line in stdout.lines() {
            let mut cols = line.split_whitespace();
            let (Some(pid_s), Some(ppid_s), Some(rss_s), Some(cpu_s)) =
                (cols.next(), cols.next(), cols.next(), cols.next())
            else {
                continue;
            };
            let (Ok(pid), Ok(ppid)) = (pid_s.parse::<u32>(), ppid_s.parse::<u32>()) else {
                continue;
            };
            let rss_bytes = rss_s.parse::<u64>().unwrap_or(0).saturating_mul(1024);
            let pcpu = cpu_s.parse::<f64>().unwrap_or(0.0);
            pairs.push((pid, ppid));
            proc_stats.insert(pid, (rss_bytes, pcpu));
        }

        let tree_pids = collect_descendants(root_pid, &pairs);
        let mut total_bytes = 0u64;
        let mut backend_bytes = 0u64;
        let mut sum_pcpu = 0.0f64;
        for &pid in &tree_pids {
            if let Some(&(rss, pcpu)) = proc_stats.get(&pid) {
                total_bytes = total_bytes.saturating_add(rss);
                if pid == root_pid {
                    backend_bytes = rss;
                }
                sum_pcpu += pcpu;
            }
        }
        let num_cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1) as f64;
        let normalized = (sum_pcpu / num_cpus).clamp(0.0, 100.0);
        let cpu_percent = ((normalized * 10.0).round() / 10.0) as f32;

        AppResourceMetrics {
            cpu_percent,
            memory_bytes: total_bytes,
            backend_memory_bytes: backend_bytes,
            webview_memory_bytes: total_bytes.saturating_sub(backend_bytes),
            process_count: tree_pids.len().max(1),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::MetricsSampler;

    #[test]
    fn test_sample_app_metrics_returns_nonzero_memory() {
        let mut sampler = MetricsSampler::default();
        let m = sampler.sample();
        assert!(m.memory_bytes > 0, "expected memory_bytes > 0, got {}", m.memory_bytes);
        assert!(
            m.backend_memory_bytes > 0,
            "expected backend_memory_bytes > 0, got {}",
            m.backend_memory_bytes
        );
        assert!(m.process_count >= 1);
        assert!(m.cpu_percent >= 0.0 && m.cpu_percent <= 100.0);
    }
}
