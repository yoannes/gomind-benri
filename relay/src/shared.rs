//! Trusted-team mode. The SSH bridge authenticates with its kernel UID.
//! Everything after the bridge, including workspace tools, runs as the hosting account.
mod activity;
pub(crate) mod github;
pub(crate) mod transport;

use crate::protocol::{home_dir, random_hex, send, sha256_hex};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::sync::OnceLock;

pub(crate) const CONTEXT: &str = "BENRI_SHARED_CONTEXT";
static MEMBER: OnceLock<Context> = OnceLock::new();

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Profile {
    pub(crate) repository: String,
    git_name: String,
    git_email: String,
    editor: String,
    timezone: String,
}

impl Profile {
    fn valid(&self) -> bool {
        self.repository.starts_with('/')
            && self.repository.len() <= 4096
            && !self
                .repository
                .split('/')
                .skip(1)
                .any(|part| matches!(part, "" | "." | ".."))
            && !self.repository.chars().any(char::is_control)
            && [&self.git_name, &self.git_email].iter().all(|s| {
                !s.trim().is_empty()
                    && s.len() <= 256
                    && !s.contains(['<', '>'])
                    && !s.chars().any(char::is_control)
            })
            && !self.git_email.chars().any(char::is_whitespace)
            && self
                .git_email
                .split_once('@')
                .is_some_and(|(name, domain)| {
                    !name.is_empty() && !domain.is_empty() && !domain.contains('@')
                })
            && [&self.editor, &self.timezone].iter().all(|s| {
                s.len() <= 80
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_./+".contains(&b))
            })
    }

    fn apply(&self, cmd: &mut Command) {
        cmd.env("GIT_CONFIG_COUNT", "2")
            .env("GIT_CONFIG_KEY_0", "user.name")
            .env("GIT_CONFIG_VALUE_0", &self.git_name)
            .env("GIT_CONFIG_KEY_1", "user.email")
            .env("GIT_CONFIG_VALUE_1", &self.git_email);
        for key in [
            "GIT_AUTHOR_NAME",
            "GIT_AUTHOR_EMAIL",
            "GIT_COMMITTER_NAME",
            "GIT_COMMITTER_EMAIL",
        ] {
            cmd.env_remove(key);
        }
        if !self.editor.is_empty() {
            cmd.env("EDITOR", &self.editor);
        }
        if !self.timezone.is_empty() {
            cmd.env("TZ", &self.timezone);
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Context {
    policy: PathBuf,
    repository: String,
    uid: u32,
    name: String,
    connection: String,
}

fn members(file: &Path, repository: &str) -> Option<Vec<(u32, String)>> {
    let contents = fs::read_to_string(file).ok()?;
    let mut lines = contents.lines();
    if lines.next()? != repository {
        return None;
    }
    lines
        .map(|line| {
            let (uid, name) = line.split_once(' ')?;
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            {
                return None;
            }
            Some((uid.parse().ok()?, name.to_owned()))
        })
        .collect()
}

impl Context {
    fn authorize(policy: &str, uid: u32, profile: &Profile) -> Option<Self> {
        if !profile.valid() {
            return None;
        }
        let repository = &profile.repository;
        let file = Path::new(policy).join(sha256_hex(repository.as_bytes()));
        let (_, name) = members(&file, repository)?
            .into_iter()
            .find(|item| item.0 == uid)?;
        Some(Self {
            policy: file,
            repository: repository.clone(),
            uid,
            name,
            connection: random_hex(12),
        })
    }

    // The existing shared command bridge sets BENRI_MEMBER from its authenticated
    // peer. Resolve that member again against the same project's grants.
    fn for_mcp_bridge(policies: &Path, repository: &str, member: &str) -> Option<Self> {
        let policy = policies.join(sha256_hex(repository.as_bytes()));
        let rows = members(&policy, repository)?;
        let mut matching = rows.iter().filter(|(_, name)| name == member);
        let (uid, name) = matching.next()?;
        if *uid == 0 || matching.next().is_some() {
            return None;
        }
        Some(Self {
            policy,
            repository: repository.to_owned(),
            uid: *uid,
            name: name.to_owned(),
            connection: random_hex(12),
        })
    }

    fn allowed(&self) -> bool {
        members(&self.policy, &self.repository).is_some_and(|list| {
            list.iter()
                .any(|(id, name)| *id == self.uid && *name == self.name)
        })
    }

    fn owner(&self) -> String {
        format!("ssh-{}", self.uid)
    }

    fn root(&self) -> PathBuf {
        home_dir()
            .join(".local/share/benri/shared")
            .join(sha256_hex(self.repository.as_bytes()))
    }

    fn is_admin(&self) -> bool {
        if !self.allowed() {
            return false;
        }
        let Some(admin_file) = self
            .policy
            .parent()
            .and_then(Path::parent)
            .map(|p| p.join("admin"))
        else {
            return false;
        };
        let Ok(meta) = fs::symlink_metadata(&admin_file) else {
            return false;
        };
        if !meta.is_file() || meta.len() > 64 {
            return false;
        }
        fs::read_to_string(&admin_file)
            .ok()
            .and_then(|raw| raw.trim().parse::<u32>().ok())
            == Some(self.uid)
    }

    fn check_workspace(&self, path: &Path) -> Result<(), String> {
        let root = Path::new(&self.repository);
        if root == path && root.is_dir() {
            return Ok(());
        }
        if !path.join(".git").exists() || !root.join(".git").exists() {
            return Err("Choose a worktree in this shared project.".into());
        }
        crate::autopilot::preflight::verify_worktree_belongs_to_repo(root, path)
            .map_err(|_| "Workspace is outside the shared project.".to_owned())
    }
}

pub(crate) fn authorize_mcp_bridge(repository: &str, installation: &str) -> Option<()> {
    let policies = match installation {
        "host" => home_dir().join(".local/share/benri-host/projects"),
        "system" => PathBuf::from("/etc/benri-shared/projects"),
        _ => return None,
    };
    let member = std::env::var("BENRI_MEMBER").ok()?;
    MEMBER
        .set(Context::for_mcp_bridge(&policies, repository, &member)?)
        .ok()
}

pub fn repository() -> Option<&'static str> {
    MEMBER.get().map(|c| c.repository.as_str())
}

pub fn owner() -> Option<String> {
    MEMBER.get().map(Context::owner)
}

pub fn storage(kind: &str) -> PathBuf {
    match MEMBER.get() {
        Some(c) => c.root().join(c.owner()).join(kind),
        None => home_dir().join(".local/share/benri").join(kind),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SandboxScope {
    Personal,
    HostOwner,
    IsolatedMember(PathBuf),
}

impl Context {
    fn sandbox_scope_for_euid(&self, euid: u32) -> SandboxScope {
        if self.uid == euid {
            SandboxScope::HostOwner
        } else {
            SandboxScope::IsolatedMember(self.root().join(self.owner()))
        }
    }
}

pub(crate) fn sandbox_scope() -> SandboxScope {
    let Some(c) = MEMBER.get() else {
        return SandboxScope::Personal;
    };
    // SAFETY: geteuid takes no parameters and has no preconditions.
    let euid = unsafe { libc::geteuid() };
    c.sandbox_scope_for_euid(euid)
}

pub(crate) fn project_storage(file_name: &str) -> Option<PathBuf> {
    MEMBER.get().map(|c| c.root().join(file_name))
}

pub(crate) fn is_admin() -> bool {
    MEMBER.get().is_none_or(Context::is_admin)
}

pub fn check_workspace(path: &Path) -> Result<(), String> {
    MEMBER.get().map_or(Ok(()), |c| c.check_workspace(path))
}

pub fn revoked() -> bool {
    MEMBER.get().is_some_and(|c| !c.allowed())
}

// Agents and Autopilot may be blocked waiting for a CLI long after SSH
// disconnects. Only a detached worker may signal its own process group.
pub fn watch_worker() {
    if MEMBER.get().is_none() {
        return;
    }
    std::thread::spawn(|| {
        while !revoked() {
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
        // SAFETY: the current process must be the live session leader from
        // setsid. Never signal an inherited group or a PID read from disk.
        unsafe {
            let pid = libc::getpid();
            if pid > 1 && libc::getsid(0) == pid && libc::getpgrp() == pid {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    });
}

pub fn entry(args: &[String]) -> Option<ExitCode> {
    let result = match args.get(1).map(String::as_str) {
        Some("--serve") if args.len() == 4 => transport::serve(&args[2], &args[3]),
        Some("--host-bridge") if (5..=6).contains(&args.len()) => {
            transport::host_bridge(&args[2], &args[3], &args[4], args.get(5).cloned())
        }
        Some("--bridge") if (4..=5).contains(&args.len()) => {
            transport::bridge(&args[2], &args[3], args.get(4).cloned())
        }
        _ => {
            if let Ok(raw) = std::env::var(CONTEXT) {
                let Ok(member) = serde_json::from_str::<Context>(&raw) else {
                    return Some(ExitCode::FAILURE);
                };
                if !member.allowed() {
                    return Some(ExitCode::from(77));
                }
                let _ = MEMBER.set(member);
            }
            return None;
        }
    };
    Some(result.unwrap_or_else(|_| {
        eprintln!("Shared relay unavailable. Check Project settings and your host access.");
        ExitCode::from(125)
    }))
}

pub fn handle(msg: &mut Value) -> bool {
    let Some(c) = MEMBER.get() else { return false };
    if !msg.is_object() {
        return true;
    }
    // All existing account/session/Autopilot handlers use this field.
    // Ignore any claimed desktop identity, even for a Git-only project.
    msg["ownerUserId"] = json!(c.owner());
    let response = if !c.allowed() {
        Err("Shared project access revoked.".to_owned())
    } else {
        match msg["type"].as_str() {
            Some("shared_github") => {
                github::request(c, msg);
                return true;
            }
            Some("shared_snapshot") => {
                activity::snapshot(c, msg);
                return true;
            }
            Some("shared_event" | "shared_staged") => {
                let msg = msg.clone();
                std::thread::spawn(move || {
                    let response = if msg["type"] == "shared_staged" {
                        activity::staged(c, &msg)
                    } else {
                        activity::event(c, &msg)
                    };
                    reply(&msg["reqId"], response);
                });
                return true;
            }
            Some("subscribe_terminal")
                if !crate::sessions::is_benri_terminal_handle(
                    msg["handle"].as_str().unwrap_or_default(),
                ) =>
            {
                Err("Only Benri terminals are available on a shared relay.".to_owned())
            }
            Some("subscribe_agent")
                if !crate::sessions::is_benri_agent_id(
                    msg["sessionId"].as_str().unwrap_or_default(),
                ) =>
            {
                Err("Only Benri agents are available on a shared relay.".to_owned())
            }
            _ => return false,
        }
    };
    reply(&msg["reqId"], response);
    true
}

fn reply(id: &Value, response: Result<Value, String>) {
    match response {
        Ok(result) => send(&json!({"type":"rpc_result","reqId":id,"ok":true,"result":result})),
        Err(error) => send(&json!({"type":"rpc_result","reqId":id,"ok":false,"error":error})),
    }
}

pub fn started(path: &str, kind: &str) {
    if let Some(c) = MEMBER.get() {
        activity::record(c, path, kind);
    }
}

pub fn disconnect() {
    if let Some(c) = MEMBER.get() {
        activity::disconnect(c);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> Profile {
        Profile {
            repository: "/projects/sample".into(),
            git_name: "Developer".into(),
            git_email: "developer@example.invalid".into(),
            editor: "vi".into(),
            timezone: "Asia/Tokyo".into(),
        }
    }

    #[test]
    fn policy_binds_repository_and_peer_uid_and_rechecks_removal() {
        let dir = std::env::temp_dir().join(format!("benri-policy-{}", random_hex(10)));
        fs::create_dir(&dir).unwrap();
        let policy = dir.to_str().unwrap();
        let mut p = profile();
        let file = dir.join(sha256_hex(p.repository.as_bytes()));
        fs::write(&file, "/projects/sample\n1001 developer\n1002 reviewer\n").unwrap();
        let developer = Context::authorize(policy, 1001, &p).unwrap();
        let reviewer = Context::authorize(policy, 1002, &p).unwrap();
        assert_eq!(reviewer.name, "reviewer");
        assert_eq!(developer.owner(), "ssh-1001");
        assert_ne!(developer.owner(), reviewer.owner());
        assert_eq!(
            Context::for_mcp_bridge(&dir, &p.repository, "reviewer")
                .unwrap()
                .owner(),
            reviewer.owner()
        );
        assert!(Context::for_mcp_bridge(&dir, &p.repository, "uninvited").is_none());
        assert!(Context::authorize(policy, 1003, &p).is_none());
        p.repository = "/projects/other".into();
        assert!(Context::authorize(policy, 1001, &p).is_none());
        assert!(Context::for_mcp_bridge(&dir, &p.repository, "reviewer").is_none());
        fs::write(&file, "/projects/sample\n1002 reviewer\n").unwrap();
        assert!(!developer.allowed());
        assert!(reviewer.allowed());
        assert!(Context::for_mcp_bridge(&dir, "/projects/sample", "developer").is_none());
        fs::write(&file, "/projects/other\n1002 reviewer\n").unwrap();
        assert!(!reviewer.allowed());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn bridge_rejects_arbitrary_environment_and_invalid_identity() {
        let mut raw = serde_json::to_value(profile()).unwrap();
        raw["ownerUserId"] = json!("ssh-1001");
        assert!(serde_json::from_value::<Profile>(raw).is_err());
        for (key, bad) in [
            ("repository", "/a/../b"),
            ("repository", "/a\nb"),
            ("gitName", "bad\rname"),
            ("gitEmail", "invalid email@host"),
            ("editor", "vi; echo bad"),
            ("timezone", "TZ=UTC"),
        ] {
            let mut raw = serde_json::to_value(profile()).unwrap();
            raw[key] = json!(bad);
            assert!(!serde_json::from_value::<Profile>(raw).unwrap().valid());
        }
    }

    #[test]
    fn admin_check_requires_matching_uid_and_regular_admin_file() {
        let base = std::env::temp_dir().join(format!("benri-admin-{}", random_hex(10)));
        let projects = base.join("projects");
        fs::create_dir_all(&projects).unwrap();
        let p = profile();
        let policy_file = projects.join(sha256_hex(p.repository.as_bytes()));
        fs::write(&policy_file, "/projects/sample\n1001 host\n1002 teammate\n").unwrap();

        let policy_str = projects.to_str().unwrap();
        let host = Context::authorize(policy_str, 1001, &p).unwrap();
        let teammate = Context::authorize(policy_str, 1002, &p).unwrap();

        // Missing admin file denies edit access.
        assert!(!host.is_admin());
        assert!(!teammate.is_admin());

        // Matching regular admin file grants only the host UID.
        let admin_file = base.join("admin");
        fs::write(&admin_file, "1001\n").unwrap();
        assert!(host.is_admin());
        assert!(!teammate.is_admin());

        // Revoking the host from the project policy revokes admin immediately.
        fs::write(&policy_file, "/projects/sample\n1002 teammate\n").unwrap();
        assert!(!host.is_admin());
        fs::write(&policy_file, "/projects/sample\n1001 host\n1002 teammate\n").unwrap();
        assert!(host.is_admin());

        // A symlink admin file must be rejected.
        let target = base.join("real-admin");
        fs::write(&target, "1001\n").unwrap();
        fs::remove_file(&admin_file).unwrap();
        std::os::unix::fs::symlink(&target, &admin_file).unwrap();
        assert!(!host.is_admin());

        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn sandbox_scope_distinguishes_host_owner_from_teammates_and_service_account() {
        let base = std::env::temp_dir().join(format!("benri-scope-{}", random_hex(10)));
        fs::create_dir_all(&base).unwrap();
        let p = profile();
        let policy_file = base.join(sha256_hex(p.repository.as_bytes()));
        fs::write(&policy_file, "/projects/sample\n1001 host\n1002 teammate\n").unwrap();

        let policy_str = base.to_str().unwrap();
        let host = Context::authorize(policy_str, 1001, &p).unwrap();
        let teammate = Context::authorize(policy_str, 1002, &p).unwrap();

        // Host-account shared mode (relay runs as host UID 1001):
        assert_eq!(host.sandbox_scope_for_euid(1001), SandboxScope::HostOwner);
        assert_eq!(
            teammate.sandbox_scope_for_euid(1001),
            SandboxScope::IsolatedMember(teammate.root().join("ssh-1002"))
        );

        // System service-account mode (relay runs as benri UID 999): everyone is isolated.
        assert_eq!(
            host.sandbox_scope_for_euid(999),
            SandboxScope::IsolatedMember(host.root().join("ssh-1001"))
        );
        assert_eq!(
            teammate.sandbox_scope_for_euid(999),
            SandboxScope::IsolatedMember(teammate.root().join("ssh-1002"))
        );

        fs::remove_dir_all(base).unwrap();
    }
}
