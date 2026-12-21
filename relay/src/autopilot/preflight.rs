use crate::protocol::{run_cmd, run_cmd_limited};
use crate::sessions::validate_worktree_path;
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub fn is_valid_skill_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() || name.len() > 255 {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
}

fn git_rev_parse(dir: &Path, flag: &str, arg: Option<&str>) -> Result<PathBuf, String> {
    let dir_str = dir.to_string_lossy();
    let mut args = vec!["-C", dir_str.as_ref(), "rev-parse", flag];
    if let Some(extra) = arg {
        args.push(extra);
    }
    let (code, stdout, stderr) = run_cmd("git", &args, 15, None);
    if code != 0 {
        let msg = stderr.trim();
        return Err(if msg.is_empty() {
            format!("Git repository check failed in {}.", dir_str)
        } else {
            msg.to_string()
        });
    }
    let raw = stdout.trim();
    if raw.is_empty() {
        return Err(format!("Git returned an empty path for {}.", dir_str));
    }
    let path = PathBuf::from(raw);
    Ok(if path.is_absolute() {
        path
    } else {
        dir.join(path)
    })
}

pub fn verify_worktree_belongs_to_repo(repo_root: &Path, worktree: &Path) -> Result<(), String> {
    if !repo_root.is_dir() {
        return Err(format!(
            "Repository root does not exist: {}",
            repo_root.display()
        ));
    }
    if !worktree.is_dir() {
        return Err(format!(
            "Workspace directory does not exist: {}",
            worktree.display()
        ));
    }
    let root_common = fs::canonicalize(git_rev_parse(repo_root, "--git-common-dir", None)?)
        .map_err(|e| format!("Could not resolve repository git dir: {e}"))?;
    let wt_common = fs::canonicalize(git_rev_parse(worktree, "--git-common-dir", None)?)
        .map_err(|e| format!("Could not resolve workspace git dir: {e}"))?;
    if root_common != wt_common {
        return Err(
            "Workspace no longer belongs to this project repository. Refresh and try again."
                .to_string(),
        );
    }
    Ok(())
}

pub(crate) fn workspace_identity(worktree: &str) -> Option<String> {
    let path = validate_worktree_path(worktree).ok()?;
    crate::shared::check_workspace(&path).ok()?;
    let inode = fs::metadata(&path).ok()?;
    let (code, output, _) = run_cmd_limited(
        "git",
        &[
            "-C",
            worktree,
            "rev-parse",
            "--absolute-git-dir",
            "--abbrev-ref",
            "HEAD",
        ],
        5,
        None,
        8192,
    );
    if code != 0 || output.lines().count() != 2 {
        return None;
    }
    let mut detached = String::new();
    if output.lines().last() == Some("HEAD") {
        let (code, head, _) = run_cmd_limited(
            "git",
            &["-C", worktree, "rev-parse", "--verify", "HEAD"],
            5,
            None,
            256,
        );
        if code != 0 {
            return None;
        }
        detached = head;
    }
    Some(format!(
        "{}:{}:{output}{detached}",
        inode.dev(),
        inode.ino()
    ))
}

fn unquote_frontmatter(value: &str) -> &str {
    let trimmed = value.trim();
    if (trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2)
        || (trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2)
    {
        return trimmed[1..trimmed.len() - 1].trim();
    }
    trimmed
}

pub fn extract_skill_summary(markdown: &str) -> String {
    let mut lines = markdown.lines();
    if lines.next().map(str::trim) != Some("---") {
        return String::new();
    }
    let mut parts: Vec<&str> = Vec::new();
    let mut reading = false;
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        if let Some(rest) = line.strip_prefix("description:") {
            reading = true;
            let trimmed = rest.trim();
            if !matches!(trimmed, ">" | "|" | ">-" | "|-") {
                let clean = unquote_frontmatter(trimmed);
                if !clean.is_empty() {
                    parts.push(clean);
                }
            }
            continue;
        }
        if reading && (line.starts_with(' ') || line.starts_with('\t')) && !line.trim().is_empty() {
            parts.push(line.trim());
        } else {
            reading = false;
        }
    }
    parts
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn ensure_git_exclude(worktree: &Path, entry: &str) -> Result<(), String> {
    let exclude_path = git_rev_parse(worktree, "--git-path", Some("info/exclude"))?;
    if let Some(parent) = exclude_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let existing = fs::read_to_string(&exclude_path).unwrap_or_default();
    if existing.lines().any(|line| line == entry) {
        return Ok(());
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&exclude_path)
        .map_err(|e| e.to_string())?;
    writeln!(file, "\n{}", entry).map_err(|e| e.to_string())?;
    Ok(())
}

fn copy_dir_no_symlinks(src: &Path, dest: &Path) -> Result<(), String> {
    if is_symlink(src) || is_symlink(dest) {
        return Err("Refusing to copy through a symbolic link in .agents/skills.".to_string());
    }
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let entries = fs::read_dir(src).map_err(|e| e.to_string())?;
    for item in entries {
        let entry = item.map_err(|e| e.to_string())?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        if file_type.is_symlink() {
            return Err("Refusing to copy a symlink inside a skill directory.".to_string());
        }
        let from = entry.path();
        let to = dest.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_no_symlinks(&from, &to)?;
        } else if file_type.is_file() {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn verify_safe_skill_paths(root: &Path, worktree: &Path, name: &str) -> Result<PathBuf, String> {
    let src_agents = root.join(".agents");
    let src_skills = src_agents.join("skills");
    let src = src_skills.join(name);
    let src_doc = src.join("SKILL.md");
    if is_symlink(&src_agents)
        || is_symlink(&src_skills)
        || is_symlink(&src)
        || is_symlink(&src_doc)
    {
        return Err(format!(
            "Cannot safely read skill {}. Check .agents/skills for symlinks.",
            name
        ));
    }
    if !src_doc.is_file() {
        return Err(format!("Skill {} is missing from the root worktree.", name));
    }
    let dst_agents = worktree.join(".agents");
    let dst_skills = dst_agents.join("skills");
    let dst = dst_skills.join(name);
    if is_symlink(&dst_agents) || is_symlink(&dst_skills) || is_symlink(&dst) {
        return Err(format!(
            "Cannot safely copy {}. Check the workspace skill directory for symlinks.",
            name
        ));
    }
    Ok(src)
}

fn prepare_single_skill(repo_root: &Path, worktree: &Path, name: &str) -> Result<String, String> {
    if !is_valid_skill_name(name) {
        return Err(format!("Invalid skill name: {}", name));
    }
    let src = verify_safe_skill_paths(repo_root, worktree, name)?;
    let dst = worktree.join(".agents").join("skills").join(name);
    let dst_doc = dst.join("SKILL.md");
    if !dst_doc.is_file() {
        if dst.exists() {
            return Err(format!(
                "Cannot safely copy {}. Destination already exists without SKILL.md.",
                name
            ));
        }
        let exclude_entry = format!(".agents/skills/{}/", name);
        ensure_git_exclude(worktree, &exclude_entry)?;
        copy_dir_no_symlinks(&src, &dst)?;
        if !dst_doc.is_file() {
            return Err(format!("Could not verify copied skill {}.", name));
        }
    }
    Ok(summarize_skill(&src))
}

fn summarize_skill(skill: &Path) -> String {
    extract_skill_summary(&fs::read_to_string(skill.join("SKILL.md")).unwrap_or_default())
}

pub(super) fn read_skill_summary(repo_root: &Path, worktree: &Path, name: &str) -> String {
    if !is_valid_skill_name(name) {
        return String::new();
    }
    verify_safe_skill_paths(repo_root, worktree, name)
        .map_or_else(|_| String::new(), |src| summarize_skill(&src))
}

pub fn prepare_flow_skills(
    repo_root: &Path,
    worktree: &Path,
    skills: &[String],
) -> Result<HashMap<String, String>, String> {
    let mut seen = HashSet::new();
    let mut summaries = HashMap::new();
    for name in skills {
        if !seen.insert(name.clone()) {
            continue;
        }
        let summary = prepare_single_skill(repo_root, worktree, name)?;
        summaries.insert(name.clone(), summary);
    }
    Ok(summaries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::random_hex;

    #[test]
    fn validates_skill_names_and_parses_frontmatter_summary() {
        assert!(is_valid_skill_name("code-review"));
        assert!(is_valid_skill_name("step_1.v2"));
        assert!(!is_valid_skill_name(""));
        assert!(!is_valid_skill_name("../escape"));
        assert!(!is_valid_skill_name("bad name"));

        let md = "---\nname: review\ndescription: >-\n  Inspect changes\n  for bugs.\n---\nBody\n";
        assert_eq!(extract_skill_summary(md), "Inspect changes for bugs.");
    }

    #[test]
    fn copies_missing_skill_into_worktree_and_refuses_symlink() {
        let base = std::env::temp_dir().join(format!("benri-auto-pf-{}", random_hex(6)));
        let repo = base.join("repo");
        let wt = base.join("wt");
        fs::create_dir_all(&repo).unwrap();
        let (c1, _, _) = run_cmd("git", &["init", repo.to_string_lossy().as_ref()], 10, None);
        assert_eq!(c1, 0);
        let _ = run_cmd(
            "git",
            &[
                "-C",
                repo.to_string_lossy().as_ref(),
                "config",
                "user.email",
                "t@example.test",
            ],
            10,
            None,
        );
        let _ = run_cmd(
            "git",
            &[
                "-C",
                repo.to_string_lossy().as_ref(),
                "config",
                "user.name",
                "Test",
            ],
            10,
            None,
        );
        fs::write(repo.join("README.md"), "hi\n").unwrap();
        let _ = run_cmd(
            "git",
            &["-C", repo.to_string_lossy().as_ref(), "add", "."],
            10,
            None,
        );
        let _ = run_cmd(
            "git",
            &[
                "-C",
                repo.to_string_lossy().as_ref(),
                "commit",
                "-m",
                "init",
            ],
            10,
            None,
        );
        let (c2, _, _) = run_cmd(
            "git",
            &[
                "-C",
                repo.to_string_lossy().as_ref(),
                "worktree",
                "add",
                "-b",
                "feat",
                wt.to_string_lossy().as_ref(),
            ],
            10,
            None,
        );
        assert_eq!(c2, 0);

        let skill_dir = repo.join(".agents/skills/demo-skill");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: demo-skill\ndescription: Runs demo checks.\n---\nDo demo\n",
        )
        .unwrap();

        verify_worktree_belongs_to_repo(&repo, &wt).unwrap();
        let summaries = prepare_flow_skills(&repo, &wt, &["demo-skill".to_string()]).unwrap();
        assert_eq!(
            summaries.get("demo-skill").map(String::as_str),
            Some("Runs demo checks.")
        );
        assert!(wt.join(".agents/skills/demo-skill/SKILL.md").is_file());

        let exclude = git_rev_parse(&wt, "--git-path", Some("info/exclude")).unwrap();
        let exclude_text = fs::read_to_string(exclude).unwrap();
        assert!(exclude_text.contains(".agents/skills/demo-skill/"));

        // Symlinked skill in repo is rejected
        let sym_skill = repo.join(".agents/skills/sym-skill");
        std::os::unix::fs::symlink(&skill_dir, &sym_skill).unwrap();
        assert!(prepare_flow_skills(&repo, &wt, &["sym-skill".to_string()]).is_err());

        let _ = fs::remove_dir_all(&base);
    }
}
