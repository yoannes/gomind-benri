use crate::protocol::{
    detect_container_runtime, get_hostname, os_name, run_cmd, send, unix_ts_secs, SHUTDOWN,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Clone)]
struct CachedStats {
    cpu_percent: Option<f64>,
    cpu_text: String,
    mem_usage_text: String,
    mem_percent: Option<f64>,
    net_io: String,
    block_io: String,
    pids: Option<i64>,
}

pub struct DockerState {
    runtime: Mutex<Option<String>>,
    cached_stats: Mutex<HashMap<String, CachedStats>>,
    poll_interval_secs: Mutex<f64>,
    disk_path: Mutex<Option<String>>,
    monitoring: Once,
    event_dirty: AtomicBool,
}

impl DockerState {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            runtime: Mutex::new(detect_container_runtime()),
            cached_stats: Mutex::new(HashMap::new()),
            poll_interval_secs: Mutex::new(5.0),
            disk_path: Mutex::new(None),
            monitoring: Once::new(),
            event_dirty: AtomicBool::new(false),
        })
    }

    pub fn runtime_name(&self) -> Option<String> {
        let mut rt = self.runtime.lock().expect("runtime mutex poisoned");
        if rt.is_none() {
            *rt = detect_container_runtime();
        }
        rt.clone()
    }

    pub fn set_poll_interval(&self, secs: f64) {
        let clamped = secs.clamp(2.0, 300.0);
        *self
            .poll_interval_secs
            .lock()
            .expect("poll interval secs mutex poisoned") = clamped;
    }

    pub fn poll_interval(&self) -> f64 {
        *self
            .poll_interval_secs
            .lock()
            .expect("poll interval secs mutex poisoned")
    }

    pub fn configure_monitoring(self: &Arc<Self>, disk_path: Option<&str>) {
        let path = disk_path.filter(|p| p.starts_with('/') && !p.contains('\0'));
        let mut current = self.disk_path.lock().expect("disk path mutex poisoned");
        if current.as_deref() != path {
            *current = path.map(String::from);
            if self.monitoring.is_completed() {
                self.event_dirty.store(true, Ordering::SeqCst);
            }
        }
        drop(current);
        // Wait for the project folder before taking the first reading.
        self.monitoring.call_once(|| self.spawn_background_loops());
    }

    pub fn push_host_containers(&self, include_stats: bool, reason: &str) {
        let disk_path = self
            .disk_path
            .lock()
            .expect("disk path mutex poisoned")
            .clone();
        let host = collect_host_metrics(disk_path.as_deref());
        let rt = self.runtime_name();
        let (rt_status, mut containers) = collect_containers(rt.as_deref(), include_stats);

        let mut cache = self
            .cached_stats
            .lock()
            .expect("cached stats mutex poisoned");
        if include_stats {
            cache.clear();
            for c in &containers {
                if let Some(id) = c.get("id").and_then(|v| v.as_str()) {
                    cache.insert(
                        id.to_string(),
                        CachedStats {
                            cpu_percent: c.get("cpuPercent").and_then(|v| v.as_f64()),
                            cpu_text: c
                                .get("cpuText")
                                .and_then(|v| v.as_str())
                                .unwrap_or("—")
                                .to_string(),
                            mem_usage_text: c
                                .get("memUsageText")
                                .and_then(|v| v.as_str())
                                .unwrap_or("—")
                                .to_string(),
                            mem_percent: c.get("memPercent").and_then(|v| v.as_f64()),
                            net_io: c
                                .get("netIo")
                                .and_then(|v| v.as_str())
                                .unwrap_or("—")
                                .to_string(),
                            block_io: c
                                .get("blockIo")
                                .and_then(|v| v.as_str())
                                .unwrap_or("—")
                                .to_string(),
                            pids: c.get("pids").and_then(|v| v.as_i64()),
                        },
                    );
                }
            }
        } else {
            for c in &mut containers {
                let is_running = c
                    .get("state")
                    .and_then(|v| v.as_str())
                    .map(|s| s.eq_ignore_ascii_case("running"))
                    .unwrap_or(false);
                if !is_running {
                    continue;
                }
                if let Some(id) = c.get("id").and_then(|v| v.as_str()) {
                    if let Some(st) = cache.get(id) {
                        if let Some(obj) = c.as_object_mut() {
                            obj.insert("cpuPercent".into(), json!(st.cpu_percent));
                            obj.insert("cpuText".into(), json!(st.cpu_text));
                            obj.insert("memUsageText".into(), json!(st.mem_usage_text));
                            obj.insert("memPercent".into(), json!(st.mem_percent));
                            obj.insert("netIo".into(), json!(st.net_io));
                            obj.insert("blockIo".into(), json!(st.block_io));
                            obj.insert("pids".into(), json!(st.pids));
                        }
                    }
                }
            }
        }
        drop(cache);

        send(&json!({
            "type": "host_containers",
            "reason": reason,
            "ts": unix_ts_secs(),
            "host": host,
            "containerRuntime": rt_status,
            "containers": containers,
        }));
    }

    fn spawn_background_loops(self: &Arc<Self>) {
        // 1. Docker events push watcher
        let s1 = Arc::clone(self);
        thread::spawn(move || {
            while !SHUTDOWN.load(Ordering::SeqCst) {
                let Some(rt) = s1.runtime_name() else {
                    sleep_interruptible(Duration::from_secs(5));
                    continue;
                };
                let mut child = match Command::new(&rt)
                    .args([
                        "events",
                        "--filter",
                        "type=container",
                        "--format",
                        "{{json .}}",
                    ])
                    .env("PATH", crate::protocol::augmented_path())
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                {
                    Ok(c) => c,
                    Err(_) => {
                        sleep_interruptible(Duration::from_secs(3));
                        continue;
                    }
                };

                if let Some(stdout) = child.stdout.take() {
                    let reader = BufReader::new(stdout);
                    for line in reader.lines() {
                        if SHUTDOWN.load(Ordering::SeqCst) {
                            break;
                        }
                        let Ok(raw) = line else { break };
                        let trimmed = raw.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(ev) = serde_json::from_str::<Value>(trimmed) {
                            let action = ev
                                .get("Action")
                                .or_else(|| ev.get("status"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_lowercase();
                            if action.starts_with("exec_") {
                                continue;
                            }
                        }
                        s1.event_dirty.store(true, Ordering::SeqCst);
                    }
                }

                let _ = child.kill();
                let _ = child.wait();
                sleep_interruptible(Duration::from_secs(2));
            }
        });

        // 2. Event burst debouncer (250ms)
        let s2 = Arc::clone(self);
        thread::spawn(move || {
            while !SHUTDOWN.load(Ordering::SeqCst) {
                if s2.event_dirty.swap(false, Ordering::SeqCst) {
                    sleep_interruptible(Duration::from_millis(250));
                    s2.event_dirty.store(false, Ordering::SeqCst);
                    if !SHUTDOWN.load(Ordering::SeqCst) {
                        s2.push_host_containers(false, "docker_event");
                    }
                } else {
                    thread::sleep(Duration::from_millis(120));
                }
            }
        });

        // 3. Periodic stats + host telemetry loop
        let s3 = Arc::clone(self);
        thread::spawn(move || {
            s3.push_host_containers(true, "startup");
            while !SHUTDOWN.load(Ordering::SeqCst) {
                let wait_secs = s3.poll_interval().max(2.0);
                sleep_interruptible(Duration::from_secs_f64(wait_secs));
                if SHUTDOWN.load(Ordering::SeqCst) {
                    break;
                }
                s3.push_host_containers(true, "poll");
            }
        });
    }
}

pub fn sleep_interruptible(dur: Duration) {
    let deadline = Instant::now() + dur;
    while !SHUTDOWN.load(Ordering::SeqCst) && Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(Instant::now());
        thread::sleep(rem.min(Duration::from_millis(150)));
    }
}

pub fn start_logs_stream(
    docker: Arc<DockerState>,
    sub_id: String,
    container_id: String,
    tail: usize,
    stop: Arc<AtomicBool>,
    child_slot: Arc<Mutex<Option<Child>>>,
) {
    thread::spawn(move || {
        let Some(rt) = docker.runtime_name() else {
            send(&json!({
                "type": "logs_error",
                "subId": sub_id,
                "error": "Container runtime not found",
            }));
            return;
        };

        let safe_tail = tail.clamp(10, 1000).to_string();
        let mut child = match Command::new(&rt)
            .args([
                "logs",
                "-f",
                "--tail",
                &safe_tail,
                "--timestamps",
                &container_id,
            ])
            .env("PATH", crate::protocol::augmented_path())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                send(&json!({
                    "type": "logs_error",
                    "subId": sub_id,
                    "error": e.to_string(),
                }));
                return;
            }
        };

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        *child_slot.lock().expect("child slot mutex poisoned") = Some(child);

        send(&json!({
            "type": "logs_chunk",
            "subId": sub_id,
            "containerId": container_id,
            "lines": [],
            "reset": true,
        }));

        let (tx, rx) = std::sync::mpsc::channel::<String>();

        let spawn_reader = |pipe: Option<std::process::ChildStdout>,
                            err_pipe: Option<std::process::ChildStderr>,
                            tx: std::sync::mpsc::Sender<String>,
                            stop_r: Arc<AtomicBool>| {
            thread::spawn(move || {
                if let Some(p) = pipe {
                    for line in BufReader::new(p).lines() {
                        if stop_r.load(Ordering::SeqCst) || SHUTDOWN.load(Ordering::SeqCst) {
                            break;
                        }
                        match line {
                            Ok(l) => {
                                if tx.send(l).is_err() {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                } else if let Some(p) = err_pipe {
                    for line in BufReader::new(p).lines() {
                        if stop_r.load(Ordering::SeqCst) || SHUTDOWN.load(Ordering::SeqCst) {
                            break;
                        }
                        match line {
                            Ok(l) => {
                                if tx.send(l).is_err() {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                }
            })
        };

        let t1 = spawn_reader(stdout, None, tx.clone(), Arc::clone(&stop));
        let t2 = spawn_reader(None, stderr, tx, Arc::clone(&stop));

        let mut batch: Vec<String> = Vec::new();
        let mut last_flush = Instant::now();

        loop {
            if stop.load(Ordering::SeqCst) || SHUTDOWN.load(Ordering::SeqCst) {
                break;
            }
            match rx.recv_timeout(Duration::from_millis(120)) {
                Ok(line) => {
                    batch.push(line);
                    if batch.len() >= 50 || last_flush.elapsed() >= Duration::from_millis(120) {
                        send(&json!({
                            "type": "logs_chunk",
                            "subId": sub_id,
                            "containerId": container_id,
                            "lines": batch,
                            "reset": false,
                        }));
                        batch = Vec::new();
                        last_flush = Instant::now();
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if !batch.is_empty() {
                        send(&json!({
                            "type": "logs_chunk",
                            "subId": sub_id,
                            "containerId": container_id,
                            "lines": batch,
                            "reset": false,
                        }));
                        batch = Vec::new();
                        last_flush = Instant::now();
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        if !batch.is_empty() && !stop.load(Ordering::SeqCst) {
            send(&json!({
                "type": "logs_chunk",
                "subId": sub_id,
                "containerId": container_id,
                "lines": batch,
                "reset": false,
            }));
        }

        if let Some(mut c) = child_slot.lock().expect("child slot mutex poisoned").take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        let _ = t1.join();
        let _ = t2.join();
    });
}

struct DiskUsage {
    device: String,
    mount: String,
    percent: i64,
    summary: String,
}

fn parse_disk_usage(output: &str) -> Option<DiskUsage> {
    // df -Pk: Filesystem, 1024-blocks, Used, Available, Capacity, Mounted on.
    // Both a network volume name and the mount point can contain spaces.
    let row = output.lines().rev().find(|line| !line.trim().is_empty())?;
    let cols: Vec<_> = row.split_whitespace().collect();
    let capacity = cols.iter().position(|col| col.ends_with('%'))?;
    if capacity < 4 || capacity + 1 >= cols.len() {
        return None;
    }
    let total = cols[capacity - 3].parse::<u64>().ok()?;
    let used = cols[capacity - 2].parse::<u64>().ok()?;
    let percent = cols[capacity].strip_suffix('%')?.parse::<i64>().ok()?;
    if total == 0 {
        return None;
    }
    let gb = |kb: u64| kb as f64 / (1024.0 * 1024.0);
    Some(DiskUsage {
        device: cols[..capacity - 3].join(" "),
        mount: cols[capacity + 1..].join(" "),
        percent,
        summary: format!("{:.1} / {:.1} GB", gb(used), gb(total)),
    })
}

fn collect_host_metrics(disk_path: Option<&str>) -> Value {
    let hostname = get_hostname();
    let os = os_name();

    let (_, uptime_out, _) = run_cmd("uptime", &[], 4, None);
    let uptime_raw = uptime_out.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut load_avg = "—".to_string();
    let mut uptime_text = if uptime_raw.is_empty() {
        "—".to_string()
    } else {
        uptime_raw.clone()
    };

    let low = uptime_raw.to_lowercase();
    if let Some(idx) = low.find("load average") {
        if let Some(colon) = uptime_raw[idx..].find(':') {
            load_avg = uptime_raw[idx + colon + 1..].trim().to_string();
        }
    }
    if let Some(pos) = uptime_raw.find(" up ") {
        let after = &uptime_raw[pos + 4..];
        let parts: Vec<&str> = after.split(',').collect();
        if parts.len() >= 2 && parts[1].contains("user") {
            uptime_text = parts[0].trim().to_string();
        } else if parts.len() >= 3 && parts[2].contains("user") {
            uptime_text = format!("{}, {}", parts[0].trim(), parts[1].trim());
        } else if !parts.is_empty() {
            uptime_text = parts[0].trim().to_string();
        }
    }

    let mut mem_total_mb: Option<i64> = None;
    let mut mem_used_mb: Option<i64> = None;
    let mut mem_percent: Option<i64> = None;

    if let Ok(meminfo) = fs::read_to_string("/proc/meminfo") {
        let mut total_kb: Option<u64> = None;
        let mut avail_kb: Option<u64> = None;
        for line in meminfo.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                total_kb = rest.split_whitespace().next().and_then(|s| s.parse().ok());
            } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
                avail_kb = rest.split_whitespace().next().and_then(|s| s.parse().ok());
            }
        }
        if let Some(tk) = total_kb.filter(|&v| v > 0) {
            mem_total_mb = i64::try_from((u128::from(tk) + 512) / 1024).ok();
            if let Some(ak) = avail_kb {
                let used = tk.saturating_sub(ak);
                mem_used_mb = i64::try_from((u128::from(used) + 512) / 1024).ok();
                let total = u128::from(tk);
                mem_percent = i64::try_from((u128::from(used) * 100 + total / 2) / total).ok();
            }
        }
    }

    let disk = disk_path.and_then(|path| {
        let (rc, out, _) = run_cmd("df", &["-Pk", path], 4, None);
        if rc != 0 {
            return None;
        }
        parse_disk_usage(&out)
    });

    json!({
        "hostname": hostname,
        "os": os,
        "uptimeText": uptime_text,
        "loadAvg": load_avg,
        "memUsedMb": mem_used_mb,
        "memTotalMb": mem_total_mb,
        "memPercent": mem_percent,
        "diskPath": disk_path,
        "diskDevice": disk.as_ref().map(|d| &d.device),
        "diskMount": disk.as_ref().map(|d| &d.mount),
        "diskUsedPercent": disk.as_ref().map(|d| d.percent),
        "diskSummary": disk.as_ref().map_or("—", |d| d.summary.as_str()),
    })
}

fn parse_json_lines(text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for line in text.lines() {
        let s = line.trim();
        if !s.starts_with('{') {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(s) {
            out.push(v);
        }
    }
    out
}

fn parse_percent(raw: Option<&str>) -> Option<f64> {
    raw?.replace('%', "").trim().parse::<f64>().ok()
}

fn parse_labels(raw: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(s) = raw else { return map };
    for entry in s.split(',') {
        if let Some((k, v)) = entry.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map
}

fn derive_health(state: &str, status_text: &str, inspect_health: &str) -> &'static str {
    match inspect_health.to_lowercase().as_str() {
        "healthy" => return "healthy",
        "unhealthy" => return "unhealthy",
        "starting" => return "starting",
        _ => {}
    }
    let st = status_text.to_lowercase();
    if st.contains("(unhealthy)") {
        return "unhealthy";
    }
    if st.contains("(healthy)") {
        return "healthy";
    }
    if st.contains("(health: starting)") {
        return "starting";
    }
    match state.to_lowercase().as_str() {
        "running" => "running",
        "restarting" => "restarting",
        "paused" => "paused",
        "dead" => "dead",
        "exited" | "created" => "exited",
        _ => "unknown",
    }
}

fn health_rank(h: &str) -> u8 {
    match h {
        "unhealthy" => 0,
        "dead" => 1,
        "restarting" => 2,
        "starting" => 3,
        "running" => 4,
        "healthy" => 5,
        "paused" => 6,
        "exited" => 7,
        _ => 8,
    }
}

fn collect_containers(runtime: Option<&str>, include_stats: bool) -> (Value, Vec<Value>) {
    let Some(rt) = runtime else {
        return (
            json!({
                "available": false,
                "runtime": Value::Null,
                "error": "Neither docker nor podman was found on the remote host.",
            }),
            Vec::new(),
        );
    };

    let (rc, ps_out, ps_err) = run_cmd(
        rt,
        &["ps", "-a", "--no-trunc", "--format", "{{json .}}"],
        12,
        None,
    );
    if rc != 0 {
        let msg = if !ps_err.trim().is_empty() {
            ps_err.trim().to_string()
        } else if !ps_out.trim().is_empty() {
            ps_out.trim().to_string()
        } else {
            "Failed to query container runtime".to_string()
        };
        return (
            json!({ "available": false, "runtime": rt, "error": msg }),
            Vec::new(),
        );
    }

    let ps_rows = parse_json_lines(&ps_out);
    let all_ids: Vec<String> = ps_rows
        .iter()
        .filter_map(|r| r.get("ID").and_then(|v| v.as_str()).map(String::from))
        .collect();
    let running_ids: Vec<String> = ps_rows
        .iter()
        .filter(|r| {
            r.get("State")
                .and_then(|v| v.as_str())
                .map(|s| s.eq_ignore_ascii_case("running"))
                .unwrap_or(false)
        })
        .filter_map(|r| r.get("ID").and_then(|v| v.as_str()).map(String::from))
        .collect();

    let mut inspect_by_id: HashMap<String, Value> = HashMap::new();
    if !all_ids.is_empty() {
        let mut args: Vec<&str> = vec!["inspect", "--format", "{{json .}}"];
        args.extend(all_ids.iter().map(|s| s.as_str()));
        let (irc, iout, _) = run_cmd(rt, &args, 12, None);
        if irc == 0 {
            for row in parse_json_lines(&iout) {
                if let Some(cid) = row.get("Id").and_then(|v| v.as_str()).map(String::from) {
                    let short = cid.chars().take(12).collect::<String>();
                    inspect_by_id.insert(short, row.clone());
                    inspect_by_id.insert(cid, row);
                }
            }
        }
    }

    let mut stats_by_id: HashMap<String, Value> = HashMap::new();
    if include_stats && !running_ids.is_empty() {
        let mut args: Vec<&str> = vec![
            "stats",
            "--no-stream",
            "--no-trunc",
            "--format",
            "{{json .}}",
        ];
        args.extend(running_ids.iter().map(|s| s.as_str()));
        let (src, sout, _) = run_cmd(rt, &args, 15, None);
        if src == 0 {
            for row in parse_json_lines(&sout) {
                if let Some(cid) = row
                    .get("ID")
                    .or_else(|| row.get("Container"))
                    .and_then(|v| v.as_str())
                    .map(String::from)
                {
                    let short = cid.chars().take(12).collect::<String>();
                    stats_by_id.insert(short, row.clone());
                    stats_by_id.insert(cid, row.clone());
                }
                if let Some(name) = row.get("Name").and_then(|v| v.as_str()) {
                    let clean = name.trim_start_matches('/').to_string();
                    if !clean.is_empty() {
                        stats_by_id.insert(clean, row);
                    }
                }
            }
        }
    }

    let mut containers: Vec<Value> = ps_rows
        .iter()
        .map(|ps| {
            let cid = ps.get("ID").and_then(|v| v.as_str()).unwrap_or("");
            let short_id: String = cid.chars().take(12).collect();
            let name = ps
                .get("Names")
                .and_then(|v| v.as_str())
                .unwrap_or(&short_id)
                .trim_start_matches('/');
            let insp = inspect_by_id.get(cid).or_else(|| inspect_by_id.get(&short_id));
            let st = stats_by_id
                .get(cid)
                .or_else(|| stats_by_id.get(&short_id))
                .or_else(|| stats_by_id.get(name));

            let insp_state = insp.and_then(|r| r.get("State"));
            let state = ps
                .get("State")
                .and_then(|v| v.as_str())
                .or_else(|| insp_state.and_then(|s| s.get("Status")).and_then(|v| v.as_str()))
                .unwrap_or("unknown");
            let status_text = ps.get("Status").and_then(|v| v.as_str()).unwrap_or(state);
            let inspect_health = insp_state
                .and_then(|s| s.get("Health"))
                .and_then(|h| h.get("Status"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let health = derive_health(state, status_text, inspect_health);

            let mut mounts = Vec::new();
            let mut seen = HashSet::new();
            if let Some(arr) = insp.and_then(|r| r.get("Mounts")).and_then(|m| m.as_array()) {
                for m in arr {
                    if let Some(src) = m.get("Source").and_then(|v| v.as_str()) {
                        if !src.is_empty() && seen.insert(src.to_string()) {
                            mounts.push(src.to_string());
                        }
                    }
                }
            }
            if let Some(raw_m) = ps.get("Mounts").and_then(|v| v.as_str()) {
                for m in raw_m.split(',') {
                    let t = m.trim();
                    if !t.is_empty() && seen.insert(t.to_string()) {
                        mounts.push(t.to_string());
                    }
                }
            }

            let mut labels = parse_labels(ps.get("Labels").and_then(|v| v.as_str()));
            if let Some(cfg_labels) = insp
                .and_then(|r| r.get("Config"))
                .and_then(|c| c.get("Labels"))
                .and_then(|l| l.as_object())
            {
                for (k, v) in cfg_labels {
                    if let Some(vs) = v.as_str() {
                        labels.insert(k.clone(), vs.to_string());
                    }
                }
            }

            let cpu_text = st
                .and_then(|r| r.get("CPUPerc"))
                .and_then(|v| v.as_str())
                .unwrap_or("—");
            let mem_usage = st
                .and_then(|r| r.get("MemUsage"))
                .and_then(|v| v.as_str())
                .unwrap_or("—");
            let mem_perc_str = st.and_then(|r| r.get("MemPerc")).and_then(|v| v.as_str());
            let pids = st
                .and_then(|r| r.get("PIDs"))
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<i64>().ok());

            let restart_count = insp
                .and_then(|r| r.get("RestartCount"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let oom_killed = insp_state
                .and_then(|s| s.get("OOMKilled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            json!({
                "id": cid,
                "shortId": short_id,
                "name": name,
                "image": ps.get("Image").and_then(|v| v.as_str()).unwrap_or("unknown"),
                "state": state,
                "statusText": status_text,
                "health": health,
                "runningFor": ps.get("RunningFor").and_then(|v| v.as_str()).unwrap_or(""),
                "ports": ps.get("Ports").and_then(|v| v.as_str()).unwrap_or(""),
                "cpuPercent": parse_percent(st.and_then(|r| r.get("CPUPerc")).and_then(|v| v.as_str())),
                "cpuText": cpu_text,
                "memUsageText": mem_usage,
                "memPercent": parse_percent(mem_perc_str),
                "netIo": st.and_then(|r| r.get("NetIO")).and_then(|v| v.as_str()).unwrap_or("—"),
                "blockIo": st.and_then(|r| r.get("BlockIO")).and_then(|v| v.as_str()).unwrap_or("—"),
                "pids": pids,
                "restartCount": restart_count,
                "oomKilled": oom_killed,
                "mounts": mounts,
                "labels": labels,
                "runtime": rt,
            })
        })
        .collect();

    containers.sort_by(|a, b| {
        let ha = health_rank(
            a.get("health")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown"),
        );
        let hb = health_rank(
            b.get("health")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown"),
        );
        let na = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let nb = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
        ha.cmp(&hb).then_with(|| na.cmp(nb))
    });

    (
        json!({ "available": true, "runtime": rt, "error": Value::Null }),
        containers,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_project_volume_with_spaces_and_uses_df_capacity() {
        let disk = parse_disk_usage(
            "Filesystem 1024-blocks Used Available Capacity Mounted on\n\
             server:/team disk 104857600 41943040 60000000 42% /Volumes/Team Data\n",
        )
        .unwrap();
        assert_eq!(disk.device, "server:/team disk");
        assert_eq!(disk.mount, "/Volumes/Team Data");
        assert_eq!(disk.percent, 42);
        assert_eq!(disk.summary, "40.0 / 100.0 GB");
    }

    #[test]
    fn missing_project_does_not_report_root_usage() {
        let host = collect_host_metrics(Some("/dev/null/invalid-project"));
        assert!(host["diskUsedPercent"].is_null());
        assert!(host["diskMount"].is_null());
        assert_eq!(host["diskSummary"], "—");
    }
}
