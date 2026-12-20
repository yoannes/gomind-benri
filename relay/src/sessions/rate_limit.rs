use super::{
    is_pid_alive, is_session_read_only_for, meta_path, random_hex, read_meta, session_dir_for,
    spawn_detached_worker, unix_ts_secs, validate_worktree_path, write_json_atomic, AccountManager,
    AgentTurnSpec, Queue, SessionMeta,
};
use crate::protocol::{run_cmd_limited, send, sha256_hex};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_WAIT_SECS: u64 = 8 * 24 * 60 * 60;
const STALE: &str = "The Claude turn or workspace changed. Check the chat before retrying.";
const WORKSPACE_CHANGED: &str = "The checkout changed before Claude could retry.";
const ACCOUNT_UNAVAILABLE: &str =
    "This Claude profile is unavailable. Check the account before retrying.";
const AUTOPILOT_STOPPED: &str = "This Autopilot attempt has ended. Use Retry step in Autopilot.";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageLimit {
    id: String,
    hit_at: f64,
    reset_at: Option<u64>,
    message: Option<String>,
    partial: bool,
    checkout: Option<String>,
    pub(super) retry_at: Option<u64>,
    error: Option<String>,
}

#[derive(Default)]
pub(super) struct Rejection {
    reset_at: Option<u64>,
    message: Option<String>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn usable_reset(at: u64, now: u64) -> bool {
    at > 0 && at <= now.saturating_add(MAX_WAIT_SECS)
}

fn limit_message(text: &str) -> Option<String> {
    let text = text.trim();
    if text.len() > 300 || text.contains(['\r', '\n']) {
        return None;
    }
    let detail = text
        .strip_prefix("You've hit your ")
        .or_else(|| text.strip_prefix("You’ve hit your "))?;
    let label = detail.split(['·', ',']).next()?.trim();
    matches!(
        label,
        "limit" | "5-hour limit" | "7-day limit" | "weekly limit" | "session limit" | "usage limit"
    )
    .then(|| text.to_owned())
}

pub(super) fn track(rejection: &mut Option<Rejection>, event: &Value, kind: &str) {
    if kind == "rate_limit_event" {
        let info = &event["rate_limit_info"];
        match info["status"].as_str() {
            Some("rejected") => {
                let limit = rejection.get_or_insert_with(Rejection::default);
                limit.reset_at = info["resetsAt"]
                    .as_u64()
                    .filter(|at| usable_reset(*at, now_secs()));
            }
            Some("allowed" | "allowed_warning") => *rejection = None,
            _ => {}
        }
    } else if kind == "assistant" && event["error"] == "rate_limit" {
        rejection.get_or_insert_with(Rejection::default);
    } else if kind == "result" {
        let result = event["result"].as_str().or_else(|| event["error"].as_str());
        if let Some(message) = result
            .and_then(limit_message)
            .filter(|_| rejection.is_some() || event["is_error"] == true)
        {
            rejection.get_or_insert_with(Rejection::default).message = Some(message);
        } else if event["is_error"] == false && result.is_some_and(|text| !text.trim().is_empty()) {
            *rejection = None;
        }
    }
}

fn retryable(meta: &SessionMeta) -> bool {
    meta.provider.as_deref() == Some("claude")
        && !meta.archived
        && meta
            .autopilot
            .as_ref()
            .is_none_or(|tag| tag.role != "evaluator")
        && meta.last_prompt.as_deref().is_some_and(|text| {
            !text.trim().is_empty() && !text.contains('\0') && text.trim() != "/mcp"
        })
}

pub(super) fn record(
    meta: &SessionMeta,
    id: String,
    rejection: Rejection,
    partial: bool,
    retried: bool,
) -> Option<UsageLimit> {
    if !retryable(meta) {
        return None;
    }
    let now = now_secs();
    let checkout = checkout(&meta.worktree_path).ok();
    let partial = partial || (retried && meta.provider_session_id.is_some());
    let retry_at = rejection.reset_at.filter(|at| {
        !retried
            && checkout.is_some()
            && (!partial || meta.provider_session_id.is_some())
            && at.saturating_add(60) >= now
            && crate::cli::current_agent_step(meta)
    });
    Some(UsageLimit {
        id,
        hit_at: unix_ts_secs(),
        reset_at: rejection.reset_at,
        message: rejection
            .message
            .or_else(|| meta.last_reply.as_deref().and_then(limit_message)),
        partial,
        checkout,
        retry_at,
        error: None,
    })
}

pub(super) fn scheduled(meta: &SessionMeta) -> bool {
    meta.rate_limit
        .as_ref()
        .is_some_and(|limit| limit.retry_at.is_some())
}

fn current(meta: &SessionMeta) -> Option<UsageLimit> {
    if !retryable(meta) {
        return None;
    }
    if let Some(mut limit) = meta.rate_limit.clone() {
        if meta.state != "working" && limit.retry_at.take().is_some() {
            limit.error = Some("The relay stopped while waiting to retry.".into());
        }
        return Some(limit);
    }
    // Earlier relays only persisted Claude's error text. Bind it to the
    // finished turn's timestamp so a request from an older snapshot loses.
    if meta.state != "exited" || meta.exit_code.is_none() {
        return None;
    }
    let message = limit_message(meta.last_reply.as_deref()?)?;
    let identity = format!("{}:{}", meta.id, meta.updated_at.to_bits());
    Some(UsageLimit {
        id: sha256_hex(identity.as_bytes()).chars().take(32).collect(),
        hit_at: meta.updated_at,
        reset_at: None,
        message: Some(message),
        partial: meta.provider_session_id.is_some(),
        checkout: None,
        retry_at: None,
        error: None,
    })
}

pub(super) fn snapshot(meta: &SessionMeta, read_only: bool) -> Option<Value> {
    let limit = (!read_only).then(|| current(meta)).flatten()?;
    Some(json!({
        "id": limit.id, "hitAt": limit.hit_at, "resetAt": limit.reset_at,
        "retryAt": limit.retry_at, "message": limit.message,
        "error": limit.error,
    }))
}

fn checkout(worktree: &str) -> Result<String, String> {
    let path = validate_worktree_path(worktree).map_err(|_| WORKSPACE_CHANGED)?;
    crate::shared::check_workspace(&path).map_err(|_| WORKSPACE_CHANGED)?;
    let inode = fs::metadata(&path).map_err(|_| WORKSPACE_CHANGED)?;
    let (code, output, _) = run_cmd_limited(
        "git",
        &[
            "-C",
            worktree,
            "rev-parse",
            "--absolute-git-dir",
            "--abbrev-ref",
            "HEAD",
        ],
        5,
        None,
        8192,
    );
    if code != 0 || output.lines().count() != 2 {
        return Err(WORKSPACE_CHANGED.into());
    }
    let mut detached = String::new();
    if output.lines().last() == Some("HEAD") {
        let (code, head, _) = run_cmd_limited(
            "git",
            &["-C", worktree, "rev-parse", "--verify", "HEAD"],
            5,
            None,
            256,
        );
        if code != 0 {
            return Err(WORKSPACE_CHANGED.into());
        }
        detached = head;
    }
    Ok(format!(
        "{}:{}:{output}{detached}",
        inode.dev(),
        inode.ino()
    ))
}

fn resumed_spec(meta: &SessionMeta, limit: &UsageLimit) -> Result<AgentTurnSpec, String> {
    if crate::shared::revoked()
        || limit.checkout.as_deref() != Some(&checkout(&meta.worktree_path)?)
    {
        return Err(WORKSPACE_CHANGED.into());
    }
    if !crate::cli::current_agent_step(meta) {
        return Err(AUTOPILOT_STOPPED.into());
    }
    let env_overrides = AccountManager::new()
        .resolve_account_env(
            meta.owner_user_id.as_deref().unwrap_or_default(),
            "claude",
            meta.account_id.as_deref().unwrap_or_default(),
        )
        .map_err(|_| ACCOUNT_UNAVAILABLE)?;
    let original = meta.last_prompt.as_deref().ok_or(STALE)?;
    let prompt = if limit.partial && meta.provider_session_id.is_some() {
        format!("Continue my interrupted request. Use the progress already made. My request was:\n\n{original}")
    } else {
        original.to_owned()
    };
    Ok(AgentTurnSpec {
        prompt,
        provider: "claude".into(),
        worktree_path: meta.worktree_path.clone(),
        env_overrides,
        resume_session_id: meta.provider_session_id.clone(),
        eval_only: false,
        exec_cwd: None,
    })
}

fn pending(dir: &Path, pid: Option<i32>) -> Option<(SessionMeta, UsageLimit)> {
    let mut meta = read_meta(dir)?;
    if meta.pid != pid || meta.state != "working" || !retryable(&meta) {
        return None;
    }
    let limit = meta.rate_limit.take()?;
    limit.retry_at?;
    Some((meta, limit))
}

pub(super) fn wait(dir: &Path) -> Option<(SessionMeta, AgentTurnSpec)> {
    let pid = i32::try_from(std::process::id()).ok();
    loop {
        let (_, limit) = pending(dir, pid)?;
        let delay = limit.retry_at?.saturating_sub(now_secs());
        if delay == 0 {
            break;
        }
        thread::sleep(Duration::from_secs(delay.min(5)));
    }
    let _queue = Queue::lock(dir).ok()?;
    let (mut meta, mut limit) = pending(dir, pid)?;
    match resumed_spec(&meta, &limit) {
        Ok(spec) => {
            meta.turn_id = Some(random_hex(16));
            meta.exit_code = None;
            meta.updated_at = unix_ts_secs();
            write_json_atomic(&meta_path(dir), &meta).ok()?;
            Some((meta, spec))
        }
        Err(error) => {
            limit.error = Some(error);
            stop_waiting(&mut meta, limit);
            let _ = write_json_atomic(&meta_path(dir), &meta);
            None
        }
    }
}

fn stop_waiting(meta: &mut SessionMeta, limit: UsageLimit) {
    meta.rate_limit = Some(limit);
    clear_schedule(meta);
    meta.state = "exited".into();
    meta.pid = None;
    meta.updated_at = unix_ts_secs();
}

pub(super) fn clear_schedule(meta: &mut SessionMeta) {
    if let Some(limit) = meta.rate_limit.as_mut() {
        if limit.retry_at.take().is_some() {
            limit.id = random_hex(16);
        }
    }
}

fn schedule(
    dir: &Path,
    mut meta: SessionMeta,
    mut limit: UsageLimit,
    request: &Value,
) -> Result<(), String> {
    if meta.state != "exited" || meta.pid.is_some_and(is_pid_alive) {
        return Err(STALE.into());
    }
    if meta.autopilot.is_some() {
        return Err(AUTOPILOT_STOPPED.into());
    }
    if limit.partial && meta.provider_session_id.is_none() {
        return Err("Claude did not report a session ID for the interrupted work.".into());
    }
    let now = now_secs();
    let at = match request["action"].as_str() {
        Some("retry") => now,
        Some("schedule") => limit
            .reset_at
            .or_else(|| {
                limit.message.as_ref()?;
                request["resetAt"].as_u64()
            })
            .filter(|at| usable_reset(*at, now))
            .ok_or("Claude did not report a usable reset time.")?,
        _ => return Err(STALE.into()),
    };
    let checkout = checkout(&meta.worktree_path)?;
    if limit
        .checkout
        .as_ref()
        .is_some_and(|original| *original != checkout)
    {
        return Err(WORKSPACE_CHANGED.into());
    }
    limit.checkout = Some(checkout);
    limit.retry_at = Some(at);
    limit.error = None;
    meta.rate_limit = Some(limit);
    meta.state = "working".into();
    meta.turn_id = None;
    meta.updated_at = unix_ts_secs();
    meta.pid = Some(
        spawn_detached_worker("agent", dir)
            .map_err(|_| "Could not start the Claude retry worker.")?,
    );
    // The worker takes the same queue lock before reading its PID and plan.
    write_json_atomic(&meta_path(dir), &meta).map_err(|_| "Could not save the Claude retry.".into())
}

fn change(request: &Value) -> Result<(), String> {
    let session = request["sessionId"].as_str().ok_or(STALE)?;
    let owner = request["ownerUserId"].as_str().ok_or(STALE)?;
    let dir = session_dir_for(session)?;
    let _queue = Queue::lock(&dir)?;
    let mut meta = super::read_reconciled_meta(&dir).ok_or(STALE)?;
    if meta.id != session
        || request["worktreePath"].as_str() != Some(&meta.worktree_path)
        || is_session_read_only_for(&meta, owner)
        || crate::shared::revoked()
    {
        return Err(STALE.into());
    }
    let limit = current(&meta)
        .filter(|limit| request["limitId"].as_str() == Some(&limit.id))
        .ok_or(STALE)?;
    if request["action"] != "cancel" {
        return schedule(&dir, meta, limit, request);
    }
    if limit.retry_at.is_none() {
        return Err(STALE.into());
    }
    stop_waiting(&mut meta, limit);
    write_json_atomic(&meta_path(&dir), &meta)
        .map_err(|_| "Could not cancel the Claude retry.".into())
}

pub(crate) fn handle(request: Value) {
    thread::spawn(move || {
        crate::shell_env::wait();
        let result = match change(&request) {
            Ok(()) => json!({"accepted": true}),
            Err(error) => json!({"accepted": false, "error": error}),
        };
        send(&json!({
            "type": "rpc_result", "reqId": request["reqId"], "ok": true, "result": result,
        }));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_rejected_claude_limit_supplies_an_automatic_reset() {
        let at = now_secs() + 1800;
        let mut limit = None;
        track(
            &mut limit,
            &json!({"rate_limit_info":{"status":"allowed_warning","resetsAt":at}}),
            "rate_limit_event",
        );
        assert!(limit.is_none());
        track(
            &mut limit,
            &json!({"rate_limit_info":{"status":"rejected","resetsAt":at}}),
            "rate_limit_event",
        );
        assert_eq!(limit.as_ref().unwrap().reset_at, Some(at));
        track(
            &mut limit,
            &json!({"is_error":false,"result":"Finished the request"}),
            "result",
        );
        assert!(limit.is_none());
    }

    #[test]
    fn legacy_failure_text_only_recovers_from_a_failed_result() {
        let message =
            "You've hit your 5-hour limit · resets 11:50pm (Asia/Tokyo) · out of usage credits";
        let mut limit = None;
        track(
            &mut limit,
            &json!({"is_error":false,"result":message}),
            "result",
        );
        assert!(limit.is_none());
        track(
            &mut limit,
            &json!({"is_error":true,"result":message}),
            "result",
        );
        let limit = limit.unwrap();
        assert_eq!(limit.message.as_deref(), Some(message));
        assert!(limit.reset_at.is_none());
    }
}
