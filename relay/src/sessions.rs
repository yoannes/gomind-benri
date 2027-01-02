mod chat;
mod images;
pub(crate) mod mcp_login;
mod queue;
pub(crate) mod rate_limit;
mod suggestions;
mod transcript;
use crate::accounts::{AccountManager, GomindMcpConfig, GOMIND_MCP_TOKEN_ENV};
use crate::autopilot::model::ModelSettings;
use crate::protocol::{
    augmented_path, random_hex, send, sha256_hex, strip_ansi, unix_ts_secs, which, SHUTDOWN,
};
use queue::Queue;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(test)]
use transcript::parse_agent_stream_line;
use transcript::{defer_missing_conversation, parse_agent_stream_line_stateful, StreamParserState};

pub const AGENT_PREFIX: &str = "benri-agent-";
pub const TERMINAL_PREFIX: &str = "benri-term-";

pub fn is_benri_agent_id(id: &str) -> bool {
    is_valid_session_id(id, AGENT_PREFIX)
}

pub fn is_benri_terminal_handle(handle: &str) -> bool {
    is_valid_session_id(handle, TERMINAL_PREFIX)
}

fn is_valid_session_id(id: &str, prefix: &str) -> bool {
    let Some(rest) = id.strip_prefix(prefix) else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 64
        && rest
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn sessions_root() -> PathBuf {
    crate::shared::storage("sessions")
}

pub(crate) fn session_dir_for(id: &str) -> Result<PathBuf, String> {
    if !is_benri_agent_id(id) && !is_benri_terminal_handle(id) {
        return Err("Invalid Benri session ID.".to_string());
    }
    let dir = sessions_root().join(id);
    if let Some(owner) = crate::shared::owner() {
        if !read_meta(&dir).is_some_and(|m| m.id == id && is_session_owned_by(&m, &owner)) {
            return Err("Session is unavailable for this member.".to_owned());
        }
    }
    Ok(dir)
}

pub(crate) fn ensure_dir_0700(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| e.to_string())?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    Ok(())
}

pub(crate) fn validate_worktree_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.starts_with('/') || trimmed.contains('\0') {
        return Err("Workspace path must be an absolute path.".to_string());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_dir() {
        return Err(format!("Workspace directory does not exist: {}", trimmed));
    }
    Ok(path)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentAutopilotTag {
    #[serde(default, skip_serializing_if = "ModelSettings::is_empty")]
    pub(crate) settings: ModelSettings,
    pub run_id: String,
    pub flow_id: String,
    pub step_index: usize,
    pub attempt: u32,
    pub role: String, // "step" | "evaluator"
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub id: String,
    pub kind: String, // "agent" | "terminal"
    pub provider: Option<String>,
    pub owner_user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_user_name: Option<String>,
    pub account_id: Option<String>,
    pub title: String,
    pub worktree_path: String,
    pub command: Option<String>,
    pub provider_session_id: Option<String>,
    /// Set only by a worker that can interrupt its current turn.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub state: String, // agent: "working"|"done"|"exited"; terminal: "running"|"exited"
    pub pid: Option<i32>,
    pub exit_code: Option<i32>,
    pub last_prompt: Option<String>,
    pub last_reply: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) rate_limit: Option<rate_limit::UsageLimit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) chat: Option<chat::ChatTurn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autopilot: Option<AgentAutopilotTag>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub project_chat: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gomind_mcp_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autopilot_env_repo: Option<String>,
    #[serde(default)]
    pub archived: bool,
    pub created_at: f64,
    pub updated_at: f64,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl SessionMeta {
    pub(crate) fn completed_agent(&self) -> bool {
        self.kind == "agent" && !self.archived && self.state == "done" && self.exit_code == Some(0)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentTurnSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    images: Option<images::Images>,
    prompt: String,
    provider: String,
    worktree_path: String,
    env_overrides: HashMap<String, Option<String>>,
    resume_session_id: Option<String>,
    #[serde(default)]
    eval_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exec_cwd: Option<String>,
    #[serde(default)]
    project_chat: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    system_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gomind_mcp_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    autopilot_env_repo: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TerminalSpec {
    worktree_path: String,
    command: String,
    cols: u16,
    rows: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptLogEvent {
    pub ts: f64,
    pub kind: String, // "message" | "tool"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}

/// One MCP server as reported by Claude's `system/init` stream event.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerStatus {
    pub name: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// `events.jsonl` line written when a turn ran Claude's `/mcp` command.
/// Its `kind` is `"mcp"`, so older readers skip it as a message without text.
#[derive(Debug, Serialize, Deserialize)]
struct McpSnapshotEvent {
    ts: f64,
    kind: String,
    servers: Vec<McpServerStatus>,
}

fn meta_path(dir: &Path) -> PathBuf {
    dir.join("meta.json")
}

fn events_path(dir: &Path) -> PathBuf {
    dir.join("events.jsonl")
}

fn raw_log_path(dir: &Path) -> PathBuf {
    dir.join("raw.jsonl")
}

fn turn_spec_path(dir: &Path) -> PathBuf {
    dir.join("turn.json")
}

fn term_spec_path(dir: &Path) -> PathBuf {
    dir.join("term.json")
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoRecheckSpec {
    owner_user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gomind_mcp_url: Option<String>,
    target: crate::autopilot::AutoRecheckTarget,
}

fn auto_recheck_path(dir: &Path) -> PathBuf {
    dir.join("auto_recheck.json")
}

fn read_auto_recheck(dir: &Path) -> Option<AutoRecheckSpec> {
    let raw = fs::read_to_string(auto_recheck_path(dir)).ok()?;
    serde_json::from_str::<AutoRecheckSpec>(&raw).ok()
}

fn clear_auto_recheck(dir: &Path) {
    let _ = fs::remove_file(auto_recheck_path(dir));
}

fn is_auto_recheck_armed(dir: &Path, meta: &SessionMeta) -> bool {
    meta.kind == "agent"
        && !meta.archived
        && meta.state == "working"
        && auto_recheck_path(dir).is_file()
}

fn prepare_auto_recheck(
    meta: &SessionMeta,
    owner_user_id: &str,
    resolved_gomind_url: Option<&str>,
    auto_recheck: bool,
) -> Result<Option<AutoRecheckSpec>, String> {
    if !auto_recheck {
        return Ok(None);
    }
    let target = crate::autopilot::resolve_auto_recheck_target(meta, owner_user_id)?;
    Ok(Some(AutoRecheckSpec {
        owner_user_id: owner_user_id.to_owned(),
        gomind_mcp_url: resolved_gomind_url
            .map(str::to_owned)
            .or_else(|| meta.gomind_mcp_url.clone()),
        target,
    }))
}

fn persist_auto_recheck(dir: &Path, spec: Option<&AutoRecheckSpec>) -> Result<(), String> {
    if let Some(spec) = spec {
        write_json_atomic(&auto_recheck_path(dir), spec)
    } else {
        clear_auto_recheck(dir);
        Ok(())
    }
}

fn take_pending_auto_recheck(dir: &Path) -> Option<AutoRecheckSpec> {
    let _queue = Queue::lock(dir).ok()?;
    let spec = read_auto_recheck(dir)?;
    clear_auto_recheck(dir);
    let meta = read_meta(dir)?;
    (meta.completed_agent() && !crate::shared::revoked()).then_some(spec)
}

fn record_auto_recheck_error(dir: &Path, error: &str) {
    let Ok(_queue) = Queue::lock(dir) else {
        return;
    };
    let Some(mut meta) = read_meta(dir) else {
        return;
    };
    if meta.archived {
        return;
    }
    record_system_message(
        dir,
        &mut meta,
        format!("Auto-recheck did not start: {error}"),
    );
    if meta.state != "working" {
        meta.updated_at = unix_ts_secs();
        let _ = write_json_atomic(&meta_path(dir), &meta);
    }
}

fn maybe_trigger_auto_recheck(dir: &Path) {
    let Some(spec) = take_pending_auto_recheck(dir) else {
        return;
    };
    if let Err(error) = crate::autopilot::trigger_auto_recheck(
        &spec.target,
        &spec.owner_user_id,
        spec.gomind_mcp_url,
    ) {
        record_auto_recheck_error(dir, &error);
    }
}

fn term_output_path(dir: &Path) -> PathBuf {
    dir.join("output.log")
}

pub(crate) fn term_socket_dir() -> PathBuf {
    // SAFETY: geteuid only queries the process and takes no pointers.
    let uid = unsafe { libc::geteuid() };
    PathBuf::from(format!("/tmp/benri-{}", uid))
}

fn term_socket_path(dir: &Path) -> PathBuf {
    if crate::shared::owner().is_some() {
        return term_socket_dir().join(format!(
            "{}.sock",
            sha256_hex(dir.as_os_str().as_encoded_bytes())
        ));
    }
    let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("term");
    term_socket_dir().join(format!("{}.sock", name))
}

pub(crate) fn ensure_socket_dir() -> Result<(), String> {
    let dir = term_socket_dir();
    // SAFETY: geteuid only queries the process and takes no pointers.
    let uid = unsafe { libc::geteuid() };
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Ok(()) => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.to_string()),
    }
    let md = fs::symlink_metadata(&dir).map_err(|e| e.to_string())?;
    if !md.is_dir() || md.uid() != uid {
        return Err("Unsafe terminal socket directory.".to_string());
    }
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())
}

pub(crate) fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let data = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    write_atomic(path, data.as_bytes()).map_err(|e| e.to_string())
}

fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), random_hex(4)));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let result = file.write_all(data).and_then(|()| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub(crate) fn read_meta(dir: &Path) -> Option<SessionMeta> {
    let raw = fs::read_to_string(meta_path(dir)).ok()?;
    serde_json::from_str::<SessionMeta>(&raw).ok()
}

pub(crate) fn with_completed_agent<T>(
    id: &str,
    inspect: impl FnOnce(&Path, &SessionMeta) -> Result<T, String>,
) -> Result<T, String> {
    let dir = session_dir_for(id)?;
    let _queue = Queue::lock(&dir)?;
    let session = read_meta(&dir)
        .filter(|session| session.id == id && session.completed_agent())
        .ok_or_else(|| {
            "The agent chat is unavailable or has not finished successfully.".to_string()
        })?;
    inspect(&dir, &session)
}

// An approved turn can be replaced as soon as the worker releases the queue
// lock. Compare the exact snapshot written by write_json_atomic, without
// rounding a timestamp through a second JSON parse.
pub(crate) fn still_current(dir: &Path, meta: &SessionMeta) -> bool {
    serde_json::to_vec_pretty(meta)
        .is_ok_and(|expected| fs::read(meta_path(dir)).is_ok_and(|current| current == expected))
}

pub(crate) fn is_pid_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    // SAFETY: pid is positive and signal zero only checks existence and permissions.
    let rc = unsafe { libc::kill(pid, 0) };
    if rc == 0 {
        return true;
    }
    matches!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::EPERM)
    )
}

fn write_worker_meta(dir: &Path, meta: &mut SessionMeta) {
    if !dir.exists() {
        return;
    }
    if let Some(disk) = read_meta(dir) {
        if disk.archived {
            meta.archived = true;
        }
    }
    let _ = write_json_atomic(&meta_path(dir), meta);
}

pub(crate) fn read_reconciled_meta(dir: &Path) -> Option<SessionMeta> {
    let mut meta = read_meta(dir)?;
    let active = (meta.kind == "agent" && meta.state == "working")
        || (meta.kind == "terminal" && meta.state == "running");
    if active {
        let alive = meta.pid.map(is_pid_alive).unwrap_or(false);
        if !alive {
            // Avoid racing with freshly spawned workers that haven't existed for 2s yet.
            if unix_ts_secs() - meta.updated_at > 2.0 {
                meta.state = "exited".to_string();
                meta.pid = None;
                meta.updated_at = unix_ts_secs();
                clear_auto_recheck(dir);
                let _ = write_json_atomic(&meta_path(dir), &meta);
                if meta.kind == "terminal" {
                    let _ = fs::remove_file(term_socket_path(dir));
                }
                crate::cli::cleanup_turn(&meta);
            }
        }
    }
    Some(meta)
}

fn append_jsonl<T: Serialize>(path: &Path, item: &T) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    let line = serde_json::to_string(item).map_err(|e| e.to_string())?;
    writeln!(file, "{}", line).map_err(|e| e.to_string())?;
    let _ = file.flush();
    Ok(())
}

fn append_raw_line(dir: &Path, stream: &str, line: &str) {
    let _ = append_jsonl(
        &raw_log_path(dir),
        &json!({
            "ts": unix_ts_secs(),
            "stream": stream,
            "line": line,
        }),
    );
}

pub(crate) fn spawn_detached_worker(worker_kind: &str, session_dir: &Path) -> Result<i32, String> {
    spawn_detached_worker_with_mcp(worker_kind, session_dir, None)
}

fn spawn_detached_worker_with_mcp(
    worker_kind: &str,
    session_dir: &Path,
    gomind_token: Option<&str>,
) -> Result<i32, String> {
    let exe = crate::protocol::relay_exe()
        .map_err(|e| format!("Could not locate relay binary: {}", e))?;
    let mut cmd = Command::new(exe);
    if worker_kind == "autopilot" {
        crate::autopilot::pass_key(&mut cmd);
    }
    cmd.args(["--worker", worker_kind])
        .arg(session_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Agents get the login shell's PATH. Terminals start their own shell.
    if matches!(worker_kind, "agent" | "autopilot") {
        crate::shell_env::apply(&mut cmd);
    }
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
        .map_err(|e| format!("Failed to spawn detached {} worker: {}", worker_kind, e))?;
    let pid = i32::try_from(child.id()).map_err(|_| "Worker PID is out of range")?;
    // Reap the worker if the relay remains connected; if the relay disconnects, PID 1 adopts it.
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(pid)
}

pub(crate) fn provider_cli_name(provider: &str) -> Result<&'static str, String> {
    match provider {
        "claude" => Ok("claude"),
        "codex" => Ok("codex"),
        "antigravity" => Ok("agy"),
        other => Err(format!("Unsupported agent provider: {}", other)),
    }
}

pub(crate) fn provider_display_name(provider: &str) -> &str {
    match provider {
        "claude" => "Claude",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        other => other,
    }
}

pub(crate) fn sanitize_user_name(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.chars().count() > 120 {
        return None;
    }
    Some(collapsed)
}

pub(crate) fn git_user_name(worktree: &str) -> Option<String> {
    let trimmed = worktree.trim();
    if trimmed.is_empty() || !Path::new(trimmed).is_dir() {
        return None;
    }
    let env = HashMap::from([("GIT_TERMINAL_PROMPT".to_string(), Some("0".to_string()))]);
    let (code, stdout, _) = crate::protocol::run_cmd_limited(
        "git",
        &["-C", trimmed, "config", "--get", "user.name"],
        3,
        Some(&env),
        512,
    );
    if code != 0 {
        return None;
    }
    sanitize_user_name(Some(&stdout))
}

pub(crate) fn format_agent_author(user: Option<&str>, provider: Option<&str>) -> Option<String> {
    let clean_user = sanitize_user_name(user);
    let harness = provider
        .map(str::trim)
        .filter(|p| !p.is_empty() && !p.chars().any(char::is_control))
        .map(provider_display_name);
    match (clean_user, harness) {
        (Some(user), Some(harness)) => Some(format!("{user} ({harness})")),
        (Some(user), None) => Some(user),
        (None, Some(harness)) => Some(harness.to_string()),
        (None, None) => None,
    }
}

fn first_line_title(text: &str, fallback: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    if line.is_empty() {
        fallback.to_string()
    } else {
        line.chars().take(80).collect()
    }
}

fn resolve_initial_title(title: &str, prompt: &str, provider: &str) -> String {
    if !title.trim().is_empty() {
        return title.trim().to_string();
    }
    first_line_title(prompt, provider_display_name(provider))
}

fn maybe_promote_default_title(meta: &mut SessionMeta, user_text: &str) {
    if meta.last_prompt.is_some() {
        return;
    }
    let provider = meta.provider.as_deref().unwrap_or("");
    let is_default = meta.title.trim().is_empty()
        || meta.title.eq_ignore_ascii_case(provider)
        || meta.title == provider_display_name(provider);
    if is_default {
        let next = first_line_title(user_text, &meta.title);
        if !next.is_empty() {
            meta.title = next;
        }
    }
}

fn apply_tool_event(
    entries: &mut Vec<Value>,
    tool_index_by_id: &mut HashMap<String, usize>,
    ev: TranscriptLogEvent,
) {
    if let Some(ref tid) = ev.id {
        if let Some(&idx) = tool_index_by_id.get(tid) {
            if let Some(obj) = entries[idx].as_object_mut() {
                if let Some(ref st) = ev.state {
                    obj.insert("state".into(), json!(st));
                }
                if let Some(ref name) = ev.name {
                    if !name.is_empty() {
                        obj.insert("name".into(), json!(name));
                    }
                }
            }
            return;
        }
        tool_index_by_id.insert(tid.clone(), entries.len());
    }
    entries.push(json!({
        "kind": "tool",
        "name": ev.name.unwrap_or_else(|| "tool".to_string()),
        "state": ev.state.unwrap_or_else(|| "completed".to_string()),
    }));
}

fn apply_message_event(
    entries: &mut Vec<Value>,
    msg_index_by_id: &mut HashMap<String, usize>,
    ev: TranscriptLogEvent,
) {
    let Some(text) = ev.text else {
        return;
    };
    if text.is_empty() {
        return;
    }
    if let Some(ref mid) = ev.id {
        if let Some(&idx) = msg_index_by_id.get(mid) {
            if let Some(obj) = entries[idx].as_object_mut() {
                obj.insert("text".into(), json!(text));
            }
            return;
        }
        msg_index_by_id.insert(mid.clone(), entries.len());
    }
    let mut message = json!({
        "kind": "message",
        "role": ev.role.unwrap_or_else(|| "assistant".to_string()),
        "text": text,
    });
    if message["role"] == "user" {
        if let Some(id) = ev.id.as_deref().and_then(|id| id.strip_prefix("queued-")) {
            message["queueId"] = json!(id);
        }
        if ev.state.as_deref() == Some("steered") {
            for entry in entries.iter_mut().rev().take_while(|e| e["role"] != "user") {
                if entry["kind"] == "tool" && entry["state"] == "running" {
                    entry["state"] = json!("interrupted");
                }
            }
        }
    }
    entries.push(message);
}

/// Read normalized transcript entries from `events.jsonl`, coalescing tool and streaming message updates by `id`.
pub fn read_agent_entries(dir: &Path) -> Vec<Value> {
    let Ok(file) = File::open(events_path(dir)) else {
        return Vec::new();
    };
    let reader = BufReader::new(file);
    let mut entries: Vec<Value> = Vec::new();
    let mut tool_index_by_id: HashMap<String, usize> = HashMap::new();
    let mut msg_index_by_id: HashMap<String, usize> = HashMap::new();

    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<TranscriptLogEvent>(trimmed) else {
            continue;
        };
        if ev.kind == "mcp" {
            if let Ok(snapshot) = serde_json::from_str::<McpSnapshotEvent>(trimmed) {
                entries.push(json!({ "kind": "mcp", "servers": snapshot.servers }));
            }
            continue;
        }
        if ev.kind == "tool" {
            apply_tool_event(&mut entries, &mut tool_index_by_id, ev);
        } else {
            if ev.role.as_deref() == Some("user") {
                // The next provider process can reuse the same tool IDs.
                tool_index_by_id.clear();
            }
            apply_message_event(&mut entries, &mut msg_index_by_id, ev);
        }
    }
    entries
}

fn clean_terminal_lines(raw: &str) -> Vec<String> {
    let stripped = strip_ansi(raw);
    let mut lines: Vec<String> = Vec::new();
    for raw_line in stripped.split('\n') {
        let trimmed_nl = raw_line.trim_end_matches('\r');
        // Resolve carriage returns used by interactive prompts/spinners
        let effective = if let Some(pos) = trimmed_nl.rfind('\r') {
            &trimmed_nl[pos + 1..]
        } else {
            trimmed_nl
        };
        lines.push(effective.to_string());
    }
    if lines.last().map(|s| s.is_empty()).unwrap_or(false) && raw.ends_with('\n') {
        lines.pop();
    }
    lines
}

fn read_terminal_preview(dir: &Path) -> Option<String> {
    let path = term_output_path(dir);
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(4096);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    clean_terminal_lines(&text)
        .into_iter()
        .rev()
        .map(|l| l.trim().to_string())
        .find(|l| !l.is_empty())
}

// ---------- Detached worker entrypoints (`benri-relay --worker <kind> <dir>`) ----------

pub fn run_worker(kind: &str, dir_arg: &str) {
    let dir = PathBuf::from(dir_arg);
    if matches!(kind, "agent" | "autopilot" | "prompt") {
        crate::shared::watch_worker();
    }
    match kind {
        "agent" => run_agent_worker(&dir),
        "terminal" => run_terminal_worker(&dir),
        "autopilot" => crate::autopilot::run_autopilot_worker(&dir),
        "prompt" => crate::prompt_jobs::run_worker(&dir),
        _ => {}
    }
}

fn apply_antigravity_app_data_arg(
    cmd: &mut Command,
    env: &HashMap<String, Option<String>>,
) -> Result<(), String> {
    if let Some(Some(rel)) = env.get(crate::accounts::ANTIGRAVITY_APP_DATA_ENV) {
        if rel.is_empty() || rel.starts_with('/') || rel.contains("..") {
            return Err("Invalid Antigravity account directory.".to_string());
        }
        cmd.args(["--app_data_dir", rel]);
        return Ok(());
    }
    if let Some(Some(dir)) = env.get("JETSKI_APP_DATA_DIR") {
        let rel = crate::accounts::ensure_antigravity_app_data_dir(Path::new(dir))?;
        cmd.args(["--app_data_dir", &rel]);
    }
    Ok(())
}

fn configure_eval_command(
    cmd: &mut Command,
    spec: &AgentTurnSpec,
    settings: &ModelSettings,
) -> Result<bool, String> {
    match spec.provider.as_str() {
        "claude" => {
            cmd.args([
                "--print",
                "--verbose",
                "--output-format",
                "stream-json",
                "--tools",
                "",
            ]);
            Ok(true)
        }
        "codex" => {
            cmd.args([
                "exec",
                "--json",
                "--sandbox",
                "read-only",
                "--skip-git-repo-check",
            ]);
            settings.apply("codex", cmd)?;
            cmd.arg("-");
            Ok(true)
        }
        "antigravity" => {
            apply_antigravity_app_data_arg(cmd, &spec.env_overrides)?;
            cmd.args([
                "--sandbox",
                "--disable-slash-commands",
                "--output-format",
                "stream-json",
            ]);
            cmd.arg(format!("--print={}", spec.prompt));
            Ok(false)
        }
        other => Err(format!("Unsupported provider: {other}")),
    }
}

struct GomindProxyBinding<'a> {
    cli_path: &'a str,
    socket: &'a str,
    key: &'a str,
}

struct GomindAgentMcp<'a> {
    url: &'a str,
    proxy: Option<GomindProxyBinding<'a>>,
    http_fallback: Option<&'a GomindMcpConfig>,
}

fn env_override_path(spec: &AgentTurnSpec, key: &str) -> Option<PathBuf> {
    spec.env_overrides
        .get(key)
        .and_then(|val| val.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn linked_worktree_repo_root(worktree: &Path) -> Option<PathBuf> {
    let dot_git = worktree.join(".git");
    if !dot_git.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&dot_git).ok()?;
    let gitdir = raw.trim().strip_prefix("gitdir:")?.trim();
    let resolved = if Path::new(gitdir).is_absolute() {
        PathBuf::from(gitdir)
    } else {
        worktree.join(gitdir)
    };
    let canonical = fs::canonicalize(&resolved).unwrap_or(resolved);
    let worktrees_dir = canonical.parent()?;
    if worktrees_dir.file_name().and_then(|n| n.to_str()) != Some("worktrees") {
        return None;
    }
    let common_git = worktrees_dir.parent()?;
    if common_git.file_name().and_then(|n| n.to_str()) != Some(".git") {
        return None;
    }
    common_git.parent().map(Path::to_path_buf)
}

fn resolve_session_repo_root(spec: &AgentTurnSpec) -> Option<PathBuf> {
    if let Some(repo) = spec
        .autopilot_env_repo
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(PathBuf::from(repo));
    }
    if let Some(repo) = crate::shared::repository() {
        return Some(PathBuf::from(repo));
    }
    linked_worktree_repo_root(Path::new(&spec.worktree_path))
}

fn toml_quote(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

fn apply_claude_project_mcp(
    cmd: &mut Command,
    cli_path: Option<&str>,
    gomind: Option<&GomindAgentMcp<'_>>,
    worktree: &Path,
    repo_root: Option<&Path>,
    claude_config_dir: Option<&Path>,
    project_chat: bool,
) {
    let mut servers = serde_json::Map::new();
    if let Some(path) = cli_path {
        servers.insert(
            "benri".into(),
            json!({ "type": "stdio", "command": path, "args": ["mcp"] }),
        );
    }
    let mut used_http_token = false;
    if let Some(gm) = gomind {
        let names = crate::gomind::config::claude_server_names(
            worktree,
            repo_root,
            claude_config_dir,
            gm.url,
            project_chat,
        );
        if let Some(proxy) = &gm.proxy {
            let entry = json!({
                "type": "stdio",
                "command": proxy.cli_path,
                "args": ["mcp", "gomind"],
                "env": {
                    "BENRI_CLI_SOCKET": proxy.socket,
                    "BENRI_CLI_KEY": proxy.key,
                },
            });
            for name in names {
                servers.insert(name, entry.clone());
            }
        } else if let Some(http) = gm.http_fallback {
            for name in names {
                servers.insert(
                    name,
                    json!({
                        "type": "http",
                        "url": http.url,
                        "headers": { "Authorization": format!("Bearer ${{{GOMIND_MCP_TOKEN_ENV}}}") },
                    }),
                );
            }
            cmd.env(GOMIND_MCP_TOKEN_ENV, &http.token);
            used_http_token = true;
        }
    }
    if !used_http_token {
        cmd.env_remove(GOMIND_MCP_TOKEN_ENV);
    }
    if !servers.is_empty() {
        let config = json!({ "mcpServers": servers }).to_string();
        cmd.args(["--mcp-config", &config]);
    }
}

fn apply_codex_project_mcp(
    cmd: &mut Command,
    cli_path: Option<&str>,
    gomind: Option<&GomindAgentMcp<'_>>,
    worktree: &Path,
    repo_root: Option<&Path>,
    codex_home: Option<&Path>,
    project_chat: bool,
) {
    if let Some(path) = cli_path {
        let cmd_arg = format!("mcp_servers.benri.command={}", toml_quote(path));
        cmd.args(["-c", &cmd_arg, "-c", "mcp_servers.benri.args=[\"mcp\"]"]);
    }
    let mut used_http_token = false;
    if let Some(gm) = gomind {
        let disc = crate::gomind::config::codex_server_discovery(
            worktree,
            repo_root,
            codex_home,
            gm.url,
            project_chat,
        );
        for name in disc.names {
            if !disc.url_backed_in_toml.contains(&name) {
                if let Some(proxy) = &gm.proxy {
                    let cmd_arg =
                        format!("mcp_servers.{name}.command={}", toml_quote(proxy.cli_path));
                    let args_arg = format!("mcp_servers.{name}.args=[\"mcp\",\"gomind\"]");
                    let env_arg = format!(
                        "mcp_servers.{name}.env={{BENRI_CLI_SOCKET={},BENRI_CLI_KEY={}}}",
                        toml_quote(proxy.socket),
                        toml_quote(proxy.key),
                    );
                    cmd.args(["-c", &cmd_arg, "-c", &args_arg, "-c", &env_arg]);
                    continue;
                }
            }
            if let Some(http) = gm.http_fallback {
                let url_arg = format!("mcp_servers.{name}.url={}", toml_quote(&http.url));
                let token_arg =
                    format!("mcp_servers.{name}.bearer_token_env_var=\"{GOMIND_MCP_TOKEN_ENV}\"");
                cmd.args(["-c", &url_arg, "-c", &token_arg]);
                used_http_token = true;
            }
        }
        if used_http_token {
            if let Some(http) = gm.http_fallback {
                cmd.env(GOMIND_MCP_TOKEN_ENV, &http.token);
            }
        }
    }
    if !used_http_token {
        cmd.env_remove(GOMIND_MCP_TOKEN_ENV);
    }
}

fn effective_prompt(spec: &AgentTurnSpec) -> String {
    if spec.provider != "claude" && spec.resume_session_id.is_none() {
        if let Some(ref sys) = spec.system_prompt {
            if !sys.trim().is_empty() {
                return format!("{sys}\n\nUser request:\n{}", spec.prompt);
            }
        }
    }
    spec.prompt.clone()
}

fn configure_work_command(
    cmd: &mut Command,
    spec: &AgentTurnSpec,
    settings: &ModelSettings,
    cli_path: Option<&str>,
    gomind: Option<&GomindAgentMcp<'_>>,
    image_paths: &[PathBuf],
) -> Result<bool, String> {
    let benri_mcp = spec.project_chat.then_some(cli_path).flatten();
    let worktree = Path::new(&spec.worktree_path);
    let repo_root = resolve_session_repo_root(spec);
    match spec.provider.as_str() {
        "claude" => {
            cmd.args([
                "--print",
                "--verbose",
                "--output-format",
                "stream-json",
                "--dangerously-skip-permissions",
            ]);
            if let Some(ref sys) = spec.system_prompt {
                if !sys.trim().is_empty() {
                    cmd.args(["--append-system-prompt", sys]);
                }
            }
            let claude_dir = env_override_path(spec, "CLAUDE_CONFIG_DIR");
            apply_claude_project_mcp(
                cmd,
                benri_mcp,
                gomind,
                worktree,
                repo_root.as_deref(),
                claude_dir.as_deref(),
                spec.project_chat,
            );
            if let Some(ref sid) = spec.resume_session_id {
                cmd.args(["--resume", sid]);
            }
            Ok(true)
        }
        "codex" => {
            let codex_home = env_override_path(spec, "CODEX_HOME");
            apply_codex_project_mcp(
                cmd,
                benri_mcp,
                gomind,
                worktree,
                repo_root.as_deref(),
                codex_home.as_deref(),
                spec.project_chat,
            );
            cmd.arg("exec");
            if spec.resume_session_id.is_some() {
                cmd.arg("resume");
            }
            cmd.args([
                "--json",
                "--dangerously-bypass-approvals-and-sandbox",
                "--skip-git-repo-check",
            ]);
            settings.apply("codex", cmd)?;
            for file in image_paths {
                cmd.arg("--image").arg(file);
            }
            cmd.args(&spec.resume_session_id).arg("-");
            Ok(true)
        }
        "antigravity" => {
            cmd.env_remove(GOMIND_MCP_TOKEN_ENV);
            apply_antigravity_app_data_arg(cmd, &spec.env_overrides)?;
            cmd.args([
                "--output-format",
                "stream-json",
                "--dangerously-skip-permissions",
            ]);
            if let Some(ref sid) = spec.resume_session_id {
                cmd.args(["--resume", sid]);
            }
            let mut prompt = effective_prompt(spec);
            for (index, file) in image_paths.iter().enumerate() {
                prompt.push_str(&format!(
                    "\nOpen [Image #{}] at {}",
                    index + 1,
                    file.display()
                ));
            }
            cmd.arg(format!("--print={prompt}"));
            Ok(false)
        }
        other => Err(format!("Unsupported provider: {other}")),
    }
}

fn agent_command(
    bin_path: &str,
    spec: &AgentTurnSpec,
    meta: &SessionMeta,
    cli_path: Option<&str>,
    gomind: Option<&GomindAgentMcp<'_>>,
    image_paths: &[PathBuf],
) -> Result<(Command, Option<Vec<u8>>), String> {
    let mut cmd = Command::new(bin_path);
    let cwd = spec.exec_cwd.as_deref().unwrap_or(&spec.worktree_path);
    cmd.current_dir(cwd).env("PATH", augmented_path());

    let settings = meta
        .autopilot
        .as_ref()
        .map(|tag| tag.settings.clone())
        .unwrap_or_default()
        .with_effort(
            meta.chat
                .as_ref()
                .and_then(|turn| turn.effort.reasoning_effort.as_deref()),
        );
    // Codex accepts these options on the exec or exec resume subcommand.
    if spec.provider != "codex" {
        settings.apply(&spec.provider, &mut cmd)?;
    }
    let send_prompt_stdin = if spec.eval_only {
        cmd.env_remove(GOMIND_MCP_TOKEN_ENV);
        configure_eval_command(&mut cmd, spec, &settings)?
    } else {
        configure_work_command(&mut cmd, spec, &settings, cli_path, gomind, image_paths)?
    };
    let autopilot_env = if spec.eval_only {
        Vec::new()
    } else {
        spec.autopilot_env_repo
            .as_deref()
            .map(crate::autopilot::env::agent_env)
            .unwrap_or_default()
    };
    apply_agent_env(
        &mut cmd,
        spec.eval_only,
        &autopilot_env,
        &spec.env_overrides,
    );
    let input = if !send_prompt_stdin {
        None
    } else if spec.provider == "claude" && (spec.images.is_some() || suggestions::requested(meta)) {
        cmd.args(["--input-format", "stream-json"]);
        Some(suggestions::claude_input(spec, meta)?)
    } else {
        Some(effective_prompt(spec).into_bytes())
    };
    Ok((cmd, input))
}

fn apply_agent_env(
    cmd: &mut Command,
    eval_only: bool,
    autopilot_env: &[(String, String)],
    account_env: &HashMap<String, Option<String>>,
) {
    if !eval_only {
        for (k, v) in autopilot_env {
            cmd.env(k, v);
        }
    }
    apply_account_env(cmd, account_env);
}

pub(crate) fn apply_account_env(cmd: &mut Command, env: &HashMap<String, Option<String>>) {
    for (k, v) in env {
        match v {
            Some(val) => {
                cmd.env(k, val);
            }
            None => {
                cmd.env_remove(k);
            }
        }
    }
}

fn record_agent_output(
    dir: &Path,
    meta: &mut SessionMeta,
    provider: &str,
    resume_id: Option<&str>,
    turn_id: u64,
    pipe: impl Read,
) -> StreamParserState {
    let mut stream_state = StreamParserState::new(turn_id);
    if let Some(chat) = &meta.chat {
        stream_state.context.clone_from(&chat.context);
    }
    let reader = BufReader::new(pipe);
    for line in reader.lines().map_while(Result::ok) {
        let mut parsed = parse_agent_stream_line_stateful(provider, &line, &mut stream_state);
        if parsed.control_event {
            continue;
        }
        append_raw_line(dir, "stdout", &line);
        if provider == "antigravity" && parsed.emitted_system_text {
            if let Some(sid) = resume_id {
                defer_missing_conversation(&mut stream_state, &mut parsed, sid);
            }
        }
        let mut meta_dirty = meta
            .chat
            .as_mut()
            .is_some_and(|chat| chat.update_context(&stream_state.context));
        if let Some(sid) = parsed
            .session_id
            .filter(|sid| meta.provider_session_id.as_ref() != Some(sid))
        {
            meta.provider_session_id = Some(sid);
            meta_dirty = true;
        }
        stream_state.emitted_assistant |= parsed.emitted_assistant_text;
        stream_state.emitted_system |= parsed.emitted_system_text;
        stream_state.had_denial_or_error |= parsed.had_denial_or_error;
        for ev in parsed.events {
            stream_state.used_tools |= ev.kind == "tool";
            if ev.kind == "message"
                && matches!(ev.role.as_deref(), Some("assistant") | Some("system"))
            {
                if let Some(ref txt) = ev.text {
                    meta.last_reply = Some(txt.clone());
                    meta_dirty = true;
                }
            }
            let _ = append_jsonl(&events_path(dir), &ev);
        }
        if let Some(servers) = parsed.mcp_snapshot {
            let _ = append_jsonl(
                &events_path(dir),
                &McpSnapshotEvent {
                    ts: unix_ts_secs(),
                    kind: "mcp".to_string(),
                    servers,
                },
            );
        }
        if meta_dirty {
            meta.updated_at = unix_ts_secs();
            write_worker_meta(dir, meta);
        }
    }
    // Flush any buffered Antigravity streaming response that didn't emit a trailing DONE update.
    for ev in stream_state.flush_pending_agy() {
        if let Some(ref txt) = ev.text {
            meta.last_reply = Some(txt.clone());
        }
        let _ = append_jsonl(&events_path(dir), &ev);
    }
    stream_state
}

fn record_system_message(dir: &Path, meta: &mut SessionMeta, message: String) {
    let _ = append_jsonl(
        &events_path(dir),
        &TranscriptLogEvent {
            ts: unix_ts_secs(),
            kind: "message".to_string(),
            id: None,
            role: Some("system".to_string()),
            text: Some(message.clone()),
            name: None,
            state: None,
        },
    );
    meta.last_reply = Some(message);
}

fn maybe_record_turn_error(
    dir: &Path,
    meta: &mut SessionMeta,
    provider: &str,
    exit_code: i32,
    stderr_tail: &str,
    stream_state: &mut StreamParserState,
) {
    if stream_state.missing_conversation {
        record_system_message(
            dir,
            meta,
            "Antigravity couldn't resume this chat. Check the work so far before sending another message.".into(),
        );
        return;
    }
    if stream_state.emitted_assistant || stream_state.emitted_system {
        return;
    }
    let clean_err = strip_ansi(stderr_tail).trim().to_string();
    let err_msg = if !clean_err.is_empty() {
        Some(clean_err)
    } else if exit_code != 0 {
        Some(format!("{} exited with code {}", provider, exit_code))
    } else {
        None
    };
    if let Some(msg) = err_msg {
        stream_state.emitted_system = true;
        record_system_message(dir, meta, msg);
    }
}

fn finish_turn(
    dir: &Path,
    meta: &mut SessionMeta,
    spec: &mut AgentTurnSpec,
    exit_code: i32,
    stderr: &str,
    stream: &mut StreamParserState,
    retried: bool,
) -> Result<bool, String> {
    let queue = Queue::lock(dir)?;
    let Some(turn) = meta.turn_id.take() else {
        return Ok(false);
    };
    // A stop, archive or replacement must win over a late worker completion.
    if !read_meta(dir).is_some_and(|current| {
        current.turn_id.as_deref() == Some(&turn) && current.state == "working" && !current.archived
    }) {
        return Ok(false);
    }
    let selected = queue::selected(dir, &turn)?;
    let turn_ok = exit_code == 0 && !stream.had_denial_or_error && stream.claude_limit.is_none();
    if !turn_ok
        && selected.is_none()
        && try_missing_resume_handoff(dir, meta, spec, stderr, stream)?
    {
        return Ok(true);
    }
    if selected.is_none() {
        maybe_record_turn_error(dir, meta, &spec.provider, exit_code, stderr, stream);
    } else {
        let _ = fs::remove_file(dir.join("steer.json"));
    }

    // An explicit steer consumes exactly that prompt even if SIGINT caused
    // a nonzero exit. Ordinary failures still leave the entire queue alone.
    if (turn_ok || selected.is_some()) && meta.provider_session_id.is_some() {
        if let Some(next) = queue.pop(selected.as_deref())? {
            append_jsonl(
                &events_path(dir),
                &TranscriptLogEvent {
                    ts: unix_ts_secs(),
                    kind: "message".to_string(),
                    id: next.id.map(|id| format!("queued-{id}")),
                    role: Some("user".to_string()),
                    text: Some(next.text.clone()),
                    name: None,
                    state: selected.is_some().then(|| "steered".to_string()),
                },
            )?;
            meta.last_prompt = Some(next.text.clone());
            spec.prompt = next.text;
            spec.images = next.images;
            chat::ChatTurn::start(meta, next.effort, true, next.prompt_suggestions);
            spec.resume_session_id.clone_from(&meta.provider_session_id);
            meta.turn_id = Some(random_hex(16));
            meta.updated_at = unix_ts_secs();
            write_json_atomic(&meta_path(dir), meta)?;
            return Ok(true);
        }
    }

    meta.state = if turn_ok { "done" } else { "exited" }.to_string();
    meta.exit_code = Some(exit_code);
    suggestions::finish(meta, stream, &turn);
    meta.rate_limit = stream.claude_limit.take().and_then(|rejection| {
        (selected.is_none())
            .then(|| rate_limit::record(meta, turn, rejection, stream.used_tools, retried))
            .flatten()
    });
    if let (Some(limit), Some(images)) = (&mut meta.rate_limit, &spec.images) {
        images.save_retry(dir)?;
        limit.has_images = true;
    } else {
        images::clear_retry(dir);
    }
    if rate_limit::scheduled(meta) {
        meta.state = "working".into();
    } else {
        meta.pid = None;
    }
    meta.updated_at = unix_ts_secs();
    write_json_atomic(&meta_path(dir), meta)?;
    Ok(false)
}

fn load_agent_turn(dir: &Path) -> Option<(SessionMeta, AgentTurnSpec, bool)> {
    // Wait until the spawning relay has recorded this worker's PID.
    let startup = Queue::lock(dir).ok()?;
    let meta = read_meta(dir)?;
    if meta.pid != i32::try_from(std::process::id()).ok() || meta.state != "working" {
        return None;
    }
    if rate_limit::scheduled(&meta) {
        drop(startup);
        return rate_limit::wait(dir).map(|(meta, spec)| (meta, spec, true));
    }
    let spec_raw = fs::read_to_string(turn_spec_path(dir)).ok()?;
    let _ = fs::remove_file(turn_spec_path(dir));
    let spec = serde_json::from_str::<AgentTurnSpec>(&spec_raw).ok()?;
    Some((meta, spec, false))
}

fn prepare_antigravity_turn_mcp(
    cmd: &mut Command,
    spec: &AgentTurnSpec,
    meta: &SessionMeta,
    gomind_url: Option<&str>,
    endpoint: Option<&crate::cli::Endpoint>,
) -> Option<crate::gomind::McpOverlay> {
    if !cfg!(target_os = "linux") || spec.eval_only || spec.provider != "antigravity" {
        return None;
    }
    let (url, ep) = (gomind_url?, endpoint?);
    let cli_path = crate::cli::command_path().ok()?;
    let socket = ep.socket_path().to_string_lossy().into_owned();
    let repo_root = resolve_session_repo_root(spec);
    let overlay =
        crate::gomind::prepare_antigravity_overlay(&crate::gomind::AntigravityOverlayParams {
            worktree: Path::new(&spec.worktree_path),
            repo_root: repo_root.as_deref(),
            gomind_url: url,
            project_chat: spec.project_chat,
            cli_path: &cli_path,
            socket: &socket,
            key: ep.key(),
            turn_id: meta.turn_id.as_deref(),
        })
        .ok()?;
    cmd.env(crate::gomind::ANTIGRAVITY_MCP_CONFIG_ENV, overlay.path());
    Some(overlay)
}

fn run_agent_worker(dir: &Path) {
    let Some((mut meta, mut spec, mut retried)) = load_agent_turn(dir) else {
        return;
    };
    if spec.provider == "codex"
        && spec.resume_session_id.is_some()
        && !suggestions::wait_for_codex(dir)
    {
        record_worker_failure(
            dir,
            &mut meta,
            "The previous Codex request is still closing.",
            1,
        );
        return;
    }

    let gomind_token = std::env::var(GOMIND_MCP_TOKEN_ENV)
        .ok()
        .filter(|t| !t.is_empty());

    let _ = write_atomic(
        &dir.join("image-worker"),
        std::process::id().to_string().as_bytes(),
    );
    let mut turn_counter: u64 = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
        .saturating_mul(100);

    loop {
        turn_counter = turn_counter.saturating_add(1);
        let bin_name = match provider_cli_name(&spec.provider) {
            Ok(b) => b,
            Err(e) => {
                record_worker_failure(dir, &mut meta, &e, 1);
                return;
            }
        };
        let Some(bin_path) = which(bin_name) else {
            record_worker_failure(
                dir,
                &mut meta,
                &format!("`{}` CLI is not installed on this server.", bin_name),
                127,
            );
            return;
        };

        let opened_endpoint =
            match crate::cli::open_agent_endpoint(&meta, spec.eval_only, gomind_token.clone()) {
                Ok(ep) => ep,
                Err(_) => {
                    record_worker_failure(dir, &mut meta, "Could not prepare the Benri CLI.", 1);
                    return;
                }
            };
        let (mut endpoint, endpoint_env) = match opened_endpoint {
            Some((ep, env)) => (Some(ep), Some(env)),
            None => (None, None),
        };
        let image_paths = match spec
            .images
            .as_ref()
            .map(|images| images.files(endpoint.as_mut(), &meta))
            .transpose()
        {
            Ok(files) => files.unwrap_or_default(),
            Err(error) => {
                record_worker_failure(dir, &mut meta, error, 1);
                return;
            }
        };
        let cli_path = crate::cli::command_path()
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        let owner = meta.owner_user_id.as_deref().unwrap_or("");
        let gomind_url = (!spec.eval_only)
            .then_some(spec.gomind_mcp_url.as_deref())
            .flatten()
            .filter(|url| crate::gomind::has_auth(owner, url) || gomind_token.is_some());
        let endpoint_socket = endpoint
            .as_ref()
            .map(|ep| ep.socket_path().to_string_lossy().into_owned());
        let proxy_binding = match (
            cli_path.as_deref(),
            endpoint_socket.as_deref(),
            endpoint.as_ref(),
        ) {
            (Some(path), Some(socket), Some(ep)) => Some(GomindProxyBinding {
                cli_path: path,
                socket,
                key: ep.key(),
            }),
            _ => None,
        };
        let needs_http_fallback = spec.provider == "codex" || proxy_binding.is_none();
        let http_fallback = if needs_http_fallback {
            gomind_url.and_then(|url| {
                crate::gomind::resolve_fresh(owner, url, gomind_token.as_deref(), false).ok()
            })
        } else {
            None
        };
        let gomind_mcp = gomind_url.map(|url| GomindAgentMcp {
            url,
            proxy: proxy_binding,
            http_fallback: http_fallback.as_ref(),
        });
        let (mut cmd, prompt_input) = match agent_command(
            &bin_path,
            &spec,
            &meta,
            cli_path.as_deref(),
            gomind_mcp.as_ref(),
            &image_paths,
        ) {
            Ok(command) => command,
            Err(message) => {
                record_worker_failure(dir, &mut meta, &message, 1);
                return;
            }
        };

        crate::cli::apply_agent_endpoint(&mut cmd, endpoint_env.as_ref());
        let mcp_overlay =
            prepare_antigravity_turn_mcp(&mut cmd, &spec, &meta, gomind_url, endpoint.as_ref());
        let workspace =
            (!spec.eval_only && !spec.project_chat).then(|| Path::new(&meta.worktree_path));
        let mut cmd = match crate::sandbox::protect(cmd, workspace) {
            Ok(cmd) => cmd,
            Err(error) => {
                record_worker_failure(dir, &mut meta, error, 1);
                return;
            }
        };
        cmd.stdin(if prompt_input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                record_worker_failure(
                    dir,
                    &mut meta,
                    &format!("Failed to start {}: {}", bin_name, e),
                    1,
                );
                return;
            }
        };

        if let (Some(bytes), Some(mut stdin)) = (prompt_input, child.stdin.take()) {
            thread::spawn(move || {
                let _ = stdin.write_all(&bytes);
            });
        }

        let stderr_dir = dir.to_path_buf();
        let stderr_handle = child.stderr.take().map(|pipe| {
            thread::spawn(move || {
                let reader = BufReader::new(pipe);
                let mut tail = String::new();
                for line in reader.lines().map_while(Result::ok) {
                    append_raw_line(&stderr_dir, "stderr", &line);
                    if !line.trim().is_empty() {
                        if !tail.is_empty() {
                            tail.push('\n');
                        }
                        tail.push_str(&line);
                        if tail.len() > 4096 {
                            let cut = tail.len() - 4096;
                            tail = tail.split_off(tail.floor_char_boundary(cut));
                        }
                    }
                }
                tail
            })
        });

        let stdout = child.stdout.take();
        let turn = meta.turn_id.clone().unwrap_or_default();
        let (mut stream_state, status) = thread::scope(|scope| {
            let wait = scope.spawn(|| queue::wait_for_turn(dir, &turn, &mut child));
            let stream = stdout.map_or_else(
                || StreamParserState::new(turn_counter),
                |pipe| {
                    record_agent_output(
                        dir,
                        &mut meta,
                        &spec.provider,
                        spec.resume_session_id.as_deref(),
                        turn_counter,
                        pipe,
                    )
                },
            );
            (stream, wait.join().ok().and_then(Result::ok))
        });
        drop(mcp_overlay);
        drop(endpoint);
        let stderr_tail = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        let Some(status) = status else {
            record_worker_failure(dir, &mut meta, "Could not confirm the agent stopped.", 1);
            return;
        };
        let finished = finish_turn(
            dir,
            &mut meta,
            &mut spec,
            status.code().unwrap_or(1),
            &stderr_tail,
            &mut stream_state,
            retried,
        );
        if finished.is_ok() {
            crate::shared::github::finish(dir, &meta, &turn);
        }
        match finished {
            Ok(true) => retried = false,
            Ok(false) if rate_limit::scheduled(&meta) => {
                let Some((next, turn)) = rate_limit::wait(dir) else {
                    break;
                };
                meta = next;
                spec = turn;
                retried = true;
            }
            Ok(false) => break,
            Err(message) => {
                record_worker_failure(dir, &mut meta, &message, 1);
                break;
            }
        }
    }
    maybe_trigger_auto_recheck(dir);
}

fn record_worker_failure(dir: &Path, meta: &mut SessionMeta, message: &str, code: i32) {
    clear_auto_recheck(dir);
    record_system_message(dir, meta, message.to_string());
    meta.state = "exited".to_string();
    meta.exit_code = Some(code);
    meta.pid = None;
    meta.updated_at = unix_ts_secs();
    write_worker_meta(dir, meta);
}

fn spawn_terminal_pty(
    bin_path: &str,
    argv: &[String],
    cwd: &str,
    cols: u16,
    rows: u16,
    mut env_map: HashMap<String, String>,
) -> Result<(libc::c_int, libc::pid_t), String> {
    let ws = libc::winsize {
        ws_row: rows.max(10),
        ws_col: cols.max(20),
        ws_xpixel: 0,
        ws_ypixel: 0,
    };

    let c_bin = CString::new(bin_path).map_err(|e| e.to_string())?;
    let c_cwd = CString::new(cwd).map_err(|e| e.to_string())?;
    let c_argv: Vec<CString> = argv
        .iter()
        .map(|a| CString::new(a.as_str()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let mut argv_ptrs: Vec<*const libc::c_char> = c_argv.iter().map(|s| s.as_ptr()).collect();
    argv_ptrs.push(std::ptr::null());

    env_map.insert("TERM".to_string(), "xterm-256color".to_string());
    env_map.insert("COLORTERM".to_string(), "truecolor".to_string());
    env_map.insert("COLUMNS".to_string(), cols.max(20).to_string());
    env_map.insert("LINES".to_string(), rows.max(10).to_string());

    let c_envp: Vec<CString> = env_map
        .iter()
        .map(|(k, v)| CString::new(format!("{}={}", k, v)))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let mut envp_ptrs: Vec<*const libc::c_char> = c_envp.iter().map(|s| s.as_ptr()).collect();
    envp_ptrs.push(std::ptr::null());

    let (master_fd, slave_name) = crate::pty::open_master()?;
    // SAFETY: The master is open and ws is an initialized winsize borrowed for this ioctl.
    unsafe {
        libc::ioctl(master_fd, libc::TIOCSWINSZ as _, &ws);
    }
    // SAFETY: All buffers are prepared. The child only sets up its descriptors and calls execve or _exit.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        // SAFETY: Fork failed, leaving this process as the sole owner of the master.
        unsafe { libc::close(master_fd) };
        return Err("fork failed".to_string());
    }
    if pid == 0 {
        // SAFETY: The child owns its descriptor copies. The C strings, null-terminated pointer lists and winsize live through execve.
        unsafe {
            libc::close(master_fd);
            libc::setsid();
            let slave_fd = libc::open(slave_name.as_ptr(), libc::O_RDWR);
            if slave_fd < 0 {
                libc::_exit(126);
            }
            libc::ioctl(slave_fd, libc::TIOCSCTTY as _, 0);
            libc::ioctl(slave_fd, libc::TIOCSWINSZ as _, &ws);
            let _ = libc::chdir(c_cwd.as_ptr());
            libc::dup2(slave_fd, 0);
            libc::dup2(slave_fd, 1);
            libc::dup2(slave_fd, 2);
            if slave_fd > 2 {
                libc::close(slave_fd);
            }
            libc::execve(c_bin.as_ptr(), argv_ptrs.as_ptr(), envp_ptrs.as_ptr());
            libc::_exit(127);
        }
    }

    Ok((master_fd, pid))
}

fn terminal_command(spec: &TerminalSpec) -> (String, Vec<String>, String, Option<String>) {
    let default_shell = std::env::var("SHELL")
        .ok()
        .filter(|s| Path::new(s).is_file())
        .or_else(|| which("zsh"))
        .or_else(|| which("bash"))
        .unwrap_or_else(|| "/bin/sh".to_string());

    let trimmed_cmd = spec.command.trim();
    let direct_binary = !trimmed_cmd.is_empty()
        && !trimmed_cmd.contains(char::is_whitespace)
        && Path::new(trimmed_cmd).is_file();

    if direct_binary {
        (
            trimmed_cmd.to_string(),
            vec![trimmed_cmd.to_string()],
            trimmed_cmd.to_string(),
            None,
        )
    } else {
        // Always spawn an interactive shell so ~/.zshrc / ~/.bashrc aliases and prompt
        // load properly, and the terminal stays alive after any startup command completes.
        let shell_argv = if default_shell.ends_with("/zsh") {
            vec![default_shell.clone(), "-l".to_string(), "-i".to_string()]
        } else if default_shell.ends_with("/bash") {
            vec![default_shell.clone(), "-i".to_string()]
        } else {
            vec![default_shell.clone()]
        };
        let startup = if trimmed_cmd.is_empty() {
            None
        } else {
            let normalized = trimmed_cmd.replace("\r\n", "\r").replace('\n', "\r");
            Some(format!("{}\r", normalized.trim_end_matches('\r')))
        };
        let label = if trimmed_cmd.is_empty() {
            default_shell.clone()
        } else {
            trimmed_cmd.to_string()
        };
        (default_shell, shell_argv, label, startup)
    }
}

fn drain_pty(
    master_fd: libc::c_int,
    out_file: &mut File,
    buf: &mut [u8],
    mut on_output: impl FnMut(),
) -> bool {
    loop {
        match crate::pty::read(master_fd, buf) {
            Ok(0) => return true,
            Ok(n) => {
                let _ = out_file.write_all(&buf[..n]);
                let _ = out_file.flush();
                on_output();
            }
            Err(err) => return err.kind() != std::io::ErrorKind::WouldBlock,
        }
    }
}

fn accept_terminal_commands(
    listener: &UnixListener,
    master_fd: libc::c_int,
    child_pid: libc::pid_t,
) {
    while let Ok((mut stream, _)) = listener.accept() {
        // Accepted sockets inherit O_NONBLOCK from the listener on macOS/BSD.
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
        let mut req_line = String::new();
        let mut reader = BufReader::new(&stream);
        if reader.read_line(&mut req_line).is_ok() && !req_line.trim().is_empty() {
            let resp = handle_terminal_socket_cmd(master_fd, child_pid, req_line.trim());
            let _ = writeln!(stream, "{}", resp);
            let _ = stream.flush();
        }
    }
}

fn run_terminal_worker(dir: &Path) {
    let Some(mut meta) = read_meta(dir) else {
        return;
    };
    let Ok(spec_raw) = fs::read_to_string(term_spec_path(dir)) else {
        return;
    };
    let _ = fs::remove_file(term_spec_path(dir));
    let Ok(spec) = serde_json::from_str::<TerminalSpec>(&spec_raw) else {
        return;
    };

    let sock_path = term_socket_path(dir);
    if let Err(e) = ensure_socket_dir() {
        meta.state = "exited".to_string();
        meta.exit_code = Some(1);
        meta.pid = None;
        let _ = fs::write(
            term_output_path(dir),
            format!("Failed to prepare control socket: {}\n", e),
        );
        let _ = write_json_atomic(&meta_path(dir), &meta);
        return;
    }
    let _ = fs::remove_file(&sock_path);
    let listener = match UnixListener::bind(&sock_path) {
        Ok(l) => l,
        Err(e) => {
            meta.state = "exited".to_string();
            meta.exit_code = Some(1);
            meta.pid = None;
            let _ = fs::write(
                term_output_path(dir),
                format!("Failed to bind control socket: {}\n", e),
            );
            let _ = write_json_atomic(&meta_path(dir), &meta);
            return;
        }
    };
    let _ = fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600));
    let _ = listener.set_nonblocking(true);

    let (exec_bin, argv, display_cmd, mut pending_startup_cmd) = terminal_command(&spec);

    let Ok((_cli, env)) = crate::cli::bind_terminal(&meta) else {
        meta.state = "exited".into();
        meta.exit_code = Some(1);
        meta.pid = None;
        let _ = fs::write(term_output_path(dir), "Could not prepare the Benri CLI.");
        let _ = write_json_atomic(&meta_path(dir), &meta);
        let _ = fs::remove_file(&sock_path);
        return;
    };
    let (master_fd, child_pid) = match spawn_terminal_pty(
        &exec_bin,
        &argv,
        &spec.worktree_path,
        spec.cols,
        spec.rows,
        env,
    ) {
        Ok(pair) => pair,
        Err(e) => {
            meta.state = "exited".to_string();
            meta.exit_code = Some(1);
            meta.pid = None;
            let _ = fs::write(
                term_output_path(dir),
                format!("Failed to start terminal: {}\n", e),
            );
            let _ = write_json_atomic(&meta_path(dir), &meta);
            let _ = fs::remove_file(&sock_path);
            return;
        }
    };

    // Set master_fd non-blocking
    // SAFETY: master_fd remains open and F_SETFL takes the integer flags read by F_GETFL.
    unsafe {
        let flags = libc::fcntl(master_fd, libc::F_GETFL);
        if flags >= 0 {
            libc::fcntl(master_fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
        }
    }

    meta.pid = i32::try_from(std::process::id()).ok();
    meta.command = Some(display_cmd);
    meta.state = "running".to_string();
    meta.updated_at = unix_ts_secs();
    let _ = write_json_atomic(&meta_path(dir), &meta);

    let mut out_file = match OpenOptions::new()
        .create(true)
        .append(true)
        .open(term_output_path(dir))
    {
        Ok(f) => {
            let _ = fs::set_permissions(term_output_path(dir), fs::Permissions::from_mode(0o600));
            f
        }
        Err(_) => {
            // SAFETY: child_pid came from a successful fork. No other thread owns this master descriptor.
            unsafe {
                libc::kill(-child_pid, libc::SIGTERM);
                libc::close(master_fd);
            }
            let _ = fs::remove_file(&sock_path);
            return;
        }
    };

    let exit_code: Option<i32>;
    let started_at = Instant::now();
    let mut first_output_at: Option<Instant> = None;
    let mut last_meta_touch = Instant::now();
    let mut buf = [0u8; 8192];

    loop {
        let mut fds = [
            libc::pollfd {
                fd: master_fd,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: listener.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];

        let poll_ms = if pending_startup_cmd.is_some() {
            40
        } else {
            150
        };
        // SAFETY: fds contains exactly two initialized pollfd entries, writable for the call.
        let _ = unsafe { libc::poll(fds.as_mut_ptr(), 2, poll_ms) };

        if crate::shared::revoked() {
            // SAFETY: the forked shell has not been reaped, so its PID
            // cannot be reused. Closing the PTY below also hangs up the job.
            unsafe {
                libc::kill(-child_pid, libc::SIGKILL);
                libc::kill(child_pid, libc::SIGKILL);
                libc::waitpid(child_pid, std::ptr::null_mut(), 0);
            }
            exit_code = Some(77);
            break;
        }

        // 1. Drain PTY output
        let pty_eof = drain_pty(master_fd, &mut out_file, &mut buf, || {
            if first_output_at.is_none() {
                first_output_at = Some(Instant::now());
            }
            if last_meta_touch.elapsed() >= Duration::from_secs(1) {
                meta.updated_at = unix_ts_secs();
                write_worker_meta(dir, &mut meta);
                last_meta_touch = Instant::now();
            }
        });

        // 1b. Feed any initial startup command once the interactive shell is ready.
        if let Some(ref startup_cmd) = pending_startup_cmd {
            let ready_after_output = first_output_at
                .map(|t| t.elapsed() >= Duration::from_millis(120))
                .unwrap_or(false);
            let ready_after_timeout = started_at.elapsed() >= Duration::from_millis(600);
            if ready_after_output || ready_after_timeout {
                let _ = write_all_fd(master_fd, startup_cmd.as_bytes());
                pending_startup_cmd = None;
            }
        }

        // 2. Accept control commands on Unix socket
        accept_terminal_commands(&listener, master_fd, child_pid);

        // 3. Reap exited child
        let mut wstatus: libc::c_int = 0;
        // SAFETY: child_pid is the forked shell and wstatus is writable until waitpid returns.
        let waited = unsafe { libc::waitpid(child_pid, &raw mut wstatus, libc::WNOHANG) };
        if waited == child_pid {
            exit_code = Some(if libc::WIFEXITED(wstatus) {
                libc::WEXITSTATUS(wstatus)
            } else if libc::WIFSIGNALED(wstatus) {
                128 + libc::WTERMSIG(wstatus)
            } else {
                1
            });
            // Drain any trailing bytes buffered in PTY
            drain_pty(master_fd, &mut out_file, &mut buf, || {});
            break;
        }
        if pty_eof {
            // SAFETY: The child was not reaped above and wstatus remains valid for this blocking wait.
            let _ = unsafe { libc::waitpid(child_pid, &raw mut wstatus, 0) };
            exit_code = Some(if libc::WIFEXITED(wstatus) {
                libc::WEXITSTATUS(wstatus)
            } else {
                0
            });
            break;
        }
    }

    // SAFETY: The polling loop is finished and this worker owns the master descriptor.
    unsafe {
        libc::close(master_fd);
    }
    let _ = fs::remove_file(&sock_path);
    meta.state = "exited".to_string();
    meta.exit_code = exit_code;
    meta.pid = None;
    meta.updated_at = unix_ts_secs();
    write_worker_meta(dir, &mut meta);
}

fn write_all_fd(fd: libc::c_int, bytes: &[u8]) -> bool {
    let mut offset = 0;
    while offset < bytes.len() {
        // SAFETY: offset is inside bytes and the count matches the remaining initialized slice.
        let n = unsafe {
            libc::write(
                fd,
                bytes[offset..].as_ptr().cast::<libc::c_void>(),
                bytes.len() - offset,
            )
        };
        if n > 0 {
            offset += n.unsigned_abs();
        } else {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EAGAIN)
                || err.raw_os_error() == Some(libc::EWOULDBLOCK)
            {
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            return false;
        }
    }
    true
}

fn handle_terminal_socket_cmd(master_fd: libc::c_int, child_pid: libc::pid_t, raw: &str) -> Value {
    let Ok(cmd) = serde_json::from_str::<Value>(raw) else {
        return json!({ "ok": false, "error": "Invalid terminal command." });
    };
    match cmd.get("kind").and_then(|v| v.as_str()).unwrap_or("") {
        "interrupt" => {
            if write_all_fd(master_fd, &[0x03]) {
                json!({ "ok": true })
            } else {
                json!({ "ok": false, "error": "Failed to send interrupt to terminal." })
            }
        }
        "line" => {
            let text = cmd.get("text").and_then(|v| v.as_str()).unwrap_or("");
            if text.contains('\0') || text.contains(['\r', '\n']) {
                return json!({ "ok": false, "error": "Invalid line input." });
            }
            let payload = format!("{}\r", text);
            if write_all_fd(master_fd, payload.as_bytes()) {
                json!({ "ok": true })
            } else {
                json!({ "ok": false, "error": "Failed to write line to terminal." })
            }
        }
        "keys" => {
            let text = cmd.get("text").and_then(|v| v.as_str()).unwrap_or("");
            if text.is_empty() || text.contains('\0') {
                return json!({ "ok": false, "error": "Invalid keys input." });
            }
            if write_all_fd(master_fd, text.as_bytes()) {
                json!({ "ok": true })
            } else {
                json!({ "ok": false, "error": "Failed to write keys to terminal." })
            }
        }
        "resize" => {
            let cols = cmd
                .get("cols")
                .and_then(|v| v.as_u64())
                .and_then(|v| u16::try_from(v).ok())
                .unwrap_or(120);
            let rows = cmd
                .get("rows")
                .and_then(|v| v.as_u64())
                .and_then(|v| u16::try_from(v).ok())
                .unwrap_or(36);
            let ws = libc::winsize {
                ws_row: rows.max(5),
                ws_col: cols.max(20),
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            // SAFETY: The worker holds the master open and ws has the layout required by TIOCSWINSZ.
            unsafe {
                libc::ioctl(master_fd, libc::TIOCSWINSZ as _, &ws);
            }
            json!({ "ok": true })
        }
        "kill" => {
            // SAFETY: The positive child PID identifies the new session leader and its process group.
            unsafe {
                libc::kill(-child_pid, libc::SIGTERM);
            }
            json!({ "ok": true })
        }
        _ => json!({ "ok": false, "error": "Unknown terminal command." }),
    }
}

/// Whether the caller may close this session from its tab. Sessions with a
/// recorded owner match only that owner; sessions without a recorded owner
/// belong to the caller unless protected by another user's private account.
fn is_session_owned_by(meta: &SessionMeta, caller_owner_user_id: &str) -> bool {
    let caller = caller_owner_user_id.trim();
    match meta
        .owner_user_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(owner) => !caller.is_empty() && owner == caller,
        None => !is_session_read_only_for(meta, caller),
    }
}

pub(crate) fn is_session_read_only_for(meta: &SessionMeta, caller_owner_user_id: &str) -> bool {
    let has_private_account = meta
        .account_id
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let has_private_gomind = meta
        .gomind_mcp_url
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    if !has_private_account && !has_private_gomind {
        return false;
    }
    let caller = caller_owner_user_id.trim();
    let owner = meta.owner_user_id.as_deref().map(str::trim).unwrap_or("");
    caller.is_empty() || owner.is_empty() || caller != owner
}

// ---------- Relay RPC handlers ----------

pub fn handle_list_sessions(req_id: String, caller_owner_user_id: String, active_only: bool) {
    thread::spawn(move || {
        let result = list_sessions_in(&sessions_root(), &caller_owner_user_id, active_only);
        send(&json!({
            "type": "rpc_result",
            "reqId": req_id,
            "ok": true,
            "result": result,
        }));
    });
}

/// Lists session summaries, most recently updated first. `active_only` skips
/// archived sessions so frequent sidebar refreshes don't resend old replies.
fn list_sessions_in(root: &Path, caller_owner_user_id: &str, active_only: bool) -> Value {
    let mut agents = Vec::new();
    let mut terminals = Vec::new();

    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(meta) = read_reconciled_meta(&path) else {
                continue;
            };
            if active_only && meta.archived {
                continue;
            }
            if meta.kind == "agent" {
                let read_only = is_session_read_only_for(&meta, caller_owner_user_id);
                let owned = is_session_owned_by(&meta, caller_owner_user_id);
                agents.push(json!({
                    "sessionId": meta.id,
                    "providerSessionId": meta.provider_session_id,
                    "accountId": if owned { meta.account_id.as_deref() } else { None },
                    "kind": "chat",
                    "source": "benri",
                    "readOnly": read_only,
                    "owned": owned,
                    "archived": meta.archived,
                    "agentType": meta.provider,
                    "state": meta.state,
                    "title": meta.title,
                    "worktreePath": meta.worktree_path,
                    "lastPrompt": meta.last_prompt,
                    "lastReply": meta.last_reply,
                    "autopilot": meta.autopilot,
                    "autoRecheck": !read_only && is_auto_recheck_armed(&path, &meta),
                    "projectChat": meta.project_chat,
                    "createdAt": meta.created_at,
                    "updatedAt": meta.updated_at,
                }));
            } else if meta.kind == "terminal" {
                let preview = read_terminal_preview(&path);
                terminals.push(json!({
                    "handle": meta.id,
                    "source": "benri",
                    "archived": meta.archived,
                    "worktreePath": meta.worktree_path,
                    "title": meta.title,
                    "status": meta.state,
                    "cwd": meta.worktree_path,
                    "command": meta.command,
                    "preview": preview,
                    "createdAt": meta.created_at,
                    "updatedAt": meta.updated_at,
                }));
            }
        }
    }

    // Most recently updated first
    agents.sort_by(|a, b| {
        let ta = a["updatedAt"].as_f64().unwrap_or(0.0);
        let tb = b["updatedAt"].as_f64().unwrap_or(0.0);
        tb.partial_cmp(&ta).unwrap_or(std::cmp::Ordering::Equal)
    });
    terminals.sort_by(|a, b| {
        let ta = a["updatedAt"].as_f64().unwrap_or(0.0);
        let tb = b["updatedAt"].as_f64().unwrap_or(0.0);
        tb.partial_cmp(&ta).unwrap_or(std::cmp::Ordering::Equal)
    });

    json!({ "agents": agents, "terminals": terminals })
}

pub(crate) fn list_agent_metas_for_worktree(worktree_path: &str) -> Vec<SessionMeta> {
    let target = worktree_path.trim().trim_end_matches('/');
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(sessions_root()) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(meta) = read_reconciled_meta(&path) else {
            continue;
        };
        if meta.kind != "agent" || meta.archived || meta.project_chat {
            continue;
        }
        if meta.worktree_path.trim().trim_end_matches('/') == target {
            out.push(meta);
        }
    }
    out.sort_by(|a, b| {
        b.updated_at
            .partial_cmp(&a.updated_at)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    out
}

pub struct AgentStart {
    pub prompt_suggestions: bool,
    pub reasoning_effort: Option<Value>,
    pub owner_user_id: String,
    pub owner_user_name: Option<String>,
    pub account_id: String,
    pub provider: String,
    pub worktree_path: String,
    pub title: String,
    pub prompt: String,
    pub project_chat: bool,
    pub system_prompt: Option<String>,
    pub gomind_mcp: Option<GomindMcpConfig>,
    pub gomind_mcp_url: Option<String>,
}

pub(crate) struct InternalAgentStart {
    pub owner_user_id: String,
    pub owner_user_name: Option<String>,
    pub account_id: String,
    pub provider: String,
    pub worktree_path: String,
    pub title: String,
    pub prompt: String,
    pub autopilot: Option<AgentAutopilotTag>,
    pub eval_only: bool,
    pub exec_cwd: Option<String>,
    pub project_chat: bool,
    pub system_prompt: Option<String>,
    pub gomind_mcp: Option<GomindMcpConfig>,
    pub gomind_mcp_url: Option<String>,
    pub autopilot_env_repo: Option<String>,
}

pub(crate) fn spawn_agent_session(
    accounts: &AccountManager,
    params: InternalAgentStart,
) -> Result<(String, SessionMeta), String> {
    spawn_agent_with_effort(accounts, params, chat::Effort::default(), false)
}

fn spawn_agent_with_effort(
    accounts: &AccountManager,
    params: InternalAgentStart,
    effort: chat::Effort,
    prompt_suggestions: bool,
) -> Result<(String, SessionMeta), String> {
    let InternalAgentStart {
        owner_user_id,
        owner_user_name,
        account_id,
        provider,
        worktree_path,
        title,
        prompt,
        autopilot,
        eval_only,
        exec_cwd,
        project_chat,
        system_prompt,
        gomind_mcp,
        gomind_mcp_url,
        autopilot_env_repo,
    } = params;
    let resolved_autopilot_env_repo = (!eval_only).then_some(autopilot_env_repo).flatten();
    let resolved_gomind_url = (!eval_only)
        .then(|| {
            gomind_mcp_url
                .or_else(|| gomind_mcp.as_ref().map(|m| m.url.clone()))
                .and_then(|u| crate::gomind::normalize_mcp_url(&u))
        })
        .flatten();
    let bin_name = provider_cli_name(&provider)?;
    // The CLI lookup and account PATH below use the login shell's PATH.
    crate::shell_env::wait();
    if which(bin_name).is_none() {
        return Err(format!("Install `{}` on the project server.", bin_name));
    }
    let wt = validate_worktree_path(&worktree_path)?;
    crate::shared::check_workspace(&wt)?;
    crate::sandbox::check()?;
    if let Some(ref custom_cwd) = exec_cwd {
        validate_worktree_path(custom_cwd)?;
    }
    if prompt.contains('\0') {
        return Err("Enter a prompt to start an agent.".to_string());
    }
    let has_prompt = !prompt.trim().is_empty();
    if !has_prompt && (autopilot.is_some() || eval_only) {
        return Err("Enter a prompt to start an agent.".to_string());
    }
    let env_overrides = accounts.resolve_account_env(&owner_user_id, &provider, &account_id)?;

    let session_id = format!("{}{}", AGENT_PREFIX, random_hex(8));
    let dir = sessions_root().join(&session_id);
    ensure_dir_0700(&sessions_root())?;
    ensure_dir_0700(&dir)?;

    let now = unix_ts_secs();
    let clean_title = resolve_initial_title(&title, &prompt, &provider);

    let mut meta = SessionMeta {
        id: session_id.clone(),
        kind: "agent".to_string(),
        provider: Some(provider.clone()),
        owner_user_id: (!owner_user_id.trim().is_empty()).then(|| owner_user_id.trim().to_string()),
        owner_user_name: sanitize_user_name(owner_user_name.as_deref()),
        account_id: (!account_id.trim().is_empty()).then(|| account_id.trim().to_string()),
        title: clean_title,
        worktree_path: wt.to_string_lossy().into_owned(),
        command: None,
        provider_session_id: None,
        turn_id: has_prompt.then(|| random_hex(16)),
        state: if has_prompt { "working" } else { "idle" }.to_string(),
        pid: None,
        exit_code: None,
        last_prompt: has_prompt.then(|| prompt.clone()),
        last_reply: None,
        chat: Some(chat::ChatTurn {
            effort,
            prediction: suggestions::Prediction::requested(
                prompt_suggestions && has_prompt,
                Some(&provider),
            ),
            ..Default::default()
        }),
        rate_limit: None,
        autopilot,
        project_chat,
        system_prompt: system_prompt.clone(),
        gomind_mcp_url: resolved_gomind_url.clone(),
        autopilot_env_repo: resolved_autopilot_env_repo.clone(),
        archived: false,
        created_at: now,
        updated_at: now,
    };
    write_json_atomic(&meta_path(&dir), &meta)?;
    if !has_prompt {
        crate::shared::started(&meta.worktree_path, "agent");
        return Ok((session_id, meta));
    }
    append_jsonl(
        &events_path(&dir),
        &TranscriptLogEvent {
            ts: now,
            kind: "message".to_string(),
            id: None,
            role: Some("user".to_string()),
            text: Some(prompt.clone()),
            name: None,
            state: None,
        },
    )?;
    write_json_atomic(
        &turn_spec_path(&dir),
        &AgentTurnSpec {
            images: None,
            prompt,
            provider,
            worktree_path: meta.worktree_path.clone(),
            env_overrides,
            resume_session_id: None,
            eval_only,
            exec_cwd,
            project_chat,
            system_prompt,
            gomind_mcp_url: resolved_gomind_url,
            autopilot_env_repo: resolved_autopilot_env_repo,
        },
    )?;

    let _startup = Queue::lock(&dir)?;
    let pid = spawn_detached_worker_with_mcp(
        "agent",
        &dir,
        gomind_mcp.as_ref().map(|m| m.token.as_str()),
    )?;
    meta.pid = Some(pid);
    write_json_atomic(&meta_path(&dir), &meta)?;
    crate::shared::started(&meta.worktree_path, "agent");
    Ok((session_id, meta))
}

pub fn handle_agent_start(accounts: Arc<AccountManager>, req_id: String, request: AgentStart) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let effort = chat::Effort::parse(&request.provider, request.reasoning_effort, true)?;
            let (session_id, meta) = spawn_agent_with_effort(
                &accounts,
                InternalAgentStart {
                    owner_user_id: request.owner_user_id,
                    owner_user_name: request.owner_user_name,
                    account_id: request.account_id,
                    provider: request.provider,
                    worktree_path: request.worktree_path,
                    title: request.title,
                    prompt: request.prompt,
                    autopilot: None,
                    eval_only: false,
                    exec_cwd: None,
                    project_chat: request.project_chat,
                    system_prompt: request.system_prompt,
                    gomind_mcp: request.gomind_mcp,
                    gomind_mcp_url: request.gomind_mcp_url,
                    autopilot_env_repo: None,
                },
                effort,
                request.prompt_suggestions,
            )?;
            Ok(json!({ "sessionId": session_id, "meta": meta }))
        };

        match run() {
            Ok(result) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": result,
            })),
            Err(error) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": false,
                "error": error,
            })),
        }
    });
}

const HANDOFF_HISTORY_MAX_BYTES: usize = 24 * 1024;

fn resolve_send_account(
    meta: &SessionMeta,
    selected_accounts: &HashMap<String, String>,
    provider: &str,
) -> (String, bool) {
    let current = meta.account_id.as_deref().map(str::trim).unwrap_or("");
    let selected = selected_accounts
        .get(provider)
        .map(String::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let target = selected.unwrap_or(current);
    let switched = !target.is_empty() && target != current;
    (target.to_owned(), switched)
}

fn apply_account_switch(
    meta: &mut SessionMeta,
    owner_user_id: &str,
    account_id: &str,
    account_switched: bool,
) {
    if !account_switched {
        return;
    }
    meta.account_id = Some(account_id.to_owned());
    meta.provider_session_id = None;
    let owner_missing = meta
        .owner_user_id
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty();
    let owner = owner_user_id.trim();
    if owner_missing && !owner.is_empty() {
        meta.owner_user_id = Some(owner.to_owned());
    }
}

fn truncate_utf8_tail(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let start = text.ceil_char_boundary(text.len() - max_bytes);
    &text[start..]
}

fn handoff_turns(entries: &[Value]) -> Vec<String> {
    entries
        .iter()
        .filter(|entry| entry["kind"].as_str() == Some("message"))
        .filter_map(|entry| {
            let label = match entry["role"].as_str()? {
                "user" => "User",
                "assistant" => "Assistant",
                _ => return None,
            };
            let text = entry["text"].as_str()?.trim();
            (!text.is_empty()).then(|| format!("{label}:\n{text}"))
        })
        .collect()
}

fn format_handoff_history(entries: &[Value], max_bytes: usize) -> Option<String> {
    let turns = handoff_turns(entries);
    if turns.is_empty() {
        return None;
    }
    let mut kept = Vec::new();
    let mut used = 0usize;
    let mut omitted = false;
    for turn in turns.into_iter().rev() {
        let sep = if kept.is_empty() { 0 } else { 2 };
        if used + sep + turn.len() <= max_bytes {
            used += sep + turn.len();
            kept.push(turn);
            continue;
        }
        if kept.is_empty() {
            let tail = truncate_utf8_tail(&turn, max_bytes);
            kept.push(format!("[earlier part of message omitted]\n{tail}"));
        }
        omitted = true;
        break;
    }
    kept.reverse();
    let joined = kept.join("\n\n");
    if omitted {
        Some(format!(
            "[Earlier conversation messages omitted for brevity.]\n\n{joined}"
        ))
    } else {
        Some(joined)
    }
}

fn format_handoff_prompt(entries: &[Value], new_message: &str, account_switched: bool) -> String {
    let Some(history) = format_handoff_history(entries, HANDOFF_HISTORY_MAX_BYTES) else {
        return new_message.to_owned();
    };
    let intro = if account_switched {
        "This chat switched to a different AI provider account, so this turn starts a new provider session."
    } else {
        "The previous provider session could not be resumed, so this turn starts a fresh provider session."
    };
    format!(
        "{intro} Continue the same conversation using the prior transcript below.\n\n\
{history}\n\n\
---\n\
New user message:\n\
{new_message}"
    )
}

fn build_account_handoff_prompt(dir: &Path, new_message: &str, account_switched: bool) -> String {
    let entries = read_agent_entries(dir);
    format_handoff_prompt(&entries, new_message, account_switched)
}

fn is_missing_resume_session(provider: &str, sid: &str, error_text: &str) -> bool {
    let lower = error_text.to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    match provider {
        "antigravity" => transcript::missing_agy_conversation(sid, error_text),
        "claude" => {
            lower.contains("no conversation found")
                || (lower.contains("session") && lower.contains("not found"))
        }
        "codex" => {
            lower.contains("no rollout found")
                || (lower.contains("session") && lower.contains("not found"))
                || (lower.contains("thread") && lower.contains("not found"))
        }
        _ => false,
    }
}

fn prior_entries_before_prompt<'a>(entries: &'a [Value], prompt: &str) -> &'a [Value] {
    let target = prompt.trim();
    if let Some(pos) = entries.iter().rposition(|entry| {
        entry["kind"].as_str() == Some("message") && entry["role"].as_str() == Some("user")
    }) {
        if entries[pos]["text"].as_str().map(str::trim) == Some(target) {
            return &entries[..pos];
        }
    }
    entries
}

fn try_missing_resume_handoff(
    dir: &Path,
    meta: &mut SessionMeta,
    spec: &mut AgentTurnSpec,
    stderr: &str,
    stream: &StreamParserState,
) -> Result<bool, String> {
    if stream.emitted_assistant || stream.used_tools {
        return Ok(false);
    }
    let Some(sid) = spec.resume_session_id.as_deref() else {
        return Ok(false);
    };
    // Antigravity stream errors are classified against the requested ID as
    // they arrive. Never infer a new rejection from a previous turn's reply.
    let error_text = if spec.provider == "antigravity" || !stderr.trim().is_empty() {
        stderr
    } else if stream.emitted_system {
        meta.last_reply.as_deref().unwrap_or("")
    } else {
        ""
    };
    if !stream.missing_conversation && !is_missing_resume_session(&spec.provider, sid, error_text) {
        return Ok(false);
    }
    let entries = read_agent_entries(dir);
    let prior = prior_entries_before_prompt(&entries, &spec.prompt);
    spec.prompt = format_handoff_prompt(prior, &spec.prompt, false);
    spec.resume_session_id = None;
    meta.provider_session_id = None;
    if let Some(chat) = &mut meta.chat {
        chat.context = Default::default();
    }
    meta.turn_id = Some(random_hex(16));
    meta.updated_at = unix_ts_secs();
    if spec.provider == "antigravity" {
        record_system_message(
            dir,
            meta,
            "Antigravity couldn't resume this chat. Continuing with recent messages.".into(),
        );
    }
    write_json_atomic(&meta_path(dir), meta)?;
    Ok(true)
}

pub struct AgentSend {
    pub prompt_suggestions: bool,
    pub reasoning_effort: Option<Value>,
    pub effort_from_default: Option<Value>,
    pub images: Option<Value>,
    pub owner_user_id: String,
    pub session_id: String,
    pub text: String,
    pub gomind_mcp: Option<GomindMcpConfig>,
    pub gomind_mcp_url: Option<String>,
    pub selected_accounts: HashMap<String, String>,
    pub auto_recheck: bool,
}

fn launch_agent_turn(
    dir: &Path,
    meta: &mut SessionMeta,
    spec: &AgentTurnSpec,
    user_text: String,
    gomind_token: Option<&str>,
) -> Result<(), String> {
    let now = unix_ts_secs();
    append_jsonl(
        &events_path(dir),
        &TranscriptLogEvent {
            ts: now,
            kind: "message".to_string(),
            id: None,
            role: Some("user".to_string()),
            text: Some(user_text.clone()),
            name: None,
            state: None,
        },
    )?;
    write_json_atomic(&turn_spec_path(dir), spec)?;
    maybe_promote_default_title(meta, &user_text);
    meta.state = "working".to_string();
    meta.turn_id = Some(random_hex(16));
    meta.last_prompt = Some(user_text);
    meta.rate_limit = None;
    meta.exit_code = None;
    meta.updated_at = now;
    write_json_atomic(&meta_path(dir), meta)?;
    images::clear_retry(dir);
    let pid = spawn_detached_worker_with_mcp("agent", dir, gomind_token).inspect_err(|_| {
        let _ = fs::remove_file(turn_spec_path(dir));
    })?;
    meta.pid = Some(pid);
    write_json_atomic(&meta_path(dir), meta)?;
    Ok(())
}

pub(crate) fn continue_agent_session(
    accounts: &AccountManager,
    session_id: &str,
    owner_user_id: &str,
    account_id: &str,
    text: String,
) -> Result<(), String> {
    if !is_benri_agent_id(session_id) {
        return Err("Invalid Benri agent session ID.".to_string());
    }
    if text.trim().is_empty() || text.contains('\0') {
        return Err("Enter a text message.".to_string());
    }
    let dir = session_dir_for(session_id)?;
    let _queue = Queue::lock(&dir)?;
    let Some(mut meta) = read_reconciled_meta(&dir) else {
        return Err("Agent session not found on server.".to_string());
    };
    if meta.kind != "agent" || meta.state == "working" {
        return Err("Agent session is not ready for a follow-up turn.".to_string());
    }
    if is_session_read_only_for(&meta, owner_user_id) {
        return Err(
            "This session uses another user's private AI account and is read-only for you."
                .to_string(),
        );
    }
    crate::shared::check_workspace(Path::new(&meta.worktree_path))?;
    crate::sandbox::check()?;
    let provider = meta
        .provider
        .clone()
        .ok_or_else(|| "Agent provider metadata is missing.".to_string())?;
    let env_overrides =
        accounts.resolve_account_env(owner_user_id.trim(), &provider, account_id)?;
    let (worker_prompt, resume_session_id) = if meta.provider_session_id.is_some() {
        (text.clone(), meta.provider_session_id.clone())
    } else {
        (build_account_handoff_prompt(&dir, &text, false), None)
    };
    let spec = AgentTurnSpec {
        images: None,
        prompt: worker_prompt,
        provider,
        worktree_path: meta.worktree_path.clone(),
        env_overrides,
        resume_session_id,
        eval_only: false,
        exec_cwd: None,
        project_chat: meta.project_chat,
        system_prompt: meta.system_prompt.clone(),
        gomind_mcp_url: meta.gomind_mcp_url.clone(),
        autopilot_env_repo: meta.autopilot_env_repo.clone(),
    };
    chat::ChatTurn::start(
        &mut meta,
        chat::Effort::default(),
        spec.resume_session_id.is_some(),
        false,
    );
    clear_auto_recheck(&dir);
    launch_agent_turn(&dir, &mut meta, &spec, text, None)
}

pub fn handle_agent_send(accounts: Arc<AccountManager>, req_id: String, request: AgentSend) {
    let AgentSend {
        prompt_suggestions,
        reasoning_effort,
        effort_from_default,
        images,
        owner_user_id,
        session_id,
        text,
        gomind_mcp,
        gomind_mcp_url,
        selected_accounts,
        auto_recheck,
    } = request;
    thread::spawn(move || {
        // Account overrides capture PATH, so read it before taking the queue lock.
        crate::shell_env::wait();
        let run = || -> Result<Value, String> {
            if !is_benri_agent_id(&session_id) {
                return Err("Invalid Benri agent session ID.".to_string());
            }
            if text.trim().is_empty() || text.contains('\0') {
                return Err("Enter a text message.".to_string());
            }
            let dir = session_dir_for(&session_id)?;
            let queue = Queue::lock(&dir)?;
            let Some(mut meta) = read_reconciled_meta(&dir) else {
                return Err("Agent session not found on server.".to_string());
            };
            if meta.kind != "agent" || meta.id != session_id {
                return Err("Target session is not an agent.".to_string());
            }
            if is_session_read_only_for(&meta, &owner_user_id) {
                return Err(
                    "This session uses another user's private AI account and is read-only for you."
                        .to_string(),
                );
            }

            crate::shared::check_workspace(Path::new(&meta.worktree_path))?;
            crate::sandbox::check()?;
            let effort = chat::parse_effort(reasoning_effort, effort_from_default, &meta)?;
            let resolved_gomind_url = gomind_mcp_url
                .or_else(|| gomind_mcp.as_ref().map(|m| m.url.clone()))
                .and_then(|u| crate::gomind::normalize_mcp_url(&u));
            let recheck_spec = prepare_auto_recheck(
                &meta,
                &owner_user_id,
                resolved_gomind_url.as_deref(),
                auto_recheck,
            )?;
            if meta.state == "working" {
                let (account, _) = resolve_send_account(
                    &meta,
                    &selected_accounts,
                    meta.provider.as_deref().unwrap_or_default(),
                );
                let batch = images::Images::parse(images, &meta, &account)?;
                let id = queue.push(text, batch, effort, prompt_suggestions, &meta)?;
                persist_auto_recheck(&dir, recheck_spec.as_ref())?;
                // A detached worker from before the update cannot echo IDs.
                if meta.turn_id.is_none() {
                    return Ok(json!({
                        "ok": true,
                        "queued": true,
                        "autoRecheck": recheck_spec.is_some(),
                    }));
                }
                return Ok(json!({
                    "ok": true,
                    "queued": true,
                    "queueId": id,
                    "autoRecheck": recheck_spec.is_some(),
                }));
            }

            let provider = meta
                .provider
                .clone()
                .ok_or_else(|| "Agent provider metadata is missing.".to_string())?;
            let (account_id, account_switched) =
                resolve_send_account(&meta, &selected_accounts, &provider);
            let env_overrides =
                accounts.resolve_account_env(owner_user_id.trim(), &provider, &account_id)?;
            let (worker_prompt, resume_session_id) =
                if account_switched || meta.provider_session_id.is_none() {
                    (
                        build_account_handoff_prompt(&dir, &text, account_switched),
                        None,
                    )
                } else {
                    (text.clone(), meta.provider_session_id.clone())
                };

            apply_account_switch(&mut meta, &owner_user_id, &account_id, account_switched);
            if resolved_gomind_url.is_some()
                && meta
                    .owner_user_id
                    .as_deref()
                    .unwrap_or("")
                    .trim()
                    .is_empty()
                && !owner_user_id.trim().is_empty()
            {
                meta.owner_user_id = Some(owner_user_id.trim().to_owned());
            }
            let spec = AgentTurnSpec {
                images: images::Images::parse(images, &meta, &account_id)?,
                prompt: worker_prompt,
                provider,
                worktree_path: meta.worktree_path.clone(),
                env_overrides,
                resume_session_id,
                eval_only: false,
                exec_cwd: None,
                project_chat: meta.project_chat,
                system_prompt: meta.system_prompt.clone(),
                gomind_mcp_url: resolved_gomind_url.clone(),
                autopilot_env_repo: meta.autopilot_env_repo.clone(),
            };

            chat::ChatTurn::start(
                &mut meta,
                effort,
                spec.resume_session_id.is_some(),
                prompt_suggestions,
            );
            meta.gomind_mcp_url = resolved_gomind_url;
            launch_agent_turn(
                &dir,
                &mut meta,
                &spec,
                text,
                gomind_mcp.as_ref().map(|m| m.token.as_str()),
            )?;
            persist_auto_recheck(&dir, recheck_spec.as_ref())?;
            Ok(json!({
                "ok": true,
                "queued": false,
                "autoRecheck": recheck_spec.is_some(),
            }))
        };

        match run() {
            Ok(result) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": result,
            })),
            Err(error) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": false,
                "error": error,
            })),
        }
    });
}

pub fn handle_agent_steer(
    req_id: String,
    owner_user_id: String,
    session_id: String,
    turn_id: String,
    queue_id: String,
) {
    thread::spawn(move || {
        let run = || -> Result<(), String> {
            if !is_benri_agent_id(&session_id) {
                return Err("Invalid Benri agent session ID.".into());
            }
            let dir = session_dir_for(&session_id)?;
            Queue::lock(&dir)?.steer(&owner_user_id, &session_id, &turn_id, &queue_id)
        };
        match run() {
            Ok(()) => send(&json!({
                "type": "rpc_result", "reqId": req_id, "ok": true,
                "result": { "accepted": true, "queueId": queue_id, "turnId": turn_id },
            })),
            Err(error) => send(&json!({
                "type": "rpc_result", "reqId": req_id, "ok": false, "error": error,
            })),
        }
    });
}

pub(crate) fn force_stop_agent_session(
    session_id: &str,
    system_note: Option<&str>,
) -> Result<(), String> {
    let dir = session_dir_for(session_id)?;
    let _queue = Queue::lock(&dir)?;
    let Some(mut meta) = read_reconciled_meta(&dir) else {
        return Ok(());
    };
    let was_active = meta.state == "working" || meta.pid.is_some_and(is_pid_alive);
    stop_session_process(&dir, &meta);
    if was_active {
        if let Some(note) = system_note {
            let _ = append_jsonl(
                &events_path(&dir),
                &TranscriptLogEvent {
                    ts: unix_ts_secs(),
                    kind: "message".to_string(),
                    id: None,
                    role: Some("system".to_string()),
                    text: Some(note.to_string()),
                    name: None,
                    state: None,
                },
            );
            meta.last_reply = Some(note.to_string());
        }
        meta.state = "exited".to_string();
    }
    meta.pid = None;
    meta.turn_id = None;
    rate_limit::clear_schedule(&mut meta);
    clear_auto_recheck(&dir);
    meta.updated_at = unix_ts_secs();
    write_json_atomic(&meta_path(&dir), &meta)?;
    Ok(())
}

pub fn handle_agent_stop(req_id: String, owner_user_id: String, session_id: String) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let dir = session_dir_for(&session_id)?;
            let _queue = Queue::lock(&dir)?;
            let Some(mut meta) = read_reconciled_meta(&dir) else {
                return Err("Agent session not found.".to_string());
            };
            if is_session_read_only_for(&meta, &owner_user_id) {
                return Err(
                    "This session uses another user's private AI account and is read-only for you."
                        .to_string(),
                );
            }
            stop_session_process(&dir, &meta);
            meta.state = "exited".to_string();
            meta.pid = None;
            meta.turn_id = None;
            rate_limit::clear_schedule(&mut meta);
            clear_auto_recheck(&dir);
            meta.updated_at = unix_ts_secs();
            write_json_atomic(&meta_path(&dir), &meta)?;
            Ok(json!({ "ok": true }))
        };
        match run() {
            Ok(result) => send(
                &json!({ "type": "rpc_result", "reqId": req_id, "ok": true, "result": result }),
            ),
            Err(error) => {
                send(&json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": error }))
            }
        }
    });
}

pub fn handle_terminal_create(
    req_id: String,
    worktree_path: String,
    title: String,
    command: String,
    cols: u16,
    rows: u16,
) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let wt = validate_worktree_path(&worktree_path)?;
            crate::shared::check_workspace(&wt)?;
            if command.contains('\0') {
                return Err("Invalid terminal startup command.".to_string());
            }
            let handle = format!("{}{}", TERMINAL_PREFIX, random_hex(8));
            let dir = sessions_root().join(&handle);
            ensure_dir_0700(&sessions_root())?;
            ensure_dir_0700(&dir)?;

            let now = unix_ts_secs();
            let default_title = wt
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| format!("{} shell", n))
                .unwrap_or_else(|| "Terminal".to_string());
            let clean_title = if title.trim().is_empty() {
                default_title
            } else {
                title.trim().to_string()
            };

            let mut meta = SessionMeta {
                id: handle.clone(),
                kind: "terminal".to_string(),
                provider: None,
                owner_user_id: crate::shared::owner(),
                owner_user_name: None,
                account_id: None,
                title: clean_title,
                worktree_path: wt.to_string_lossy().into_owned(),
                command: (!command.trim().is_empty()).then(|| command.trim().to_string()),
                provider_session_id: None,
                turn_id: None,
                state: "running".to_string(),
                pid: None,
                exit_code: None,
                last_prompt: None,
                last_reply: None,
                chat: None,
                rate_limit: None,
                autopilot: None,
                project_chat: false,
                system_prompt: None,
                gomind_mcp_url: None,
                autopilot_env_repo: None,
                archived: false,
                created_at: now,
                updated_at: now,
            };
            write_json_atomic(&meta_path(&dir), &meta)?;
            write_json_atomic(
                &term_spec_path(&dir),
                &TerminalSpec {
                    worktree_path: meta.worktree_path.clone(),
                    command,
                    cols: cols.clamp(40, 300),
                    rows: rows.clamp(10, 120),
                },
            )?;

            let pid = spawn_detached_worker("terminal", &dir)?;
            meta.pid = Some(pid);
            let _ = write_json_atomic(&meta_path(&dir), &meta);
            crate::shared::started(&meta.worktree_path, "terminal");
            Ok(json!({ "handle": handle, "meta": meta }))
        };

        match run() {
            Ok(result) => send(
                &json!({ "type": "rpc_result", "reqId": req_id, "ok": true, "result": result }),
            ),
            Err(error) => {
                send(&json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": error }))
            }
        }
    });
}

fn stop_session_process(dir: &Path, meta: &SessionMeta) {
    let _ = crate::cli::jobs::stop_session_jobs(&meta.id);
    // A waiting worker observes the state change under the queue lock.
    // Avoid signaling a PID that can have been reused after a reboot.
    if rate_limit::scheduled(meta) {
        return;
    }
    if meta.kind == "terminal" {
        let sock = term_socket_path(dir);
        if let Ok(mut stream) = UnixStream::connect(&sock) {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
            let _ = writeln!(stream, "{}", json!({ "kind": "kill" }));
        }
    }
    if let Some(pid) = meta.pid {
        if is_pid_alive(pid) {
            // SAFETY: The worker PID is positive. Signal the detached group and the worker itself.
            unsafe {
                libc::kill(-pid, libc::SIGTERM);
                libc::kill(pid, libc::SIGTERM);
            }
            let deadline = Instant::now() + Duration::from_millis(1200);
            while is_pid_alive(pid) && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(30));
            }
            if is_pid_alive(pid) {
                // SAFETY: The worker is still live after the grace period. Its positive PID can be negated safely.
                unsafe {
                    libc::kill(-pid, libc::SIGKILL);
                    libc::kill(pid, libc::SIGKILL);
                }
            }
        }
    }
    if meta.kind == "terminal" {
        let _ = fs::remove_file(term_socket_path(dir));
    }
    crate::cli::cleanup_turn(meta);
}

pub fn handle_terminal_kill(req_id: String, handle: String) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let dir = session_dir_for(&handle)?;
            let _ = crate::cli::jobs::stop_session_jobs(&handle);
            let sock = term_socket_path(&dir);
            if let Ok(mut stream) = UnixStream::connect(&sock) {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                let _ = writeln!(stream, "{}", json!({ "kind": "kill" }));
            } else if let Some(meta) = read_reconciled_meta(&dir) {
                stop_session_process(&dir, &meta);
            }
            Ok(json!({ "ok": true }))
        };
        match run() {
            Ok(result) => send(
                &json!({ "type": "rpc_result", "reqId": req_id, "ok": true, "result": result }),
            ),
            Err(error) => {
                send(&json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": error }))
            }
        }
    });
}

/// Stops a session and moves it to History. With `if_idle`, an agent that is
/// running a turn stays untouched and `Ok(None)` asks the caller to confirm.
fn archive_session_dir(
    dir: &Path,
    owner_user_id: &str,
    if_idle: bool,
) -> Result<Option<SessionMeta>, String> {
    if !dir.is_dir() {
        return Err("Session not found on server.".to_string());
    }
    // Like an agent stop, hold the queue lock so a send can't start a turn
    // between the busy check and the stop.
    let _queue = Queue::lock(dir)?;
    let Some(meta) = read_reconciled_meta(dir) else {
        return Err("Session not found on server.".to_string());
    };
    if is_session_read_only_for(&meta, owner_user_id) {
        return Err(
            "This session uses another user's private AI account and cannot be modified by you."
                .to_string(),
        );
    }
    if if_idle && meta.kind == "agent" && meta.state == "working" && !meta.archived {
        return Ok(None);
    }
    stop_session_process(dir, &meta);
    let mut updated = read_reconciled_meta(dir).unwrap_or(meta);
    updated.archived = true;
    updated.state = "exited".to_string();
    updated.pid = None;
    updated.turn_id = None;
    rate_limit::clear_schedule(&mut updated);
    clear_auto_recheck(dir);
    updated.updated_at = unix_ts_secs();
    write_json_atomic(&meta_path(dir), &updated)?;
    Ok(Some(updated))
}

fn delete_session_dir(dir: &Path, owner_user_id: &str) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    let _queue = Queue::lock(dir)?;
    if let Some(meta) = read_reconciled_meta(dir) {
        if is_session_read_only_for(&meta, owner_user_id) {
            return Err(
                "This session uses another user's private AI account and cannot be deleted by you."
                    .to_string(),
            );
        }
        stop_session_process(dir, &meta);
    }
    let _ = fs::remove_file(term_socket_path(dir));
    fs::remove_dir_all(dir).map_err(|e| format!("Failed to delete session logs: {}", e))
}

pub fn handle_session_archive(req_id: String, owner_user_id: String, id: String, if_idle: bool) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let dir = session_dir_for(&id)?;
            Ok(match archive_session_dir(&dir, &owner_user_id, if_idle)? {
                Some(_) => json!({ "ok": true, "archived": true }),
                None => json!({ "ok": true, "archived": false, "busy": true }),
            })
        };
        match run() {
            Ok(result) => send(
                &json!({ "type": "rpc_result", "reqId": req_id, "ok": true, "result": result }),
            ),
            Err(error) => {
                send(&json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": error }))
            }
        }
    });
}

pub fn handle_session_delete(req_id: String, owner_user_id: String, id: String) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let dir = session_dir_for(&id)?;
            delete_session_dir(&dir, &owner_user_id)?;
            crate::cli::jobs::clear_session(&id)?;
            Ok(json!({ "ok": true, "deleted": true }))
        };
        match run() {
            Ok(result) => send(
                &json!({ "type": "rpc_result", "reqId": req_id, "ok": true, "result": result }),
            ),
            Err(error) => {
                send(&json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": error }))
            }
        }
    });
}

pub fn send_benri_terminal_input(handle: &str, input: &Value) -> Result<String, String> {
    let dir = session_dir_for(handle)?;
    let sock = term_socket_path(&dir);
    let mut stream = UnixStream::connect(&sock)
        .map_err(|_| "This terminal is no longer running.".to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let payload = serde_json::to_string(input).map_err(|e| e.to_string())?;
    writeln!(stream, "{}", payload).map_err(|e| e.to_string())?;
    let _ = stream.flush();

    let mut resp_line = String::new();
    let mut reader = BufReader::new(stream);
    reader
        .read_line(&mut resp_line)
        .map_err(|e| e.to_string())?;
    let resp: Value = serde_json::from_str(resp_line.trim())
        .map_err(|_| "Unconfirmed terminal input.".to_string())?;
    if resp.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        Ok(json!({
            "ok": true,
            "result": { "send": { "accepted": true, "handle": handle } }
        })
        .to_string())
    } else {
        Err(resp
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Terminal rejected input.")
            .to_string())
    }
}

// ---------- Live Subscriptions ----------

pub(crate) fn wait_stop(stop: &AtomicBool, dur: Duration) {
    let deadline = Instant::now() + dur;
    while !stop.load(Ordering::SeqCst)
        && !SHUTDOWN.load(Ordering::SeqCst)
        && Instant::now() < deadline
    {
        let rem = deadline.saturating_duration_since(Instant::now());
        thread::sleep(rem.min(Duration::from_millis(80)));
    }
}

pub fn start_benri_agent_sub(
    sub_id: String,
    session_id: String,
    caller_owner_user_id: String,
    stop: Arc<AtomicBool>,
    prompt_suggestions: bool,
    accounts: Arc<AccountManager>,
) {
    thread::spawn(move || {
        let dir = match session_dir_for(&session_id) {
            Ok(d) => d,
            Err(e) => {
                send(&json!({ "type": "agent_error", "subId": sub_id, "error": e }));
                return;
            }
        };

        let mut last_hash: Option<String> = None;
        while !stop.load(Ordering::SeqCst) && !SHUTDOWN.load(Ordering::SeqCst) {
            let Some(meta) = read_reconciled_meta(&dir) else {
                send(&json!({
                    "type": "agent_error",
                    "subId": sub_id,
                    "error": "Benri agent session not found on server.",
                }));
                return;
            };
            if meta.id != session_id || meta.kind != "agent" {
                send(
                    &json!({ "type": "agent_error", "subId": sub_id, "error": "Invalid agent session." }),
                );
                return;
            }
            let entries = read_agent_entries(&dir);
            let read_only = is_session_read_only_for(&meta, &caller_owner_user_id);
            let turn = if read_only {
                None
            } else {
                queue::steerable_turn(&meta)
            };
            let auto_recheck = !read_only && is_auto_recheck_armed(&dir, &meta);
            let chat = (!read_only).then(|| {
                suggestions::snapshot(
                    &dir,
                    &meta,
                    &caller_owner_user_id,
                    prompt_suggestions,
                    &accounts,
                    &stop,
                )
            });
            let payload = json!({
                "turnId": turn,
                "chat": chat,
                "rateLimit": rate_limit::snapshot(&meta, read_only),
                "state": meta.state,
                "providerSessionId": meta.provider_session_id,
                "autoRecheck": auto_recheck,
                "readOnly": read_only,
                "entries": entries,
            });
            let digest = sha256_hex(payload.to_string().as_bytes());
            if last_hash.as_deref() != Some(digest.as_str()) {
                last_hash = Some(digest);
                send(&json!({
                    "type": "benri_agent_state",
                    "turnId": turn,
                    "provider": meta.provider,
                    "chat": payload["chat"],
                    "rateLimit": payload["rateLimit"],
                    "subId": sub_id,
                    "sessionId": session_id,
                    "providerSessionId": meta.provider_session_id,
                    "autoRecheck": auto_recheck,
                    "readOnly": read_only,
                    "state": meta.state,
                    "entries": payload["entries"],
                    "limited": false,
                    "source": "benri session log",
                }));
            }
            let delay = if meta.state == "working" {
                Duration::from_millis(350)
            } else {
                Duration::from_millis(1200)
            };
            wait_stop(&stop, delay);
        }
    });
}

/// Decode raw PTY bytes into a valid UTF-8 string while preserving all ANSI/VT escape sequences.
/// When `hold_incomplete` is true, an incomplete 1..3-byte UTF-8 sequence at the tail is left
/// unconsumed so the next read can complete it cleanly without producing U+FFFD.
fn decode_pty_utf8_prefix(bytes: &[u8], hold_incomplete: bool) -> (String, usize) {
    let mut out = String::new();
    let mut pos = 0;
    while pos < bytes.len() {
        match std::str::from_utf8(&bytes[pos..]) {
            Ok(valid) => {
                out.push_str(valid);
                pos = bytes.len();
                break;
            }
            Err(err) => {
                let valid_len = err.valid_up_to();
                if valid_len > 0 {
                    if let Ok(valid) = std::str::from_utf8(&bytes[pos..pos + valid_len]) {
                        out.push_str(valid);
                    }
                    pos += valid_len;
                }
                match err.error_len() {
                    Some(bad_len) => {
                        out.push('\u{FFFD}');
                        pos += bad_len;
                    }
                    None => {
                        if hold_incomplete {
                            break;
                        }
                        out.push('\u{FFFD}');
                        pos = bytes.len();
                        break;
                    }
                }
            }
        }
    }
    (out, pos)
}

fn read_pty_chunk(
    out_path: &Path,
    sent_initial: bool,
    mut last_offset: u64,
    status: &str,
) -> (String, u64, bool) {
    let mut has_more = false;
    const MAX_REPLAY_BYTES: u64 = 256 * 1024;
    const MAX_CHUNK_BYTES: usize = 64 * 1024;

    let mut raw_bytes = Vec::new();
    let mut truncated_initial = false;
    if let Ok(mut f) = File::open(out_path) {
        if let Ok(md) = f.metadata() {
            let len = md.len();
            if !sent_initial {
                let start = len.saturating_sub(MAX_REPLAY_BYTES);
                truncated_initial = start > 0;
                last_offset = start;
            }
            if len > last_offset {
                let avail = usize::try_from(len - last_offset).unwrap_or(usize::MAX);
                let to_read = avail.min(MAX_CHUNK_BYTES);
                has_more = avail > to_read;
                raw_bytes.resize(to_read, 0);
                if f.seek(SeekFrom::Start(last_offset)).is_ok() {
                    if let Ok(n) = f.read(&mut raw_bytes) {
                        raw_bytes.truncate(n);
                    } else {
                        raw_bytes.clear();
                    }
                } else {
                    raw_bytes.clear();
                }
            }
        }
    }

    // When truncating a large initial log, advance to the first newline so
    // replay never begins mid-ANSI escape sequence or mid-UTF-8 character.
    let mut slice_start = 0usize;
    if truncated_initial && !raw_bytes.is_empty() {
        let scan_limit = raw_bytes.len().min(2048);
        if let Some(nl) = raw_bytes[..scan_limit].iter().position(|&b| b == b'\n') {
            slice_start = nl + 1;
            last_offset += slice_start as u64;
        }
    }

    let hold_incomplete = status == "running" || has_more;
    let (raw_chunk, consumed) = if slice_start < raw_bytes.len() {
        decode_pty_utf8_prefix(&raw_bytes[slice_start..], hold_incomplete)
    } else {
        (String::new(), 0)
    };
    last_offset += consumed as u64;
    (raw_chunk, last_offset, has_more)
}

fn read_terminal_lines(
    out_path: &Path,
    sent_initial: bool,
    mut last_offset: u64,
) -> (Vec<String>, u64) {
    let mut new_bytes = Vec::new();
    if let Ok(mut f) = File::open(out_path) {
        if let Ok(md) = f.metadata() {
            let len = md.len();
            if !sent_initial {
                let start = len.saturating_sub(256 * 1024);
                let _ = f.seek(SeekFrom::Start(start));
                let _ = f.read_to_end(&mut new_bytes);
                last_offset = len;
            } else if len > last_offset {
                let _ = f.seek(SeekFrom::Start(last_offset));
                let _ = f.read_to_end(&mut new_bytes);
                last_offset = len;
            }
        }
    }
    let lines = if new_bytes.is_empty() {
        Vec::new()
    } else {
        clean_terminal_lines(&String::from_utf8_lossy(&new_bytes))
    };
    (lines, last_offset)
}

fn terminal_screen(out_path: &Path) -> Vec<String> {
    let mut buf = Vec::new();
    if let Ok(mut f) = File::open(out_path) {
        if let Ok(md) = f.metadata() {
            let start = md.len().saturating_sub(128 * 1024);
            let _ = f.seek(SeekFrom::Start(start));
            let _ = f.read_to_end(&mut buf);
        }
    }
    let all_lines = clean_terminal_lines(&String::from_utf8_lossy(&buf));
    if all_lines.len() > 250 {
        all_lines[all_lines.len() - 250..].to_vec()
    } else {
        all_lines
    }
}

pub fn start_benri_terminal_sub(
    sub_id: String,
    handle: String,
    mode: String,
    stop: Arc<AtomicBool>,
) -> thread::Thread {
    let reader = thread::spawn(move || {
        let dir = match session_dir_for(&handle) {
            Ok(d) => d,
            Err(e) => {
                send(&json!({ "type": "terminal_error", "subId": sub_id, "error": e }));
                return;
            }
        };

        let mut last_hash: Option<String> = None;
        let mut last_offset: u64 = 0;
        let mut last_status: Option<String> = None;
        let mut cached_status: Option<String> = None;
        let mut last_meta_check: Option<Instant> = None;
        let mut sent_initial = false;

        while !stop.load(Ordering::SeqCst) && !SHUTDOWN.load(Ordering::SeqCst) {
            let need_meta = cached_status.is_none()
                || last_meta_check
                    .map(|t| t.elapsed() >= Duration::from_millis(400))
                    .unwrap_or(true);
            if need_meta {
                let Some(meta) = read_reconciled_meta(&dir) else {
                    send(&json!({
                        "type": "terminal_error",
                        "subId": sub_id,
                        "error": "Benri terminal session not found on server.",
                    }));
                    return;
                };
                cached_status = Some(meta.state);
                last_meta_check = Some(Instant::now());
            }
            let status = cached_status
                .clone()
                .unwrap_or_else(|| "unknown".to_string());
            let out_path = term_output_path(&dir);
            let mut has_more = false;

            if mode == "pty" {
                let (raw_chunk, next_offset, more) =
                    read_pty_chunk(&out_path, sent_initial, last_offset, &status);
                last_offset = next_offset;
                has_more = more;

                if !sent_initial
                    || !raw_chunk.is_empty()
                    || last_status.as_deref() != Some(status.as_str())
                {
                    let is_reset = !sent_initial;
                    sent_initial = true;
                    last_status = Some(status.clone());
                    send(&json!({
                        "type": "terminal_data",
                        "subId": sub_id,
                        "handle": handle,
                        "mode": "pty",
                        "reset": is_reset,
                        "status": status,
                        "source": "benri pty",
                        "raw": raw_chunk,
                    }));
                }
            } else if mode == "stream" {
                let (lines, next_offset) =
                    read_terminal_lines(&out_path, sent_initial, last_offset);
                last_offset = next_offset;
                if !sent_initial
                    || !lines.is_empty()
                    || last_status.as_deref() != Some(status.as_str())
                {
                    let is_reset = !sent_initial;
                    sent_initial = true;
                    last_status = Some(status.clone());
                    send(&json!({
                        "type": "terminal_data",
                        "subId": sub_id,
                        "handle": handle,
                        "mode": "stream",
                        "reset": is_reset,
                        "status": status,
                        "source": "benri pty log",
                        "lines": lines,
                    }));
                }
            } else {
                let tail = terminal_screen(&out_path);
                let digest_input = format!("{}\n{}", status, tail.join("\n"));
                let digest = sha256_hex(digest_input.as_bytes());
                if last_hash.as_deref() != Some(digest.as_str()) {
                    last_hash = Some(digest);
                    send(&json!({
                        "type": "terminal_data",
                        "subId": sub_id,
                        "handle": handle,
                        "mode": "screen",
                        "reset": true,
                        "status": status,
                        "source": "benri pty screen",
                        "lines": tail,
                    }));
                }
            }

            if has_more {
                continue;
            }
            let delay = if status == "running" {
                if mode == "pty" {
                    Duration::from_millis(35)
                } else {
                    Duration::from_millis(250)
                }
            } else {
                Duration::from_millis(1000)
            };
            thread::park_timeout(delay);
        }
    });
    reader.thread().clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_benri_session_and_terminal_ids() {
        assert!(is_benri_agent_id("benri-agent-0123abcd"));
        assert!(is_benri_terminal_handle("benri-term-99ff0011"));
        assert!(!is_benri_agent_id("benri-agent-../etc"));
        assert!(!is_benri_agent_id("external_session_123"));
        assert!(!is_benri_terminal_handle("benri-term-"));
        assert!(!is_benri_terminal_handle("term-1"));
    }

    #[test]
    fn parses_claude_stream_json_and_coalesces_tool_states() {
        let dir = std::env::temp_dir().join(format!("benri-test-claude-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();

        let lines = [
            r#"{"type":"system","subtype":"init","session_id":"claude-sid-1"}"#,
            r#"{"type":"assistant","session_id":"claude-sid-1","message":{"content":[{"type":"tool_use","id":"tu_1","name":"Bash"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","is_error":false}]}}"#,
            r#"{"type":"assistant","session_id":"claude-sid-1","message":{"content":[{"type":"text","text":"All tests pass."}]}}"#,
            r#"{"type":"result","session_id":"claude-sid-1","result":"All tests pass.","is_error":false}"#,
        ];

        let mut sid = None;
        let mut emitted = false;
        for line in lines {
            let parsed = parse_agent_stream_line("claude", line, emitted);
            if parsed.session_id.is_some() {
                sid = parsed.session_id;
            }
            if parsed.emitted_assistant_text {
                emitted = true;
            }
            for ev in parsed.events {
                append_jsonl(&events_path(&dir), &ev).unwrap();
            }
        }

        assert_eq!(sid.as_deref(), Some("claude-sid-1"));
        let entries = read_agent_entries(&dir);
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0],
            json!({"kind": "tool", "name": "shell", "state": "completed"})
        );
        assert_eq!(
            entries[1],
            json!({"kind": "message", "role": "assistant", "text": "All tests pass."})
        );

        let _ = fs::remove_dir_all(&dir);
    }

    fn record_claude_lines(dir: &Path, lines: &[&str]) -> Vec<Value> {
        let now = unix_ts_secs();
        let mut meta = SessionMeta {
            id: "benri-agent-test0001".to_string(),
            kind: "agent".to_string(),
            provider: Some("claude".to_string()),
            owner_user_id: None,
            owner_user_name: None,
            account_id: None,
            title: "Test agent".to_string(),
            worktree_path: dir.to_string_lossy().into_owned(),
            command: None,
            provider_session_id: None,
            turn_id: None,
            state: "working".to_string(),
            pid: None,
            exit_code: None,
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: now,
            updated_at: now,
        };
        let stdout = std::io::Cursor::new(lines.join("\n"));
        record_agent_output(dir, &mut meta, "claude", None, 1, stdout);
        read_agent_entries(dir)
    }

    fn mcp_turn(command_args: &str, summary: &str) -> [String; 3] {
        [
            r#"{"type":"system","subtype":"init","session_id":"s","mcp_servers":[{"name":"tracker","status":"needs-auth","source":"project"},{"name":"docs","status":"connected"},{"status":"failed"},{"name":"  "}]}"#.to_string(),
            format!(
                r#"{{"type":"assistant","local_command_run":{{"command":"mcp","args":"{command_args}"}},"message":{{"content":[{{"type":"text","text":"{summary}"}}]}}}}"#
            ),
            format!(
                r#"{{"type":"result","subtype":"success","local_command":"mcp","result":"{summary}","is_error":false}}"#
            ),
        ]
    }

    fn temp_session_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("benri-test-{label}-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn records_mcp_server_status_for_claude_mcp_command() {
        let dir = temp_session_dir("mcp");
        let summary = "2 MCP servers: 1 connected, 1 not connected, 0 disabled.";
        let lines = mcp_turn("", summary);
        let entries = record_claude_lines(&dir, &lines.each_ref().map(String::as_str));

        assert_eq!(
            entries,
            vec![
                json!({"kind": "message", "role": "assistant", "text": summary}),
                json!({"kind": "mcp", "servers": [
                    {"name": "tracker", "status": "needs-auth", "source": "project"},
                    {"name": "docs", "status": "connected"},
                ]}),
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_mcp_status_unless_claude_ran_bare_mcp() {
        let no_mcp = |entries: &[Value]| entries.iter().all(|entry| entry["kind"] != "mcp");

        let dir = temp_session_dir("mcp-reconnect");
        let reconnect = mcp_turn(
            "reconnect all",
            "Reconnect isn't available in this session.",
        );
        let entries = record_claude_lines(&dir, &reconnect.each_ref().map(String::as_str));
        assert!(no_mcp(&entries));
        let _ = fs::remove_dir_all(&dir);

        let dir = temp_session_dir("mcp-other");
        let entries = record_claude_lines(
            &dir,
            &[
                r#"{"type":"system","subtype":"init","mcp_servers":[{"name":"docs","status":"connected"}]}"#,
                r#"{"type":"result","subtype":"success","local_command":"cost","result":"Total cost: $0","is_error":false}"#,
                r#"{"type":"result","subtype":"success","result":"Done.","is_error":false}"#,
            ],
        );
        assert!(no_mcp(&entries));
        let _ = fs::remove_dir_all(&dir);

        let dir = temp_session_dir("mcp-unreadable");
        let [_, run, result] = mcp_turn("", "1 MCP server: 1 connected.");
        let entries = record_claude_lines(
            &dir,
            &[
                r#"{"type":"system","subtype":"init","mcp_servers":[{"label":"renamed"}]}"#,
                &run,
                &result,
            ],
        );
        assert!(no_mcp(&entries));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lists_only_active_sessions_when_asked() {
        let root = temp_session_dir("list");
        let session = |id: &str, kind: &str, archived: bool, updated_at: f64| {
            let dir = root.join(id);
            fs::create_dir_all(&dir).unwrap();
            let meta = SessionMeta {
                id: id.to_string(),
                kind: kind.to_string(),
                provider: Some("claude".to_string()),
                owner_user_id: None,
                owner_user_name: None,
                account_id: None,
                title: id.to_string(),
                worktree_path: "/demo/feature".to_string(),
                command: None,
                provider_session_id: None,
                turn_id: None,
                state: if kind == "agent" { "done" } else { "exited" }.to_string(),
                pid: None,
                exit_code: None,
                last_prompt: None,
                last_reply: Some("long final report".to_string()),
                chat: None,
                rate_limit: None,
                autopilot: None,
                project_chat: false,
                system_prompt: None,
                gomind_mcp_url: None,
                autopilot_env_repo: None,
                archived,
                created_at: 1.0,
                updated_at,
            };
            write_json_atomic(&meta_path(&dir), &meta).unwrap();
        };
        session("benri-agent-old", "agent", true, 3.0);
        session("benri-agent-live", "agent", false, 2.0);
        session("benri-agent-newer", "agent", false, 4.0);
        session("benri-term-old", "terminal", true, 1.0);
        session("benri-term-live", "terminal", false, 1.0);

        let ids = |listed: &Value, key: &str| -> Vec<String> {
            listed[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| {
                    item[if key == "agents" {
                        "sessionId"
                    } else {
                        "handle"
                    }]
                    .to_string()
                })
                .collect()
        };
        let all = list_sessions_in(&root, "", false);
        assert_eq!(
            ids(&all, "agents"),
            [
                r#""benri-agent-newer""#,
                r#""benri-agent-old""#,
                r#""benri-agent-live""#
            ]
        );
        assert_eq!(ids(&all, "terminals").len(), 2);

        let active = list_sessions_in(&root, "", true);
        assert_eq!(
            ids(&active, "agents"),
            [r#""benri-agent-newer""#, r#""benri-agent-live""#]
        );
        assert_eq!(ids(&active, "terminals"), [r#""benri-term-live""#]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn idle_only_archive_leaves_a_working_agent_running() {
        let root = temp_session_dir("idle-archive");
        let dir = root.join("benri-agent-busy");
        fs::create_dir_all(&dir).unwrap();
        let mut meta = SessionMeta {
            id: "benri-agent-busy".to_string(),
            kind: "agent".to_string(),
            provider: Some("claude".to_string()),
            owner_user_id: Some("user-a".to_string()),
            owner_user_name: None,
            account_id: None,
            title: "demo".to_string(),
            worktree_path: "/demo/feature".to_string(),
            command: None,
            provider_session_id: None,
            turn_id: None,
            // A live pid keeps the turn "working" through reconciliation.
            state: "working".to_string(),
            pid: i32::try_from(std::process::id()).ok(),
            exit_code: None,
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: 1.0,
            updated_at: unix_ts_secs(),
        };
        write_json_atomic(&meta_path(&dir), &meta).unwrap();

        let listed = list_sessions_in(&root, "user-a", false);
        let owned = |listed: &Value| {
            listed["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["sessionId"] == "benri-agent-busy")
                .map(|item| item["owned"].clone())
        };
        assert_eq!(owned(&listed), Some(json!(true)));
        assert_eq!(
            owned(&list_sessions_in(&root, "user-b", false)),
            Some(json!(false))
        );
        assert_eq!(
            owned(&list_sessions_in(&root, "", false)),
            Some(json!(false))
        );

        // The idle-only close returns before stopping anything.
        assert!(archive_session_dir(&dir, "user-a", true).unwrap().is_none());
        let kept = read_meta(&dir).unwrap();
        assert_eq!(kept.state, "working");
        assert!(!kept.archived);

        meta.state = "done".to_string();
        meta.pid = None;
        meta.turn_id = Some("turn-stale".to_string());
        write_json_atomic(&meta_path(&dir), &meta).unwrap();
        let archived = archive_session_dir(&dir, "user-a", true).unwrap().unwrap();
        assert!(archived.archived);
        assert!(archived.turn_id.is_none());

        // Unowned sessions without a private account remain closable (e.g. personal relay without GoMind).
        let unowned_dir = root.join("benri-agent-unowned");
        fs::create_dir_all(&unowned_dir).unwrap();
        let unowned = SessionMeta {
            id: "benri-agent-unowned".to_string(),
            owner_user_id: None,
            account_id: None,
            archived: false,
            ..meta.clone()
        };
        write_json_atomic(&meta_path(&unowned_dir), &unowned).unwrap();
        let unowned_priv_dir = root.join("benri-agent-unowned-priv");
        fs::create_dir_all(&unowned_priv_dir).unwrap();
        let unowned_priv = SessionMeta {
            id: "benri-agent-unowned-priv".to_string(),
            owner_user_id: None,
            account_id: Some("acc-1".to_string()),
            archived: false,
            ..meta
        };
        write_json_atomic(&meta_path(&unowned_priv_dir), &unowned_priv).unwrap();
        let owned_by_id = |listed: &Value, id: &str| {
            listed["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["sessionId"] == id)
                .map(|item| (item["owned"].clone(), item["readOnly"].clone()))
        };
        assert_eq!(
            owned_by_id(&list_sessions_in(&root, "", false), "benri-agent-unowned"),
            Some((json!(true), json!(false)))
        );
        assert_eq!(
            owned_by_id(
                &list_sessions_in(&root, "user-a", false),
                "benri-agent-unowned"
            ),
            Some((json!(true), json!(false)))
        );
        assert_eq!(
            owned_by_id(
                &list_sessions_in(&root, "user-a", false),
                "benri-agent-unowned-priv"
            ),
            Some((json!(false), json!(true)))
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parses_codex_jsonl_events_and_thread_id() {
        let dir = std::env::temp_dir().join(format!("benri-test-codex-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();

        let lines = [
            r#"{"type":"thread.started","thread_id":"00000000-0000-4000-8000-000000000001"}"#,
            r#"{"type":"item.started","item":{"id":"cmd_1","type":"command_execution","command":"bun test"}}"#,
            r#"{"type":"item.completed","item":{"id":"cmd_1","type":"command_execution","status":"failed","exit_code":1}}"#,
            r#"{"type":"item.completed","item":{"id":"msg_1","type":"agent_message","text":"Fixed the failing assertion."}}"#,
        ];

        let mut sid = None;
        let mut emitted = false;
        for line in lines {
            let parsed = parse_agent_stream_line("codex", line, emitted);
            if parsed.session_id.is_some() {
                sid = parsed.session_id;
            }
            if parsed.emitted_assistant_text {
                emitted = true;
            }
            for ev in parsed.events {
                append_jsonl(&events_path(&dir), &ev).unwrap();
            }
        }

        assert_eq!(sid.as_deref(), Some("00000000-0000-4000-8000-000000000001"));
        let entries = read_agent_entries(&dir);
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0],
            json!({"kind": "tool", "name": "shell", "state": "failed"})
        );
        assert_eq!(
            entries[1],
            json!({"kind": "message", "role": "assistant", "text": "Fixed the failing assertion."})
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn marks_private_account_sessions_read_only_for_other_users() {
        let now = unix_ts_secs();
        let private_meta = SessionMeta {
            id: "benri-agent-priv0001".to_string(),
            kind: "agent".to_string(),
            provider: Some("claude".to_string()),
            owner_user_id: Some("user-alice".to_string()),
            owner_user_name: None,
            account_id: Some("acc-1".to_string()),
            title: "Task".to_string(),
            worktree_path: "/tmp".to_string(),
            command: None,
            provider_session_id: Some("sid-1".to_string()),
            turn_id: None,
            state: "done".to_string(),
            pid: None,
            exit_code: Some(0),
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: now,
            updated_at: now,
        };
        assert!(!is_session_read_only_for(&private_meta, "user-alice"));
        assert!(is_session_read_only_for(&private_meta, "user-bob"));
        assert!(is_session_read_only_for(&private_meta, ""));

        let server_default_meta = SessionMeta {
            account_id: None,
            ..private_meta.clone()
        };
        assert!(!is_session_read_only_for(&server_default_meta, "user-bob"));
        assert!(!is_session_read_only_for(&server_default_meta, ""));

        let gomind_only_meta = SessionMeta {
            account_id: None,
            gomind_mcp_url: Some("https://mcp.gominddb.com".to_string()),
            ..private_meta
        };
        assert!(!is_session_read_only_for(&gomind_only_meta, "user-alice"));
        assert!(is_session_read_only_for(&gomind_only_meta, "user-bob"));
        assert!(is_session_read_only_for(&gomind_only_meta, ""));
    }

    #[test]
    fn binds_matching_repo_gomind_mcp_aliases_for_claude_and_codex() {
        let dir = std::env::temp_dir().join(format!("benri-mcp-alias-{}", random_hex(6)));
        let claude_dir = dir.join("claude-cfg");
        let codex_home = dir.join("codex-home");
        fs::create_dir_all(&claude_dir).unwrap();
        fs::create_dir_all(&codex_home).unwrap();
        fs::write(
            dir.join(".mcp.json"),
            r#"{"mcpServers":{"gomind-ws":{"type":"http","url":"https://mcp.gominddb.com"}}}"#,
        )
        .unwrap();
        fs::write(
            claude_dir.join(".claude.json"),
            r#"{"mcpServers":{"gomind-dev":{"type":"http","url":"https://mcp.gominddb.com/mcp"}}}"#,
        )
        .unwrap();
        fs::write(
            codex_home.join("config.toml"),
            "[mcp_servers.\"gomind-dev\"]\nurl = \"https://mcp.gominddb.com/mcp\"\n",
        )
        .unwrap();
        let mcp = GomindMcpConfig {
            url: "https://mcp.gominddb.com".to_string(),
            token: "secret-tok".to_string(),
        };
        let gomind = GomindAgentMcp {
            url: &mcp.url,
            proxy: Some(GomindProxyBinding {
                cli_path: "/tmp/benri-1000/cli-bin/benri",
                socket: "/tmp/benri-1000/cli.sock",
                key: "ephemeral-key",
            }),
            http_fallback: Some(&mcp),
        };

        let mut claude_ws = Command::new("claude");
        apply_claude_project_mcp(
            &mut claude_ws,
            None,
            Some(&gomind),
            &dir,
            None,
            Some(&claude_dir),
            false,
        );
        let ws_args: Vec<String> = claude_ws
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let ws_cfg: Value = serde_json::from_str(&ws_args[1]).unwrap();
        assert_eq!(ws_cfg["mcpServers"]["gomind-ws"]["type"], "stdio");
        assert_eq!(
            ws_cfg["mcpServers"]["gomind-dev"]["command"],
            "/tmp/benri-1000/cli-bin/benri"
        );
        assert_eq!(
            ws_cfg["mcpServers"]["gomind-dev"]["args"],
            json!(["mcp", "gomind"])
        );
        assert!(ws_cfg["mcpServers"].get("gomind").is_none());
        assert!(!ws_args[1].contains("secret-tok"));
        assert!(claude_ws
            .get_envs()
            .any(|(k, v)| k == GOMIND_MCP_TOKEN_ENV && v.is_none()));

        let mut claude_proj = Command::new("claude");
        apply_claude_project_mcp(
            &mut claude_proj,
            None,
            Some(&gomind),
            &dir,
            None,
            Some(&claude_dir),
            true,
        );
        let proj_args: Vec<String> = claude_proj
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let proj_cfg: Value = serde_json::from_str(&proj_args[1]).unwrap();
        assert!(proj_cfg["mcpServers"].get("gomind").is_some());
        assert!(proj_cfg["mcpServers"].get("gomind-dev").is_some());

        let mut codex_ws = Command::new("codex");
        apply_codex_project_mcp(
            &mut codex_ws,
            None,
            Some(&gomind),
            &dir,
            None,
            Some(&codex_home),
            false,
        );
        let codex_args: Vec<String> = codex_ws
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        // Workspace-only alias uses stdio proxy; TOML url-backed alias keeps streamable HTTP override.
        assert!(codex_args
            .iter()
            .any(|a| a == "mcp_servers.gomind-ws.command=\"/tmp/benri-1000/cli-bin/benri\""));
        assert!(codex_args
            .iter()
            .any(|a| a == "mcp_servers.gomind-ws.args=[\"mcp\",\"gomind\"]"));
        assert!(codex_args
            .iter()
            .any(|a| a == "mcp_servers.gomind-dev.url=\"https://mcp.gominddb.com\""));
        assert!(
            codex_args
                .iter()
                .any(|a| a
                    == "mcp_servers.gomind-dev.bearer_token_env_var=\"BENRI_GOMIND_MCP_TOKEN\"")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleans_ansi_and_carriage_returns_in_terminal_logs() {
        let raw = "\x1b[32mhello\x1b[0m\r\nprogress 10%\rprogress 100%\r\n";
        assert_eq!(clean_terminal_lines(raw), vec!["hello", "progress 100%"]);
    }

    #[test]
    fn decodes_raw_pty_utf8_prefix_preserving_ansi_and_split_multibyte() {
        // "\x1b[32m→\x1b[0m" where '→' is [0xE2, 0x86, 0x92]
        let mut partial = b"\x1b[32mok ".to_vec();
        partial.extend_from_slice(&[0xE2, 0x86]); // incomplete 3-byte char at end

        // While running, hold back the incomplete 2 bytes
        let (text, consumed) = decode_pty_utf8_prefix(&partial, true);
        assert_eq!(text, "\x1b[32mok ");
        assert_eq!(consumed, b"\x1b[32mok ".len());

        // When the next byte arrives, decode the rest cleanly
        let mut rest = partial[consumed..].to_vec();
        rest.extend_from_slice(&[0x92, b'\x1b', b'[', b'0', b'm']);
        let (text2, consumed2) = decode_pty_utf8_prefix(&rest, true);
        assert_eq!(text2, "→\x1b[0m");
        assert_eq!(consumed2, rest.len());

        // Invalid interior byte is replaced with U+FFFD without stalling
        let (text3, consumed3) = decode_pty_utf8_prefix(b"a\xffb", true);
        assert_eq!(text3, "a\u{FFFD}b");
        assert_eq!(consumed3, 3);
    }

    #[test]
    fn parses_antigravity_stream_json_and_plain_text_fallback() {
        let dir = std::env::temp_dir().join(format!("benri-test-agy-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();

        let lines = [
            r#"{"type":"system","conversationId":"agy-conv-42"}"#,
            r#"{"type":"tool_call","id":"call_1","name":"read_file","state":"running"}"#,
            r#"{"type":"tool_result","tool_use_id":"call_1","is_error":false}"#,
            r#"{"type":"result","conversationId":"agy-conv-42","result":"Summary ready."}"#,
            "plain text line",
        ];

        let mut sid = None;
        let mut emitted = false;
        for line in lines {
            let parsed = parse_agent_stream_line("antigravity", line, emitted);
            if parsed.session_id.is_some() {
                sid = parsed.session_id;
            }
            if parsed.emitted_assistant_text {
                emitted = true;
            }
            for ev in parsed.events {
                append_jsonl(&events_path(&dir), &ev).unwrap();
            }
        }

        assert_eq!(sid.as_deref(), Some("agy-conv-42"));
        let entries = read_agent_entries(&dir);
        assert_eq!(entries.len(), 3);
        assert_eq!(
            entries[0],
            json!({"kind": "tool", "name": "read_file", "state": "completed"})
        );
        assert_eq!(
            entries[1],
            json!({"kind": "message", "role": "assistant", "text": "Summary ready."})
        );
        assert_eq!(
            entries[2],
            json!({"kind": "message", "role": "assistant", "text": "plain text line"})
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn runs_terminal_worker_with_pty_logging_and_socket_input() {
        let dir = std::env::temp_dir().join(format!("benri-test-term-{}", random_hex(6)));
        let wt = std::env::temp_dir().join(format!("benri-test-wt-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&wt).unwrap();

        let now = unix_ts_secs();
        let meta = SessionMeta {
            id: "benri-term-test0001".to_string(),
            kind: "terminal".to_string(),
            provider: None,
            owner_user_id: None,
            owner_user_name: None,
            account_id: None,
            title: "Test shell".to_string(),
            worktree_path: wt.to_string_lossy().into_owned(),
            command: Some("/bin/sh".to_string()),
            provider_session_id: None,
            turn_id: None,
            state: "running".to_string(),
            pid: None,
            exit_code: None,
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: now,
            updated_at: now,
        };
        write_json_atomic(&meta_path(&dir), &meta).unwrap();
        write_json_atomic(
            &term_spec_path(&dir),
            &TerminalSpec {
                worktree_path: wt.to_string_lossy().into_owned(),
                command: "/bin/sh".to_string(),
                cols: 80,
                rows: 24,
            },
        )
        .unwrap();

        let worker_dir = dir.clone();
        let handle = thread::spawn(move || run_terminal_worker(&worker_dir));

        // Wait for input.sock to appear
        let sock = term_socket_path(&dir);
        let deadline = Instant::now() + Duration::from_secs(3);
        while !sock.exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(sock.exists(), "terminal socket did not appear");

        // Send a command and exit over the control socket
        let send_cmd = |payload: Value| {
            let mut stream = UnixStream::connect(&sock).unwrap();
            writeln!(stream, "{}", payload).unwrap();
            let mut resp = String::new();
            BufReader::new(stream).read_line(&mut resp).unwrap();
            let parsed: Value = serde_json::from_str(resp.trim()).unwrap();
            assert_eq!(parsed["ok"], json!(true));
        };
        send_cmd(json!({ "kind": "line", "text": "echo BENRI_PTY_MARKER" }));
        send_cmd(json!({ "kind": "line", "text": "exit 0" }));

        handle.join().unwrap();

        let output = fs::read_to_string(term_output_path(&dir)).unwrap();
        assert!(
            output.contains("BENRI_PTY_MARKER"),
            "output was: {}",
            output
        );
        let final_meta = read_meta(&dir).unwrap();
        assert_eq!(final_meta.state, "exited");
        assert_eq!(final_meta.exit_code, Some(0));
        assert!(!sock.exists());

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&wt);
    }

    #[test]
    fn runs_startup_command_in_interactive_shell_and_stays_alive() {
        let dir = std::env::temp_dir().join(format!("benri-test-startup-{}", random_hex(6)));
        let wt = std::env::temp_dir().join(format!("benri-test-wt-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&wt).unwrap();

        let now = unix_ts_secs();
        let meta = SessionMeta {
            id: "benri-term-start001".to_string(),
            kind: "terminal".to_string(),
            provider: None,
            owner_user_id: None,
            owner_user_name: None,
            account_id: None,
            title: "Startup shell".to_string(),
            worktree_path: wt.to_string_lossy().into_owned(),
            command: Some("echo BENRI_STARTUP_OK".to_string()),
            provider_session_id: None,
            turn_id: None,
            state: "running".to_string(),
            pid: None,
            exit_code: None,
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: now,
            updated_at: now,
        };
        write_json_atomic(&meta_path(&dir), &meta).unwrap();
        write_json_atomic(
            &term_spec_path(&dir),
            &TerminalSpec {
                worktree_path: wt.to_string_lossy().into_owned(),
                command: "echo BENRI_STARTUP_OK".to_string(),
                cols: 80,
                rows: 24,
            },
        )
        .unwrap();

        let worker_dir = dir.clone();
        let handle = thread::spawn(move || run_terminal_worker(&worker_dir));

        let sock = term_socket_path(&dir);
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(out) = fs::read_to_string(term_output_path(&dir)) {
                if out.contains("BENRI_STARTUP_OK") {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(40));
        }

        // Terminal should STILL be running after the startup command completed!
        assert!(
            sock.exists(),
            "terminal exited prematurely after startup command"
        );
        assert_eq!(read_meta(&dir).unwrap().state, "running");

        let send_cmd = |payload: Value| {
            let mut stream = UnixStream::connect(&sock).unwrap();
            writeln!(stream, "{}", payload).unwrap();
            let mut resp = String::new();
            BufReader::new(stream).read_line(&mut resp).unwrap();
            let parsed: Value = serde_json::from_str(resp.trim()).unwrap();
            assert_eq!(parsed["ok"], json!(true));
        };
        send_cmd(json!({ "kind": "line", "text": "echo STILL_ALIVE_AFTER_STARTUP" }));
        send_cmd(json!({ "kind": "line", "text": "exit 0" }));

        handle.join().unwrap();

        let output = fs::read_to_string(term_output_path(&dir)).unwrap();
        assert!(
            output.contains("BENRI_STARTUP_OK"),
            "output was: {}",
            output
        );
        assert!(
            output.contains("STILL_ALIVE_AFTER_STARTUP"),
            "output was: {}",
            output
        );
        let final_meta = read_meta(&dir).unwrap();
        assert_eq!(final_meta.state, "exited");
        assert_eq!(final_meta.exit_code, Some(0));

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&wt);
    }

    #[test]
    fn archives_and_deletes_sessions_respecting_private_account_ownership() {
        let dir = std::env::temp_dir().join(format!("benri-test-arch-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        let now = unix_ts_secs();
        let meta = SessionMeta {
            id: "benri-term-arch0001".to_string(),
            kind: "terminal".to_string(),
            provider: None,
            owner_user_id: None,
            owner_user_name: None,
            account_id: None,
            title: "Disposable".to_string(),
            worktree_path: "/tmp".to_string(),
            command: Some("ls".to_string()),
            provider_session_id: None,
            turn_id: None,
            state: "exited".to_string(),
            pid: None,
            exit_code: Some(0),
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: now,
            updated_at: now,
        };
        write_json_atomic(&meta_path(&dir), &meta).unwrap();
        fs::write(term_output_path(&dir), "kept log\n").unwrap();

        let archived = archive_session_dir(&dir, "", false).unwrap().unwrap();
        assert!(archived.archived);
        assert!(term_output_path(&dir).exists());

        delete_session_dir(&dir, "").unwrap();
        assert!(!dir.exists());

        // Private agent session refuses deletion by another user
        let priv_dir = std::env::temp_dir().join(format!("benri-test-privdel-{}", random_hex(6)));
        fs::create_dir_all(&priv_dir).unwrap();
        let priv_meta = SessionMeta {
            id: "benri-agent-privdel1".to_string(),
            kind: "agent".to_string(),
            provider: Some("claude".to_string()),
            owner_user_id: Some("alice".to_string()),
            account_id: Some("acc-1".to_string()),
            ..meta
        };
        write_json_atomic(&meta_path(&priv_dir), &priv_meta).unwrap();
        assert!(delete_session_dir(&priv_dir, "bob").is_err());
        assert!(priv_dir.exists());
        assert!(delete_session_dir(&priv_dir, "alice").is_ok());
        assert!(!priv_dir.exists());
    }

    #[test]
    fn parses_agy_step_update_streaming_deltas_and_denied_actions() {
        let dir = std::env::temp_dir().join(format!("benri-test-agy-steps-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();

        let lines = [
            r#"{"event":"init","conversation_id":"00000000-0000-4000-8000-000000000001","init":{"cwd":"/repo","permission_mode":"always-proceed"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"00000000-0000-4000-8000-000000000001","step_index":0,"state":"DONE","step_type":"user_input"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"00000000-0000-4000-8000-000000000001","step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"read_file"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"00000000-0000-4000-8000-000000000001","step_index":1,"state":"DONE","step_type":"tool","tool_name":"read_file"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"00000000-0000-4000-8000-000000000001","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"00000000-0000-4000-8000-000000000001","step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"00000000-0000-4000-8000-000000000001","step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"Review "}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"00000000-0000-4000-8000-000000000001","step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"complete.\n"}}"#,
            r#"{"event":"result","result":{"conversation_id":"00000000-0000-4000-8000-000000000001","status":"SUCCESS","response":"Review complete.\n","denied_actions":[{"action":"command","display_name":"Bash"}]}}"#,
        ];

        let mut sid = None;
        let mut st = StreamParserState::new(7);
        for line in lines {
            let parsed = parse_agent_stream_line_stateful("antigravity", line, &mut st);
            if parsed.session_id.is_some() {
                sid = parsed.session_id;
            }
            if parsed.emitted_assistant_text {
                st.emitted_assistant = true;
            }
            if parsed.emitted_system_text {
                st.emitted_system = true;
            }
            if parsed.had_denial_or_error {
                st.had_denial_or_error = true;
            }
            for ev in parsed.events {
                append_jsonl(&events_path(&dir), &ev).unwrap();
            }
        }
        for ev in st.flush_pending_agy() {
            append_jsonl(&events_path(&dir), &ev).unwrap();
        }

        assert_eq!(sid.as_deref(), Some("00000000-0000-4000-8000-000000000001"));
        assert!(st.had_denial_or_error);
        let entries = read_agent_entries(&dir);
        assert_eq!(entries.len(), 4);
        assert_eq!(
            entries[0],
            json!({"kind": "tool", "name": "read_file", "state": "completed"})
        );
        assert_eq!(
            entries[1],
            json!({"kind": "tool", "name": "shell", "state": "failed"})
        );
        assert_eq!(
            entries[2],
            json!({"kind": "message", "role": "assistant", "text": "Review complete."})
        );
        assert_eq!(
            entries[3],
            json!({"kind": "message", "role": "system", "text": "Agent tool permission was denied in headless mode: Bash (command)."})
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_selected_account_and_updates_meta_on_switch() {
        let now = unix_ts_secs();
        let base_meta = SessionMeta {
            id: "benri-agent-switch01".to_string(),
            kind: "agent".to_string(),
            provider: Some("antigravity".to_string()),
            owner_user_id: Some("user-alice".to_string()),
            owner_user_name: None,
            account_id: Some("acc-old".to_string()),
            title: "Switch test".to_string(),
            worktree_path: "/tmp".to_string(),
            command: None,
            provider_session_id: Some("sid-old".to_string()),
            turn_id: None,
            state: "done".to_string(),
            pid: None,
            exit_code: Some(0),
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: now,
            updated_at: now,
        };

        let empty = HashMap::new();
        assert_eq!(
            resolve_send_account(&base_meta, &empty, "antigravity"),
            ("acc-old".to_string(), false)
        );

        let same = HashMap::from([("antigravity".to_string(), "acc-old".to_string())]);
        assert_eq!(
            resolve_send_account(&base_meta, &same, "antigravity"),
            ("acc-old".to_string(), false)
        );

        let switched_map = HashMap::from([("antigravity".to_string(), " acc-next ".to_string())]);
        assert_eq!(
            resolve_send_account(&base_meta, &switched_map, "antigravity"),
            ("acc-next".to_string(), true)
        );
        assert!(is_session_read_only_for(&base_meta, "user-bob"));

        let mut switched_meta = base_meta.clone();
        apply_account_switch(&mut switched_meta, "user-alice", "acc-next", true);
        assert_eq!(switched_meta.account_id.as_deref(), Some("acc-next"));
        assert_eq!(switched_meta.provider_session_id, None);
        assert_eq!(switched_meta.owner_user_id.as_deref(), Some("user-alice"));

        let mut default_meta = SessionMeta {
            owner_user_id: None,
            account_id: None,
            ..base_meta
        };
        assert_eq!(
            resolve_send_account(&default_meta, &switched_map, "antigravity"),
            ("acc-next".to_string(), true)
        );
        apply_account_switch(&mut default_meta, "user-alice", "acc-next", true);
        assert_eq!(default_meta.owner_user_id.as_deref(), Some("user-alice"));
        assert!(!is_session_read_only_for(&default_meta, "user-alice"));
        assert!(is_session_read_only_for(&default_meta, "user-bob"));
    }

    #[test]
    fn builds_bounded_utf8_safe_handoff_prompt_skipping_tools_and_system_errors() {
        let dir = std::env::temp_dir().join(format!("benri-test-handoff-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();

        // Empty transcript returns the new message directly.
        assert_eq!(
            build_account_handoff_prompt(&dir, "are we done?", true),
            "are we done?"
        );

        let events = [
            TranscriptLogEvent {
                ts: 1.0,
                kind: "message".to_string(),
                id: None,
                role: Some("user".to_string()),
                text: Some("Check task DEMO-1".to_string()),
                name: None,
                state: None,
            },
            TranscriptLogEvent {
                ts: 2.0,
                kind: "tool".to_string(),
                id: Some("t1".to_string()),
                role: None,
                text: None,
                name: Some("read_file".to_string()),
                state: Some("completed".to_string()),
            },
            TranscriptLogEvent {
                ts: 3.0,
                kind: "message".to_string(),
                id: None,
                role: Some("assistant".to_string()),
                text: Some("Implemented the demo handler.".to_string()),
                name: None,
                state: None,
            },
            TranscriptLogEvent {
                ts: 4.0,
                kind: "message".to_string(),
                id: None,
                role: Some("system".to_string()),
                text: Some("antigravity exited with code 1".to_string()),
                name: None,
                state: None,
            },
        ];
        for ev in &events {
            append_jsonl(&events_path(&dir), ev).unwrap();
        }

        let prompt = build_account_handoff_prompt(&dir, "are we done?", true);
        assert!(prompt.contains("switched to a different AI provider account"));
        assert!(prompt.contains("User:\nCheck task DEMO-1"));
        assert!(prompt.contains("Assistant:\nImplemented the demo handler."));
        assert!(prompt.ends_with("New user message:\nare we done?"));
        assert!(!prompt.contains("read_file"));
        assert!(!prompt.contains("exited with code 1"));

        let huge = json!([
            { "kind": "message", "role": "user", "text": "older prompt" },
            { "kind": "message", "role": "assistant", "text": "日本語テスト".repeat(20) },
        ]);
        let capped = format_handoff_history(huge.as_array().unwrap(), 40).unwrap();
        assert!(capped.contains("[Earlier conversation messages omitted for brevity.]"));
        assert!(capped.contains("[earlier part of message omitted]"));
        assert!(!capped.contains("older prompt"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn antigravity_prefers_conversation_ids_across_stream_events() {
        let mut stream = StreamParserState::new(1);
        for (line, expected) in [
            (
                r#"{"event":"init","session_id":"process","init":{"conversation_id":"chat"}}"#,
                Some("chat"),
            ),
            (r#"{"event":"step_update","thread_id":"other"}"#, None),
            (
                r#"{"event":"result","result":{"session_id":"process","conversationId":"chat"}}"#,
                Some("chat"),
            ),
        ] {
            let parsed = parse_agent_stream_line_stateful("antigravity", line, &mut stream);
            assert_eq!(parsed.session_id.as_deref(), expected);
        }
    }

    #[test]
    fn antigravity_requires_an_exact_missing_conversation_error() {
        let matches = |msg| is_missing_resume_session("antigravity", "chat", msg);
        assert!(matches(
            "warning\nError: \x1b[31mconversation \"chat\" not found\x1b[0m"
        ));
        assert!(!matches(r#"tool not found for conversation "chat""#));
        assert!(!matches(r#"conversation "chat-other" not found"#));
        assert!(!matches(
            r#"conversation "chat" not found in search results"#
        ));
        assert!(!matches("conversation\nchat\nnot found"));
    }

    #[test]
    fn recognizes_provider_resume_errors() {
        assert!(is_missing_resume_session(
            "antigravity",
            "00000000-0000-4000-8000-000000000099",
            r#"conversation "00000000-0000-4000-8000-000000000099" not found"#,
        ));
        assert!(is_missing_resume_session(
            "claude",
            "sid-1",
            "No conversation found with session ID: sid-1",
        ));
        assert!(is_missing_resume_session(
            "codex",
            "sid-2",
            "Error: no rollout found for session sid-2",
        ));
        assert!(!is_missing_resume_session(
            "antigravity",
            "00000000-0000-4000-8000-000000000099",
            "network timeout",
        ));
    }

    fn missing_resume_fixture() -> (PathBuf, SessionMeta, AgentTurnSpec) {
        let dir = std::env::temp_dir().join(format!("benri-test-missing-sid-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        for (role, text) in [
            ("user", "Check task DEMO-1"),
            ("assistant", "All checks passed."),
            ("user", "are we done here?"),
        ] {
            append_jsonl(
                &events_path(&dir),
                &TranscriptLogEvent {
                    ts: 1.0,
                    kind: "message".to_string(),
                    id: None,
                    role: Some(role.to_string()),
                    text: Some(text.to_string()),
                    name: None,
                    state: None,
                },
            )
            .unwrap();
        }

        let now = unix_ts_secs();
        let meta = SessionMeta {
            id: "benri-agent-missing1".to_string(),
            kind: "agent".to_string(),
            provider: Some("antigravity".to_string()),
            owner_user_id: Some("user-alice".to_string()),
            owner_user_name: None,
            account_id: Some("acc-1".to_string()),
            title: "Missing sid".to_string(),
            worktree_path: "/tmp".to_string(),
            command: None,
            provider_session_id: Some("00000000-0000-4000-8000-000000000099".to_string()),
            turn_id: Some(random_hex(16)),
            state: "working".to_string(),
            pid: None,
            exit_code: None,
            last_prompt: Some("are we done here?".to_string()),
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: now,
            updated_at: now,
        };
        let spec = AgentTurnSpec {
            images: None,
            prompt: "are we done here?".to_string(),
            provider: "antigravity".to_string(),
            worktree_path: "/tmp".to_string(),
            env_overrides: HashMap::new(),
            resume_session_id: Some("00000000-0000-4000-8000-000000000099".to_string()),
            eval_only: false,
            exec_cwd: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
        };
        (dir, meta, spec)
    }

    #[test]
    fn image_payloads_are_bounded_and_bound_to_the_sending_account() {
        let (dir, mut meta, _) = missing_resume_fixture();
        let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let parse = |input| images::Images::parse(Some(input), &meta, "acc-1");
        for invalid in [
            json!([]),
            json!([png, png, png, png, png]),
            json!(["file:///fixture.png"]),
            json!([png.replace("png", "jpeg")]),
            json!([png.replace("I=", "J=")]),
            json!([png.replace("AAA", "!!?")]),
        ] {
            assert!(parse(invalid).is_err());
        }
        let batch = parse(json!([png])).unwrap().unwrap();
        assert!(batch.check_scope(&meta).is_ok());
        let user: Value =
            serde_json::from_slice(&batch.claude_input("[Image #1]").unwrap()).unwrap();
        let content = &user["message"]["content"];
        assert_eq!(content[0]["source"]["media_type"], "image/png");
        assert_eq!(content[0]["source"]["data"], png.split_once(',').unwrap().1);
        assert_eq!(content[1]["text"], "[Image #1]");
        meta.account_id = Some("acc-2".into());
        assert!(batch.check_scope(&meta).is_err());
        meta.account_id = Some("acc-1".into());
        meta.owner_user_id = Some("another-user".into());
        assert!(batch.check_scope(&meta).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn falls_back_to_handoff_when_provider_reports_missing_resume_session() {
        let (dir, mut meta, mut spec) = missing_resume_fixture();
        // Never retries if assistant output or tools already ran.
        let mut used_tools_stream = StreamParserState::new(1);
        used_tools_stream.used_tools = true;
        assert!(!try_missing_resume_handoff(
            &dir,
            &mut meta,
            &mut spec,
            r#"conversation "00000000-0000-4000-8000-000000000099" not found"#,
            &used_tools_stream,
        )
        .unwrap());

        let clean_stream = StreamParserState::new(1);
        assert!(try_missing_resume_handoff(
            &dir,
            &mut meta,
            &mut spec,
            r#"conversation "00000000-0000-4000-8000-000000000099" not found"#,
            &clean_stream,
        )
        .unwrap());
        assert_eq!(meta.provider_session_id, None);
        assert_eq!(spec.resume_session_id, None);
        assert!(spec.prompt.contains("User:\nCheck task DEMO-1"));
        assert!(spec.prompt.contains("Assistant:\nAll checks passed."));
        assert!(spec
            .prompt
            .ends_with("New user message:\nare we done here?"));
        // The trailing user message is not duplicated inside the prior transcript.
        assert_eq!(spec.prompt.matches("are we done here?").count(), 1);

        // Second call with resume_session_id == None cannot loop.
        assert!(!try_missing_resume_handoff(
            &dir,
            &mut meta,
            &mut spec,
            r#"conversation "00000000-0000-4000-8000-000000000099" not found"#,
            &clean_stream,
        )
        .unwrap());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recovers_from_streamed_antigravity_rejection_despite_other_diagnostics() {
        let (dir, mut meta, mut spec) = missing_resume_fixture();
        // A warning on stderr and a generic final status must not mask the
        // stream rejection or leak the rejected ID into the user-facing log.
        let output = concat!(
            r#"{"event":"error","error":{"message":"conversation \"00000000-0000-4000-8000-000000000099\" not found"}}"#,
            "\n",
            r#"{"event":"result","result":{"status":"ERROR"}}"#,
        );
        let mut stream = record_agent_output(
            &dir,
            &mut meta,
            &spec.provider,
            spec.resume_session_id.as_deref(),
            1,
            output.as_bytes(),
        );
        assert_eq!(read_agent_entries(&dir).len(), 3);
        write_json_atomic(&meta_path(&dir), &meta).unwrap();
        assert!(finish_turn(
            &dir,
            &mut meta,
            &mut spec,
            0,
            "unrelated warning",
            &mut stream,
            false,
        )
        .unwrap());
        let messages = read_agent_entries(&dir);
        assert_eq!(messages.len(), 4);
        assert_eq!(messages[3]["role"], "system");
        assert!(messages[3]["text"].as_str().unwrap().contains("Continuing"));
        assert_eq!(read_meta(&dir).unwrap().provider_session_id, None);
        assert_eq!(spec.resume_session_id, None);
        assert_eq!(spec.prompt.matches("are we done here?").count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn applies_autopilot_env_only_for_work_turns_and_keeps_account_env_precedence() {
        let autopilot_env = vec![
            ("CUSTOM_FLAG".to_string(), "1".to_string()),
            ("OVERRIDE_ME".to_string(), "from-autopilot".to_string()),
        ];
        let account_env = HashMap::from([
            ("OVERRIDE_ME".to_string(), Some("from-account".to_string())),
            ("ACCOUNT_ONLY".to_string(), Some("yes".to_string())),
        ]);

        let mut work_cmd = Command::new("/bin/echo");
        apply_agent_env(&mut work_cmd, false, &autopilot_env, &account_env);
        let work_envs: HashMap<String, Option<String>> = work_cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(work_envs.get("CUSTOM_FLAG"), Some(&Some("1".to_string())));
        assert_eq!(
            work_envs.get("OVERRIDE_ME"),
            Some(&Some("from-account".to_string()))
        );
        assert_eq!(
            work_envs.get("ACCOUNT_ONLY"),
            Some(&Some("yes".to_string()))
        );

        let mut eval_cmd = Command::new("/bin/echo");
        apply_agent_env(&mut eval_cmd, true, &autopilot_env, &account_env);
        let eval_envs: HashMap<String, Option<String>> = eval_cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert!(!eval_envs.contains_key("CUSTOM_FLAG"));
        assert_eq!(
            eval_envs.get("OVERRIDE_ME"),
            Some(&Some("from-account".to_string()))
        );
        assert_eq!(
            eval_envs.get("ACCOUNT_ONLY"),
            Some(&Some("yes".to_string()))
        );
    }

    #[test]
    fn empty_prompt_defaults_title_to_provider_and_promotes_first_message() {
        assert_eq!(resolve_initial_title("", "", "antigravity"), "Antigravity");
        assert_eq!(resolve_initial_title("Custom", "", "antigravity"), "Custom");
        assert_eq!(
            resolve_initial_title("", "First line\nSecond line", "claude"),
            "First line"
        );

        let mut meta = SessionMeta {
            id: "benri-agent-0123456789abcdef".to_string(),
            kind: "agent".to_string(),
            provider: Some("antigravity".to_string()),
            owner_user_id: None,
            owner_user_name: None,
            account_id: None,
            title: "Antigravity".to_string(),
            worktree_path: "/tmp".to_string(),
            command: None,
            provider_session_id: None,
            turn_id: None,
            state: "idle".to_string(),
            pid: None,
            exit_code: None,
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: 1.0,
            updated_at: 1.0,
        };
        maybe_promote_default_title(&mut meta, "Check secret manager\nMore details");
        assert_eq!(meta.title, "Check secret manager");

        // Custom title is preserved on the first message.
        meta.title = "My custom chat".to_string();
        maybe_promote_default_title(&mut meta, "Another prompt");
        assert_eq!(meta.title, "My custom chat");

        // Subsequent turns do not overwrite the title.
        meta.title = "Antigravity".to_string();
        meta.last_prompt = Some("Earlier".to_string());
        maybe_promote_default_title(&mut meta, "Later");
        assert_eq!(meta.title, "Antigravity");
    }

    #[test]
    fn auto_recheck_file_tracks_working_state_and_consumes_only_on_clean_completion() {
        let dir = std::env::temp_dir().join(format!("benri-auto-recheck-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        let mut meta = SessionMeta {
            id: "benri-agent-0123456789abcdef".to_string(),
            kind: "agent".to_string(),
            provider: Some("claude".to_string()),
            owner_user_id: Some("alice".to_string()),
            owner_user_name: None,
            account_id: None,
            title: "Step".to_string(),
            worktree_path: "/tmp".to_string(),
            command: None,
            provider_session_id: None,
            turn_id: None,
            state: "working".to_string(),
            pid: None,
            exit_code: None,
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: 10.0,
            updated_at: 42.25,
        };
        write_json_atomic(&meta_path(&dir), &meta).unwrap();
        let spec = AutoRecheckSpec {
            owner_user_id: "alice".to_string(),
            gomind_mcp_url: None,
            target: crate::autopilot::AutoRecheckTarget {
                run_id: "benri-auto-12345678".to_string(),
                step_index: 3,
                expected_attempt: 1,
            },
        };
        persist_auto_recheck(&dir, Some(&spec)).unwrap();
        assert!(is_auto_recheck_armed(&dir, &meta));

        // Clean completion consumes the pending spec without altering meta.updated_at.
        meta.state = "done".to_string();
        meta.exit_code = Some(0);
        write_json_atomic(&meta_path(&dir), &meta).unwrap();
        assert!(!is_auto_recheck_armed(&dir, &meta));
        let taken = take_pending_auto_recheck(&dir).unwrap();
        assert_eq!(taken.target, spec.target);
        assert!(read_auto_recheck(&dir).is_none());
        assert_eq!(
            read_meta(&dir).unwrap().updated_at.to_bits(),
            42.25_f64.to_bits()
        );

        // Non-zero exit consumes and clears the file without firing.
        persist_auto_recheck(&dir, Some(&spec)).unwrap();
        meta.state = "exited".to_string();
        meta.exit_code = Some(1);
        write_json_atomic(&meta_path(&dir), &meta).unwrap();
        assert!(take_pending_auto_recheck(&dir).is_none());
        assert!(read_auto_recheck(&dir).is_none());

        // Archiving clears any armed auto-recheck file.
        meta.state = "working".to_string();
        meta.exit_code = None;
        write_json_atomic(&meta_path(&dir), &meta).unwrap();
        persist_auto_recheck(&dir, Some(&spec)).unwrap();
        assert!(archive_session_dir(&dir, "alice", false).unwrap().is_some());
        assert!(read_auto_recheck(&dir).is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn formats_and_sanitizes_agent_author_attribution() {
        assert_eq!(
            sanitize_user_name(Some("  Alice   Smith \n")),
            Some("Alice Smith".into())
        );
        assert_eq!(sanitize_user_name(Some("   ")), None);
        assert_eq!(sanitize_user_name(Some("Alice\nInjected")), None);
        assert_eq!(sanitize_user_name(Some(&"a".repeat(121))), None);
        assert_eq!(
            format_agent_author(Some("Alice"), Some("claude")),
            Some("Alice (Claude)".into())
        );
        assert_eq!(
            format_agent_author(Some("Alice"), Some("codex")),
            Some("Alice (Codex)".into())
        );
        assert_eq!(
            format_agent_author(Some("Alice"), Some("antigravity")),
            Some("Alice (Antigravity)".into())
        );
        assert_eq!(
            format_agent_author(Some("Alice"), None),
            Some("Alice".into())
        );
        assert_eq!(
            format_agent_author(None, Some("claude")),
            Some("Claude".into())
        );
        assert_eq!(format_agent_author(None, None), None);

        let repo = temp_session_dir("git-user-name");
        let (init_code, _, _) = crate::protocol::run_cmd_limited(
            "git",
            &["-C", repo.to_str().unwrap(), "init", "-q"],
            5,
            None,
            1024,
        );
        assert_eq!(init_code, 0);
        let (cfg_code, _, _) = crate::protocol::run_cmd_limited(
            "git",
            &[
                "-C",
                repo.to_str().unwrap(),
                "config",
                "user.name",
                "Demo Engineer",
            ],
            5,
            None,
            1024,
        );
        assert_eq!(cfg_code, 0);
        assert_eq!(
            git_user_name(repo.to_str().unwrap()),
            Some("Demo Engineer".into())
        );
        let _ = fs::remove_dir_all(&repo);
    }
}
