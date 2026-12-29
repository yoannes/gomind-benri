//! One service accepts SSH bridges. Each attachment gets its own copy of
//! the existing stdio dispatcher, so IDs, shutdown and subscriptions stay local.
use super::{members, sha256_hex, Context, Profile};
use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, ExitCode, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

const MAX_HEADER: usize = 256 * 1024;
pub(crate) const BLOCK: usize = 16 * 1024;
pub(crate) const OUT: u8 = 1;
pub(crate) const ERR: u8 = 2;
pub(crate) const EXIT: u8 = 3;

#[derive(Serialize, Deserialize)]
struct Open {
    profile: Profile,
    script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cli_workspace: Option<String>,
}

#[cfg(target_os = "linux")]
pub(crate) fn peer_uid(socket: &UnixStream) -> io::Result<u32> {
    let mut peer = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let size = libc::socklen_t::try_from(size_of_val(&peer)).map_err(io::Error::other)?;
    let mut len = size;
    // SAFETY: socket is live and the writable buffer and length describe one ucred.
    let result = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&raw mut peer).cast(),
            &raw mut len,
        )
    };
    if result != 0 || len != size {
        return Err(io::Error::last_os_error());
    }
    Ok(peer.uid)
}

#[cfg(target_os = "macos")]
pub(crate) fn peer_uid(socket: &UnixStream) -> io::Result<u32> {
    let (mut uid, mut gid) = (0, 0);
    // SAFETY: both output pointers are valid until getpeereid returns.
    if unsafe { libc::getpeereid(socket.as_raw_fd(), &raw mut uid, &raw mut gid) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(uid)
}

// Linux removes an abstract socket when its last listener closes. Neither
// account needs access to the other account's home or a writable shared path.
#[cfg(target_os = "linux")]
fn address(name: &str) -> io::Result<std::os::unix::net::SocketAddr> {
    use std::os::linux::net::SocketAddrExt;
    std::os::unix::net::SocketAddr::from_abstract_name(name.as_bytes())
}

fn listener(path: &str) -> io::Result<UnixListener> {
    #[cfg(target_os = "linux")]
    if let Some(name) = path.strip_prefix('@') {
        return UnixListener::bind_addr(&address(name)?);
    }

    if std::env::var("LISTEN_PID").ok().as_deref() != Some(&std::process::id().to_string()) {
        return UnixListener::bind(path);
    }
    if std::env::var("LISTEN_FDS").as_deref() != Ok("1") {
        return Err(io::Error::other("Expected one systemd socket."));
    }
    // SAFETY: systemd passes its sole listener as fd 3 to this process.
    // Verify it is open, and prevent children from inheriting the listener.
    if unsafe { libc::fcntl(3, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the validated descriptor has no other Rust owner and is taken once.
    let server = unsafe { UnixListener::from_raw_fd(3) };
    if server.local_addr()?.as_pathname() != Some(Path::new(path)) {
        return Err(io::Error::other("Unexpected systemd socket."));
    }
    Ok(server)
}

pub(super) fn serve(path: &str, policy: &str) -> io::Result<ExitCode> {
    let server = listener(path)?;
    let mut connections = Vec::new();
    for stream in server.incoming() {
        let Ok(mut stream) = stream else { continue };
        connections.retain(|t: &thread::JoinHandle<()>| !t.is_finished());
        if connections.len() >= 128 {
            continue;
        }
        let root = policy.to_owned();
        connections.push(thread::Builder::new().spawn(move || {
            let _ = stream.set_write_timeout(Some(Duration::from_secs(20)));
            let status = attach(&mut stream, &root).unwrap_or_else(|_| {
                let _ = frame(
                    &mut stream,
                    ERR,
                    b"Shared relay could not open this connection.\n",
                );
                125
            });
            let _ = frame(&mut stream, EXIT, &[status]);
        })?);
    }
    Ok(ExitCode::SUCCESS)
}

// A discovery request has an empty opening frame and cannot run a command.
// Only disclose grants for the kernel-authenticated SSH peer.
fn projects(policy: &Path, uid: u32) -> io::Result<Vec<String>> {
    let mut roots = Vec::new();
    for entry in std::fs::read_dir(policy)? {
        let file = entry?.path();
        let record = std::fs::read_to_string(&file)?;
        let Some(root) = record.lines().next() else {
            continue;
        };
        let key = sha256_hex(root.as_bytes());
        if file == policy.join(key)
            && members(&file, root).is_some_and(|users| users.iter().any(|(id, _)| *id == uid))
        {
            roots.push(root.to_owned());
        }
        if roots.len() > 512 {
            return Err(io::Error::other("Too many shared projects."));
        }
    }
    Ok(roots)
}

fn attach(stream: &mut UnixStream, policy: &str) -> io::Result<u8> {
    let uid = peer_uid(stream)?;
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    let header = read_bytes(stream, MAX_HEADER)?;
    if header.is_empty() {
        let roots = projects(Path::new(policy), uid)?;
        write_bytes(stream, &serde_json::to_vec(&roots)?)?;
        return Ok(0);
    }
    let open: Open = serde_json::from_slice(&header)?;
    stream.set_read_timeout(None)?;
    let Some(context) = Context::authorize(policy, uid, &open.profile) else {
        frame(stream, ERR, b"Shared project access denied. Ask the Benri server administrator to grant your SSH user access.\n")?;
        return Ok(77);
    };
    if let Some(workspace) = open.cli_workspace {
        let mut cmd = Command::new(crate::protocol::relay_exe()?);
        cmd.env(super::CONTEXT, serde_json::to_string(&context)?)
            .env("BENRI_MEMBER", &context.name)
            .env_remove("LISTEN_PID")
            .env_remove("LISTEN_FDS");
        open.profile.apply(&mut cmd);
        crate::cli::serve_shell(
            stream,
            cmd,
            &context.repository,
            &workspace,
            context.owner(),
        )?;
        return Ok(0);
    }
    let mut cmd = if let Some(script) = open.script {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", &script]);
        cmd
    } else {
        let mut cmd = Command::new(crate::protocol::relay_exe()?);
        cmd.env(super::CONTEXT, serde_json::to_string(&context)?);
        crate::autopilot::pass_key(&mut cmd);
        cmd
    };
    open.profile.apply(&mut cmd);
    cmd.env("BENRI_MEMBER", &context.name)
        .env_remove("LISTEN_PID")
        .env_remove("LISTEN_FDS")
        .stdin(Stdio::from(OwnedFd::from(stream.try_clone()?)))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let socket = Mutex::new(stream.try_clone()?);
    let mut child = cmd.spawn()?;
    thread::scope(|scope| {
        let out = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("stdout"))?;
        let err = child
            .stderr
            .take()
            .ok_or_else(|| io::Error::other("stderr"))?;
        let stdout = scope.spawn(|| pump(out, &socket, OUT));
        let stderr = scope.spawn(|| pump(err, &socket, ERR));
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if !context.allowed() || disconnected(&socket) {
                terminate(&mut child);
                return Ok(77);
            }
            thread::sleep(Duration::from_millis(100));
        };
        for output in [stdout, stderr] {
            output
                .join()
                .map_err(|_| io::Error::other("stream closed"))??;
        }
        Ok(status
            .code()
            .and_then(|code| u8::try_from(code).ok())
            .unwrap_or(125))
    })
}

fn disconnected(socket: &Mutex<UnixStream>) -> bool {
    let Ok(stream) = socket.try_lock() else {
        return false;
    };
    let mut fd = libc::pollfd {
        fd: stream.as_raw_fd(),
        events: 0,
        revents: 0,
    };
    // SAFETY: poll receives a single live descriptor and only writes its revents field.
    let n = unsafe { libc::poll(&raw mut fd, 1, 0) };
    n > 0 && fd.revents & (libc::POLLHUP | libc::POLLERR) != 0
}

fn terminate(child: &mut std::process::Child) {
    if let Ok(pid) = i32::try_from(child.id()) {
        // SAFETY: this unreaped child leads its own process group. Detached
        // session workers start a new session and survive the disconnection.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
    let _ = child.wait();
}

pub(crate) fn pump(mut reader: impl Read, socket: &Mutex<UnixStream>, kind: u8) -> io::Result<()> {
    let mut bytes = [0; BLOCK];
    loop {
        let size = reader.read(&mut bytes)?;
        if size == 0 {
            return Ok(());
        }
        let mut stream = socket
            .lock()
            .map_err(|_| io::Error::other("stream closed"))?;
        if let Err(e) = frame(&mut stream, kind, &bytes[..size]) {
            let _ = stream.shutdown(Shutdown::Both);
            return Err(e);
        }
    }
}

// Multiplex stdout, stderr and the exit code. Git worktree listings include
// NULs and the workflow writer sends arbitrary UTF-8 over stdin.
pub(crate) fn frame(stream: &mut UnixStream, kind: u8, data: &[u8]) -> io::Result<()> {
    stream.write_all(&[kind])?;
    write_bytes(stream, data)
}

pub(crate) fn write_bytes(stream: &mut UnixStream, data: &[u8]) -> io::Result<()> {
    let size = u32::try_from(data.len()).map_err(io::Error::other)?;
    stream.write_all(&size.to_be_bytes())?;
    stream.write_all(data)
}

pub(crate) fn read_bytes(stream: &mut UnixStream, limit: usize) -> io::Result<Vec<u8>> {
    let mut size = [0; 4];
    stream.read_exact(&mut size)?;
    let count = usize::try_from(u32::from_be_bytes(size)).map_err(io::Error::other)?;
    if count > limit {
        return Err(io::Error::other("Oversized bridge frame."));
    }
    let mut buf = vec![0; count];
    stream.read_exact(&mut buf)?;
    Ok(buf)
}

pub(super) fn bridge(path: &str, profile: &str, script: Option<String>) -> io::Result<ExitCode> {
    forward(UnixStream::connect(path)?, profile, script)
}

pub(super) fn host_bridge(
    path: &str,
    uid: &str,
    profile: &str,
    script: Option<String>,
) -> io::Result<ExitCode> {
    let expected: u32 = uid.parse().map_err(io::Error::other)?;
    let stream = connect_host(path)?;
    if expected == 0 || peer_uid(&stream)? != expected {
        return Ok(ExitCode::from(77));
    }
    forward(stream, profile, script)
}

fn connect_host(path: &str) -> io::Result<UnixStream> {
    #[cfg(target_os = "linux")]
    let stream = match path.strip_prefix('@') {
        Some(name) => UnixStream::connect_addr(&address(name)?)?,
        None => UnixStream::connect(path)?,
    };
    #[cfg(not(target_os = "linux"))]
    let stream = UnixStream::connect(path)?;
    Ok(stream)
}

pub(crate) fn cli_connection(
    profile: Profile,
    expected: u32,
    workspace: String,
) -> io::Result<UnixStream> {
    let mut stream = connect_host("@benri-host-v1")?;
    // A pinned kernel UID is required before disclosing the project path.
    if expected == 0 || peer_uid(&stream)? != expected {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    write_bytes(
        &mut stream,
        &serde_json::to_vec(&Open {
            profile,
            script: None,
            cli_workspace: Some(workspace),
        })?,
    )?;
    Ok(stream)
}

fn forward(mut stream: UnixStream, profile: &str, script: Option<String>) -> io::Result<ExitCode> {
    let request = Open {
        profile: serde_json::from_str(profile)?,
        script,
        cli_workspace: None,
    };
    write_bytes(&mut stream, &serde_json::to_vec(&request)?)?;
    let mut input = stream.try_clone()?;
    thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut input);
        let _ = input.shutdown(Shutdown::Write);
    });
    loop {
        let mut kind = [0];
        stream.read_exact(&mut kind)?;
        let bytes = read_bytes(&mut stream, BLOCK)?;
        match kind[0] {
            OUT => {
                let mut out = io::stdout().lock();
                out.write_all(&bytes)?;
                out.flush()?;
            }
            ERR => io::stderr().write_all(&bytes)?,
            EXIT if bytes.len() == 1 => return Ok(ExitCode::from(bytes[0])),
            _ => return Err(io::Error::other("Invalid shared relay response.")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_rejects_a_different_host_before_sending_data() {
        let name = format!("benri-bridge-{}", crate::protocol::random_hex(10));
        #[cfg(target_os = "linux")]
        let path = format!("@{name}");
        #[cfg(target_os = "macos")]
        let path = format!("/tmp/{name}");
        let server = listener(&path).unwrap();
        let (a, _) = UnixStream::pair().unwrap();
        let wrong_uid = if peer_uid(&a).unwrap() == 1001 {
            "1002"
        } else {
            "1001"
        };
        let result = host_bridge(&path, wrong_uid, "invalid", None).unwrap();
        assert_eq!(result, ExitCode::from(77));
        let (mut stream, _) = server.accept().unwrap();
        assert_eq!(stream.read(&mut [0; 1]).unwrap(), 0);
        #[cfg(target_os = "macos")]
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn discovery_only_lists_matching_grants_for_the_peer() {
        let dir =
            std::env::temp_dir().join(format!("benri-list-{}", crate::protocol::random_hex(10)));
        std::fs::create_dir(&dir).unwrap();
        for (key, contents) in [
            ("/one", "/one\n1001 a\n1002 b\n"),
            ("/two", "/two\n1002 b\n"),
            ("/other", "/wrong\n1001 a\n"),
        ] {
            std::fs::write(dir.join(sha256_hex(key.as_bytes())), contents).unwrap();
        }
        assert_eq!(projects(&dir, 1001).unwrap(), ["/one"]);
        assert_eq!(projects(&dir, 1002).unwrap().len(), 2);
        assert!(projects(&dir, 1003).unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
