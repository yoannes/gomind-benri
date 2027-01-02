use super::{args::Launch, context::Scope, endpoint, jobs::Lease, transport, Error, Result};
use crate::autopilot::preflight::workspace_identity;
use crate::shared::transport::{pump, read_bytes, BLOCK, ERR, OUT};
use std::io::{self, Write};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

fn command(scope: &Scope, job: &Launch) -> Result<Command> {
    let mut cmd = Command::new(&job.argv[0]);
    cmd.args(&job.argv[1..]).current_dir(&scope.workspace);
    crate::shell_env::apply(&mut cmd);
    if let Some(provider) = &scope.provider {
        let vars = crate::accounts::AccountManager::new()
            .resolve_account_env(
                &scope.owner,
                provider,
                scope.account.as_deref().unwrap_or(""),
            )
            .map_err(|_| Error::Denied)?;
        crate::sessions::apply_account_env(&mut cmd, &vars);
    }
    Ok(cmd)
}

// A quiet job may have no output for hours. An empty output frame detects
// a lost caller on Unix platforms where POLLHUP alone misses a closed peer.
// Never compete with a blocked writer while checking cancellation.
fn disconnected(writer: &Mutex<UnixStream>) -> bool {
    writer
        .try_lock()
        .is_ok_and(|mut socket| crate::shared::transport::frame(&mut socket, OUT, &[]).is_err())
}

// Keep the leader unreaped until all signals have been sent. Even if a
// command exits first, its PID cannot be reused for an unrelated group.
fn exited(child: &Child) -> io::Result<bool> {
    // SAFETY: zero is a valid initial siginfo_t. waitid fills it on success.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    // SAFETY: the child belongs to this process. WNOWAIT leaves reaping
    // exclusively to Child::wait, and info is writable for the entire call.
    let rc = unsafe {
        libc::waitid(
            libc::P_PID,
            child.id(),
            &raw mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: after successful waitid the child PID is defined or zero.
    Ok(unsafe { info.si_pid() } != 0)
}

fn signal(child: &Child, sig: i32) {
    if let Ok(pid) = i32::try_from(child.id()) {
        if pid > 1 {
            // SAFETY: process_group(0) made this live, unreaped child group
            // leader. Never signal the inherited group or a PID from storage.
            unsafe {
                libc::kill(-pid, sig);
            }
        }
    }
}

fn supervise(
    scope: &Scope,
    lease: &mut Lease,
    writer: &Mutex<UnixStream>,
    child: &mut Child,
) -> (Option<ExitStatus>, Option<&'static str>) {
    let reason = loop {
        if disconnected(writer) {
            break Some("Caller disconnected");
        }
        if scope.active_job().is_err() {
            break Some("Session ended or access revoked");
        }
        if !lease.running(scope) {
            break Some("Stop requested or parent ended");
        }
        lease.sample();
        match exited(child) {
            Ok(true) => break None,
            Ok(false) => thread::sleep(Duration::from_millis(120)),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break Some("Could not verify child state"),
        }
    };
    if reason.is_some() {
        signal(child, libc::SIGTERM);
        thread::sleep(Duration::from_millis(400));
    }
    signal(child, libc::SIGKILL);
    (child.wait().ok(), reason)
}

fn stdin(mut socket: UnixStream, mut input: ChildStdin) -> io::Result<()> {
    loop {
        let bytes = read_bytes(&mut socket, BLOCK)?;
        if bytes.is_empty() {
            return Ok(());
        }
        input.write_all(&bytes)?;
    }
}

fn stream(
    scope: &Scope,
    lease: &mut Lease,
    output: UnixStream,
    input_socket: UnixStream,
    mut child: Child,
) -> Result<u8> {
    let (Some(input), Some(out), Some(err)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        signal(&child, libc::SIGKILL);
        let _ = child.wait();
        lease.finish(None, Some("Could not open job streams"))?;
        return Err(Error::Storage);
    };
    // This dispatcher owns just one foreground invocation. Its stdin reader
    // may still be waiting for a terminal when the command exits.
    let writer = Arc::new(Mutex::new(output));
    let stdout = Arc::clone(&writer);
    let stderr = Arc::clone(&writer);
    let streams = (
        thread::Builder::new().spawn(move || stdin(input_socket, input)),
        thread::Builder::new().spawn(move || pump(out, &stdout, OUT)),
        thread::Builder::new().spawn(move || pump(err, &stderr, ERR)),
    );
    let (Ok(_input), Ok(stdout), Ok(stderr)) = streams else {
        signal(&child, libc::SIGKILL);
        lease.finish(child.wait().ok(), Some("Could not start job streams"))?;
        return Err(Error::Storage);
    };
    let (status, reason) = supervise(scope, lease, &writer, &mut child);
    // A subprocess can leave the group and hold a pipe open indefinitely.
    // Only send the exit frame after both streams have finished cleanly.
    let deadline = Instant::now() + transport::TIMEOUT;
    for stream in [stdout, stderr] {
        while !stream.is_finished() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        if !stream.is_finished() || !matches!(stream.join(), Ok(Ok(()))) {
            lease.finish(status, reason.or(Some("Output stream lost")))?;
            return Err(Error::Unknown);
        }
    }
    lease.finish(status, reason)?;
    if reason.is_some() {
        return Ok(130);
    }
    let result = status.ok_or(Error::Unknown)?;
    let code = result
        .code()
        .unwrap_or_else(|| 128 + result.signal().unwrap_or(0));
    Ok(u8::try_from(code).unwrap_or(125))
}

// Capture the workspace before publishing a queued job. A path can be reused
// or checked out on another branch while a suite waits for capacity.
struct Workspace {
    dir: std::fs::File,
    identity: Option<String>,
}

impl Workspace {
    fn capture(scope: &Scope) -> Result<Self> {
        Ok(Self {
            dir: std::fs::File::open(&scope.workspace)?,
            identity: workspace_identity(&scope.workspace),
        })
    }

    fn recheck(&self, scope: &Scope) -> Result<()> {
        scope.check_job()?;
        let before = self.dir.metadata()?;
        let after = std::fs::metadata(&scope.workspace)?;
        if (before.dev(), before.ino()) != (after.dev(), after.ino())
            || self.identity != workspace_identity(&scope.workspace)
        {
            return Err(Error::Stale);
        }
        Ok(())
    }
}

// The CLI receives READY before a potentially long queue wait. Empty output
// frames detect a lost caller without adding text to the child's output.
fn wait_for_slot(socket: &mut UnixStream, scope: &Scope, lease: &mut Lease) -> Result<()> {
    transport::ready(socket)?;
    loop {
        if !lease.running(scope) || crate::shared::transport::frame(socket, OUT, &[]).is_err() {
            return Err(Error::Stale);
        }
        scope.active_job()?;
        if lease.admitted()? {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(250));
    }
}

fn prepare(
    socket: &mut UnixStream,
    scope: &Scope,
    job: &Launch,
    lease: &mut Lease,
    workspace: Option<Workspace>,
) -> Result<(Command, endpoint::Endpoint)> {
    if let Some(workspace) = workspace {
        wait_for_slot(socket, scope, lease)?;
        workspace.recheck(scope)?;
    }
    let mut cmd = command(scope, job)?;
    let mut child_scope = scope.clone();
    child_scope.parent_job = Some(lease.id.clone());
    let endpoint = endpoint::bind_job(&mut cmd, child_scope)?;
    let mut cmd =
        crate::sandbox::protect(cmd, Some(scope.workspace.as_ref())).map_err(|_| Error::Sandbox)?;
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    if job.playwright {
        crate::shared::transport::frame(socket, OUT, &[]).map_err(|_| Error::Stale)?;
    } else {
        transport::ready(socket)?;
    }
    Ok((cmd, endpoint))
}

pub(super) fn run(socket: &mut UnixStream, scope: Scope, job: Launch) -> Result<u8> {
    scope.check_job()?;
    let output = socket.try_clone()?;
    let input = socket.try_clone()?;
    let workspace = job
        .playwright
        .then(|| Workspace::capture(&scope))
        .transpose()?;
    let mut lease = Lease::reserve(&scope, &job)?;
    let (mut cmd, _endpoint) = match prepare(socket, &scope, &job, &mut lease, workspace) {
        Ok(prepared) => prepared,
        Err(error) => {
            lease.finish(None, Some(error.description().1))?;
            if matches!(error, Error::Stale) && !lease.running(&scope) {
                return Ok(130);
            }
            return Err(error);
        }
    };
    let result = match lease.start(&scope, &mut cmd) {
        Ok(result) => result,
        Err(error) => {
            lease.finish(None, Some("Cancelled before launch"))?;
            return Err(error);
        }
    };
    match result {
        Ok(child) => stream(&scope, &mut lease, output, input, child),
        Err(e) => {
            lease.finish(None, None)?;
            crate::shared::transport::frame(socket, ERR, b"benri: Could not start command.\n")?;
            Ok(if e.kind() == io::ErrorKind::NotFound {
                127
            } else {
                126
            })
        }
    }
}
