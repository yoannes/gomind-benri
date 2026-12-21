use super::{git::Git, Scope};
use crate::protocol::sha256_hex;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub(super) const RULES_CHANGED: &str =
    "Code Rules changed or are uncommitted. Check the selected branch and start a new run.";
const INVALID: &str = "Invalid review path or rule scope.";
const UNSAFE: &str = "Review stopped before sending a sensitive, binary or unsafe file.";

pub(super) fn safe(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1024
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .all(|p| !matches!(p, "" | "." | "..") && !p.eq_ignore_ascii_case(".git"))
}

fn sensitive(path: &str, base: &str) -> bool {
    (path.contains(".env") && !matches!(base, ".env.example" | ".env.sample"))
        || matches!(
            base,
            "terraform.tfvars"
                | "firebase-key.json"
                | "mcp-registry-key.hex"
                | "id_rsa"
                | "id_ed25519"
                | ".netrc"
                | ".npmrc"
                | "credentials.json"
        )
        || path
            .split('/')
            .any(|s| matches!(s, ".ssh" | ".secrets" | ".aws" | ".gnupg"))
        || matches!(
            base.rsplit('.').next(),
            Some("pem" | "key" | "p12" | "pfx" | "jks")
        )
}

fn generated(path: &str, base: &str) -> bool {
    base.ends_with(".lock")
        || matches!(
            base,
            "bun.lockb"
                | "go.sum"
                | "package-lock.json"
                | "npm-shrinkwrap.json"
                | "pnpm-lock.yaml"
                | "skills-lock.json"
                | "packages.lock.json"
                | "package.resolved"
        )
        || (base.ends_with(".json")
            && !matches!(base, "package.json" | "tsconfig.json")
            && path.split('/').any(|s| matches!(s, "i18n" | "locales")))
        || matches!(
            base.rsplit('.').next(),
            Some("webp" | "png" | "jpg" | "jpeg" | "gif" | "woff" | "woff2" | "ttf" | "otf")
        )
}

// The same exclusions apply to the initial diff and all requests for caller edits.
pub(super) fn eligible(path: &str, directory: &str) -> Result<bool, String> {
    if !safe(path) {
        return Err(UNSAFE.into());
    }
    let path = path.to_ascii_lowercase();
    let base = path.rsplit('/').next().ok_or(INVALID)?;
    if sensitive(&path, base) {
        return Err(UNSAFE.into());
    }
    Ok(
        !Path::new(&path).starts_with(directory.to_ascii_lowercase())
            && !Path::new(&path).starts_with("code-rules")
            && !matches!(
                base,
                "biome.json"
                    | "biome.jsonc"
                    | "knip.json"
                    | "lefthook.yml"
                    | "lefthook.toml"
                    | ".golangci.yml"
            )
            && !generated(&path, base),
    )
}

pub(super) fn regular(root: &str, path: &str, allow_missing: bool) -> Result<(), String> {
    if !safe(path) {
        return Err(UNSAFE.into());
    }
    let mut target = Path::new(root).to_owned();
    let mut parts = path.split('/').peekable();
    while let Some(part) = parts.next() {
        target.push(part);
        match fs::symlink_metadata(&target) {
            Ok(st) if parts.peek().is_some() && st.is_dir() => (),
            Ok(st) if parts.peek().is_none() && st.is_file() && st.nlink() == 1 => (),
            Err(e) if allow_missing && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            _ => return Err(UNSAFE.into()),
        }
    }
    Ok(())
}

pub(super) fn text(body: &str) -> Result<(), String> {
    if body.contains(['\0', '\u{fffd}'])
        || body.lines().any(|line| {
            let line = line.trim();
            line.starts_with("-----BEGIN ") && line.ends_with("PRIVATE KEY-----")
        })
    {
        return Err(UNSAFE.into());
    }
    Ok(())
}

#[derive(Debug)]
pub(super) struct Rule {
    pub path: String,
    pub markdown: String,
    paths: Option<BTreeSet<String>>,
}

impl Rule {
    pub fn applies(&self, path: &str) -> bool {
        self.paths.as_ref().is_none_or(|set| set.contains(path))
    }
}

fn expand(pattern: &str, out: &mut Vec<String>, depth: usize) -> Result<(), String> {
    if depth > 2 || out.len() >= 1024 || !safe(pattern) || pattern.len() > 320 {
        return Err(INVALID.into());
    }
    if let Some((prefix, rest)) = pattern.split_once('{') {
        let (options, suffix) = rest.split_once('}').ok_or(INVALID)?;
        for option in options.split(',') {
            expand(&format!("{prefix}{option}{suffix}"), out, depth + 1)?;
        }
    } else {
        out.push(pattern.to_string());
    }
    Ok(())
}

fn matches(
    git: &Git<'_>,
    patterns: &[String],
    changed: &BTreeSet<String>,
) -> Result<BTreeSet<String>, String> {
    let mut expanded = Vec::new();
    for pattern in patterns {
        expand(pattern, &mut expanded, 0)?;
    }
    let mut selected = BTreeSet::new();
    let mut globs = Vec::new();
    for pattern in expanded {
        if pattern.contains(['*', '?', '[']) {
            globs.push(format!(":(top,glob){pattern}"));
        } else if changed.contains(&pattern) {
            selected.insert(pattern);
        }
    }
    for group in globs.chunks(128) {
        let mut args = vec!["ls-files", "--cached", "-z", "--"];
        args.extend(group.iter().map(String::as_str));
        let raw = git.run(&args)?;
        selected.extend(
            raw.split_terminator('\0')
                .filter(|p| changed.contains(*p))
                .map(String::from),
        );
    }
    Ok(selected)
}

pub(super) fn rules(
    git: &Git<'_>,
    tip: &str,
    scope: &Scope,
    changed: &BTreeSet<String>,
) -> Result<Vec<Rule>, String> {
    let entries = git.run(&["ls-tree", "-r", "-z", tip, "--", &scope.directory])?;
    let mut docs = BTreeMap::new();
    for entry in entries.split_terminator('\0') {
        let (info, path) = entry.split_once('\t').ok_or(INVALID)?;
        if !path.ends_with(".md") {
            continue;
        }
        if !info.starts_with("100") || !safe(path) {
            return Err(INVALID.into());
        }
        let name = path.rsplit('/').next().ok_or(INVALID)?.to_ascii_lowercase();
        if path.split('/').any(|p| p.starts_with('.'))
            || matches!(name.as_str(), "agents.md" | "claude.md" | "gemini.md")
        {
            continue;
        }
        docs.insert(path, info.split_whitespace().last().ok_or(INVALID)?);
    }
    if docs.len() != scope.rules.len() {
        return Err(RULES_CHANGED.into());
    }
    let mut rules = Vec::new();
    let mut total = 0;
    for item in &scope.rules {
        let path = format!("{}/{}", scope.directory, item.path);
        let oid = docs.remove(path.as_str()).ok_or(RULES_CHANGED)?;
        let markdown = git.blob(oid)?;
        total += markdown.len();
        if markdown.len() > 128 * 1024
            || total > 2 * 1024 * 1024
            || sha256_hex(markdown.as_bytes()) != item.digest
        {
            return Err(RULES_CHANGED.into());
        }
        let paths = item
            .patterns
            .as_ref()
            .map(|p| matches(git, p, changed))
            .transpose()?;
        rules.push(Rule {
            path,
            markdown,
            paths,
        });
    }
    rules.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(rules)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applies_exclusions_to_followups_too() {
        for p in [
            "../a",
            "/tmp/x",
            "foo/.git/x",
            ".env.local",
            "a/private.pem",
            "a/.ssh/key",
            "src/firebase-key.json",
        ] {
            assert!(eligible(p, "policy").is_err(), "{p}");
        }
        for p in [
            "code-rules/r.md",
            "policy/x.md",
            "yarn.lock",
            "a/locales/es.json",
            "b/knip.json",
            "s.woff2",
        ] {
            assert!(!eligible(p, "policy").unwrap(), "{p}");
        }
        assert!(eligible("locales/package.json", "policy").unwrap());
        assert!(eligible("src/path with space.ts", "policy").unwrap());
        assert!(text("a\0b").is_err());
    }

    #[test]
    fn expands_bounded_alternatives() {
        let mut out = Vec::new();
        expand("{a,b}/**/*.{ts,js}", &mut out, 0).unwrap();
        assert_eq!(out, ["a/**/*.ts", "a/**/*.js", "b/**/*.ts", "b/**/*.js"]);
        assert!(expand("src/{a,../x}", &mut out, 0).is_err());
    }
}
