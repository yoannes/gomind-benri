//! Login shell PATH for agent processes.
//!
//! Benri starts the relay with a non-interactive SSH command, so the relay
//! inherits a minimal environment without the PATH entries that shell startup
//! files add (nvm, fnm, volta, mise, asdf, pyenv). The relay reads the login
//! shell's environment once and gives agent and Autopilot workers its PATH and
//! tool-manager variables, so they find the same tools as a terminal.
//!
//! Only an allowlist is passed on. Startup files often export tokens, API keys
//! or provider endpoints, which would override the account chosen in Benri and
//! hand the user's other secrets to agents.

use crate::protocol::random_hex;
use std::collections::HashMap;
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, OnceLock};
use std::thread;
use std::time::Duration;

/// Set on workers: `1` when they carry the login environment, `0` when the
/// probe failed. Either way a worker never probes again.
pub const RESOLVED_MARKER: &str = "BENRI_SHELL_ENV";
const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
/// Variables that locate tools or set the locale. Never credentials.
const TOOL_VARS: [&str; 19] = [
    "PATH",
    "MANPATH",
    "LANG",
    "NVM_DIR",
    "NVM_BIN",
    "NVM_INC",
    "VOLTA_HOME",
    "PYENV_ROOT",
    "RBENV_ROOT",
    "GOPATH",
    "GOROOT",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "JAVA_HOME",
    "BUN_INSTALL",
    "PNPM_HOME",
    "DENO_INSTALL",
    "SDKMAN_DIR",
    "ANDROID_HOME",
];
const TOOL_PREFIXES: [&str; 3] = ["LC_", "FNM_", "ASDF_"];

static LOGIN_ENV: OnceLock<Option<HashMap<String, String>>> = OnceLock::new();

/// Reads the login environment in the background so the first agent rarely waits.
pub fn start() {
    thread::spawn(|| {
        wait();
    });
}

/// Returns the login environment, waiting up to the probe timeout on first use.
/// Call only from request threads before taking locks, never from the relay's
/// command loop.
pub fn wait() -> Option<&'static HashMap<String, String>> {
    LOGIN_ENV.get_or_init(resolve).as_ref()
}

/// Passes the login environment to a worker. A worker that already has it
/// passes its own environment on unchanged.
pub fn apply(cmd: &mut Command) {
    if std::env::var_os(RESOLVED_MARKER).is_some() {
        return;
    }
    match wait() {
        Some(env) => cmd.envs(env).env(RESOLVED_MARKER, "1"),
        None => cmd.env(RESOLVED_MARKER, "0"),
    };
}

/// Returns the login PATH known to this process without waiting.
pub fn login_path() -> Option<String> {
    match std::env::var(RESOLVED_MARKER).ok().as_deref() {
        Some("1") => std::env::var("PATH").ok(),
        Some(_) => None,
        None => LOGIN_ENV
            .get()
            .and_then(Option::as_ref)
            .and_then(|env| env.get("PATH").cloned()),
    }
}

fn resolve() -> Option<HashMap<String, String>> {
    if std::env::var_os(RESOLVED_MARKER).is_some() {
        // Workers inherit the relay's result.
        return None;
    }
    let Some(shell) = std::env::var("SHELL")
        .ok()
        .filter(|shell| Path::new(shell).is_file())
    else {
        eprintln!("Agents use the SSH PATH because SHELL is not set.");
        return None;
    };
    match read_login_env(&shell, TIMEOUT) {
        Ok(env) => Some(env),
        Err(reason) => {
            eprintln!("Agents use the SSH PATH because {shell} {reason}.");
            None
        }
    }
}

fn read_login_env(shell: &str, timeout: Duration) -> Result<HashMap<String, String>, String> {
    let token = random_hex(8);
    let start = format!("__BENRI_ENV_START_{token}__");
    let end = format!("__BENRI_ENV_END_{token}__");
    // Markers separate the environment from anything the startup files print.
    // They differ because some shells export `_` as the previous argument.
    let script = format!("printf '%s' '{start}'; /usr/bin/env -0; printf '%s' '{end}'");
    let mut cmd = Command::new(shell);
    cmd.args(["-l", "-i", "-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // SAFETY: After fork the callback only calls setsid, which is
    // async-signal-safe, and returns without allocating. A new session keeps
    // an interactive shell off any terminal the relay has.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd
        .spawn()
        .map_err(|err| format!("could not start: {err}"))?;
    let Some(mut stdout) = child.stdout.take() else {
        stop(&mut child);
        return Err("gave no output pipe".to_string());
    };

    let (tx, rx) = mpsc::channel();
    let markers = (start.clone(), end.clone());
    thread::spawn(move || {
        let mut output = Vec::new();
        let mut chunk = [0u8; 8192];
        // Stop at the closing marker: a background job started by a startup
        // file can keep the pipe open after the shell exits.
        while let Ok(read) = stdout.read(&mut chunk) {
            if read == 0 {
                break;
            }
            output.extend_from_slice(&chunk[..read]);
            if output.len() > MAX_OUTPUT_BYTES
                || between(&output, markers.0.as_bytes(), markers.1.as_bytes()).is_some()
            {
                break;
            }
        }
        let _ = tx.send(output);
    });

    let output = rx.recv_timeout(timeout);
    stop(&mut child);
    let output = output.map_err(|_| format!("did not finish within {}s", timeout.as_secs()))?;
    parse_env(&output, &start, &end).ok_or_else(|| "did not print its PATH".to_string())
}

/// Ends the probe shell and anything its startup files left in its process group.
fn stop(child: &mut Child) {
    if let Ok(pgid) = i32::try_from(child.id()) {
        // SAFETY: kill takes plain integers. The probe is not reaped yet, so its
        // PID, which is also its process group ID, cannot belong to another process.
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    }
    let _ = child.wait();
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn between<'a>(output: &'a [u8], start: &[u8], end: &[u8]) -> Option<&'a [u8]> {
    let from = find(output, start)? + start.len();
    let to = from + find(&output[from..], end)?;
    Some(&output[from..to])
}

fn is_tool_var(name: &str) -> bool {
    TOOL_VARS.contains(&name) || TOOL_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
}

fn parse_env(output: &[u8], start: &str, end: &str) -> Option<HashMap<String, String>> {
    let env: HashMap<String, String> = between(output, start.as_bytes(), end.as_bytes())?
        .split(|byte| *byte == 0)
        .filter_map(|entry| std::str::from_utf8(entry).ok())
        .filter_map(|entry| entry.split_once('='))
        .filter(|(name, _)| is_tool_var(name))
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect();
    env.contains_key("PATH").then_some(env)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    fn fake_shell(body: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("benri-shell-env-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("fake-shell");
        // Receives `-l -i -c <script>` like a real login shell.
        fs::write(
            &path,
            format!("#!/bin/sh\n{body}\nexec /bin/sh -c \"$4\"\n"),
        )
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn keeps_tool_variables_and_drops_everything_else() {
        let output = b"Welcome!\n<S>_=<S>\0PATH=/home/u/.nvm/bin:/usr/bin\0NVM_DIR=/home/u/.nvm\0\
LC_ALL=en_US.UTF-8\0FNM_DIR=/home/u/.fnm\0ANTHROPIC_API_KEY=sk-x\0CLAUDE_CODE_OAUTH_TOKEN=t\0\
ANTHROPIC_BASE_URL=https://proxy\0GITHUB_TOKEN=g\0HOME=/elsewhere\0PWD=/tmp\0=broken\0<E> bye";
        let env = parse_env(output, "<S>", "<E>").unwrap();
        let mut names: Vec<&str> = env.keys().map(String::as_str).collect();
        names.sort_unstable();
        assert_eq!(names, ["FNM_DIR", "LC_ALL", "NVM_DIR", "PATH"]);
        assert_eq!(env["PATH"], "/home/u/.nvm/bin:/usr/bin");
    }

    #[test]
    fn rejects_output_without_both_markers_or_path() {
        assert!(parse_env(b"PATH=/usr/bin\0", "<S>", "<E>").is_none());
        assert!(parse_env(b"<S>PATH=/usr/bin\0", "<S>", "<E>").is_none());
        assert!(parse_env(b"<S>NVM_DIR=/n\0<E>", "<S>", "<E>").is_none());
    }

    #[test]
    fn reads_exports_from_startup_files_and_ignores_their_output() {
        let shell = fake_shell(
            "echo 'startup noise'\nexport PATH=\"/opt/node/bin:$PATH\"\nexport NVM_DIR=/opt/nvm\nexport API_TOKEN=secret",
        );
        let env = read_login_env(shell.to_str().unwrap(), Duration::from_secs(10)).unwrap();
        assert!(env["PATH"].starts_with("/opt/node/bin:"));
        assert_eq!(env["NVM_DIR"], "/opt/nvm");
        assert!(!env.contains_key("API_TOKEN"));
        let _ = fs::remove_dir_all(shell.parent().unwrap());
    }

    #[test]
    fn returns_while_a_background_job_holds_the_output() {
        let shell = fake_shell("sleep 30 &");
        let started = Instant::now();
        let env = read_login_env(shell.to_str().unwrap(), Duration::from_secs(10)).unwrap();
        assert!(env.contains_key("PATH"));
        assert!(started.elapsed() < Duration::from_secs(5));
        let _ = fs::remove_dir_all(shell.parent().unwrap());
    }

    #[test]
    fn gives_up_on_a_shell_that_hangs_or_fails() {
        let hangs = fake_shell("sleep 30");
        let err = read_login_env(hangs.to_str().unwrap(), Duration::from_millis(300)).unwrap_err();
        assert!(err.contains("did not finish"), "{err}");
        let _ = fs::remove_dir_all(hangs.parent().unwrap());

        let fails = fake_shell("exit 3");
        let err = read_login_env(fails.to_str().unwrap(), Duration::from_secs(5)).unwrap_err();
        assert!(err.contains("did not print"), "{err}");
        let _ = fs::remove_dir_all(fails.parent().unwrap());
    }
}
