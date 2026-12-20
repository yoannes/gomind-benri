use crate::protocol::{send, SHUTDOWN};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

pub(super) enum Input {
    Keys(String),
    Resize { cols: u16, rows: u16 },
}

impl Input {
    pub(super) fn parse(value: &Value) -> Option<Self> {
        match value["kind"].as_str()? {
            "keys" => {
                let text = value["text"].as_str()?;
                (!text.is_empty() && text.len() <= 8192 && !text.contains('\0'))
                    .then(|| Self::Keys(text.to_owned()))
            }
            "interrupt" => Some(Self::Keys("\x03".to_owned())),
            "resize" => Some(Self::Resize {
                cols: dimension(&value["cols"], 20, 400)?,
                rows: dimension(&value["rows"], 5, 200)?,
            }),
            _ => None,
        }
    }
}

fn dimension(value: &Value, min: u16, max: u16) -> Option<u16> {
    u16::try_from(value.as_u64()?)
        .ok()
        .filter(|n| (min..=max).contains(n))
}

fn resize(master: &File, cols: u16, rows: u16) -> io::Result<()> {
    let size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: master is an open PTY descriptor and size is an initialized winsize.
    if unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCSWINSZ as _, &size) } == 0 {
        return Ok(());
    }
    Err(io::Error::last_os_error())
}

pub(super) fn configure(cmd: &mut Command, master: &File) -> io::Result<()> {
    resize(master, 120, 36)?;
    // SAFETY: the master is owned by the relay. Nonblocking input lets cancellation
    // finish even if Claude stops reading. The slave's input mode is independent.
    let result = unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: Command assigns the PTY slave to stdin before pre_exec. The
    // child callback uses only system calls before exec and owns its new session.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}

fn send_output(request: &Value, master: &File, pending: &mut Vec<u8>) {
    let fd = master.as_raw_fd();
    if !crate::pty::readable(fd, 50) {
        return;
    }
    let mut bytes = [0; 4096];
    let Ok(n) = crate::pty::read(fd, &mut bytes) else {
        return;
    };
    pending.extend_from_slice(&bytes[..n]);
    let (data, consumed) = super::super::decode_pty_utf8_prefix(pending, true);
    pending.drain(..consumed);
    if !data.is_empty() {
        send(&json!({"type":"mcp_login_output", "loginId":request["loginId"], "data":data}));
    }
}

pub(super) fn run(
    request: &Value,
    child: &mut Child,
    master: &mut File,
    stop: &AtomicBool,
    input: Receiver<super::Input>,
    recheck: impl Fn() -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let deadline = Instant::now() + Duration::from_secs(300);
    let mut pending = Vec::new();
    while !stop.load(Ordering::Acquire) && !SHUTDOWN.load(Ordering::Acquire) {
        if Instant::now() >= deadline {
            return Err("timeout");
        }
        if crate::shared::revoked() {
            return Err("unavailable");
        }
        send_output(request, master, &mut pending);
        if let Ok(super::Input::Terminal(input)) = input.try_recv() {
            let result = match input {
                Input::Keys(text) => {
                    recheck()?;
                    master.write_all(text.as_bytes())
                }
                Input::Resize { cols, rows } => resize(master, cols, rows),
            };
            result.map_err(|_| "failed")?;
        }
        if child.try_wait().map_err(|_| "failed")?.is_some() {
            return Ok(());
        }
    }
    Err("canceled")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_bounded_terminal_controls() {
        for bad in [
            json!({"kind":"keys","text":"\u{0}"}),
            json!({"kind":"keys","text":"x".repeat(8193)}),
            json!({"kind":"resize","cols":401,"rows":36}),
            json!({"kind":"resize","cols":120,"rows":-1}),
            json!({"kind":"line","text":"/mcp"}),
        ] {
            assert!(Input::parse(&bad).is_none());
        }
        assert!(matches!(
            Input::parse(&json!({"kind":"resize","cols":120,"rows":36})),
            Some(Input::Resize {
                cols: 120,
                rows: 36
            })
        ));
        assert!(matches!(
            Input::parse(&json!({"kind":"keys","text":"\x1b[B"})),
            Some(Input::Keys(text)) if text == "\x1b[B"
        ));
    }
}
