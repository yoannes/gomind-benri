use super::{api, process, Context, Grant, Result};
use crate::protocol::random_hex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

fn system_git(path: &Path) -> Command {
    let mut cmd = process::tool("/usr/bin/git");
    cmd.current_dir(path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1");
    cmd
}

fn local(path: &Path) -> Command {
    let mut cmd = system_git(path);
    cmd.env("HOME", crate::protocol::home_dir());
    for key in [
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_KEY_0",
        "GIT_CONFIG_VALUE_0",
        "GIT_CONFIG_KEY_1",
        "GIT_CONFIG_VALUE_1",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd
}

fn read(path: &Path, args: &[&str]) -> Result<String> {
    let output = process::run(local(path).args(args), b"", 8).map_err(|_| "checkout")?;
    Ok(output.trim_end_matches('\n').to_owned())
}

pub(super) fn valid_repo(repo: &str) -> bool {
    let Some((org, name)) = repo.split_once('/') else {
        return false;
    };
    !org.is_empty()
        && org.len() <= 39
        && org.as_bytes()[0].is_ascii_alphanumeric()
        && org
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        && !matches!(name, "" | "." | "..")
        && name.len() <= 100
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn parse_origin(raw: &str) -> Result<String> {
    let raw = raw.trim_end_matches('/');
    let path = [
        "git@github.com:",
        "https://github.com/",
        "ssh://git@github.com/",
    ]
    .iter()
    .find_map(|prefix| raw.strip_prefix(prefix))
    .ok_or("origin")?;
    let repo = path.strip_suffix(".git").unwrap_or(path);
    if !valid_repo(repo) {
        return Err("origin");
    }
    Ok(repo.to_owned())
}

pub(super) fn origin(root: &str) -> Result<String> {
    if !Path::new(root).join(".git").exists() {
        return Err("checkout");
    }
    parse_origin(
        &read(
            Path::new(root),
            &["config", "--local", "--get-all", "remote.origin.url"],
        )
        .map_err(|_| "origin")?,
    )
}

pub(super) fn valid_branch(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 240
        && !name.starts_with('-')
        && name != "HEAD"
        && !name.contains("..")
        && !name.ends_with('.')
        && name
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./+".contains(&b))
}

fn oid(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Head {
    pub path: String,
    pub branch: String,
    pub commit: String,
}

impl Head {
    pub fn load(c: &Context, path: &str) -> Result<Self> {
        let dir = Path::new(path);
        if !dir.is_absolute() || path.len() > 4096 || path.chars().any(char::is_control) {
            return Err("checkout");
        }
        c.check_workspace(dir).map_err(|_| "checkout")?;
        let top = read(dir, &["rev-parse", "--show-toplevel"])?;
        if fs::canonicalize(dir).map_err(|_| "checkout")?
            != fs::canonicalize(top).map_err(|_| "checkout")?
        {
            return Err("checkout");
        }
        let reference = read(dir, &["symbolic-ref", "-q", "HEAD"]).map_err(|_| "branch")?;
        let branch = reference
            .strip_prefix("refs/heads/")
            .filter(|b| valid_branch(b))
            .ok_or("branch")?;
        let commit = read(dir, &["rev-parse", "--verify", "HEAD^{commit}"])?;
        if !oid(&commit) {
            return Err("branch");
        }
        Ok(Self {
            path: path.to_owned(),
            branch: branch.to_owned(),
            commit,
        })
    }

    pub fn verify(&self, c: &Context, grant: &Grant) -> Result<()> {
        if !c.allowed() || !grant.matches(c) || *self != Self::load(c, &self.path)? {
            return Err("stale");
        }
        Ok(())
    }

    pub fn advanced(&self, c: &Context) -> Result<Self> {
        let current = Self::load(c, &self.path)?;
        if self.branch != current.branch || !oid(&self.commit) || self.commit == current.commit {
            return Err("stale");
        }
        read(
            Path::new(&self.path),
            &["merge-base", "--is-ancestor", &self.commit, &current.commit],
        )
        .map_err(|_| "stale")?;
        Ok(current)
    }

    fn pre_push(&self, remote: &str, url: &str) -> Result<()> {
        let dir = Path::new(&self.path);
        let hook = dir.join(read(dir, &["rev-parse", "--git-path", "hooks/pre-push"])?);
        match fs::metadata(&hook) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Ok(meta) if meta.permissions().mode() & 0o111 == 0 => return Ok(()),
            Ok(meta) if meta.is_file() => {}
            _ => return Err("hook"),
        }
        let mut cmd = process::tool(hook.to_str().ok_or("hook")?);
        cmd.current_dir(dir)
            .env("PATH", crate::protocol::augmented_path())
            .env("HOME", crate::protocol::home_dir())
            .args(["origin", url]);
        let line = format!(
            "refs/heads/{0} {1} refs/heads/{0} {remote}\n",
            self.branch, self.commit
        );
        process::run(&mut cmd, line.as_bytes(), 120).map_err(|_| "hook")?;
        Ok(())
    }
}

// Never give a network credential to the shared checkout's own Git process.
// A fresh bare repository has no workspace hooks, URLs or credential helpers.
struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Scratch {
    fn new(root: &Path) -> Result<Self> {
        let dir = root.join(format!("transfer-{}", random_hex(16)));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|_| "storage")?;
        let scratch = Self(dir);
        process::run(
            scratch.git().args(["init", "--bare", "--template="]),
            b"",
            8,
        )?;
        Ok(scratch)
    }

    fn git(&self) -> Command {
        let mut cmd = system_git(&self.0);
        cmd.env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_ALLOW_PROTOCOL", "https")
            .args([
                "-c",
                "http.followRedirects=false",
                "-c",
                "credential.helper=",
            ]);
        cmd
    }

    fn remote_head(&self, grant: &Grant, head: &Head) -> Result<String> {
        let mut git = self.git();
        process::password(&mut git, &api::token(grant, "fetch")?)?;
        let reference = format!("refs/heads/{}", head.branch);
        let result = process::run(
            git.args(["ls-remote", "--refs", "--", &grant.url(), &reference]),
            b"",
            60,
        )?;
        if result.is_empty() {
            return Ok("0".repeat(40));
        }
        let (sha, name) = result.trim_end().split_once('\t').ok_or("transport")?;
        if !oid(sha) || name != reference {
            return Err("transport");
        }
        Ok(sha.to_owned())
    }
}

pub(super) fn fetch(c: &Context, grant: &Grant, root: &Path) -> Result<()> {
    let scratch = Scratch::new(root)?;
    let mut git = scratch.git();
    process::password(&mut git, &api::token(grant, "fetch")?)?;
    if !c.allowed() || !grant.matches(c) {
        return Err("stale");
    }
    git.args([
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--",
        &grant.url(),
        "+refs/heads/*:refs/heads/*",
    ]);
    process::run(&mut git, b"", 180)?;
    if !c.allowed() || !grant.matches(c) {
        return Err("stale");
    }
    let mut import = local(Path::new(&c.repository));
    import
        .env("GIT_ALLOW_PROTOCOL", "file")
        .args(["fetch", "--no-tags", "--no-recurse-submodules", "--"])
        .arg(&scratch.0)
        .arg("+refs/heads/*:refs/remotes/origin/*");
    process::run(&mut import, b"", 120)?;
    Ok(())
}

pub(super) fn published(grant: &Grant, head: &Head, root: &Path) -> Result<bool> {
    Ok(Scratch::new(root)?.remote_head(grant, head)? == head.commit)
}

pub(super) fn push(c: &Context, grant: &Grant, head: &Head, root: &Path) -> Result<()> {
    let scratch = Scratch::new(root)?;
    let remote = scratch.remote_head(grant, head)?;
    if remote == head.commit {
        return Ok(());
    }
    head.verify(c, grant)?;
    head.pre_push(&remote, &grant.url())?;
    let objects = read(
        Path::new(&head.path),
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ],
    )?;
    if !objects.starts_with('/') || objects.contains([':', '\n']) {
        return Err("checkout");
    }
    let mut git = scratch.git();
    process::password(&mut git, &api::token(grant, "push")?)?;
    head.verify(c, grant)?;
    let target = format!("{}:refs/heads/{}", head.commit, head.branch);
    git.env("GIT_ALTERNATE_OBJECT_DIRECTORIES", objects).args([
        "push",
        "--porcelain",
        "--",
        &grant.url(),
        &target,
    ]);
    if process::run(&mut git, b"", 180).is_err() {
        if !c.allowed() {
            return Err("push_unknown");
        }
        return match scratch.remote_head(grant, head) {
            Ok(current) if current == head.commit => Ok(()),
            Ok(_) => Err("push_failed"),
            Err(_) => Err("push_unknown"),
        };
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_unambiguous_github_origins_and_full_branch_names() {
        for value in [
            "https://github.com/team/app.git",
            "git@github.com:team/app",
            "ssh://git@github.com/team/app.git",
        ] {
            assert_eq!(parse_origin(value).unwrap(), "team/app");
        }
        for value in [
            "https://github.com.evil/team/app",
            "https://github.com/team/..",
            "git@github.com:team/app\nx",
            "https://user@github.com/team/app",
            "https://github.com/team/a?b",
        ] {
            assert!(parse_origin(value).is_err());
        }
        for branch in [
            "HEAD",
            "-f",
            "next:main",
            "a..b",
            "a/.b",
            "x.lock",
            "x/*",
            "a\nb",
            "/main",
            "x/",
        ] {
            assert!(!valid_branch(branch))
        }
        assert!(valid_branch("team/issue-42"));
    }
}
