//! One endpoint per agent turn, terminal or nested job. The CLI only knows
//! a random endpoint and a capability. The worker supplies all authority.
use super::{context::Scope, transport, DISPATCH};
use crate::protocol::{augmented_path, random_hex, sha256_hex};
use crate::sessions::{ensure_socket_dir, term_socket_dir, SessionMeta};
use crate::shared::{self, transport::peer_uid};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::fs::symlink;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

pub const SCOPE: &str = "BENRI_CLI_SCOPE";
pub const SOCKET: &str = "BENRI_CLI_SOCKET";
pub const KEY: &str = "BENRI_CLI_KEY";
const RESERVED: [&str; 12] = [
    SCOPE,
    SOCKET,
    KEY,
    shared::CONTEXT,
    "BENRI_CLI_COMMAND",
    "BENRI_SESSION_ID",
    "BENRI_AUTOPILOT_RUN_ID",
    "BENRI_AUTOPILOT_STEP_INDEX",
    "BENRI_AUTOPILOT_ATTEMPT",
    "BENRI_JOB_ID",
    "BENRI_WORKTREE_PATH",
    "BENRI_CLI_DISABLED",
];

pub(crate) struct Endpoint {
    stop: Arc<AtomicBool>,
    path: PathBuf,
    key: String,
    listener: Option<thread::JoinHandle<()>>,
    owned_temp: Option<PathBuf>,
}

impl Endpoint {
    pub(crate) fn socket_path(&self) -> &std::path::Path {
        &self.path
    }

    // Linux already exposes this one turn's TMPDIR inside Bubblewrap. On
    // macOS create it lazily and give it the same endpoint lifetime.
    pub(crate) fn image_dir(&mut self, meta: &SessionMeta) -> io::Result<&std::path::Path> {
        if self.owned_temp.is_none() && cfg!(target_os = "macos") {
            let dir = turn_temp(meta.turn_id.as_deref().ok_or(io::ErrorKind::InvalidInput)?)?;
            fs::create_dir(&dir)?;
            self.owned_temp = Some(dir);
        }
        self.owned_temp
            .as_deref()
            .ok_or(io::ErrorKind::NotFound.into())
    }

    pub(crate) fn key(&self) -> &str {
        &self.key
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = fs::remove_file(&self.path);
        if let Some(handle) = self.listener.take() {
            handle.thread().unpark();
            let _ = handle.join();
        }
        if let Some(dir) = self.owned_temp.take() {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

pub(super) fn same_user(stream: &UnixStream) -> io::Result<()> {
    // SAFETY: geteuid only queries the current process.
    if peer_uid(stream)? != unsafe { libc::geteuid() } {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

// The dispatcher supervises its own child even when a session is forcibly
// killed. It checks the session and control files until the child is reaped.
fn serve(
    socket: &UnixStream,
    mut cmd: Command,
    scope: &Scope,
    fallback_token: Option<&str>,
) -> io::Result<()> {
    cmd.arg(DISPATCH)
        .env(SCOPE, serde_json::to_string(scope)?)
        .stdin(Stdio::from(OwnedFd::from(socket.try_clone()?)))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    if let Some(token) = fallback_token {
        cmd.env(crate::accounts::GOMIND_MCP_TOKEN_ENV, token);
    }
    cmd.spawn()?.wait()?;
    Ok(())
}

pub(crate) fn serve_shell(
    socket: &UnixStream,
    cmd: Command,
    project: &str,
    workspace: &str,
    owner: String,
) -> io::Result<()> {
    serve(socket, cmd, &Scope::shell(project, workspace, owner), None)
}

fn authorize(
    mut socket: UnixStream,
    scope: &Scope,
    key: &str,
    fallback_token: Option<&str>,
) -> io::Result<()> {
    same_user(&socket)?;
    // BSD may inherit the listener’s non-blocking mode on accept.
    socket.set_nonblocking(false)?;
    socket.set_read_timeout(Some(Duration::from_secs(3)))?;
    let mut token = [0; 64];
    socket.read_exact(&mut token)?;
    if token != key.as_bytes() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    socket.set_read_timeout(None)?;
    serve(
        &socket,
        Command::new(crate::protocol::relay_exe()?),
        scope,
        fallback_token,
    )
}

fn listen(
    listener: UnixListener,
    scope: Scope,
    key: String,
    fallback_token: Option<String>,
    stop: Arc<AtomicBool>,
) {
    let mut calls = Vec::new();
    while !stop.load(Ordering::Acquire) {
        let Ok((socket, _)) = listener.accept() else {
            thread::park_timeout(Duration::from_millis(40));
            continue;
        };
        calls.retain(|t: &thread::JoinHandle<()>| !t.is_finished());
        if calls.len() >= 64 {
            continue;
        }
        let (scope, key, fallback_token) = (scope.clone(), key.clone(), fallback_token.clone());
        if let Ok(handle) = thread::Builder::new().spawn(move || {
            let _ = authorize(socket, &scope, &key, fallback_token.as_deref());
        }) {
            calls.push(handle)
        }
    }
}

pub(crate) fn command_path() -> io::Result<PathBuf> {
    let exe = crate::protocol::relay_disk_exe()?;
    let key = sha256_hex(exe.as_os_str().as_encoded_bytes());
    let bin = term_socket_dir().join(format!("cli-{}", &key[..16]));
    fs::create_dir_all(&bin)?;
    let link = bin.join("benri");
    match symlink(&exe, &link) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && fs::read_link(&link)? == exe => {}
        Err(e) => return Err(e),
    }
    Ok(link)
}

fn turn_temp(turn: &str) -> io::Result<PathBuf> {
    if turn.len() != 32 || !turn.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(term_socket_dir().join(format!("tmp-{turn}")))
}

// A killed worker doesn't run the endpoint's Drop implementation.
pub(crate) fn cleanup_turn(meta: &SessionMeta) {
    if meta.kind == "agent" {
        if let Some(turn) = meta.turn_id.as_deref() {
            if cfg!(target_os = "linux") {
                crate::gomind::cleanup_antigravity_overlay(turn);
            }
            if let Ok(dir) = turn_temp(turn) {
                if ensure_socket_dir().is_ok() {
                    let _ = fs::remove_dir_all(dir);
                }
            }
        }
    }
}

fn open(
    scope: Scope,
    env: &mut HashMap<String, String>,
    fallback_token: Option<String>,
) -> io::Result<Endpoint> {
    ensure_socket_dir().map_err(io::Error::other)?;
    let link = command_path()?;
    let dir = link.parent().ok_or(io::ErrorKind::NotFound)?;
    let path = term_socket_dir().join(format!("cli-{}.sock", random_hex(16)));
    let mut random = [0; 32];
    fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    let key = sha256_hex(&random);
    let listener = UnixListener::bind(&path)?;
    listener.set_nonblocking(true)?;
    env.insert(
        "PATH".into(),
        format!("{}:{}", dir.display(), augmented_path()),
    );
    env.insert(
        "BENRI_CLI_COMMAND".into(),
        link.to_string_lossy().into_owned(),
    );
    env.insert(SOCKET.into(), path.to_string_lossy().into_owned());
    env.insert(KEY.into(), key.clone());
    env.insert("BENRI_WORKTREE_PATH".into(), scope.workspace.clone());
    if let Some(id) = &scope.session {
        env.insert("BENRI_SESSION_ID".into(), id.clone());
    }
    if let Some(id) = &scope.parent_job {
        env.insert("BENRI_JOB_ID".into(), id.clone());
    }
    if let Some(tag) = &scope.tag {
        env.insert("BENRI_AUTOPILOT_RUN_ID".into(), tag.run_id.clone());
        env.insert(
            "BENRI_AUTOPILOT_STEP_INDEX".into(),
            tag.step_index.to_string(),
        );
        env.insert("BENRI_AUTOPILOT_ATTEMPT".into(), tag.attempt.to_string());
    }
    let stop = Arc::new(AtomicBool::new(false));
    let mut endpoint = Endpoint {
        stop: stop.clone(),
        path,
        key: key.clone(),
        listener: None,
        owned_temp: None,
    };
    // A skill and its CLI jobs run in separate mount namespaces. Let them
    // exchange temporary files for this turn without sharing the host's /tmp.
    if let Some(turn) = scope.turn.as_deref().filter(|_| cfg!(target_os = "linux")) {
        let dir = turn_temp(turn)?;
        if scope.parent_job.is_none() {
            fs::create_dir(&dir)?;
            endpoint.owned_temp = Some(dir.clone());
        }
        env.insert("TMPDIR".into(), dir.to_string_lossy().into_owned());
    }
    endpoint.listener = Some(
        thread::Builder::new().spawn(move || listen(listener, scope, key, fallback_token, stop))?,
    );
    Ok(endpoint)
}

pub(super) fn bind_job(cmd: &mut Command, scope: Scope) -> io::Result<Endpoint> {
    let mut env = HashMap::new();
    let endpoint = open(scope, &mut env, None)?;
    clean(cmd);
    cmd.envs(env);
    Ok(endpoint)
}

fn clean(cmd: &mut Command) {
    for k in RESERVED {
        cmd.env_remove(k);
    }
}

pub(crate) fn open_agent_endpoint(
    meta: &SessionMeta,
    eval_only: bool,
    fallback_token: Option<String>,
) -> io::Result<Option<(Endpoint, HashMap<String, String>)>> {
    if eval_only || meta.autopilot.as_ref().is_some_and(|t| t.role != "step") {
        return Ok(None);
    }
    let mut env = HashMap::new();
    let endpoint = open(Scope::managed(meta), &mut env, fallback_token)?;
    Ok(Some((endpoint, env)))
}

pub(crate) fn apply_agent_endpoint(cmd: &mut Command, env: Option<&HashMap<String, String>>) {
    clean(cmd);
    if let Some(vars) = env {
        cmd.envs(vars);
    } else {
        cmd.env("BENRI_CLI_DISABLED", "1");
    }
}

pub(crate) fn bind_gomind_prompt(
    cmd: &mut Command,
    owner: &str,
    workspace: &str,
    gomind_mcp_url: String,
    fallback_token: Option<String>,
) -> io::Result<Endpoint> {
    let mut env = HashMap::new();
    let endpoint = open(
        Scope::prompt(owner, workspace, gomind_mcp_url),
        &mut env,
        fallback_token,
    )?;
    clean(cmd);
    for key in ["BENRI_CLI_COMMAND", SOCKET, KEY] {
        if let Some(val) = env.get(key) {
            cmd.env(key, val);
        }
    }
    Ok(endpoint)
}

pub(crate) fn bind_terminal(meta: &SessionMeta) -> io::Result<(Endpoint, HashMap<String, String>)> {
    let mut env = std::env::vars().collect::<HashMap<_, _>>();
    for k in RESERVED {
        env.remove(k);
    }
    let endpoint = open(Scope::managed(meta), &mut env, None)?;
    Ok((endpoint, env))
}

pub(super) fn connect() -> super::Result<UnixStream> {
    if std::env::var_os("BENRI_CLI_DISABLED").is_some() {
        return Err(super::Error::Denied);
    }
    if RESERVED.iter().any(|k| std::env::var_os(k).is_some()) {
        let path = std::env::var_os(SOCKET).ok_or(super::Error::Stale)?;
        let key = std::env::var(KEY).map_err(|_| super::Error::Stale)?;
        let mut stream = UnixStream::connect(path).map_err(|_| super::Error::Stale)?;
        same_user(&stream).map_err(|_| super::Error::Denied)?;
        stream.set_write_timeout(Some(transport::TIMEOUT))?;
        stream.write_all(key.as_bytes())?;
        return Ok(stream);
    }
    Err(super::Error::Unavailable)
}
