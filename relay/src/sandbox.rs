//! One launch policy for provider turns, account prompts and supervised CLI jobs.
//! Apply it after configuring arguments and environment, before stdio and process groups.
use crate::protocol::{home_dir, is_executable, run_cmd_limited};
use std::fs;
use std::io;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::process::Command;

const BWRAP: &str = "/usr/bin/bwrap";
const UNAVAILABLE: &str =
    "Linux agents require Bubblewrap. Install bubblewrap on the server and allow user namespaces.";
const INVALID: &str =
    "Cannot protect code-rules. Check checkout permissions and remove symbolic or hard links from the rules directory.";

pub fn check() -> Result<(), &'static str> {
    if cfg!(target_os = "linux") && !is_executable(Path::new(BWRAP)) {
        return Err(UNAVAILABLE);
    }
    Ok(())
}

fn mount(cmd: &mut Command, option: &str, path: &Path) {
    cmd.arg(option).arg(path).arg(path);
}

// A linked worktree needs access to the common Git directory for its index,
// objects and refs. The main checkout itself stays read-only.
fn linked_git(root: &Path) -> Result<Option<PathBuf>, &'static str> {
    if !root.join(".git").is_file() {
        return Ok(None);
    }
    let (status, out, _) = run_cmd_limited(
        "git",
        &[
            "-C",
            root.to_str().ok_or(INVALID)?,
            "rev-parse",
            "--git-common-dir",
        ],
        5,
        None,
        4096,
    );
    if status != 0 || !out.ends_with('\n') {
        return Err(INVALID);
    }
    let path = root
        .join(out.trim_end_matches('\n'))
        .canonicalize()
        .map_err(|_| INVALID)?;
    if !path.ends_with(".git") || !path.is_dir() {
        return Err(INVALID);
    }
    Ok(Some(path))
}

// A read-only bind cannot protect a second, writable hard link to the same
// inode. A symlink inside the rules tree could also lead back out of it.
fn check_rules(dir: &Path) -> io::Result<()> {
    let mut remaining = 4096_usize;
    let mut dirs = vec![dir.to_owned()];
    while let Some(path) = dirs.pop() {
        if !fs::symlink_metadata(&path)?.is_dir() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        for entry in fs::read_dir(path)? {
            remaining = remaining.checked_sub(1).ok_or(io::ErrorKind::InvalidData)?;
            let entry = entry?;
            let stat = entry.metadata()?;
            if stat.is_dir() {
                dirs.push(entry.path());
            } else if !stat.is_file() || stat.nlink() != 1 {
                return Err(io::ErrorKind::InvalidData.into());
            }
        }
    }
    Ok(())
}

// A repository can keep linked worktrees inside its main checkout. Do not
// give the active agent a second writable set of rules through that path.
fn protect_nested(cmd: &mut Command, root: &Path, git: &Path) -> Result<(), &'static str> {
    if !git.join("worktrees").try_exists().map_err(|_| INVALID)? {
        return Ok(());
    }
    let (status, list, _) = run_cmd_limited(
        "git",
        &[
            "-C",
            root.to_str().ok_or(INVALID)?,
            "worktree",
            "list",
            "--porcelain",
            "-z",
        ],
        5,
        None,
        1024 * 1024,
    );
    if status != 0 || list.len() >= 1024 * 1024 || !list.ends_with("\0\0") {
        return Err(INVALID);
    }
    for entry in list.split("\0\0").filter(|s| !s.is_empty()) {
        let raw = entry
            .split('\0')
            .next()
            .and_then(|s| s.strip_prefix("worktree "))
            .ok_or(INVALID)?;
        let path = Path::new(raw);
        if path != root && path.starts_with(root) && path.try_exists().map_err(|_| INVALID)? {
            let nested = path.canonicalize().map_err(|_| INVALID)?;
            if nested != path {
                return Err(INVALID);
            }
            mount(cmd, "--ro-bind", path);
        }
    }
    Ok(())
}

fn writable_checkout(cmd: &mut Command, root: &Path) -> Result<(), &'static str> {
    if root.parent().is_none() || root.ancestors().any(|p| p.ends_with("code-rules")) {
        return Err(INVALID);
    }
    let common = linked_git(root)?;
    if let Some(git) = &common {
        mount(cmd, "--bind", git);
    }
    mount(cmd, "--bind", root);
    // Always reserve the mount point. Skipping a missing directory would let
    // the first agent create the rules itself. Empty directories are untracked.
    let rules = root.join("code-rules");
    match fs::create_dir(&rules) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(INVALID),
    }
    check_rules(&rules).map_err(|_| INVALID)?;
    mount(cmd, "--ro-bind", &rules);
    protect_nested(cmd, root, common.as_deref().unwrap_or(&root.join(".git")))
}

fn tool_state(cmd: &mut Command, original: &Command, home: &Path) {
    if home.starts_with("/tmp") && home != Path::new("/tmp") {
        mount(cmd, "--ro-bind", home);
    }
    for name in [
        ".cache", ".npm", ".cargo", ".bun", "go/pkg", ".claude", ".codex", ".gemini",
    ] {
        let dir = home.join(name);
        if fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
            mount(cmd, "--bind", &dir);
        }
    }
    for (name, value) in original.get_envs() {
        let Some(path) = value.map(Path::new) else {
            continue;
        };
        match name.to_str() {
            Some("CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "JETSKI_APP_DATA_DIR" | "TMPDIR") => {
                mount(cmd, "--bind", path);
            }
            // Only this turn's CLI and authenticated endpoint are visible in
            // the private /tmp. Other sessions and terminal sockets stay out.
            Some("BENRI_CLI_SOCKET" | "BENRI_CLI_COMMAND") => mount(cmd, "--ro-bind", path),
            _ => {}
        }
    }
}

fn unix_socket_path(path: &Path) -> Option<PathBuf> {
    let resolved = fs::canonicalize(path).ok()?;
    let meta = fs::symlink_metadata(&resolved).ok()?;
    meta.file_type().is_socket().then_some(resolved)
}

fn docker_host_path(original: &Command) -> Option<PathBuf> {
    let env_host = original
        .get_envs()
        .find_map(|(k, v)| (k == "DOCKER_HOST").then_some(v))
        .flatten()
        .and_then(|v| v.to_str())
        .map(str::to_owned)
        .or_else(|| std::env::var("DOCKER_HOST").ok())?;
    let path = env_host.strip_prefix("unix://")?;
    (!path.is_empty()).then(|| PathBuf::from(path))
}

fn docker_socket(original: &Command) -> Option<PathBuf> {
    if let Some(path) = docker_host_path(original) {
        if let Some(sock) = unix_socket_path(&path) {
            return Some(sock);
        }
    }
    ["/run/docker.sock", "/var/run/docker.sock"]
        .into_iter()
        .find_map(|candidate| unix_socket_path(Path::new(candidate)))
}

fn linux_command(
    original: &Command,
    workspace: Option<&Path>,
    home: &Path,
) -> Result<Command, &'static str> {
    let mut cmd = Command::new(BWRAP);
    cmd.args([
        "--die-with-parent",
        "--new-session",
        "--unshare-user",
        "--unshare-pid",
        "--unshare-ipc",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--tmpfs",
        "/run",
    ]);
    // Some distributions point /etc/resolv.conf at a file under /run.
    if let Ok(resolver) = fs::canonicalize("/etc/resolv.conf") {
        if resolver.starts_with("/run") {
            mount(&mut cmd, "--ro-bind", &resolver);
        }
    }
    if workspace.is_some() {
        if let Some(sock) = docker_socket(original) {
            mount(&mut cmd, "--bind", &sock);
        }
    }
    cmd.env("TMPDIR", "/tmp");
    tool_state(&mut cmd, original, home);
    if let Some(path) = workspace {
        let root = path.canonicalize().map_err(|_| INVALID)?;
        writable_checkout(&mut cmd, &root)?;
    }
    if let Some(cwd) = original.get_current_dir() {
        if workspace.is_none() {
            mount(&mut cmd, "--ro-bind", cwd);
        }
        cmd.arg("--chdir").arg(cwd);
    }
    for (key, value) in original.get_envs() {
        match value {
            Some(value) => cmd.env(key, value),
            None => cmd.env_remove(key),
        };
    }
    cmd.arg("--")
        .arg(original.get_program())
        .args(original.get_args());
    Ok(cmd)
}

/// Only work agents and their jobs get a writable checkout. Account prompts
/// and evaluators use the read-only host view, including the rules assistant.
pub fn protect(original: Command, workspace: Option<&Path>) -> Result<Command, &'static str> {
    if !cfg!(target_os = "linux") {
        return Ok(original);
    }
    check()?;
    linux_command(&original, workspace, &home_dir())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::random_hex;
    use std::os::unix::fs::symlink;

    #[test]
    fn reserve_rules_after_binding_the_checkout_and_keep_arguments_literal() {
        let dir = std::env::temp_dir().join(format!("benri's sandbox {}", random_hex(6)));
        fs::create_dir(&dir).unwrap();
        let root = dir.canonicalize().unwrap();
        let mut original = Command::new("example");
        original
            .current_dir(&root)
            .args(["--bind", "a b", "$(touch x)"]);
        let wrapped = linux_command(&original, Some(&root), &root).unwrap();
        let rules = root.join("code-rules");
        assert!(rules.is_dir());
        assert_eq!(wrapped.get_program(), BWRAP);
        let args = wrapped
            .get_args()
            .map(|v| v.to_str().unwrap())
            .collect::<Vec<_>>();
        let path = root.to_str().unwrap();
        let locked = rules.to_str().unwrap();
        assert!(args.ends_with(&[
            "--bind",
            path,
            path,
            "--ro-bind",
            locked,
            locked,
            "--chdir",
            path,
            "--",
            "example",
            "--bind",
            "a b",
            "$(touch x)"
        ]));
        let prompt = linux_command(&original, None, &root).unwrap();
        let args = prompt
            .get_args()
            .map(|v| v.to_str().unwrap())
            .collect::<Vec<_>>();
        assert!(args.ends_with(&[
            "--ro-bind",
            path,
            path,
            "--chdir",
            path,
            "--",
            "example",
            "--bind",
            "a b",
            "$(touch x)"
        ]));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn fail_closed_on_redirects_and_writable_aliases() {
        let root = std::env::temp_dir().join(format!("benri-links-{}", random_hex(6)));
        let dir = root.join("code-rules");
        let mut cmd = Command::new(BWRAP);
        fs::create_dir(&root).unwrap();
        symlink(&root, &dir).unwrap();
        assert!(writable_checkout(&mut cmd, &root).is_err());
        fs::remove_file(&dir).unwrap();
        let nested = dir.join("nested");
        fs::create_dir_all(&nested).unwrap();
        assert!(writable_checkout(&mut cmd, &nested).is_err());
        let file = nested.join("rule.md");
        fs::write(&file, "example").unwrap();
        assert!(writable_checkout(&mut cmd, &root).is_ok());
        fs::hard_link(&file, root.join("alias")).unwrap();
        assert!(writable_checkout(&mut cmd, &root).is_err());
        fs::remove_file(&file).unwrap();
        symlink(root.join("alias"), &file).unwrap();
        assert!(writable_checkout(&mut cmd, &root).is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn docker_socket_only_accepts_unix_socket_paths() {
        let dir = std::env::temp_dir().join(format!("benri-docker-sock-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        let regular = dir.join("docker.sock");
        fs::write(&regular, "not a socket").unwrap();
        assert!(unix_socket_path(&regular).is_none());
        assert!(unix_socket_path(&dir).is_none());

        let mut unix_cmd = Command::new("example");
        unix_cmd.env("DOCKER_HOST", "unix:///run/user/1000/docker.sock");
        assert_eq!(
            docker_host_path(&unix_cmd),
            Some(PathBuf::from("/run/user/1000/docker.sock"))
        );

        let mut tcp_cmd = Command::new("example");
        tcp_cmd.env("DOCKER_HOST", "tcp://127.0.0.1:2375");
        assert_eq!(docker_host_path(&tcp_cmd), None);

        let _ = fs::remove_dir_all(&dir);
    }
}
