mod accounts;
mod autopilot;
mod claude_usage;
mod cli;
mod docker;
mod orca;
mod protocol;
mod pty;
mod sessions;
mod shared;
mod shell_env;
mod usage;

use crate::accounts::AccountManager;
use crate::docker::{start_logs_stream, DockerState};
use crate::orca::{start_agent_sub, start_terminal_sub, TerminalControl};
use crate::protocol::{
    detect_orca_binary, get_hostname, os_name, send, unix_ts_secs, RELAY_VERSION, SHUTDOWN,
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
use std::thread;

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

fn dispatch_autopilot_command(
    cmd_type: &str,
    msg: &Value,
    accounts: &Arc<AccountManager>,
    subs: &mut HashMap<String, SubHandle>,
) {
    match cmd_type {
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
            autopilot::handle_autopilot_resume(
                Arc::clone(accounts),
                str_field(msg, "reqId"),
                str_field(msg, "ownerUserId"),
                str_field(msg, "runId"),
                str_field(msg, "mode"),
                step_index,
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
    let mut subs = HashMap::<String, SubHandle>::new();

    send(&json!({
        "type": "hello",
        "version": RELAY_VERSION,
        "runtime": "rust",
        "cliFeatures": cli::FEATURES,
        "sharedOwner": shared::owner(),
        "githubApp": shared::owner().is_some(),
        "mcpLogin": true,
        "mcpLoginTerminal": true,
        "arch": std::env::consts::ARCH,
        "hostname": get_hostname(),
        "os": os_name(),
        "containerRuntime": docker.runtime_name(),
        "orcaBinary": detect_orca_binary(""),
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
                let d = Arc::clone(&docker);
                thread::spawn(move || d.push_host_containers(true, "manual"));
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
                let binary_path = msg
                    .get("orcaBinaryPath")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let interval_ms = msg
                    .get("intervalMs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(800);
                if let Some(old) = subs.remove(&sub_id) {
                    old.cancel();
                }
                let stop = Arc::new(AtomicBool::new(false));
                let terminal = if is_benri_terminal_handle(&handle) {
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
                    TerminalControl::benri(handle, reader)
                } else {
                    start_terminal_sub(
                        sub_id.clone(),
                        handle,
                        mode,
                        binary_path,
                        interval_ms,
                        Arc::clone(&stop),
                    )
                };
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
                let binary_path = msg
                    .get("orcaBinaryPath")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let interval_ms = msg
                    .get("intervalMs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1000);
                if let Some(old) = subs.remove(&sub_id) {
                    old.cancel();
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
                if is_benri_agent_id(&session_id) {
                    cli::jobs::subscribe(
                        sub_id.clone(),
                        session_id.clone(),
                        owner_user_id.clone(),
                        Arc::clone(&stop),
                    );
                    start_benri_agent_sub(sub_id, session_id, owner_user_id, stop);
                } else {
                    start_agent_sub(sub_id, session_id, binary_path, interval_ms, stop);
                }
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
            "account_run_prompt" => {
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
                let cwd = msg
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let prompt = msg
                    .get("prompt")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let timeout_sec = msg
                    .get("timeoutSec")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(120);
                accounts.handle_run_prompt(req_id, owner_user_id, acc_id, cwd, prompt, timeout_sec);
            }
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
            "mcp_login_start" => mcp_login.start(&msg, Arc::clone(&accounts)),
            "mcp_login_input" | "mcp_login_cancel" => mcp_login.control(&msg),
            "benri_agent_start" => {
                let field = |key: &str| {
                    msg.get(key)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned()
                };
                let request = sessions::AgentStart {
                    owner_user_id: field("ownerUserId"),
                    account_id: field("accountId"),
                    provider: field("provider"),
                    worktree_path: field("worktreePath"),
                    title: field("title"),
                    prompt: field("prompt"),
                };
                handle_agent_start(Arc::clone(&accounts), field("reqId"), request);
            }
            "benri_agent_send" => {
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
                let text = msg
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                handle_agent_send(
                    Arc::clone(&accounts),
                    req_id,
                    owner_user_id,
                    session_id,
                    text,
                );
            }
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
    mcp_login.shutdown();
    for (_, sub) in subs.drain() {
        sub.cancel();
    }
    accounts.cancel_all();
    shared::disconnect();
}
