use super::{paths, Scope};
use crate::autopilot::preflight::workspace_identity;
use crate::protocol::run_cmd_limited;
use std::collections::{BTreeMap, BTreeSet, HashMap};

const DIRTY: &str =
    "Code review requires a clean checkout. Resolve staged, unstaged and untracked files first.";
const STALE: &str =
    "The workspace, branch or HEAD changed during review. Inspect it before retrying.";
const BAD_BASE: &str =
    "Cannot resolve the review base. Set a base branch available in the repository.";
const INVALID: &str = "Cannot safely determine the changed files.";
const LIMIT: usize = 4 * 1024 * 1024;

pub(super) struct Git<'a> {
    pub root: &'a str,
}

pub(super) struct Snapshot {
    pub base: String,
    pub tip: String,
    // Unlike tip, the input to this repair review never advances as fixes land.
    pub repair_head: Option<String>,
    identity: String,
    pub files: BTreeMap<String, String>,
}

fn oid(value: &str) -> Result<String, String> {
    let hash = value.trim();
    if !(hash.len() == 40 || hash.len() == 64) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(INVALID.into());
    }
    Ok(hash.into())
}

fn dirty_paths(raw: &str) -> Vec<String> {
    let mut paths = Vec::new();
    let mut entries = raw.split_terminator('\0');
    while let Some(row) = entries.next() {
        let Some(xy) = row.get(..2) else {
            continue;
        };
        if let Some(path) = row.get(3..).filter(|p| !p.is_empty()) {
            paths.push(path.to_owned());
        }
        if xy.bytes().any(|b| matches!(b, b'R' | b'C')) {
            let _ = entries.next();
        }
    }
    paths
}

fn dirty_error(paths: &[String]) -> String {
    match paths.len() {
        0 => DIRTY.into(),
        1 => format!(
            "Code review requires a clean checkout. Uncommitted changes in {}. Resolve or commit them before retrying.",
            paths[0]
        ),
        count => {
            let shown: Vec<&str> = paths.iter().take(3).map(String::as_str).collect();
            let extra = count.saturating_sub(shown.len());
            let suffix = if extra > 0 {
                format!(", +{extra} more")
            } else {
                String::new()
            };
            format!(
                "Code review requires a clean checkout ({count} uncommitted files: {}{suffix}). Resolve or commit them before retrying.",
                shown.join(", ")
            )
        }
    }
}

impl Git<'_> {
    pub fn run(&self, args: &[&str]) -> Result<String, String> {
        let mut cmd = vec!["-C", self.root];
        cmd.extend(args);
        let env = HashMap::from([("GIT_TERMINAL_PROMPT".to_owned(), Some("0".to_owned()))]);
        let (code, out, _) = run_cmd_limited("git", &cmd, 90, Some(&env), 4 * 1024 * 1024 + 1);
        if code != 0 {
            return Err("Git could not complete the code review operation.".into());
        }
        if out.len() > LIMIT || out.contains('\u{fffd}') {
            return Err("Review input is too large or not UTF-8.".into());
        }
        Ok(out)
    }

    pub fn blob(&self, hash: &str) -> Result<String, String> {
        let raw = self.run(&["cat-file", "blob", &oid(hash)?])?;
        paths::text(&raw)?;
        Ok(raw)
    }

    fn branch(&self) -> Result<String, String> {
        self.run(&["symbolic-ref", "--quiet", "--short", "HEAD"])
            .map(|s| s.trim().to_owned())
            .map_err(|_| "Check out a branch to run Code review.".into())
    }

    fn head(&self) -> Result<String, String> {
        oid(&self.run(&["rev-parse", "--verify", "HEAD"])?)
    }

    pub(super) fn retry_base(
        &self,
        previous: &str,
        branch: &str,
    ) -> Result<Option<String>, String> {
        let previous = oid(previous)?;
        // Count at most one commit reachable only from the saved base.
        // The runner can report exit 1 for a killed process, so require
        // successful output to distinguish a rebase from a Git failure.
        let args = [
            "-C",
            self.root,
            "rev-list",
            "--count",
            "--max-count=1",
            &previous,
            "--not",
            &format!("refs/heads/{branch}"),
        ];
        let env = HashMap::from([
            ("GIT_TERMINAL_PROMPT".to_owned(), Some("0".to_owned())),
            ("GIT_NO_LAZY_FETCH".to_owned(), Some("1".to_owned())),
        ]);
        let (code, count, _) = run_cmd_limited("git", &args, 5, Some(&env), 4096);
        match (code, count.trim()) {
            (0, "0") => Ok(Some(previous)),
            (0, "1") => Ok(None),
            _ => Err("Git could not verify the previous Code review commit.".into()),
        }
    }

    pub fn clean(&self) -> Result<(), String> {
        let status = self.run(&["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
        if !status.is_empty() {
            return Err(dirty_error(&dirty_paths(&status)));
        }
        Ok(())
    }

    pub fn verify(&self, snap: &Snapshot) -> Result<(), String> {
        if workspace_identity(self.root).as_ref() != Some(&snap.identity)
            || self.head()? != snap.tip
        {
            return Err(STALE.into());
        }
        Ok(())
    }

    pub fn verify_head(&self, branch: &str, expected: &str) -> Result<(), String> {
        self.clean()?;
        let current_branch = self.branch()?;
        if current_branch != branch {
            return Err(format!(
                "Branch changed during review (expected {branch}, now on {current_branch}). Switch back or re-run Code review."
            ));
        }
        let current_head = self.head()?;
        if current_head != expected {
            let exp = &expected[..expected.len().min(8)];
            let cur = &current_head[..current_head.len().min(8)];
            return Err(format!(
                "HEAD changed after Code review (reviewed {exp}, now at {cur}). Re-run Code review to verify the new commit."
            ));
        }
        Ok(())
    }

    pub(super) fn local_base(
        &self,
        repo: &str,
        requested: Option<&str>,
        tip: &str,
    ) -> Result<String, String> {
        self.merge_base(repo, requested, tip, false)
            .map(|(_, base)| base)
    }

    fn merge_base(
        &self,
        repo: &str,
        requested: Option<&str>,
        tip: &str,
        refresh: bool,
    ) -> Result<(String, String), String> {
        let origin = self.run(&["remote"])?.lines().any(|r| r == "origin");
        let name = if let Some(value) = requested {
            value.strip_prefix("origin/").unwrap_or(value).to_owned()
        } else if origin {
            self.run(&["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
                .ok()
                .and_then(|s| {
                    s.trim()
                        .strip_prefix("refs/remotes/origin/")
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| "main".to_owned())
        } else {
            Git { root: repo }.branch()?
        };
        if name.starts_with('-')
            || self
                .run(&["check-ref-format", &format!("refs/heads/{name}")])
                .is_err()
        {
            return Err(BAD_BASE.into());
        }
        let reference = if origin {
            // Shared projects refresh through the authenticated project bridge.
            if refresh && crate::shared::owner().is_none() {
                let target = format!("refs/heads/{name}:refs/remotes/origin/{name}");
                self.run(&[
                    "fetch",
                    "--no-tags",
                    "--no-recurse-submodules",
                    "origin",
                    &target,
                ])
                .map_err(|_| "Could not fetch the base. Check the branch and server access.")?;
            }
            format!("refs/remotes/origin/{name}")
        } else {
            format!("refs/heads/{name}")
        };
        let base = oid(&self
            .run(&["merge-base", &reference, tip])
            .map_err(|_| BAD_BASE)?)?;
        Ok((name, base))
    }

    fn base(
        &self,
        repo: &str,
        requested: Option<&str>,
        scope: &Scope,
        tip: &str,
    ) -> Result<String, String> {
        let (name, base) = self.merge_base(repo, requested, tip, true)?;
        if name != scope.branch || base != tip {
            return Ok(base);
        }
        let parents = self.run(&["rev-list", "--parents", "-n", "1", tip])?;
        if let Some(first) = parents.split_whitespace().nth(1) {
            return oid(first);
        }
        if self.run(&["rev-parse", "--is-shallow-repository"])?.trim() == "true" {
            return Err(BAD_BASE.into());
        }
        oid(&self.run(&["hash-object", "-t", "tree", "/dev/null"])?)
    }

    pub fn snapshot(
        &self,
        repo: &str,
        requested: Option<&str>,
        scope: &Scope,
        since: Option<&str>,
    ) -> Result<Snapshot, String> {
        self.clean()?;
        let identity = workspace_identity(self.root).ok_or(STALE)?;
        if self.branch()? != scope.branch {
            return Err(STALE.into());
        }
        let tip = self.head()?;
        let base = if let Some(previous) = since {
            let previous = oid(previous)?;
            self.run(&["merge-base", "--is-ancestor", &previous, &tip])
                .map_err(|_| STALE)?;
            previous
        } else {
            self.base(repo, requested, scope, &tip)?
        };
        let diff = self.run(&[
            "diff",
            "--raw",
            "--no-abbrev",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "-z",
            &base,
            &tip,
            "--",
        ])?;
        let mut files = changed_files(&diff, &scope.directory)?;
        // A repair commit can itself have the review-fix prefix. Check all its changes.
        if since.is_none() && !files.is_empty() {
            self.exclude_fix_only(&base, &tip, &mut files)?;
        }
        if files.len() > 2000 {
            return Err("Review covers over 2,000 files. Split the change.".into());
        }
        let snap = Snapshot {
            base,
            repair_head: since.map(|_| tip.clone()),
            tip,
            identity,
            files,
        };
        self.verify(&snap)?;
        Ok(snap)
    }

    fn exclude_fix_only(
        &self,
        base: &str,
        tip: &str,
        files: &mut BTreeMap<String, String>,
    ) -> Result<(), String> {
        let range = if self.run(&["cat-file", "-t", base])?.trim() == "tree" {
            tip.to_string()
        } else {
            format!("{base}..{tip}")
        };
        let log = self.run(&["log", "-z", "--format=%H%x09%s", &range, "--"])?;
        let mut has_fix = false;
        let mut commits = Vec::new();
        for record in log.split_terminator('\0') {
            let (hash, subject) = record.split_once('\t').ok_or(INVALID)?;
            if subject.starts_with("fix(pr-review):") {
                has_fix = true;
            } else {
                commits.push(oid(hash)?);
            }
        }
        if !has_fix {
            return Ok(());
        }
        let mut task = BTreeSet::new();
        for hash in commits {
            let raw = self.run(&[
                "diff-tree",
                "--no-commit-id",
                "--root",
                "-r",
                "-z",
                "--cc",
                "--name-only",
                "--no-renames",
                &hash,
                "--",
            ])?;
            task.extend(
                raw.split_terminator('\0')
                    .filter(|p| files.contains_key(*p))
                    .map(String::from),
            );
        }
        files.retain(|p, _| task.contains(p));
        Ok(())
    }

    // Refuse staged edits, undeclared files and paths redirected during a turn.
    pub fn edits(&self, allowed: &BTreeSet<String>) -> Result<BTreeSet<String>, String> {
        let status = self.run(&[
            "status",
            "--porcelain=v1",
            "--no-renames",
            "-z",
            "--untracked-files=all",
        ])?;
        let mut paths = BTreeSet::new();
        for row in status.split_terminator('\0') {
            let path = row.get(3..).ok_or(INVALID)?;
            if !matches!(row.get(..3), Some(" M " | " D " | "?? ")) || !allowed.contains(path) {
                return Err("Review found staged or unassigned edits. Inspect the working tree before retrying.".into());
            }
            paths::regular(self.root, path, row.starts_with(" D "))?;
            paths.insert(path.to_owned());
        }
        Ok(paths)
    }

    pub fn restore_edit(&self, snap: &Snapshot, path: &str) -> Result<(), String> {
        self.verify(snap)?;
        paths::regular(self.root, path, true)?;
        let tracked = !self
            .run(&[
                "--literal-pathspecs",
                "ls-tree",
                "--name-only",
                "-z",
                "HEAD",
                "--",
                path,
            ])
            .map_err(|_| format!("Could not restore partial edits in {path}."))?
            .is_empty();
        if tracked {
            self.run(&["--literal-pathspecs", "checkout", "HEAD", "--", path])
                .map_err(|_| format!("Could not restore partial edits in {path}."))?;
            paths::regular(self.root, path, false)?;
        } else {
            let root = std::path::Path::new(self.root);
            let target = root.join(path);
            match std::fs::remove_file(&target) {
                Ok(()) => (),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
                Err(_) => return Err(format!("Could not remove partial new file {path}.")),
            }
            let mut dir = target.parent();
            while let Some(parent) = dir.filter(|p| *p != root) {
                if std::fs::remove_dir(parent).is_err() {
                    break;
                }
                dir = parent.parent();
            }
        }
        self.verify(snap)
    }

    pub fn commit(
        &self,
        snap: &mut Snapshot,
        primary: &str,
        changes: &[&str],
        task: Option<&str>,
    ) -> Result<(), String> {
        self.verify(snap)?;
        self.check_scope(snap, changes.iter().copied(), None)?;
        let failure =
            "Could not commit the review fix. Check Git hooks, identity and outstanding changes.";
        let mut add = vec!["--literal-pathspecs", "add", "-A", "--"];
        add.extend(changes);
        self.run(&add).map_err(|_| failure)?;
        self.verify(snap)?;
        let subject = format!("fix(pr-review): address findings in {primary}");
        let mut commit = vec!["--literal-pathspecs", "commit", "--only", "-m", &subject];
        let trailer;
        if let Some(id) = task {
            trailer = format!("Task: {id}");
            commit.extend(["-m", &trailer]);
        }
        commit.push("--");
        commit.extend(changes);
        if self.run(&commit).is_err() {
            if self.head().ok().as_deref() == Some(snap.tip.as_str()) {
                let mut reset = vec!["--literal-pathspecs", "reset", "-q", "HEAD", "--"];
                reset.extend(changes);
                let _ = self.run(&reset);
            }
            return Err(failure.into());
        }
        let new = self.head()?;
        if oid(&self.run(&["rev-parse", "--verify", &format!("{new}^")])?)? != snap.tip {
            return Err(STALE.into());
        }
        let actual = self.run(&[
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            &snap.tip,
            &new,
            "--",
        ])?;
        if actual.split_terminator('\0').collect::<BTreeSet<_>>()
            != changes.iter().copied().collect()
        {
            return Err(
                "A review commit changed unexpected paths. Inspect the commit before retrying."
                    .into(),
            );
        }
        self.check_scope(snap, changes.iter().copied(), Some(&new))?;
        snap.tip = new;
        self.verify(snap)
    }
}

fn changed_files(raw: &str, directory: &str) -> Result<BTreeMap<String, String>, String> {
    let mut files = BTreeMap::new();
    let mut parts = raw.split_terminator('\0');
    while let Some(header) = parts.next() {
        let fields: Vec<_> = header.split_whitespace().collect();
        let path = parts.next().ok_or(INVALID)?;
        if fields.len() != 5 {
            return Err(INVALID.into());
        }
        if matches!(fields[1], "000000" | "160000") || !paths::eligible(path, directory)? {
            continue;
        }
        if !matches!(fields[1], "100644" | "100755") {
            return Err("Cannot review a symbolic link or special file.".into());
        }
        files.insert(path.to_owned(), oid(fields[3])?);
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diff_selects_tip_blobs_and_rejects_unsafe_entries() {
        let id = "a".repeat(40);
        let entry = |mode: &str, path: &str| format!(":100644 {mode} {id} {id} M\0{path}\0");
        let raw = entry("000000", "gone") + &entry("160000", "sub") + &entry("100644", "src/a b");
        assert_eq!(
            changed_files(&raw, "rules")
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            ["src/a b"]
        );
        assert!(changed_files(&entry("120000", "alias"), "rules").is_err());
        assert!(changed_files(&entry("100644", ".env.dev"), "rules").is_err());
        assert!(changed_files("broken\0", "rules").is_err());
    }

    #[test]
    fn formats_dirty_checkout_paths_and_skips_rename_sources() {
        let raw = " M src/a.ts\0R  src/new.ts\0src/old.ts\0?? src/untracked.ts\0 M src/d.ts\0";
        let paths = dirty_paths(raw);
        assert_eq!(
            paths,
            ["src/a.ts", "src/new.ts", "src/untracked.ts", "src/d.ts"]
        );
        let multi = dirty_error(&paths);
        assert!(multi.starts_with("Code review requires a clean checkout (4 uncommitted files:"));
        assert!(multi.contains("src/a.ts, src/new.ts, src/untracked.ts, +1 more"));
        let single = dirty_error(&["src/only.ts".into()]);
        assert!(single.contains("Uncommitted changes in src/only.ts."));
    }

    #[test]
    fn repair_commit_guard_keeps_the_original_input_across_commits() {
        use super::super::score::Source;
        use std::fs;

        let dir = std::env::temp_dir().join(format!(
            "benri-repair-scope-{}",
            crate::protocol::random_hex(6)
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = dir.canonicalize().unwrap();
        let git = Git {
            root: root.to_str().unwrap(),
        };
        git.run(&["init", "-b", "main"]).unwrap();
        git.run(&["config", "user.name", "Tester"]).unwrap();
        git.run(&["config", "user.email", "tester@example.invalid"])
            .unwrap();
        let file = "src [1].ts";
        let write = |body| fs::write(root.join(file), body).unwrap();
        write("header\nhelper()\ngap\ndedicatedGuest()\n");
        fs::write(root.join("other.ts"), "before\n").unwrap();
        git.run(&["add", "-A"]).unwrap();
        git.run(&["commit", "-m", "baseline"]).unwrap();
        let base = git.head().unwrap();
        write("header\nhelper(\n)\ngap\ndedicatedGuest()\n");
        fs::write(root.join("other.ts"), "repair\n").unwrap();
        git.run(&["commit", "-am", "repair"]).unwrap();
        let head = git.head().unwrap();
        let scope = Scope {
            directory: "rules".into(),
            branch: "main".into(),
            rules: vec![],
            task_id: None,
        };
        let mut snap = git.snapshot(git.root, None, &scope, Some(&base)).unwrap();
        let source = git.source(&snap, file, String::new(), Some(&head)).unwrap();
        assert!(
            matches!(source, Source::Patch(code) if code.contains("+helper(") && !code.contains("Guest"))
        );
        assert!(git.check_scope(&snap, ["unrelated.ts"], None).is_err());

        write("header\nfixed()\ngap\nsharedMember()\n");
        assert!(git.source(&snap, file, String::new(), None).is_err());
        assert!(git
            .commit(&mut snap, file, &[file], None)
            .unwrap_err()
            .contains("outside the repair diff"));
        assert_eq!(git.head().unwrap(), head);
        assert!(git
            .run(&["diff", "--cached", "--name-only"])
            .unwrap()
            .is_empty());

        write("header\nfixed()\ngap\ndedicatedGuest()\n");
        git.commit(&mut snap, file, &[file], None).unwrap();
        fs::write(root.join("other.ts"), "final\n").unwrap();
        git.commit(&mut snap, "other.ts", &["other.ts"], None)
            .unwrap();
        assert_eq!(snap.repair_head.as_ref(), Some(&head));
        write("header\nfixed()\ngap\nsharedMember()\n");
        assert!(git.check_scope(&snap, [file], None).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn restore_edit_discards_tracked_edits_and_removes_untracked_files() {
        use std::fs;

        let dir = std::env::temp_dir().join(format!(
            "benri-review-restore-{}",
            crate::protocol::random_hex(6)
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = dir.canonicalize().unwrap();
        let root_str = root.to_str().unwrap();
        let git = Git { root: root_str };
        git.run(&["init", "-b", "main"]).unwrap();
        git.run(&["config", "user.name", "Tester"]).unwrap();
        git.run(&["config", "user.email", "tester@example.invalid"])
            .unwrap();
        fs::write(root.join("a.txt"), "orig-a\n").unwrap();
        fs::write(root.join("b.txt"), "orig-b\n").unwrap();
        git.run(&["add", "a.txt", "b.txt"]).unwrap();
        git.run(&["commit", "-m", "initial"]).unwrap();

        let head = git.head().unwrap();
        let snap = Snapshot {
            identity: workspace_identity(root_str).unwrap(),
            base: head.clone(),
            repair_head: None,
            tip: head,
            files: BTreeMap::new(),
        };

        // Modifies tracked a.txt & b.txt and creates a new nested untracked file.
        fs::write(root.join("a.txt"), "edited-a\n").unwrap();
        fs::write(root.join("b.txt"), "edited-b\n").unwrap();
        fs::create_dir_all(root.join("nested/new")).unwrap();
        fs::write(root.join("nested/new/helper.ts"), "export const x = 1;\n").unwrap();

        git.restore_edit(&snap, "a.txt").unwrap();
        git.restore_edit(&snap, "nested/new/helper.ts").unwrap();

        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "orig-a\n");
        assert!(!root.join("nested/new/helper.ts").exists());
        assert!(!root.join("nested").exists());
        assert_eq!(
            fs::read_to_string(root.join("b.txt")).unwrap(),
            "edited-b\n"
        );
        let allowed = BTreeSet::from([
            "a.txt".to_owned(),
            "b.txt".to_owned(),
            "nested/new/helper.ts".to_owned(),
        ]);
        assert_eq!(
            git.edits(&allowed).unwrap(),
            BTreeSet::from(["b.txt".into()])
        );

        // Also restores a deleted tracked file.
        fs::remove_file(root.join("a.txt")).unwrap();
        git.restore_edit(&snap, "a.txt").unwrap();
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "orig-a\n");

        let _ = fs::remove_dir_all(&dir);
    }
}
