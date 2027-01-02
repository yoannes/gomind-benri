use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

pub const RELAY_VERSION: &str = env!("CARGO_PKG_VERSION");

static WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
pub static SHUTDOWN: AtomicBool = AtomicBool::new(false);

pub fn read_command(input: &mut impl io::BufRead) -> io::Result<Option<String>> {
    use std::io::BufRead;
    const LIMIT: u64 = 8 * 1024 * 1024;
    let mut line = String::new();
    let size = input.take(LIMIT).read_line(&mut line)?;
    if size == 0 {
        return Ok(None);
    }
    if !line.ends_with('\n') {
        return Err(io::Error::other("Incomplete or oversized relay request."));
    }
    Ok(Some(line))
}

pub fn send(msg: &Value) {
    let lock = WRITE_LOCK.get_or_init(|| Mutex::new(()));
    if let Ok(_guard) = lock.lock() {
        let mut stdout = io::stdout().lock();
        if let Ok(line) = serde_json::to_string(msg) {
            if stdout.write_all(line.as_bytes()).is_err()
                || stdout.write_all(b"\n").is_err()
                || stdout.flush().is_err()
            {
                SHUTDOWN.store(true, Ordering::SeqCst);
            }
        }
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format_sha256(&hasher.finalize())
}

fn format_sha256(digest: &[u8]) -> String {
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

fn resolve_relay_exe(exe: &Path, allow_proc_self: bool) -> io::Result<PathBuf> {
    let bytes = exe.as_os_str().as_bytes();
    let Some(stripped) = bytes.strip_suffix(b" (deleted)") else {
        return Ok(exe.to_path_buf());
    };
    let replaced = PathBuf::from(OsStr::from_bytes(stripped));
    if replaced.is_file() {
        return Ok(replaced);
    }
    if allow_proc_self && cfg!(target_os = "linux") {
        return Ok(PathBuf::from("/proc/self/exe"));
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "Relay binary was removed from disk.",
    ))
}

/// Locate the relay executable for spawning child workers, surviving in-place upgrades on Linux
/// where `readlink("/proc/self/exe")` appends `" (deleted)"`.
pub fn relay_exe() -> io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    resolve_relay_exe(&exe, true)
}

/// Locate the relay executable path on disk for external symlinks (never `/proc/self/exe`).
pub fn relay_disk_exe() -> io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    resolve_relay_exe(&exe, false)
}

pub fn running_binary_sha256() -> Option<String> {
    let mut file = if cfg!(target_os = "linux") {
        fs::File::open("/proc/self/exe").ok()
    } else {
        None
    }
    .or_else(|| {
        std::env::current_exe()
            .ok()
            .and_then(|p| fs::File::open(p).ok())
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(format_sha256(&hasher.finalize()))
}

pub fn random_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut buf);
    } else {
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for (i, b) in buf.iter_mut().enumerate() {
            *b = ((t >> ((i % 16) * 8)) & 0xff) as u8;
        }
    }
    let mut out = String::with_capacity(num_bytes * 2);
    for b in buf {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

pub fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

pub fn expand_tilde(p: &str) -> PathBuf {
    if let Some(rest) = p.strip_prefix("~/") {
        home_dir().join(rest)
    } else if p == "~" {
        home_dir()
    } else {
        PathBuf::from(p)
    }
}

pub fn is_executable(path: &Path) -> bool {
    if let Ok(meta) = fs::metadata(path) {
        if meta.is_file() {
            return (meta.permissions().mode() & 0o111) != 0;
        }
    }
    false
}

/// PATH for commands the relay starts: the login shell's PATH when known, so
/// tools resolve as in a terminal, then common install folders, then the
/// relay's own PATH.
pub fn augmented_path() -> String {
    let home = home_dir();
    let fallback = [
        home.join(".local/bin").to_string_lossy().into_owned(),
        home.join(".bun/bin").to_string_lossy().into_owned(),
        home.join(".npm-global/bin").to_string_lossy().into_owned(),
        "/opt/homebrew/bin".to_string(),
        "/usr/local/bin".to_string(),
        "/usr/bin".to_string(),
        "/bin".to_string(),
    ];
    let login = crate::shell_env::login_path().unwrap_or_default();
    let existing = env::var("PATH").unwrap_or_default();
    join_path_dirs(
        login
            .split(':')
            .chain(fallback.iter().map(String::as_str))
            .chain(existing.split(':')),
    )
}

/// Joins PATH folders in order, keeping the first copy of each.
fn join_path_dirs<'a>(dirs: impl Iterator<Item = &'a str>) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for dir in dirs {
        if !dir.is_empty() && !parts.contains(&dir) {
            parts.push(dir);
        }
    }
    parts.join(":")
}

pub fn which(name: &str) -> Option<String> {
    if name.contains('/') {
        let p = expand_tilde(name);
        return is_executable(&p).then(|| p.to_string_lossy().into_owned());
    }
    for dir in augmented_path().split(':') {
        if dir.is_empty() {
            continue;
        }
        let cand = Path::new(dir).join(name);
        if is_executable(&cand) {
            return Some(cand.to_string_lossy().into_owned());
        }
    }
    None
}

pub fn detect_container_runtime() -> Option<String> {
    for rt in ["docker", "podman"] {
        if which(rt).is_some() {
            return Some(rt.to_string());
        }
    }
    None
}

/// Exchange control messages with a CLI over bounded pipes. These servers
/// can keep stdin open after replying, so always stop and reap the child.
pub(crate) fn cli_json_request(
    cmd: &mut Command,
    env: &HashMap<String, Option<String>>,
    timeout: Duration,
    exchange: impl FnOnce(&mut dyn Write, &mut dyn io::BufRead) -> Option<Value> + Send + 'static,
) -> Option<Value> {
    cli_json_request_until(cmd, env, timeout, || false, exchange)
}

pub(crate) fn cli_json_request_until(
    cmd: &mut Command,
    env: &HashMap<String, Option<String>>,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
    exchange: impl FnOnce(&mut dyn Write, &mut dyn io::BufRead) -> Option<Value> + Send + 'static,
) -> Option<Value> {
    if cancelled() {
        return None;
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    apply_env(cmd, env);
    let mut child = cmd.spawn().ok()?;
    let (tx, rx) = std::sync::mpsc::channel();
    if let (Some(mut input), Some(output)) = (child.stdin.take(), child.stdout.take()) {
        thread::spawn(move || {
            let mut output = io::BufReader::new(output.take(4 * 1024 * 1024));
            let _ = tx.send(exchange(&mut input, &mut output));
        });
    }
    let deadline = Instant::now() + timeout;
    let result = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || SHUTDOWN.load(Ordering::SeqCst) || cancelled() {
            break None;
        }
        match rx.recv_timeout(remaining.min(Duration::from_millis(150))) {
            Ok(result) => break result,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break None,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
        }
    };
    let _ = child.kill();
    let _ = child.wait();
    result
}

fn apply_env(cmd: &mut Command, env: &HashMap<String, Option<String>>) {
    for (key, value) in env {
        if let Some(value) = value {
            cmd.env(key, value);
        } else {
            cmd.env_remove(key);
        }
    }
}

pub fn run_cmd(
    bin: &str,
    args: &[&str],
    timeout_secs: u64,
    extra_env: Option<&HashMap<String, Option<String>>>,
) -> (i32, String, String) {
    run_cmd_limited(bin, args, timeout_secs, extra_env, u64::MAX)
}

pub(crate) fn run_cmd_limited(
    bin: &str,
    args: &[&str],
    timeout_secs: u64,
    extra_env: Option<&HashMap<String, Option<String>>>,
    max_bytes: u64,
) -> (i32, String, String) {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .env("PATH", augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(envs) = extra_env {
        apply_env(&mut cmd, envs);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (1, String::new(), e.to_string()),
    };

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let t_out = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(r) = stdout_pipe.take() {
            let _ = r.take(max_bytes).read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let t_err = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(r) = stderr_pipe.take() {
            let _ = r.take(max_bytes).read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    let mut exit_code = 1;
    let mut timed_out = false;

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code().unwrap_or(1);
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => break,
        }
    }

    let stdout = t_out.join().unwrap_or_default();
    let stderr = t_err.join().unwrap_or_default();

    if timed_out {
        (
            124,
            stdout,
            format!("Command timed out after {}s", timeout_secs),
        )
    } else {
        (exit_code, stdout, stderr)
    }
}

pub fn strip_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'[' => {
                    // CSI sequence: ESC [ ... final byte 0x40..=0x7e
                    i += 1;
                    while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() {
                        i += 1;
                    }
                }
                b']' => {
                    // OSC sequence: ESC ] ... BEL or ST (ESC \)
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                _ => {
                    i += 1;
                }
            }
        } else {
            // Copy next UTF-8 char
            let Some(ch) = input.get(i..).and_then(|tail| tail.chars().next()) else {
                break;
            };
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

pub fn extract_first_https_url(text: &str) -> Option<String> {
    let idx = text.find("https://")?;
    let slice = &text[idx..];
    let end = slice
        .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']'))
        .unwrap_or(slice.len());
    let url = slice[..end].trim_end_matches(&['.', ',', ';'][..]);
    if url.len() > "https://".len() {
        Some(url.to_string())
    } else {
        None
    }
}

pub fn extract_device_code(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    let search = match lower.find("one-time code") {
        Some(pos) => &text[pos..],
        None => text,
    };
    for token in
        search.split(|c: char| c.is_whitespace() || matches!(c, '(' | ')' | ':' | ',' | '.'))
    {
        if let Some((left, right)) = token.split_once('-') {
            if !right.contains('-')
                && (4..=5).contains(&left.len())
                && (4..=5).contains(&right.len())
                && left
                    .chars()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
                && right
                    .chars()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            {
                return Some(token.to_string());
            }
        }
    }
    None
}

pub fn get_hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: buf is writable for exactly the byte count passed to gethostname.
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
    if rc == 0 {
        let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        if let Ok(s) = std::str::from_utf8(&buf[..len]) {
            if !s.is_empty() {
                return s.to_string();
            }
        }
    }
    "unknown".to_string()
}

pub fn os_name() -> &'static str {
    if cfg!(target_os = "linux") {
        "Linux"
    } else if cfg!(target_os = "macos") {
        "Darwin"
    } else {
        std::env::consts::OS
    }
}

pub fn unix_ts_secs() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::{join_path_dirs, read_command, resolve_relay_exe};
    use std::fs;
    use std::path::PathBuf;

    #[test]
    fn resolves_replaced_binary_after_linux_deleted_suffix() {
        let dir = std::env::temp_dir().join(format!("benri-exe-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let live = dir.join("benri-relay");
        fs::write(&live, b"stub").unwrap();
        let deleted = PathBuf::from(format!("{} (deleted)", live.display()));
        assert_eq!(resolve_relay_exe(&deleted, true).unwrap(), live);
        assert_eq!(resolve_relay_exe(&deleted, false).unwrap(), live);
        assert_eq!(resolve_relay_exe(&live, false).unwrap(), live);
        let _ = fs::remove_file(&live);
        assert!(resolve_relay_exe(&deleted, false).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn requires_a_complete_bounded_request() {
        let mut stream = &b"{}\n{}"[..];
        assert_eq!(read_command(&mut stream).unwrap().as_deref(), Some("{}\n"));
        assert!(read_command(&mut stream).is_err());
        let long = vec![b'x'; 8 * 1024 * 1024 + 1];
        assert!(read_command(&mut long.as_slice()).is_err());
    }

    #[test]
    fn login_path_wins_and_duplicates_drop() {
        let login = "/home/u/.nvm/bin::/usr/bin";
        let fallback = ["/home/u/.local/bin", "/usr/bin"];
        let existing = "/usr/bin:/sbin:/home/u/.nvm/bin";
        let joined = join_path_dirs(
            login
                .split(':')
                .chain(fallback.iter().copied())
                .chain(existing.split(':')),
        );
        assert_eq!(joined, "/home/u/.nvm/bin:/usr/bin:/home/u/.local/bin:/sbin");
    }
}
