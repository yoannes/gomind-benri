//! One launch policy for provider turns, account prompts and supervised CLI jobs.
//! Apply it after configuring arguments and environment, before stdio and process groups.
use crate::protocol::{home_dir, is_executable, run_cmd_limited};
use crate::shared::SandboxScope;
use std::fs;
use std::io;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt};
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

fn mount_antigravity_mcp_config(cmd: &mut Command, home: &Path, overlay: &Path) {
    let config_dir = home.join(".gemini/config");
    let target = config_dir.join("mcp_config.json");
    if fs::symlink_metadata(&target).is_ok_and(|m| m.is_file()) {
        cmd.arg("--ro-bind").arg(overlay).arg(&target);
        return;
    }
    cmd.arg("--tmpfs").arg(&config_dir);
    if fs::symlink_metadata(&config_dir).is_ok_and(|m| m.is_dir()) {
        if let Ok(entries) = fs::read_dir(&config_dir) {
            for entry in entries.flatten() {
                if entry.file_name() == "mcp_config.json" {
                    continue;
                }
                let path = entry.path();
                if let Ok(meta) = fs::symlink_metadata(&path) {
                    if meta.is_dir() {
                        mount(cmd, "--bind", &path);
                    } else if meta.is_file() {
                        mount(cmd, "--ro-bind", &path);
                    }
                }
            }
        }
    }
    cmd.arg("--ro-bind").arg(overlay).arg(&target);
}

fn prepare_home(cmd: &mut Command, home: &Path, shared: bool) {
    if home.starts_with("/tmp") && home != Path::new("/tmp") {
        mount(cmd, "--ro-bind", home);
    }
    if shared {
        let shared_root = home.join(".local/share/benri/shared");
        if fs::symlink_metadata(&shared_root).is_ok_and(|m| m.is_dir()) {
            cmd.arg("--tmpfs").arg(&shared_root);
        }
    }
}

fn tool_state(cmd: &mut Command, original: &Command, home: &Path) {
    for name in [
        ".cache", ".npm", ".cargo", ".bun", "go/pkg", ".claude", ".codex", ".gemini",
    ] {
        let dir = home.join(name);
        if fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
            mount(cmd, "--bind", &dir);
        }
    }
    let mut agy_mcp_overlay: Option<&Path> = None;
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
            Some(crate::gomind::ANTIGRAVITY_MCP_CONFIG_ENV) => agy_mcp_overlay = Some(path),
            _ => {}
        }
    }
    if let Some(overlay) = agy_mcp_overlay {
        mount_antigravity_mcp_config(cmd, home, overlay);
    }
}

fn safe_env_dir(original: &Command, var: &str) -> Option<PathBuf> {
    let raw = original
        .get_envs()
        .find_map(|(k, v)| (k == var).then_some(v))
        .flatten()
        .map(PathBuf::from)
        .or_else(|| std::env::var_os(var).map(PathBuf::from))?;
    if !raw.is_absolute()
        || raw.parent().is_none()
        || raw.ancestors().any(|p| p.ends_with("code-rules"))
    {
        return None;
    }
    fs::symlink_metadata(&raw)
        .ok()
        .is_some_and(|m| m.is_dir())
        .then_some(raw)
}

fn workspace_tool_state(cmd: &mut Command, original: &Command, home: &Path) {
    let mut mounted = Vec::new();
    for name in [".config/gcloud", ".docker"] {
        let dir = home.join(name);
        if fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
            mount(cmd, "--bind", &dir);
            mounted.push(dir);
        }
    }
    for var in ["CLOUDSDK_CONFIG", "DOCKER_CONFIG"] {
        if let Some(dir) = safe_env_dir(original, var) {
            if !mounted.contains(&dir) {
                mount(cmd, "--bind", &dir);
                mounted.push(dir);
            }
        }
    }
}

struct SharedEnv {
    xdg_config_home: PathBuf,
    cloudsdk_config: PathBuf,
    docker_config: PathBuf,
    git_config_global: PathBuf,
}

fn ensure_private_dir(path: &Path) -> Result<(), &'static str> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
        .map_err(|_| INVALID)
}

fn bind_member_overlay(
    cmd: &mut Command,
    mode: &str,
    member_path: &Path,
    host_path: &Path,
) -> PathBuf {
    if fs::symlink_metadata(host_path).is_ok_and(|m| m.is_dir()) {
        cmd.arg(mode).arg(member_path).arg(host_path);
        host_path.to_path_buf()
    } else {
        member_path.to_path_buf()
    }
}

fn mask_host_secret_files(cmd: &mut Command, home: &Path) {
    for name in [".gitconfig", ".git-credentials"] {
        let host_file = home.join(name);
        if fs::symlink_metadata(&host_file).is_ok_and(|m| m.is_file()) {
            cmd.arg("--ro-bind").arg("/dev/null").arg(&host_file);
        }
    }
}

fn shared_member_state(
    cmd: &mut Command,
    home: &Path,
    member_dir: &Path,
    writable: bool,
) -> Result<SharedEnv, &'static str> {
    let member_config = member_dir.join("config");
    let member_gcloud = member_config.join("gcloud");
    let member_git = member_config.join("git");
    let member_docker = member_dir.join("docker");
    let member_ssh = member_dir.join("ssh");
    ensure_private_dir(&member_gcloud)?;
    ensure_private_dir(&member_git)?;
    ensure_private_dir(&member_docker)?;
    ensure_private_dir(&member_ssh)?;

    let mode = if writable { "--bind" } else { "--ro-bind" };
    mount(cmd, mode, &member_config);
    mount(cmd, mode, &member_docker);
    mount(cmd, mode, &member_ssh);

    let xdg_config_home = bind_member_overlay(cmd, mode, &member_config, &home.join(".config"));
    let docker_config = bind_member_overlay(cmd, mode, &member_docker, &home.join(".docker"));
    let _ = bind_member_overlay(cmd, mode, &member_ssh, &home.join(".ssh"));
    mask_host_secret_files(cmd, home);

    let cloudsdk_config = xdg_config_home.join("gcloud");
    let git_config_global = xdg_config_home.join("git/config");
    Ok(SharedEnv {
        xdg_config_home,
        cloudsdk_config,
        docker_config,
        git_config_global,
    })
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

fn copy_command_envs(cmd: &mut Command, original: &Command, shared_env: Option<SharedEnv>) {
    for (key, value) in original.get_envs() {
        if key == crate::gomind::ANTIGRAVITY_MCP_CONFIG_ENV {
            cmd.env_remove(key);
            continue;
        }
        match value {
            Some(value) => cmd.env(key, value),
            None => cmd.env_remove(key),
        };
    }
    if let Some(env) = shared_env {
        cmd.env("XDG_CONFIG_HOME", env.xdg_config_home)
            .env("CLOUDSDK_CONFIG", env.cloudsdk_config)
            .env("DOCKER_CONFIG", env.docker_config)
            .env("GIT_CONFIG_GLOBAL", env.git_config_global);
    }
}

fn linux_command(
    original: &Command,
    workspace: Option<&Path>,
    home: &Path,
    scope: &SandboxScope,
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
    prepare_home(&mut cmd, home, !matches!(scope, SandboxScope::Personal));
    cmd.env("TMPDIR", "/tmp");
    tool_state(&mut cmd, original, home);
    let shared_env = match scope {
        SandboxScope::IsolatedMember(member) => Some(shared_member_state(
            &mut cmd,
            home,
            member,
            workspace.is_some(),
        )?),
        SandboxScope::Personal | SandboxScope::HostOwner => {
            if workspace.is_some() {
                workspace_tool_state(&mut cmd, original, home);
            }
            None
        }
    };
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
    copy_command_envs(&mut cmd, original, shared_env);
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
    let scope = crate::shared::sandbox_scope();
    linux_command(&original, workspace, &home_dir(), &scope)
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
        let wrapped =
            linux_command(&original, Some(&root), &root, &SandboxScope::Personal).unwrap();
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
        let prompt = linux_command(&original, None, &root, &SandboxScope::Personal).unwrap();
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

    #[test]
    fn mounts_per_turn_antigravity_mcp_overlay_without_touching_host_and_strips_internal_env() {
        let dir = std::env::temp_dir().join(format!("benri-agy-sandbox-{}", random_hex(6)));
        let home = dir.join("home");
        let cfg_dir = home.join(".gemini/config");
        let plugins_dir = cfg_dir.join("plugins");
        let sibling_cfg = cfg_dir.join("config.json");
        let overlay = dir.join("overlay.json");
        fs::create_dir_all(&plugins_dir).unwrap();
        fs::write(&sibling_cfg, "{}").unwrap();
        fs::write(&overlay, "{\"mcpServers\":{}}").unwrap();

        // Case 1: Host mcp_config.json does not exist yet -> uses tmpfs + sibling re-binds.
        let mut original = Command::new("agy");
        original.env(crate::gomind::ANTIGRAVITY_MCP_CONFIG_ENV, &overlay);
        let wrapped = linux_command(&original, None, &home, &SandboxScope::Personal).unwrap();
        let args: Vec<&str> = wrapped.get_args().map(|v| v.to_str().unwrap()).collect();
        let cfg_dir_str = cfg_dir.to_str().unwrap();
        let target_str = cfg_dir.join("mcp_config.json").to_str().unwrap().to_owned();
        let overlay_str = overlay.to_str().unwrap();
        assert!(args.windows(2).any(|w| w == ["--tmpfs", cfg_dir_str]));
        assert!(args
            .windows(3)
            .any(|w| w == ["--ro-bind", overlay_str, target_str.as_str()]));
        assert!(!cfg_dir.join("mcp_config.json").exists());
        assert!(wrapped
            .get_envs()
            .any(|(k, v)| k == crate::gomind::ANTIGRAVITY_MCP_CONFIG_ENV && v.is_none()));

        // Case 2: Host mcp_config.json already exists -> direct read-only bind over target file.
        fs::write(cfg_dir.join("mcp_config.json"), "{\"mcpServers\":{}}").unwrap();
        let wrapped_existing =
            linux_command(&original, None, &home, &SandboxScope::Personal).unwrap();
        let existing_args: Vec<&str> = wrapped_existing
            .get_args()
            .map(|v| v.to_str().unwrap())
            .collect();
        assert!(!existing_args
            .windows(2)
            .any(|w| w == ["--tmpfs", cfg_dir_str]));
        assert!(existing_args
            .windows(3)
            .any(|w| w == ["--ro-bind", overlay_str, target_str.as_str()]));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mounts_gcloud_and_docker_config_only_for_workspace_sessions() {
        let dir = std::env::temp_dir().join(format!("benri-cloud-cfg-{}", random_hex(6)));
        let home = dir.join("home");
        let root = dir.join("worktree");
        let gcloud = home.join(".config/gcloud");
        let docker = home.join(".docker");
        let custom_gcloud = dir.join("custom-gcloud");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&gcloud).unwrap();
        fs::create_dir_all(&docker).unwrap();
        fs::create_dir_all(&custom_gcloud).unwrap();
        let canonical_root = root.canonicalize().unwrap();

        let mut original = Command::new("example");
        original.env("CLOUDSDK_CONFIG", &custom_gcloud);

        // Workspace session gets writable binds for gcloud, docker and custom CLOUDSDK_CONFIG.
        let work = linux_command(
            &original,
            Some(&canonical_root),
            &home,
            &SandboxScope::Personal,
        )
        .unwrap();
        let work_args: Vec<&str> = work.get_args().map(|v| v.to_str().unwrap()).collect();
        for expected in [&gcloud, &docker, &custom_gcloud] {
            let s = expected.to_str().unwrap();
            assert!(
                work_args.windows(3).any(|w| w == ["--bind", s, s]),
                "missing writable bind for {s}"
            );
        }

        // Read-only evaluator / prompt sessions (workspace = None) must NOT get them writable.
        let eval = linux_command(&original, None, &home, &SandboxScope::Personal).unwrap();
        let eval_args: Vec<&str> = eval.get_args().map(|v| v.to_str().unwrap()).collect();
        for forbidden in [&gcloud, &docker, &custom_gcloud] {
            let s = forbidden.to_str().unwrap();
            assert!(
                !eval_args.windows(3).any(|w| w == ["--bind", s, s]),
                "unexpected writable bind for {s}"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    fn has_bind(args: &[&str], flag: &str, src: &Path, dst: &Path) -> bool {
        let (Some(src), Some(dst)) = (src.to_str(), dst.to_str()) else {
            return false;
        };
        args.windows(3).any(|w| w == [flag, src, dst])
    }

    fn has_env(cmd: &Command, key: &str, value: &Path) -> bool {
        cmd.get_envs()
            .any(|(k, v)| k == key && v == Some(value.as_os_str()))
    }

    #[test]
    fn isolates_config_docker_ssh_and_git_for_teammates_in_shared_mode() {
        let dir = std::env::temp_dir().join(format!("benri-shared-cfg-{}", random_hex(6)));
        let home = dir.join("home");
        let root = dir.join("worktree");
        let host_config = home.join(".config");
        let host_gcloud = host_config.join("gcloud");
        let host_docker = home.join(".docker");
        let host_ssh = home.join(".ssh");
        let host_gitconfig = home.join(".gitconfig");
        let host_git_creds = home.join(".git-credentials");
        let shared_root = home.join(".local/share/benri/shared");
        let member = shared_root.join("repo/ssh-1002");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&host_gcloud).unwrap();
        fs::create_dir_all(&host_docker).unwrap();
        fs::create_dir_all(&host_ssh).unwrap();
        fs::create_dir_all(&member).unwrap();
        fs::write(&host_gitconfig, "[credential]\nhelper = store\n").unwrap();
        fs::write(&host_git_creds, "https://user:secret@github.com\n").unwrap();
        let canonical_root = root.canonicalize().unwrap();

        let scope = SandboxScope::IsolatedMember(member.clone());
        let mut original = Command::new("example");
        original.env("CLOUDSDK_CONFIG", &host_gcloud);
        let work = linux_command(&original, Some(&canonical_root), &home, &scope).unwrap();
        let args: Vec<&str> = work.get_args().map(|v| v.to_str().unwrap()).collect();

        let member_cfg = member.join("config");
        let member_docker = member.join("docker");
        let member_ssh = member.join("ssh");
        let dev_null = Path::new("/dev/null");

        let tmpfs_pos = args
            .windows(2)
            .position(|w| w == ["--tmpfs", shared_root.to_str().unwrap()])
            .expect("missing --tmpfs on shared root");
        let cfg_bind_pos = args
            .windows(3)
            .position(|w| {
                w == [
                    "--bind",
                    member_cfg.to_str().unwrap(),
                    host_config.to_str().unwrap(),
                ]
            })
            .expect("missing member config bind");
        assert!(tmpfs_pos < cfg_bind_pos);
        assert!(has_bind(&args, "--bind", &member_docker, &host_docker));
        assert!(has_bind(&args, "--bind", &member_ssh, &host_ssh));
        assert!(has_bind(&args, "--ro-bind", dev_null, &host_gitconfig));
        assert!(has_bind(&args, "--ro-bind", dev_null, &host_git_creds));
        assert!(!has_bind(&args, "--bind", &host_gcloud, &host_gcloud));
        assert!(has_env(&work, "XDG_CONFIG_HOME", &host_config));
        assert!(has_env(&work, "CLOUDSDK_CONFIG", &host_gcloud));
        assert!(has_env(&work, "DOCKER_CONFIG", &host_docker));
        assert!(has_env(
            &work,
            "GIT_CONFIG_GLOBAL",
            &host_config.join("git/config")
        ));

        // Evaluator in shared mode masks host ~/.config, ~/.docker, and ~/.ssh read-only.
        let eval = linux_command(&original, None, &home, &scope).unwrap();
        let eval_args: Vec<&str> = eval.get_args().map(|v| v.to_str().unwrap()).collect();
        assert!(has_bind(&eval_args, "--ro-bind", &member_cfg, &host_config));
        assert!(has_bind(
            &eval_args,
            "--ro-bind",
            &member_docker,
            &host_docker
        ));
        assert!(has_bind(&eval_args, "--ro-bind", &member_ssh, &host_ssh));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn host_owner_in_shared_mode_keeps_own_config_and_masks_shared_root() {
        let dir = std::env::temp_dir().join(format!("benri-host-owner-{}", random_hex(6)));
        let home = dir.join("home");
        let root = dir.join("worktree");
        let host_config = home.join(".config");
        let host_gcloud = host_config.join("gcloud");
        let host_docker = home.join(".docker");
        let host_ssh = home.join(".ssh");
        let shared_root = home.join(".local/share/benri/shared");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&host_gcloud).unwrap();
        fs::create_dir_all(&host_docker).unwrap();
        fs::create_dir_all(&host_ssh).unwrap();
        fs::create_dir_all(&shared_root).unwrap();
        let canonical_root = root.canonicalize().unwrap();

        let original = Command::new("example");
        let work = linux_command(
            &original,
            Some(&canonical_root),
            &home,
            &SandboxScope::HostOwner,
        )
        .unwrap();
        let args: Vec<&str> = work.get_args().map(|v| v.to_str().unwrap()).collect();

        let shared_root_str = shared_root.to_str().unwrap();
        let host_cfg_str = host_config.to_str().unwrap();
        let host_gcloud_str = host_gcloud.to_str().unwrap();
        let host_docker_str = host_docker.to_str().unwrap();

        // Still hides teammates' directories under benri/shared.
        assert!(args.windows(2).any(|w| w == ["--tmpfs", shared_root_str]));
        // Keeps the host owner's own ~/.config (including gh/git), writable gcloud and docker.
        assert!(!args
            .windows(3)
            .any(|w| w[0] == "--bind" && w[2] == host_cfg_str));
        assert!(args
            .windows(3)
            .any(|w| w == ["--bind", host_gcloud_str, host_gcloud_str]));
        assert!(args
            .windows(3)
            .any(|w| w == ["--bind", host_docker_str, host_docker_str]));
        assert!(!work.get_envs().any(|(k, _)| k == "GIT_CONFIG_GLOBAL"));

        let _ = fs::remove_dir_all(&dir);
    }
}
