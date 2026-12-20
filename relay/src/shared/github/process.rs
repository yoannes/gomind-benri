//! Only fixed system tools handle credentials. No shell startup files, proxy
//! environment, inherited Git configuration, diagnostic output or URL tokens.
use super::Result;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub(super) fn tool(path: &str) -> Command {
    let mut cmd = Command::new(path);
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", "/var/empty")
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);
    cmd
}

// Git executes this fixed helper only in a new, private bare repository.
// Pass the password on an anonymous descriptor, never via argv, a file,
// Git config or an environment variable. 'store' and 'erase' do nothing.
pub(super) fn password(cmd: &mut Command, token: &str) -> Result<()> {
    let (read, mut write) = UnixStream::pair().map_err(|_| "transport")?;
    writeln!(write, "username=x-access-token\npassword={token}\n").map_err(|_| "transport")?;
    drop(write);
    cmd.args([
        "-c",
        "credential.helper=!f() { if test \"$1\" = get; then /bin/cat <&3; fi; }; f",
    ]);
    // SAFETY: the closure owns the socket until spawn finishes. In the forked
    // child only, dup2 and fcntl are async-signal-safe. Preserve fd 3 across
    // exec even if the socket was already assigned that number.
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(read.as_raw_fd(), 3) < 0 || libc::fcntl(3, libc::F_SETFD, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}

pub(super) fn run(cmd: &mut Command, input: &[u8], seconds: u64) -> Result<String> {
    let mut child = cmd.spawn().map_err(|_| "tool")?;
    let input_pipe = child.stdin.take();
    let output_pipe = child.stdout.take();
    let deadline = Instant::now() + Duration::from_secs(seconds);
    let Some(mut pipe) = output_pipe else {
        return Err("tool");
    };
    let mut output = Vec::new();
    // Use nonblocking reads so even a hook retaining its parent's stdout
    // cannot hold the relay open indefinitely.
    let fd = pipe.as_raw_fd();
    // SAFETY: fd is a live pipe owned by this function and never shared.
    let nonblocking = unsafe { libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) } == 0;
    let mut buf = [0u8; 8192];
    let mut input_pipe = input_pipe;
    let sent = nonblocking
        && input.len() <= 4096
        && input_pipe
            .as_mut()
            .is_some_and(|p| p.write_all(input).is_ok());
    drop(input_pipe);
    while sent && output.len() <= 256 * 1024 && Instant::now() < deadline {
        match pipe.read(&mut buf) {
            Ok(0) => match child.try_wait() {
                Ok(Some(status)) if status.success() => {
                    return String::from_utf8(output).map_err(|_| "transport")
                }
                Ok(Some(_)) => return Err("transport"),
                Ok(None) => {}
                Err(_) => break,
            },
            Ok(n) => {
                output.extend_from_slice(&buf[..n]);
                continue;
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => break,
        }
        thread::sleep(Duration::from_millis(15));
    }
    if let Ok(pid) = i32::try_from(child.id()) {
        // SAFETY: this unreaped child started a new process group for this
        // operation. Signal only that group, never any shared shell.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
    let _ = child.wait();
    Err("transport")
}
