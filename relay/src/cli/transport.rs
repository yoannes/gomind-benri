use super::{args, context::Scope, endpoint, Error, Request, Result};
use crate::protocol::{home_dir, sha256_hex};
use crate::shared::{
    transport::{cli_connection, frame, read_bytes, write_bytes, BLOCK, ERR, EXIT, OUT},
    Profile,
};
use serde::Deserialize;
use serde_json::Value;
use std::fs;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::process::ExitCode;
use std::thread;
use std::time::Duration;

pub(super) const TIMEOUT: Duration = Duration::from_secs(10);
const MAX: usize = 1024 * 1024;
const MAX_REPLY: usize = 4 * 1024 * 1024;
const HELLO: u8 = 0xB1;
const JSON: u8 = 4;
const READY: u8 = 5;

#[derive(Deserialize)]
struct Pin {
    uid: u32,
    login: String,
}
#[derive(Deserialize)]
struct Saved {
    host: Pin,
    profile: Profile,
}

fn profile(project: Option<&str>) -> Result<Saved> {
    let base = home_dir().join(".local/share/benri-host/profiles");
    let file = match project {
        Some(root) => base.join(sha256_hex(root.as_bytes())),
        None => {
            let mut files = fs::read_dir(&base)
                .map_err(|_| Error::Unavailable)?
                .filter_map(|e| e.ok())
                .filter(|entry| entry.file_name().len() == 64);
            let one = files.next().ok_or(Error::Unavailable)?;
            if files.next().is_some() {
                return Err(Error::Select);
            }
            one.path()
        }
    };
    let meta = file.symlink_metadata().map_err(|_| Error::Unavailable)?;
    // SAFETY: geteuid takes no arguments and only queries this process.
    let uid = unsafe { libc::geteuid() };
    if !meta.is_file() || meta.uid() != uid || meta.mode() & 0o077 != 0 || meta.len() > 32_768 {
        return Err(Error::Denied);
    }
    let entry: Saved = serde_json::from_slice(&fs::read(&file)?)?;
    if file != base.join(sha256_hex(entry.profile.repository.as_bytes())) {
        return Err(Error::Denied);
    }
    let (code, who, _) = crate::protocol::run_cmd_limited(
        "/usr/bin/id",
        &["-u", "--", &entry.host.login],
        3,
        None,
        64,
    );
    if code != 0 || who.trim() != entry.host.uid.to_string() {
        return Err(Error::Denied);
    }
    Ok(entry)
}

fn connect(request: &Request) -> Result<UnixStream> {
    match endpoint::connect() {
        Err(Error::Unavailable) => {
            let saved = profile(request.project.as_deref())?;
            let path = request
                .workspace
                .clone()
                .unwrap_or_else(|| saved.profile.repository.clone());
            cli_connection(saved.profile, saved.host.uid, path).map_err(|e| match e.kind() {
                io::ErrorKind::PermissionDenied => Error::Denied,
                _ => Error::Unavailable,
            })
        }
        result => result,
    }
}

pub(super) fn dispatch() -> io::Result<()> {
    let mut stream = UnixStream::from(io::stdin().as_fd().try_clone_to_owned()?);
    stream.set_write_timeout(Some(TIMEOUT))?;
    stream.set_read_timeout(Some(TIMEOUT))?;
    // A new bridge may still be attached to a host running an older relay.
    // Never send argv or stdin until this protocol has been acknowledged.
    stream.write_all(&[HELLO])?;
    let scope: Scope =
        serde_json::from_str(&std::env::var(endpoint::SCOPE).map_err(io::Error::other)?)?;
    let raw = read_bytes(&mut stream, MAX)?;
    let args: Vec<String> = serde_json::from_slice(&raw)?;
    stream.set_read_timeout(None)?;
    if let Err(error) = args::parse(&args).and_then(|req| super::handle(&mut stream, scope, req)) {
        reply(&mut stream, &error.wire()).map_err(|_| io::Error::other("CLI response failed"))?;
    }
    Ok(())
}

pub(super) fn exit(socket: &mut UnixStream, status: u8) -> Result<()> {
    frame(socket, EXIT, &[status])?;
    Ok(())
}

pub(super) fn ready(socket: &mut UnixStream) -> io::Result<()> {
    frame(socket, READY, &[])
}

pub(super) fn reply(socket: &mut UnixStream, value: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    if bytes.len() > MAX_REPLY {
        return Err(Error::Storage);
    }
    frame(socket, JSON, &bytes)?;
    Ok(())
}

// An explicit zero-size frame delivers EOF to the program without losing
// the caller's connection, which also signals cancellation on disconnect.
fn forward_input(mut socket: UnixStream) -> io::Result<()> {
    let mut buf = [0; BLOCK];
    let mut input = io::stdin().lock();
    loop {
        let n = input.read(&mut buf)?;
        write_bytes(&mut socket, &buf[..n])?;
        if n == 0 {
            return Ok(());
        }
    }
}

fn receive(mut socket: UnixStream, request: &Request) -> io::Result<ExitCode> {
    let mut started = false;
    loop {
        let mut kind = [0];
        socket.read_exact(&mut kind)?;
        let bytes = read_bytes(&mut socket, if kind[0] == JSON { MAX_REPLY } else { BLOCK })?;
        match kind[0] {
            JSON => return super::render(&serde_json::from_slice(&bytes)?, request.json),
            READY if !started && matches!(request.action, args::Action::Run(_)) => {
                started = true;
                socket.set_read_timeout(None)?;
                socket.set_write_timeout(None)?;
                let input = socket.try_clone()?;
                thread::spawn(move || {
                    let _ = forward_input(input);
                });
            }
            OUT if started => {
                let mut out = io::stdout().lock();
                out.write_all(&bytes)?;
                out.flush()?;
            }
            ERR if started => io::stderr().write_all(&bytes)?,
            EXIT if started && bytes.len() == 1 => return Ok(ExitCode::from(bytes[0])),
            _ => return Err(io::ErrorKind::InvalidData.into()),
        }
    }
}

fn open_request(request: &Request, raw: &[String]) -> Result<UnixStream> {
    let data = serde_json::to_vec(raw)?;
    if data.len() > MAX {
        return Err(Error::Invalid);
    }
    let mut socket = connect(request)?;
    socket.set_read_timeout(Some(TIMEOUT))?;
    let mut hello = [0];
    socket
        .read_exact(&mut hello)
        .map_err(|_| Error::Unavailable)?;
    if hello != [HELLO] {
        return Err(if hello == [ERR] {
            Error::Denied
        } else {
            Error::Unavailable
        });
    }
    let read_timeout = match request.action {
        args::Action::HostTool { .. } => Duration::from_secs(135),
        args::Action::GomindMcp(_) => Duration::from_secs(120),
        _ => Duration::from_secs(60),
    };
    socket.set_read_timeout(Some(read_timeout))?;
    write_bytes(&mut socket, &data).map_err(|_| Error::Unknown)?;
    Ok(socket)
}

pub(super) fn call(request: &Request, raw: &[String]) -> Result<ExitCode> {
    let socket = open_request(request, raw)?;
    receive(socket, request).map_err(|_| Error::Unknown)
}

pub(super) fn call_json(request: &Request, raw: &[String]) -> Result<Value> {
    let mut socket = open_request(request, raw)?;
    let mut kind = [0];
    socket.read_exact(&mut kind).map_err(|_| Error::Unknown)?;
    if kind[0] != JSON {
        return Err(Error::Unknown);
    }
    let bytes = read_bytes(&mut socket, MAX_REPLY).map_err(|_| Error::Unknown)?;
    serde_json::from_slice(&bytes).map_err(|_| Error::Unknown)
}
