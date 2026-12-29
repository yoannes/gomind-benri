//! Detached one-shot prompt jobs for Task Chat so turns survive page navigation and app restarts.
use crate::accounts::{
    build_prompt_command, parse_gomind_mcp, parse_gomind_mcp_url, prepare_antigravity_prompt_mcp,
    sanitize_owner_id, wait_for_prompt, AccountManager, GomindMcpConfig, PromptLaunch,
    GOMIND_MCP_TOKEN_ENV,
};
use crate::protocol::{send, strip_ansi, unix_ts_secs, SHUTDOWN};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

const MAX_PROMPT_BYTES: usize = 128 * 1024;
const MAX_OUTPUT_BYTES: u64 = 512 * 1024;
const JOB_TTL_SECS: u64 = 24 * 60 * 60;
const STARTUP_GRACE_SECS: u64 = 15;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptJobSpec {
    job_id: String,
    owner_user_id: String,
    account_id: String,
    provider: String,
    bin_path: String,
    account_dir: String,
    cwd: String,
    prompt: String,
    timeout_sec: u64,
    gomind_mcp_url: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptJobState {
    status: String,
    pid: Option<i32>,
    provider: String,
    started_at: f64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptJobResult {
    ok: bool,
    provider: String,
    account_id: String,
    owner_user_id: String,
    output: String,
    error: Option<String>,
    duration_ms: u64,
    finished_at: f64,
}

fn valid_job_id(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn jobs_root(safe_owner: &str) -> PathBuf {
    crate::shared::storage("task-prompts").join(safe_owner)
}

fn write_private_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|e| format!("Serialize error: {e}"))?;
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("Cannot create {}: {e}", tmp.display()))?;
    file.write_all(&bytes)
        .map_err(|e| format!("Cannot write {}: {e}", tmp.display()))?;
    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Cannot save {}: {e}", path.display())
    })
}

fn prune_stale_jobs(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if now
            .duration_since(modified)
            .is_ok_and(|age| age.as_secs() > JOB_TTL_SECS)
        {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

fn process_alive(pid: i32) -> bool {
    if pid <= 1 {
        return false;
    }
    // SAFETY: kill(pid, 0) checks process existence without sending a signal.
    let rc = unsafe { libc::kill(pid, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

fn spawn_prompt_worker(job_dir: &Path, gomind_token: Option<&str>) -> Result<i32, String> {
    let exe =
        crate::protocol::relay_exe().map_err(|e| format!("Could not locate relay binary: {e}"))?;
    let mut cmd = Command::new(exe);
    cmd.args(["--worker", "prompt"])
        .arg(job_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    crate::shell_env::apply(&mut cmd);
    if let Some(token) = gomind_token {
        cmd.env(GOMIND_MCP_TOKEN_ENV, token);
    } else {
        cmd.env_remove(GOMIND_MCP_TOKEN_ENV);
    }
    // SAFETY: After fork the callback only calls setsid and returns without allocating.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn detached prompt worker: {e}"))?;
    let pid = i32::try_from(child.id()).map_err(|_| "Worker PID is out of range".to_string())?;
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(pid)
}

fn reply_err(req_id: &str, error: impl Into<String>) {
    send(&json!({
        "type": "rpc_result",
        "reqId": req_id,
        "ok": false,
        "error": error.into(),
    }));
}

fn start_detached_job(accounts: &AccountManager, msg: &Value) -> Result<Value, String> {
    let job_id = crate::str_field(msg, "jobId");
    if !valid_job_id(&job_id) {
        return Err("Invalid prompt job ID.".to_string());
    }
    let safe_owner = sanitize_owner_id(&crate::str_field(msg, "ownerUserId"))?;
    let account_id = crate::str_field(msg, "accountId");
    let cwd = crate::str_field(msg, "cwd");
    let prompt = crate::str_field(msg, "prompt");
    if prompt.is_empty() || prompt.len() > MAX_PROMPT_BYTES {
        return Err("Invalid prompt length.".to_string());
    }
    let timeout_sec = msg["timeoutSec"].as_u64().unwrap_or(120).clamp(15, 240);
    let gomind_mcp = parse_gomind_mcp(msg, false).map_err(str::to_owned)?;
    let gomind_mcp_url = parse_gomind_mcp_url(msg, false)
        .map_err(str::to_owned)?
        .or_else(|| gomind_mcp.as_ref().map(|m| m.url.clone()));

    if !cwd.trim().is_empty() {
        crate::shared::check_workspace(Path::new(cwd.trim()))?;
    }
    let target = accounts.resolve_prompt_target(&safe_owner, &account_id)?;
    let root = jobs_root(&safe_owner);
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)
        .map_err(|e| format!("Cannot prepare prompt directory: {e}"))?;
    let _ = fs::set_permissions(&root, fs::Permissions::from_mode(0o700));
    prune_stale_jobs(&root);

    let job_dir = root.join(&job_id);
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&job_dir)
        .map_err(|e| format!("Cannot create prompt job directory: {e}"))?;

    let spec = PromptJobSpec {
        job_id: job_id.clone(),
        owner_user_id: safe_owner.clone(),
        account_id: target.account_id,
        provider: target.provider.clone(),
        bin_path: target.bin_path,
        account_dir: target.account_dir.to_string_lossy().into_owned(),
        cwd: cwd.trim().to_owned(),
        prompt,
        timeout_sec,
        gomind_mcp_url,
    };
    let state = PromptJobState {
        status: "starting".to_string(),
        pid: None,
        provider: target.provider.clone(),
        started_at: unix_ts_secs(),
    };
    if let Err(err) = write_private_json(&job_dir.join("spec.json"), &spec)
        .and_then(|()| write_private_json(&job_dir.join("state.json"), &state))
    {
        let _ = fs::remove_dir_all(&job_dir);
        return Err(err);
    }

    let token = gomind_mcp.as_ref().map(|m| m.token.as_str());
    if let Err(err) = spawn_prompt_worker(&job_dir, token) {
        let _ = fs::remove_dir_all(&job_dir);
        return Err(err);
    }

    Ok(json!({
        "jobId": job_id,
        "provider": target.provider,
        "ownerUserId": safe_owner,
    }))
}

pub(crate) fn handle_start(accounts: &Arc<AccountManager>, msg: &Value) {
    let req_id = crate::str_field(msg, "reqId");
    let msg = msg.clone();
    let accounts = Arc::clone(accounts);
    thread::spawn(move || {
        crate::shell_env::wait();
        match start_detached_job(&accounts, &msg) {
            Ok(result) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": result,
            })),
            Err(error) => reply_err(&req_id, error),
        }
    });
}

fn read_job_status(msg: &Value) -> Result<Value, String> {
    let job_id = crate::str_field(msg, "jobId");
    if !valid_job_id(&job_id) {
        return Err("Invalid prompt job ID.".to_string());
    }
    let safe_owner = sanitize_owner_id(&crate::str_field(msg, "ownerUserId"))?;
    let ack = msg["ack"].as_bool().unwrap_or(false);
    let root = jobs_root(&safe_owner);
    prune_stale_jobs(&root);
    let job_dir = root.join(&job_id);
    if !job_dir.is_dir() {
        return Ok(json!({ "state": "missing" }));
    }

    let result_path = job_dir.join("result.json");
    if let Ok(raw) = fs::read_to_string(&result_path) {
        if let Ok(res) = serde_json::from_str::<PromptJobResult>(&raw) {
            if ack {
                let _ = fs::remove_dir_all(&job_dir);
            }
            return Ok(json!({
                "state": "done",
                "ok": res.ok,
                "provider": res.provider,
                "accountId": res.account_id,
                "ownerUserId": res.owner_user_id,
                "output": res.output,
                "error": res.error,
                "durationMs": res.duration_ms,
            }));
        }
        let _ = fs::remove_dir_all(&job_dir);
        return Ok(json!({ "state": "missing" }));
    }

    let state_path = job_dir.join("state.json");
    if let Ok(raw) = fs::read_to_string(&state_path) {
        if let Ok(state) = serde_json::from_str::<PromptJobState>(&raw) {
            let alive = state.pid.map(process_alive).unwrap_or_else(|| {
                state.status == "starting"
                    && (unix_ts_secs() - state.started_at).max(0.0) < STARTUP_GRACE_SECS as f64
            });
            if alive {
                return Ok(json!({
                    "state": "running",
                    "provider": state.provider,
                }));
            }
        }
    }

    let _ = fs::remove_dir_all(&job_dir);
    Ok(json!({ "state": "missing" }))
}

pub(crate) fn handle_status(msg: &Value) {
    let req_id = crate::str_field(msg, "reqId");
    let msg = msg.clone();
    thread::spawn(move || match read_job_status(&msg) {
        Ok(result) => send(&json!({
            "type": "rpc_result",
            "reqId": req_id,
            "ok": true,
            "result": result,
        })),
        Err(error) => reply_err(&req_id, error),
    });
}

fn finish_worker(dir: &Path, result: &PromptJobResult) {
    let _ = write_private_json(&dir.join("result.json"), result);
    let _ = fs::remove_file(dir.join("state.json"));
}

fn execute_spec(spec: PromptJobSpec, gomind_mcp: Option<GomindMcpConfig>) -> PromptJobResult {
    let started = Instant::now();
    let fail = |error: String| PromptJobResult {
        ok: false,
        provider: spec.provider.clone(),
        account_id: spec.account_id.clone(),
        owner_user_id: spec.owner_user_id.clone(),
        output: String::new(),
        error: Some(error),
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        finished_at: unix_ts_secs(),
    };

    let account_dir = PathBuf::from(&spec.account_dir);
    let work_dir = (!spec.cwd.is_empty())
        .then(|| PathBuf::from(&spec.cwd))
        .filter(|p| p.is_dir());
    let mut env_overrides = AccountManager::build_provider_env(&spec.provider, &account_dir);
    let antigravity_app_data_dir = if spec.provider == "antigravity" {
        match crate::accounts::ensure_antigravity_app_data_dir(&account_dir) {
            Ok(rel) => {
                env_overrides.insert(
                    crate::accounts::ANTIGRAVITY_APP_DATA_ENV.into(),
                    Some(rel.clone()),
                );
                Some(rel)
            }
            Err(err) => return fail(err),
        }
    } else {
        None
    };
    let (mut cmd, tmp_out_file) = build_prompt_command(&PromptLaunch {
        bin_path: &spec.bin_path,
        provider: &spec.provider,
        work_dir: work_dir.as_deref(),
        timeout_sec: spec.timeout_sec,
        prompt: &spec.prompt,
        rules: false,
        account_dir: &account_dir,
        antigravity_app_data_dir: antigravity_app_data_dir.as_deref(),
        gomind_mcp: gomind_mcp.as_ref(),
    });
    crate::sessions::apply_account_env(&mut cmd, &env_overrides);
    let (_prompt_endpoint, _prompt_overlay) = prepare_antigravity_prompt_mcp(
        &mut cmd,
        &spec.provider,
        &spec.owner_user_id,
        work_dir.as_deref(),
        gomind_mcp.as_ref(),
    );
    let mut cmd = match crate::sandbox::protect(cmd, None) {
        Ok(cmd) => cmd,
        Err(err) => return fail(err.to_string()),
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => return fail(format!("Failed to spawn {}: {err}", spec.provider)),
    };

    if spec.provider == "antigravity" {
        drop(child.stdin.take());
    } else if let Some(mut stdin) = child.stdin.take() {
        let prompt_bytes = spec.prompt.into_bytes();
        thread::spawn(move || {
            let _ = stdin.write_all(&prompt_bytes);
        });
    }

    let stdout_handle = child.stdout.take().map(|s| {
        thread::spawn(move || {
            let mut buf = String::new();
            let _ = s.take(MAX_OUTPUT_BYTES).read_to_string(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|s| {
        thread::spawn(move || {
            let mut buf = String::new();
            let _ = s.take(MAX_OUTPUT_BYTES).read_to_string(&mut buf);
            buf
        })
    });

    let limit = Duration::from_secs(spec.timeout_sec.clamp(15, 240));
    let (exit_code, timed_out) = wait_for_prompt(&mut child, limit, false, || {
        SHUTDOWN.load(Ordering::SeqCst) || crate::shared::revoked()
    });

    let stdout_text = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr_text = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let file_text = tmp_out_file.as_ref().and_then(|p| {
        let txt = fs::metadata(p)
            .ok()
            .filter(|m| m.len() <= MAX_OUTPUT_BYTES)
            .and_then(|_| fs::read_to_string(p).ok());
        let _ = fs::remove_file(p);
        txt
    });

    if timed_out {
        return fail(format!(
            "{} timed out after {}s.",
            spec.provider,
            limit.as_secs()
        ));
    }
    let output = file_text
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(stdout_text);
    if exit_code != 0 && output.trim().is_empty() {
        let detail: String = strip_ansi(&stderr_text).trim().chars().take(400).collect();
        return fail(if detail.is_empty() {
            format!("{} exited with code {exit_code}", spec.provider)
        } else {
            detail
        });
    }

    PromptJobResult {
        ok: true,
        provider: spec.provider,
        account_id: spec.account_id,
        owner_user_id: spec.owner_user_id,
        output,
        error: None,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        finished_at: unix_ts_secs(),
    }
}

pub(crate) fn run_worker(dir: &Path) {
    let spec_path = dir.join("spec.json");
    let raw = match fs::read_to_string(&spec_path) {
        Ok(raw) => raw,
        Err(_) => return,
    };
    let _ = fs::remove_file(&spec_path);
    let spec: PromptJobSpec = match serde_json::from_str(&raw) {
        Ok(spec) => spec,
        Err(_) => return,
    };

    let state = PromptJobState {
        status: "running".to_string(),
        pid: i32::try_from(std::process::id()).ok(),
        provider: spec.provider.clone(),
        started_at: unix_ts_secs(),
    };
    let _ = write_private_json(&dir.join("state.json"), &state);

    let fallback = std::env::var(GOMIND_MCP_TOKEN_ENV)
        .ok()
        .filter(|t| !t.is_empty());
    let gomind_mcp = spec.gomind_mcp_url.as_deref().and_then(|url| {
        crate::gomind::resolve_fresh(&spec.owner_user_id, url, fallback.as_deref(), false).ok()
    });

    let result = execute_spec(spec, gomind_mcp);
    finish_worker(dir, &result);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::random_hex;

    #[test]
    fn validates_job_ids_and_reports_completed_and_acked_results() {
        assert!(valid_job_id("12345678-1234-1234-1234-1234567890ab"));
        for bad in ["", "short", "../escape", "a/b/c/d/e", "has space 1234"] {
            assert!(!valid_job_id(bad), "expected {bad:?} to be rejected");
        }

        let owner = format!("test_owner_{}", random_hex(6));
        let job_id = format!("job_{}", random_hex(8));
        let job_dir = jobs_root(&owner).join(&job_id);
        fs::create_dir_all(&job_dir).unwrap();

        let missing = read_job_status(&json!({
            "ownerUserId": owner,
            "jobId": format!("missing_{}", random_hex(6)),
        }))
        .unwrap();
        assert_eq!(missing["state"], "missing");

        let res = PromptJobResult {
            ok: true,
            provider: "claude".to_string(),
            account_id: "claude-1".to_string(),
            owner_user_id: owner.clone(),
            output: "Moved task to canceled.".to_string(),
            error: None,
            duration_ms: 420,
            finished_at: unix_ts_secs(),
        };
        write_private_json(&job_dir.join("result.json"), &res).unwrap();

        let peek = read_job_status(&json!({
            "ownerUserId": owner,
            "jobId": job_id,
            "ack": false,
        }))
        .unwrap();
        assert_eq!(peek["state"], "done");
        assert_eq!(peek["ok"], true);
        assert_eq!(peek["output"], "Moved task to canceled.");
        assert!(job_dir.exists());

        let acked = read_job_status(&json!({
            "ownerUserId": owner,
            "jobId": job_id,
            "ack": true,
        }))
        .unwrap();
        assert_eq!(acked["state"], "done");
        assert!(!job_dir.exists());
        let _ = fs::remove_dir_all(jobs_root(&owner));
    }
}
