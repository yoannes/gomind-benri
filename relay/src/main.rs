mod accounts;
mod autopilot;
mod claude_usage;
mod cli;
mod docker;
mod gomind;
mod host_tools;
mod mcp_server;
mod prompt_jobs;
mod protocol;
mod pty;
mod sandbox;
mod sessions;
mod shared;
mod shell_env;
mod usage;

use crate::accounts::AccountManager;
use crate::docker::{start_logs_stream, DockerState};
use crate::protocol::{
    get_hostname, os_name, running_binary_sha256, send, unix_ts_secs, RELAY_VERSION, SHUTDOWN,
};
use crate::sessions::{
    handle_agent_send, handle_agent_start, handle_agent_steer, handle_agent_stop,
    handle_list_sessions, handle_session_archive, handle_session_delete, handle_terminal_create,
    handle_terminal_kill, is_benri_agent_id, is_benri_terminal_handle, run_worker,
    start_benri_agent_sub, start_benri_terminal_sub,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io;
use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

// Input is bound to the subscribed terminal, never to a second caller-supplied handle.
struct TerminalControl {
    handle: String,
    reader: std::thread::Thread,
}

impl TerminalControl {
    fn write(&self, req_id: String, input: &Value) {
        let handle = self.handle.clone();
        let reader = self.reader.clone();
        let input = input.clone();
        std::thread::spawn(
            move || match sessions::send_benri_terminal_input(&handle, &input) {
                Ok(receipt) => {
                    reader.unpark();
                    send(&json!({
                        "type": "rpc_result", "reqId": req_id, "ok": true, "result": receipt,
                    }));
                }
                Err(error) => send(&json!({
                    "type": "rpc_result", "reqId": req_id, "ok": false, "error": error,
                })),
            },
        );
    }
}

struct SubHandle {
    stop: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
    terminal: Option<TerminalControl>,
}

impl SubHandle {
    fn cancel(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(mut c) = self
            .child
            .lock()
            .expect("log process mutex poisoned")
            .take()
        {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

extern "C" fn on_signal(_sig: libc::c_int) {
    SHUTDOWN.store(true, Ordering::SeqCst);
}

fn str_field(msg: &Value, key: &str) -> String {
    msg.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn dispatch_agent_start(accounts: &Arc<AccountManager>, msg: &Value) {
    let req_id = str_field(msg, "reqId");
    let gomind_mcp = match accounts::parse_gomind_mcp(msg, false) {
        Ok(mcp) => mcp,
        Err(err) => {
            send(&json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": err }));
            return;
        }
    };
    let gomind_mcp_url = match accounts::parse_gomind_mcp_url(msg, false) {
        Ok(url) => url.or_else(|| gomind_mcp.as_ref().map(|m| m.url.clone())),
        Err(err) => {
            send(&json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": err }));
            return;
        }
    };
    let system_prompt = msg
        .get("systemPrompt")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned);
    let request = sessions::AgentStart {
        prompt_suggestions: msg["promptSuggestions"] == true,
        reasoning_effort: msg.get("reasoningEffort").cloned(),
        owner_user_id: str_field(msg, "ownerUserId"),
        owner_user_name: sessions::sanitize_user_name(
            msg.get("ownerUserName").and_then(Value::as_str),
        ),
        account_id: str_field(msg, "accountId"),
        provider: str_field(msg, "provider"),
        worktree_path: str_field(msg, "worktreePath"),
        title: str_field(msg, "title"),
        prompt: str_field(msg, "prompt"),
        project_chat: msg
            .get("projectChat")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        system_prompt,
        gomind_mcp,
        gomind_mcp_url,
    };
    handle_agent_start(Arc::clone(accounts), req_id, request);
}

fn parse_selected_accounts(msg: &Value) -> HashMap<String, String> {
    let mut selected = HashMap::new();
    let Some(obj) = msg.get("selectedAccounts").and_then(Value::as_object) else {
        return selected;
    };
    for provider in ["claude", "codex", "antigravity"] {
        let Some(id) = obj.get(provider).and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if !id.is_empty() && id.len() <= 128 {
            selected.insert(provider.to_owned(), id.to_owned());
        }
    }
    selected
}

fn dispatch_agent_send(accounts: &Arc<AccountManager>, msg: &Value) {
    let req_id = str_field(msg, "reqId");
    let gomind_mcp = match accounts::parse_gomind_mcp(msg, false) {
        Ok(mcp) => mcp,
        Err(err) => {
            send(&json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": err }));
            return;
        }
    };
    let gomind_mcp_url = match accounts::parse_gomind_mcp_url(msg, false) {
        Ok(url) => url.or_else(|| gomind_mcp.as_ref().map(|m| m.url.clone())),
        Err(err) => {
            send(&json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": err }));
            return;
        }
    };
    handle_agent_send(
        Arc::clone(accounts),
        req_id,
        sessions::AgentSend {
            prompt_suggestions: msg["promptSuggestions"] == true,
            reasoning_effort: msg.get("reasoningEffort").cloned(),
            effort_from_default: msg.get("effortFromDefault").cloned(),
            images: msg.get("images").cloned(),
            owner_user_id: str_field(msg, "ownerUserId"),
            session_id: str_field(msg, "sessionId"),
            text: str_field(msg, "text"),
            gomind_mcp,
            gomind_mcp_url,
            selected_accounts: parse_selected_accounts(msg),
            auto_recheck: msg
                .get("autoRecheck")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        },
    );
}

fn parse_resume_recovery(
    msg: &Value,
) -> Result<Option<Option<autopilot::AutopilotRecoveryPlan>>, String> {
    if !msg
        .get("hasRecoveryUpdate")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Ok(None);
    }
    match msg.get("recovery") {
        None | Some(Value::Null) => Ok(Some(None)),
        Some(raw) => serde_json::from_value::<autopilot::AutopilotRecoveryPlan>(raw.clone())
            .map(|plan| Some(Some(plan)))
            .map_err(|err| format!("Invalid autopilot recovery configuration: {err}")),
    }
}

fn dispatch_autopilot_command(
    cmd_type: &str,
    msg: &Value,
    accounts: &Arc<AccountManager>,
    subs: &mut HashMap<String, SubHandle>,
) {
    match cmd_type {
        "autopilot_codex_models" | "provider_models" => {
            let provider = if cmd_type == "autopilot_codex_models" {
                "codex".to_owned()
            } else {
                str_field(msg, "provider")
            };
            autopilot::catalog::list_models(
                Arc::clone(accounts),
                str_field(msg, "reqId"),
                str_field(msg, "ownerUserId"),
                str_field(msg, "accountId"),
                provider,
                msg.get("model").cloned(),
            );
        }
        "autopilot_env_get" => {
            autopilot::env::handle_get(str_field(msg, "reqId"), str_field(msg, "repoRoot"));
        }
        "autopilot_env_set" => {
            autopilot::env::handle_set(str_field(msg, "reqId"), msg.clone());
        }
        "autopilot_start" => {
            let req_id = str_field(msg, "reqId");
            autopilot::handle_autopilot_start(Arc::clone(accounts), req_id, msg.clone());
        }
        "autopilot_list" => {
            autopilot::handle_autopilot_list(
                str_field(msg, "reqId"),
                str_field(msg, "ownerUserId"),
            );
        }
        "autopilot_stop" => {
            autopilot::handle_autopilot_stop(
                str_field(msg, "reqId"),
                str_field(msg, "ownerUserId"),
                str_field(msg, "runId"),
            );
        }
        "autopilot_resume" => {
            let step_index = msg
                .get("stepIndex")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(usize::MAX);
            let expected_attempt = msg["expectedAttempt"]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(0);
            let gomind_mcp_url = msg
                .get("gomindMcpUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let recovery_update = match parse_resume_recovery(msg) {
                Ok(update) => update,
                Err(error) => {
                    send(&json!({
                        "type": "rpc_result",
                        "reqId": str_field(msg, "reqId"),
                        "ok": false,
                        "error": error,
                    }));
                    return;
                }
            };
            let recovery_account_id = msg
                .get("recoveryAccountId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let task_id = msg
                .get("taskId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let owner_user_name =
                sessions::sanitize_user_name(msg.get("ownerUserName").and_then(Value::as_str));
            autopilot::handle_autopilot_resume(
                Arc::clone(accounts),
                autopilot::AutopilotResumeRequest {
                    req_id: str_field(msg, "reqId"),
                    owner_user_id: str_field(msg, "ownerUserId"),
                    owner_user_name,
                    run_id: str_field(msg, "runId"),
                    mode: str_field(msg, "mode"),
                    step_index,
                    expected_attempt,
                    gomind_mcp_url,
                    recovery_update,
                    recovery_account_id,
                    task_id,
                },
            );
        }
        "autopilot_archive" => {
            autopilot::handle_autopilot_archive(
                str_field(msg, "reqId"),
                str_field(msg, "ownerUserId"),
                str_field(msg, "runId"),
            );
        }
        "subscribe_autopilot" => {
            let sub_id = str_field(msg, "subId");
            let run_id = str_field(msg, "runId");
            let owner_user_id = str_field(msg, "ownerUserId");
            if let Some(old) = subs.remove(&sub_id) {
                old.cancel();
            }
            let stop = Arc::new(AtomicBool::new(false));
            subs.insert(
                sub_id.clone(),
                SubHandle {
                    stop: Arc::clone(&stop),
                    child: Arc::new(Mutex::new(None)),
                    terminal: None,
                },
            );
            autopilot::start_autopilot_sub(sub_id, run_id, owner_user_id, stop);
        }
        _ => {}
    }
}

fn parse_command(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    match serde_json::from_str(trimmed) {
        Ok(v) => Some(v),
        Err(e) => {
            send(&json!({ "type": "error", "message": format!("invalid command: {}", e) }));
            None
        }
    }
}

fn relay_command(raw: &str, mcp_only: bool) -> Option<Value> {
    let mut message = parse_command(raw)?;
    if mcp_only
        && !matches!(
            message["type"].as_str(),
            Some("mcp_login_start" | "mcp_login_input" | "mcp_login_cancel" | "shutdown")
        )
    {
        return None;
    }
    (!shared::handle(&mut message)).then_some(message)
}

fn main() -> std::process::ExitCode {
    autopilot::capture_key();
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).is_some_and(|arg| arg == "--shared-mcp-login") {
        let [_, _, repository, installation] = args.as_slice() else {
            return std::process::ExitCode::from(77);
        };
        if shared::authorize_mcp_bridge(repository, installation).is_none() {
            return std::process::ExitCode::from(77);
        }
        run(true);
        return std::process::ExitCode::SUCCESS;
    }
    if let Some(exit) = cli::entry(&args) {
        return exit;
    }
    if let Some(exit) = shared::entry(&args) {
        return exit;
    }

    if args.get(1).is_some_and(|s| s == cli::DISPATCH) {
        return cli::dispatch();
    }
    if args.len() >= 4 && args[1] == "--worker" {
        // SAFETY: SIG_IGN is the system-provided disposition for the worker’s SIGPIPE.
        unsafe {
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        }
        run_worker(&args[2], &args[3]);
    } else {
        run(false);
    }
    std::process::ExitCode::SUCCESS
}

fn run(mcp_only: bool) {
    // SAFETY: on_signal has the C signal ABI and only stores an atomic flag. SIG_IGN is the SIGPIPE disposition.
    unsafe {
        libc::signal(libc::SIGTERM, on_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGINT, on_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }

    shell_env::start();
    let docker = DockerState::new();
    let accounts = AccountManager::new();
    let mut mcp_login = sessions::mcp_login::Logins::default();
    let host_bridge = (!mcp_only)
        .then(|| host_tools::Bridge::start().ok())
        .flatten();
    let mut subs = HashMap::<String, SubHandle>::new();

    send(&json!({
        "type": "hello",
        "version": RELAY_VERSION,
        "binarySha256": running_binary_sha256(),
        "runtime": "rust",
        "cliFeatures": cli::FEATURES,
        "sharedOwner": shared::owner(),
        "githubApp": shared::owner().is_some(),
        "mcpLogin": true,
        "mcpLoginTerminal": true,
        "detachedPrompts": true,
        "chatImages": true,
        "chatEffort": true,
        "chatEffortDefaults": true,
        "autopilotModels": true,
        "providerModels": true,
        "projectChat": host_bridge.is_some(),
        "agentSandbox": cfg!(target_os = "linux").then_some("bubblewrap"),
        "arch": std::env::consts::ARCH,
        "hostname": get_hostname(),
        "os": os_name(),
        "containerRuntime": docker.runtime_name(),
    }));

    let stdin = io::stdin();
    let mut input = stdin.lock();
    while let Ok(Some(raw)) = protocol::read_command(&mut input) {
        if SHUTDOWN.load(Ordering::SeqCst) {
            break;
        }
        let Some(msg) = relay_command(&raw, mcp_only) else {
            continue;
        };

        let Some(cmd_type) = msg.get("type").and_then(|v| v.as_str()) else {
            continue;
        };

        match cmd_type {
            "ping" => {
                send(&json!({ "type": "pong", "ts": unix_ts_secs() }));
            }
            "configure" => {
                if let Some(secs) = msg.get("pollIntervalSec").and_then(|v| v.as_f64()) {
                    docker.set_poll_interval(secs);
                }
                // Older clients omit diskPath. An explicit null means the repo is unresolved.
                let disk_path = match msg.get("diskPath") {
                    Some(value) => value.as_str(),
                    None => Some("/"),
                };
                docker.configure_monitoring(disk_path);
            }
            "refresh_now" => {
                docker.request_manual_refresh();
            }
            "subscribe_logs" => {
                let sub_id = msg
                    .get("subId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let container_id = msg
                    .get("containerId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let tail = msg
                    .get("tail")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| usize::try_from(v).ok())
                    .unwrap_or(150);
                if let Some(old) = subs.remove(&sub_id) {
                    old.cancel();
                }
                let stop = Arc::new(AtomicBool::new(false));
                let child_slot = Arc::new(Mutex::new(None));
                subs.insert(
                    sub_id.clone(),
                    SubHandle {
                        stop: Arc::clone(&stop),
                        child: Arc::clone(&child_slot),
                        terminal: None,
                    },
                );
                start_logs_stream(
                    Arc::clone(&docker),
                    sub_id,
                    container_id,
                    tail,
                    stop,
                    child_slot,
                );
            }
            "subscribe_terminal" => {
                let sub_id = msg
                    .get("subId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let handle = msg
                    .get("handle")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let mode = msg
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("screen")
                    .to_string();
                if let Some(old) = subs.remove(&sub_id) {
                    old.cancel();
                }
                let stop = Arc::new(AtomicBool::new(false));
                if !is_benri_terminal_handle(&handle) {
                    send(
                        &json!({"type":"terminal_error","subId":sub_id,"error":"Unknown terminal handle."}),
                    );
                    continue;
                }
                cli::jobs::subscribe(
                    sub_id.clone(),
                    handle.clone(),
                    str_field(&msg, "ownerUserId"),
                    Arc::clone(&stop),
                );
                let reader = start_benri_terminal_sub(
                    sub_id.clone(),
                    handle.clone(),
                    mode,
                    Arc::clone(&stop),
                );
                let terminal = TerminalControl { handle, reader };
                subs.insert(
                    sub_id,
                    SubHandle {
                        stop,
                        child: Arc::new(Mutex::new(None)),
                        terminal: Some(terminal),
                    },
                );
            }
            "terminal_input" => {
                let sub_id = msg["subId"].as_str().unwrap_or("");
                let req_id = msg["reqId"].as_str().unwrap_or("").to_owned();
                if let Some(terminal) = subs.get(sub_id).and_then(|sub| sub.terminal.as_ref()) {
                    terminal.write(req_id, &msg["input"]);
                } else {
                    send(&json!({
                        "type": "rpc_result", "reqId": req_id, "ok": false,
                        "error": "This terminal is no longer connected.",
                    }));
                }
            }
            "subscribe_agent" => {
                let sub_id = msg
                    .get("subId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let session_id = msg
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if let Some(old) = subs.remove(&sub_id) {
                    old.cancel();
                }
                if !is_benri_agent_id(&session_id) {
                    send(
                        &json!({"type":"agent_error","subId":sub_id,"error":"Unknown agent session."}),
                    );
                    continue;
                }
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let stop = Arc::new(AtomicBool::new(false));
                subs.insert(
                    sub_id.clone(),
                    SubHandle {
                        stop: Arc::clone(&stop),
                        child: Arc::new(Mutex::new(None)),
                        terminal: None,
                    },
                );
                cli::jobs::subscribe(
                    sub_id.clone(),
                    session_id.clone(),
                    owner_user_id.clone(),
                    Arc::clone(&stop),
                );
                start_benri_agent_sub(
                    sub_id,
                    session_id,
                    owner_user_id,
                    stop,
                    msg["promptSuggestions"] == true,
                    Arc::clone(&accounts),
                );
            }
            "unsubscribe" => {
                let sub_id = msg.get("subId").and_then(|v| v.as_str()).unwrap_or("");
                if let Some(old) = subs.remove(sub_id) {
                    old.cancel();
                }
            }
            "accounts_list" => {
                let req_id = msg
                    .get("reqId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                accounts.handle_list(req_id, owner_user_id);
            }
            "account_usage" => {
                let req_id = msg["reqId"].as_str().unwrap_or("").to_string();
                let owner_user_id = msg["ownerUserId"].as_str().unwrap_or("").to_string();
                let account_ids = msg["accountIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|id| id.as_str().map(String::from))
                    .collect();
                accounts.handle_usage(req_id, owner_user_id, account_ids);
            }
            "account_delete" => {
                let req_id = msg
                    .get("reqId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let acc_id = msg
                    .get("accountId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                accounts.handle_delete(req_id, owner_user_id, acc_id);
            }
            "account_run_prompt" => accounts.handle_run_prompt(&msg),
            "account_prompt_start" => prompt_jobs::handle_start(&accounts, &msg),
            "account_prompt_status" => prompt_jobs::handle_status(&msg),
            "account_stop_rule_prompt" => accounts.stop_rule_prompt(&msg),
            "account_login_start" => {
                let login_id = msg
                    .get("loginId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let provider = msg
                    .get("provider")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let account_id = msg
                    .get("accountId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let auth_mode = msg
                    .get("authMode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                accounts.start_login(login_id, owner_user_id, provider, account_id, auth_mode);
            }
            "account_login_input" => {
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let login_id = msg.get("loginId").and_then(|v| v.as_str()).unwrap_or("");
                let text = msg.get("text").and_then(|v| v.as_str()).unwrap_or("");
                accounts.send_input(owner_user_id, login_id, text);
            }
            "account_login_cancel" => {
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let login_id = msg.get("loginId").and_then(|v| v.as_str()).unwrap_or("");
                accounts.cancel_login(owner_user_id, login_id);
            }
            "benri_jobs_busy" => cli::jobs::busy(&msg),
            "benri_jobs_list" | "benri_job_status" | "benri_job_stop" => cli::jobs::handle(&msg),
            "benri_sessions_list" => {
                let req_id = msg
                    .get("reqId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let active_only = msg
                    .get("activeOnly")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                handle_list_sessions(req_id, owner_user_id, active_only);
            }
            "gomind_auth_sync" => gomind::handle_auth_sync(msg),
            "gomind_auth_get" => gomind::handle_auth_get(msg),
            "gomind_auth_clear" => gomind::handle_auth_clear(msg),
            "mcp_login_start" => mcp_login.start(&msg, Arc::clone(&accounts)),
            "mcp_login_input" | "mcp_login_cancel" => mcp_login.control(&msg),
            "host_tool_result" => {
                if let Some(ref bridge) = host_bridge {
                    bridge.resolve(&msg);
                }
            }
            "benri_agent_start" => dispatch_agent_start(&accounts, &msg),
            "benri_agent_send" => dispatch_agent_send(&accounts, &msg),
            "benri_agent_steer" => {
                let field = |key: &str| {
                    msg.get(key)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned()
                };
                handle_agent_steer(
                    field("reqId"),
                    field("ownerUserId"),
                    field("sessionId"),
                    field("turnId"),
                    field("queueId"),
                );
            }
            "benri_agent_retry" => sessions::rate_limit::handle(msg),
            "benri_agent_stop" => {
                let req_id = msg
                    .get("reqId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let session_id = msg
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                handle_agent_stop(req_id, owner_user_id, session_id);
            }
            "benri_terminal_create" => {
                let req_id = msg
                    .get("reqId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let worktree_path = msg
                    .get("worktreePath")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let title = msg
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let command = msg
                    .get("command")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let cols = msg
                    .get("cols")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u16::try_from(v).ok())
                    .unwrap_or(120);
                let rows = msg
                    .get("rows")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u16::try_from(v).ok())
                    .unwrap_or(36);
                handle_terminal_create(req_id, worktree_path, title, command, cols, rows);
            }
            "benri_terminal_kill" => {
                let req_id = msg
                    .get("reqId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let handle = msg
                    .get("handle")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                handle_terminal_kill(req_id, handle);
            }
            "benri_session_archive" => {
                let req_id = msg
                    .get("reqId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let id = msg
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let if_idle = msg.get("ifIdle").and_then(|v| v.as_bool()).unwrap_or(false);
                handle_session_archive(req_id, owner_user_id, id, if_idle);
            }
            "benri_session_delete" => {
                let req_id = msg
                    .get("reqId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let owner_user_id = msg
                    .get("ownerUserId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let id = msg
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                handle_session_delete(req_id, owner_user_id, id);
            }
            "shutdown" => {
                SHUTDOWN.store(true, Ordering::SeqCst);
                break;
            }
            other => {
                dispatch_autopilot_command(other, &msg, &accounts, &mut subs);
            }
        }
    }

    SHUTDOWN.store(true, Ordering::SeqCst);
    drop(host_bridge);
    mcp_login.shutdown();
    for (_, sub) in subs.drain() {
        sub.cancel();
    }
    accounts.cancel_all();
    shared::disconnect();
}
