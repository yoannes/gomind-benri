//! Claude's SSH sign-in requires a TTY. Keep it separate from detached terminals:
//! a redirect can be echoed by the CLI and must never enter session history.
mod terminal;

use super::{
    apply_account_env, events_path, is_benri_agent_id, is_session_read_only_for, read_meta,
    session_dir_for, validate_worktree_path, McpSnapshotEvent, SessionMeta,
};
use crate::accounts::AccountManager;
use crate::protocol::{augmented_path, send, strip_ansi, which, SHUTDOWN};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(crate) struct Logins {
    active: Option<Job>,
}

struct Job {
    id: String,
    owner: String,
    stop: Arc<AtomicBool>,
    input: mpsc::SyncSender<Input>,
    terminal: bool,
    redirect_sent: bool,
    worker: thread::JoinHandle<()>,
}

enum Input {
    Redirect(String),
    Terminal(terminal::Input),
}

fn reply(request: &Value, code: &str) {
    send(&json!({"type":"rpc_result","reqId":request["reqId"],"ok":true,"result":{"code":code}}));
}

impl Logins {
    pub(crate) fn start(&mut self, msg: &Value, accounts: Arc<AccountManager>) {
        if self
            .active
            .as_ref()
            .is_some_and(|job| !job.worker.is_finished())
        {
            return reply(msg, "busy");
        }
        self.shutdown();
        let id = crate::str_field(msg, "loginId");
        let owner = crate::str_field(msg, "ownerUserId");
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) || !msg["reqId"].is_string()
        {
            return reply(msg, "invalid");
        }
        let terminal = msg["mode"] == "terminal";
        let (tx, rx) = mpsc::sync_channel(32);
        let stop = Arc::new(AtomicBool::new(false));
        let cancel = Arc::clone(&stop);
        let request = msg.clone();
        let worker = thread::spawn(move || {
            let result = login(&request, &accounts, &cancel, rx);
            reply(&request, result.err().unwrap_or("completed"));
        });
        self.active = Some(Job {
            id,
            owner,
            stop,
            input: tx,
            terminal,
            redirect_sent: false,
            worker,
        });
    }

    pub(crate) fn control(&mut self, msg: &Value) {
        let Some(job) = self.active.as_mut() else {
            return;
        };
        if msg["loginId"] != job.id || msg["ownerUserId"] != job.owner {
            return;
        }
        if msg["type"] == "mcp_login_cancel" {
            job.stop.store(true, Ordering::Release);
            return;
        }
        if job.terminal {
            if let Some(input) = terminal::Input::parse(&msg["input"]) {
                if job.input.try_send(Input::Terminal(input)).is_err() {
                    job.stop.store(true, Ordering::Release);
                }
            }
        } else if let Some(url) = msg["redirect"]
            .as_str()
            .filter(|url| !job.redirect_sent && valid_redirect(url))
        {
            job.redirect_sent = job.input.try_send(Input::Redirect(url.to_owned())).is_ok();
        }
    }

    pub(crate) fn shutdown(&mut self) {
        if let Some(job) = self.active.take() {
            job.stop.store(true, Ordering::Release);
            let _ = job.worker.join();
        }
    }
}

fn valid_redirect(url: &str) -> bool {
    let Some((port, query)) = url
        .strip_prefix("http://localhost:")
        .or_else(|| url.strip_prefix("http://127.0.0.1:"))
        .and_then(|s| s.split_once("/callback?"))
    else {
        return false;
    };
    url.len() <= 2048
        && url.bytes().all(|b| b.is_ascii_graphic())
        && port.parse::<u16>().is_ok_and(|p| p >= 1024)
        && query.starts_with("code=")
        && query.contains("&state=")
}

fn permitted(meta: &SessionMeta, request: &Value) -> bool {
    let owner = crate::str_field(request, "ownerUserId");
    meta.kind == "agent"
        && meta.provider.as_deref() == Some("claude")
        && request["sessionId"] == meta.id
        && request["worktreePath"] == meta.worktree_path
        && !meta.archived
        && !is_session_read_only_for(meta, &owner)
        && meta.owner_user_id.as_ref().is_none_or(|id| id == &owner)
        && meta
            .autopilot
            .as_ref()
            .is_none_or(|tag| tag.role != "evaluator")
}

// Scan a bounded tail. If the last status has rolled out, ask for another /mcp.
fn needs_login(dir: &Path, name: &str) -> Option<bool> {
    const LIMIT: u64 = 1024 * 1024;
    let mut file = File::open(events_path(dir)).ok()?;
    let offset = file.metadata().ok()?.len().saturating_sub(LIMIT);
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut tail = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut tail).ok()?;
    let mut lines = tail.split(|b| *b == b'\n');
    if offset > 0 {
        lines.next();
    }
    let snapshot = lines
        .rev()
        .filter_map(|line| serde_json::from_slice::<McpSnapshotEvent>(line).ok())
        .find(|s| s.kind == "mcp")?;
    let mut matches = snapshot.servers.iter().filter(|server| server.name == name);
    Some(matches.next()?.status == "needs-auth" && matches.next().is_none())
}

fn login_target(request: &Value) -> Result<SessionMeta, &'static str> {
    if crate::shared::revoked() {
        return Err("unavailable");
    }
    let session = crate::str_field(request, "sessionId");
    let name = crate::str_field(request, "server");
    if !is_benri_agent_id(&session)
        || name.trim().is_empty()
        // The transcript clips names at the field limit. Never authenticate a
        // different server whose complete name happens to equal that prefix.
        || name.chars().count() >= super::transcript::MAX_MCP_FIELD_CHARS
        || name.chars().any(char::is_control)
    {
        return Err("invalid");
    }
    let dir = session_dir_for(&session).map_err(|_| "unavailable")?;
    let meta = read_meta(&dir)
        .filter(|m| permitted(m, request))
        .ok_or("unavailable")?;
    if needs_login(&dir, &name) != Some(true) {
        return Err("stale");
    }
    let path = validate_worktree_path(&meta.worktree_path).map_err(|_| "unavailable")?;
    crate::shared::check_workspace(&path).map_err(|_| "unavailable")?;
    Ok(meta)
}

fn login_env(
    meta: &SessionMeta,
    accounts: &AccountManager,
) -> Result<std::collections::HashMap<String, Option<String>>, &'static str> {
    accounts
        .resolve_account_env(
            meta.owner_user_id.as_deref().unwrap_or(""),
            "claude",
            meta.account_id.as_deref().unwrap_or(""),
        )
        .map_err(|_| "account")
}

fn login_command(
    request: &Value,
    meta: &SessionMeta,
    accounts: &AccountManager,
) -> Result<Command, &'static str> {
    let env = login_env(meta, accounts)?;
    let name = crate::str_field(request, "server");
    let mut cmd = Command::new(which("claude").ok_or("cli")?);
    crate::shell_env::apply(&mut cmd);
    cmd.current_dir(&meta.worktree_path)
        .env("PATH", augmented_path());
    apply_account_env(&mut cmd, &env);
    cmd.env("BROWSER", "false");
    if request["mode"] == "terminal" {
        cmd.env("TERM", "xterm-256color").arg("/mcp");
    } else {
        cmd.args(["mcp", "login", "--no-browser", "--", &name]);
    }
    Ok(cmd)
}

// Claude only requires isatty. It can use an ordinary owned Child and the same
// process group as the relay so shared-mode disconnects also terminate it.
fn spawn(cmd: &mut Command, is_terminal: bool) -> std::io::Result<(Child, File)> {
    let (fd, name) = crate::pty::open_master().map_err(std::io::Error::other)?;
    // SAFETY: open_master transfers a fresh, owned descriptor to this caller.
    // try_clone sets close-on-exec, then the original descriptor is dropped.
    let master = unsafe { File::from_raw_fd(fd) }.try_clone()?;
    let slave = File::options()
        .read(true)
        .write(true)
        .open(std::ffi::OsStr::from_bytes(name.as_bytes()))?;
    cmd.stdin(slave.try_clone()?)
        .stdout(slave.try_clone()?)
        .stderr(slave);
    if is_terminal {
        terminal::configure(cmd, &master)?;
    }
    Ok((cmd.spawn()?, master))
}

fn login(
    request: &Value,
    accounts: &AccountManager,
    stop: &AtomicBool,
    input: mpsc::Receiver<Input>,
) -> Result<(), &'static str> {
    crate::shell_env::wait();
    let meta = login_target(request)?;
    let mut command = login_command(request, &meta, accounts)?;
    if stop.load(Ordering::Acquire) || SHUTDOWN.load(Ordering::Acquire) {
        return Err("canceled");
    }
    let is_terminal = request["mode"] == "terminal";
    let (mut child, mut master) = spawn(&mut command, is_terminal).map_err(|_| "cli")?;
    drop(command);
    let recheck = || {
        let current = login_target(request)?;
        if current.account_id != meta.account_id || current.owner_user_id != meta.owner_user_id {
            return Err("unavailable");
        }
        if !is_terminal {
            login_env(&current, accounts)?;
        }
        if stop.load(Ordering::Acquire) || SHUTDOWN.load(Ordering::Acquire) {
            return Err("canceled");
        }
        Ok(())
    };
    let result = if is_terminal {
        terminal::run(request, &mut child, &mut master, stop, input, recheck)
    } else {
        interact(request, &mut child, &mut master, stop, input, recheck)
    };
    drop(master);
    let _ = child.kill();
    let _ = child.wait();
    result
}

fn authorization_url(output: &[u8]) -> Option<String> {
    let clean = strip_ansi(&String::from_utf8_lossy(output));
    clean
        .split_inclusive('\n')
        .filter(|line| line.ends_with('\n'))
        .map(str::trim)
        .find(|line| line.starts_with("https://") && !line.contains(char::is_whitespace))
        .map(str::to_owned)
}

fn interact(
    request: &Value,
    child: &mut Child,
    master: &mut File,
    stop: &AtomicBool,
    input: mpsc::Receiver<Input>,
    recheck: impl Fn() -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let mut output = Vec::new();
    let mut sent = false;
    let mut buf = [0; 4096];
    let deadline = Instant::now() + Duration::from_secs(300);
    while !stop.load(Ordering::Acquire) && !SHUTDOWN.load(Ordering::Acquire) {
        if Instant::now() >= deadline {
            return Err("timeout");
        }
        if crate::pty::readable(master.as_raw_fd(), 100) {
            let n = master.read(&mut buf).unwrap_or(0);
            if !sent {
                output.extend_from_slice(&buf[..n]);
                if output.len() > 65536 {
                    return Err("cli");
                }
                if let Some(url) = authorization_url(&output) {
                    send(&json!({"type":"mcp_login_url","loginId":request["loginId"],"url":url}));
                    sent = true;
                }
            }
        }
        if sent {
            if let Ok(Input::Redirect(redirect)) = input.try_recv() {
                recheck()?;
                write!(master, "{redirect}\r").map_err(|_| "failed")?;
            }
        }
        if let Some(status) = child.try_wait().map_err(|_| "failed")? {
            return if status.success() {
                Ok(())
            } else if sent {
                Err("failed")
            } else {
                Err("cli")
            };
        }
    }
    Err("canceled")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_for_a_complete_visible_link_and_discards_terminal_escapes() {
        let output = b"Visit this URL to authorize:\r\n  \x1b]8;;https://ignored.test\x07https://example.test/oauth?state=abc\x1b]8;;\x07\r\n";
        assert_eq!(authorization_url(&output[..output.len() - 1]), None);
        assert_eq!(
            authorization_url(output).as_deref(),
            Some("https://example.test/oauth?state=abc")
        );
        assert_eq!(
            authorization_url(b"error https://example.test/oops\n"),
            None
        );
        assert_eq!(authorization_url(b"file:///tmp/test\n"), None);
    }

    #[test]
    fn only_delivers_a_single_loopback_line_to_the_matching_attempt_and_owner() {
        let (tx, rx) = mpsc::sync_channel(1);
        let stop = Arc::new(AtomicBool::new(false));
        let mut logins = Logins {
            active: Some(Job {
                id: "attempt".into(),
                owner: "owner".into(),
                stop: Arc::clone(&stop),
                input: tx,
                terminal: false,
                redirect_sent: false,
                worker: thread::spawn(|| {}),
            }),
        };
        let redirect = "http://localhost:52000/callback?code=sample&state=example";
        let input = json!({"type":"mcp_login_input", "ownerUserId":"owner", "loginId":"attempt", "redirect":redirect});
        for (key, value) in [
            ("ownerUserId", "someone-else"),
            ("loginId", "stale"),
            (
                "redirect",
                "http://example.test:5555/callback?code=c&state=s",
            ),
            (
                "redirect",
                "http://localhost:52000/callback?code=x&state=s\rnext",
            ),
        ] {
            let mut wrong = input.clone();
            wrong[key] = json!(value);
            logins.control(&wrong);
            assert!(rx.try_recv().is_err());
        }
        logins.control(&input);
        logins.control(&input);
        assert!(matches!(rx.try_recv(), Ok(Input::Redirect(url)) if url == redirect));
        assert!(rx.try_recv().is_err());
        logins
            .control(&json!({"type":"mcp_login_cancel","ownerUserId":"other","loginId":"attempt"}));
        assert!(!stop.load(Ordering::Acquire));
        logins.shutdown();
        assert!(stop.load(Ordering::Acquire));
    }
}
