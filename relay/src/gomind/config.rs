//! Provider MCP server-name discovery (workspace, Claude `.claude.json`, Codex
//! `config.toml`, Antigravity `mcp_config.json`) and turn-scoped Antigravity overlay.
use super::{normalize_mcp_url, valid_server_name};
use crate::protocol::{home_dir, random_hex};
use crate::sessions::{ensure_dir_0700, ensure_socket_dir, term_socket_dir, write_json_atomic};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_MCP_CONFIG_BYTES: u64 = 256 * 1024;
const MAX_CLAUDE_JSON_BYTES: u64 = 4 * 1024 * 1024;
const OVERLAY_PREFIX: &str = "agy-mcp-";

pub(crate) struct McpOverlay {
    path: PathBuf,
}

impl McpOverlay {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for McpOverlay {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub(crate) struct CodexMcpDiscovery {
    pub names: Vec<String>,
    pub url_backed_in_toml: HashSet<String>,
}

pub(crate) struct AntigravityOverlayParams<'a> {
    pub worktree: &'a Path,
    pub repo_root: Option<&'a Path>,
    pub gomind_url: &'a str,
    pub project_chat: bool,
    pub cli_path: &'a Path,
    pub socket: &'a str,
    pub key: &'a str,
    pub turn_id: Option<&'a str>,
}

fn split_origin_and_path(normalized: &str) -> Option<(&str, &str)> {
    let (_, rest) = normalized.split_once("://")?;
    let scheme_end = normalized.len() - rest.len();
    match rest.find('/') {
        Some(idx) => Some((&normalized[..scheme_end + idx], &rest[idx..])),
        None => Some((normalized, "")),
    }
}

pub(crate) fn urls_match(candidate: &str, target: &str) -> bool {
    let (Some(cand), Some(targ)) = (normalize_mcp_url(candidate), normalize_mcp_url(target)) else {
        return false;
    };
    if cand == targ {
        return true;
    }
    let (Some((co, cp)), Some((to, tp))) =
        (split_origin_and_path(&cand), split_origin_and_path(&targ))
    else {
        return false;
    };
    co == to && matches!(cp, "" | "/mcp") && matches!(tp, "" | "/mcp")
}

fn read_json_limited(path: &Path, max_bytes: u64) -> Option<Value> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<Value>(&raw).ok()
}

fn entry_matches_url(entry: &Value, target_url: &str) -> bool {
    for key in ["url", "serverUrl", "httpUrl"] {
        if let Some(raw) = entry.get(key).and_then(Value::as_str) {
            return urls_match(raw, target_url);
        }
    }
    entry
        .get("args")
        .and_then(Value::as_array)
        .is_some_and(|args| {
            args.iter()
                .filter_map(Value::as_str)
                .any(|arg| urls_match(arg, target_url))
        })
}

fn matching_names_in_servers(
    servers: &serde_json::Map<String, Value>,
    target_url: &str,
) -> Vec<String> {
    let mut names: Vec<String> = servers
        .iter()
        .filter(|(name, cfg)| valid_server_name(name) && entry_matches_url(cfg, target_url))
        .map(|(name, _)| name.clone())
        .collect();
    names.sort();
    names
}

fn matching_names_in_mcp_file(path: &Path, target_url: &str) -> Vec<String> {
    let Some(doc) = read_json_limited(path, MAX_MCP_CONFIG_BYTES) else {
        return Vec::new();
    };
    let Some(servers) = doc.get("mcpServers").and_then(Value::as_object) else {
        return Vec::new();
    };
    matching_names_in_servers(servers, target_url)
}

fn push_unique(list: &mut Vec<String>, name: String) {
    if !list.contains(&name) {
        list.push(name);
    }
}

fn extend_unique(list: &mut Vec<String>, items: Vec<String>) {
    for name in items {
        push_unique(list, name);
    }
}

fn workspace_roots(worktree: &Path, repo_root: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = vec![worktree.to_path_buf()];
    if let Some(root) = repo_root {
        if root != worktree {
            roots.push(root.to_path_buf());
        }
    }
    roots
}

fn collect_workspace_names(
    names: &mut Vec<String>,
    worktree: &Path,
    repo_root: Option<&Path>,
    target_url: &str,
) {
    for root in workspace_roots(worktree, repo_root) {
        for rel in [".mcp.json", ".agents/mcp_config.json"] {
            extend_unique(
                names,
                matching_names_in_mcp_file(&root.join(rel), target_url),
            );
        }
    }
}

fn path_matches_scope(project_key: &str, targets: &[PathBuf]) -> bool {
    let key_path = Path::new(project_key);
    if !key_path.is_absolute() {
        return false;
    }
    let key_canon = fs::canonicalize(key_path).ok();
    targets.iter().any(|target| {
        target.starts_with(key_path)
            || key_canon
                .as_deref()
                .is_some_and(|canon| target.starts_with(canon))
    })
}

fn scope_targets(worktree: &Path, repo_root: Option<&Path>) -> Vec<PathBuf> {
    let mut targets = Vec::new();
    for root in workspace_roots(worktree, repo_root) {
        if let Ok(canon) = fs::canonicalize(&root) {
            if !targets.contains(&canon) {
                targets.push(canon);
            }
        }
        if !targets.contains(&root) {
            targets.push(root);
        }
    }
    targets
}

fn matching_names_in_claude_json(
    path: &Path,
    worktree: &Path,
    repo_root: Option<&Path>,
    target_url: &str,
) -> Vec<String> {
    let Some(doc) = read_json_limited(path, MAX_CLAUDE_JSON_BYTES) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    if let Some(servers) = doc.get("mcpServers").and_then(Value::as_object) {
        extend_unique(&mut names, matching_names_in_servers(servers, target_url));
    }
    let Some(projects) = doc.get("projects").and_then(Value::as_object) else {
        return names;
    };
    let targets = scope_targets(worktree, repo_root);
    let mut keys: Vec<&String> = projects.keys().collect();
    keys.sort();
    for key in keys {
        if !path_matches_scope(key, &targets) {
            continue;
        }
        if let Some(servers) = projects[key].get("mcpServers").and_then(Value::as_object) {
            extend_unique(&mut names, matching_names_in_servers(servers, target_url));
        }
    }
    names
}

pub(crate) fn claude_server_names(
    worktree: &Path,
    repo_root: Option<&Path>,
    claude_config_dir: Option<&Path>,
    gomind_url: &str,
    project_chat: bool,
) -> Vec<String> {
    let Some(normalized) = normalize_mcp_url(gomind_url) else {
        return vec!["gomind".to_owned()];
    };
    let mut names = Vec::new();
    if project_chat {
        names.push("gomind".to_owned());
    }
    collect_workspace_names(&mut names, worktree, repo_root, &normalized);
    let claude_json = claude_config_dir
        .map(|dir| dir.join(".claude.json"))
        .unwrap_or_else(|| home_dir().join(".claude.json"));
    extend_unique(
        &mut names,
        matching_names_in_claude_json(&claude_json, worktree, repo_root, &normalized),
    );
    if names.is_empty() {
        names.push("gomind".to_owned());
    }
    names
}

fn parse_toml_server_header(line: &str) -> Option<String> {
    let inner = line.strip_prefix('[')?.strip_suffix(']')?.trim();
    let rest = inner.strip_prefix("mcp_servers.")?;
    let name = if let Some(quoted) = rest.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        quoted
    } else if let Some(quoted) = rest.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
        quoted
    } else if !rest.contains('.') {
        rest
    } else {
        return None;
    };
    valid_server_name(name).then(|| name.to_owned())
}

fn parse_toml_string_literal(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('\'') {
        let end = rest.find('\'')?;
        return Some(rest[..end].to_owned());
    }
    let rest = trimmed.strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => return Some(out),
            '\\' => out.push(chars.next()?),
            other => out.push(other),
        }
    }
    None
}

fn scan_codex_toml(path: &Path, target_url: &str, out: &mut CodexMcpDiscovery) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if !meta.is_file() || meta.len() > MAX_MCP_CONFIG_BYTES {
        return;
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return;
    };
    let mut current: Option<String> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') {
            current = parse_toml_server_header(trimmed);
            continue;
        }
        let Some(ref name) = current else {
            continue;
        };
        let Some((key, val)) = trimmed.split_once('=') else {
            continue;
        };
        if key.trim() == "url" {
            if let Some(url) = parse_toml_string_literal(val) {
                out.url_backed_in_toml.insert(name.clone());
                if urls_match(&url, target_url) {
                    push_unique(&mut out.names, name.clone());
                }
            }
        }
    }
}

pub(crate) fn codex_server_discovery(
    worktree: &Path,
    repo_root: Option<&Path>,
    codex_home: Option<&Path>,
    gomind_url: &str,
    project_chat: bool,
) -> CodexMcpDiscovery {
    let mut out = CodexMcpDiscovery {
        names: Vec::new(),
        url_backed_in_toml: HashSet::new(),
    };
    let Some(normalized) = normalize_mcp_url(gomind_url) else {
        out.names.push("gomind".to_owned());
        return out;
    };
    if project_chat {
        out.names.push("gomind".to_owned());
    }
    collect_workspace_names(&mut out.names, worktree, repo_root, &normalized);
    let user_toml = codex_home
        .map(|dir| dir.join("config.toml"))
        .unwrap_or_else(|| home_dir().join(".codex/config.toml"));
    scan_codex_toml(&user_toml, &normalized, &mut out);
    for root in workspace_roots(worktree, repo_root) {
        scan_codex_toml(&root.join(".codex/config.toml"), &normalized, &mut out);
    }
    if out.names.is_empty() {
        out.names.push("gomind".to_owned());
    }
    out
}

fn antigravity_server_names(
    worktree: &Path,
    repo_root: Option<&Path>,
    gomind_url: &str,
    project_chat: bool,
    host_agy_config: &Path,
) -> Vec<String> {
    let Some(normalized) = normalize_mcp_url(gomind_url) else {
        return vec!["gomind".to_owned()];
    };
    let mut names = Vec::new();
    if project_chat {
        names.push("gomind".to_owned());
    }
    collect_workspace_names(&mut names, worktree, repo_root, &normalized);
    extend_unique(
        &mut names,
        matching_names_in_mcp_file(host_agy_config, &normalized),
    );
    if names.is_empty() {
        names.push("gomind".to_owned());
    }
    names
}

fn build_antigravity_config_doc(
    params: &AntigravityOverlayParams<'_>,
    host_config_path: &Path,
) -> Value {
    let mut root = read_json_limited(host_config_path, MAX_MCP_CONFIG_BYTES)
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut servers = root
        .get("mcpServers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let names = antigravity_server_names(
        params.worktree,
        params.repo_root,
        params.gomind_url,
        params.project_chat,
        host_config_path,
    );
    let entry = json!({
        "command": params.cli_path.to_string_lossy(),
        "args": ["mcp", "gomind"],
        "env": {
            "BENRI_CLI_SOCKET": params.socket,
            "BENRI_CLI_KEY": params.key,
        },
    });
    for name in names {
        servers.insert(name, entry.clone());
    }
    root.insert("mcpServers".to_owned(), Value::Object(servers));
    Value::Object(root)
}

fn overlay_path_for(turn_id: Option<&str>) -> PathBuf {
    let suffix = turn_id
        .filter(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned)
        .unwrap_or_else(|| random_hex(12));
    term_socket_dir().join(format!("{OVERLAY_PREFIX}{suffix}.json"))
}

pub(crate) fn prepare_antigravity_overlay(
    params: &AntigravityOverlayParams<'_>,
) -> Result<McpOverlay, String> {
    ensure_socket_dir()?;
    let gemini_dir = home_dir().join(".gemini");
    let _ = ensure_dir_0700(&gemini_dir);
    let host_config = gemini_dir.join("config/mcp_config.json");
    let doc = build_antigravity_config_doc(params, &host_config);
    let path = overlay_path_for(params.turn_id);
    write_json_atomic(&path, &doc)?;
    Ok(McpOverlay { path })
}

pub(crate) fn cleanup_antigravity_overlay(turn_id: &str) {
    if turn_id.len() == 32
        && turn_id.bytes().all(|b| b.is_ascii_hexdigit())
        && ensure_socket_dir().is_ok()
    {
        let _ = fs::remove_file(term_socket_dir().join(format!("{OVERLAY_PREFIX}{turn_id}.json")));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_urls_across_default_ports_trailing_slashes_and_mcp_path() {
        assert!(urls_match(
            "https://dev.mcp.gominddb.com/mcp/",
            "https://dev.mcp.gominddb.com"
        ));
        assert!(urls_match(
            "HTTPS://DEV.MCP.GOMINDDB.COM:443",
            "https://dev.mcp.gominddb.com/mcp"
        ));
        assert!(urls_match(
            "http://127.0.0.1:8787/mcp",
            "http://127.0.0.1:8787"
        ));
        assert!(!urls_match(
            "https://dev.mcp.gominddb.com/admin",
            "https://dev.mcp.gominddb.com"
        ));
        assert!(!urls_match(
            "https://amber.mcp.gominddb.com/mcp",
            "https://dev.mcp.gominddb.com/mcp"
        ));
    }

    #[test]
    fn discovers_claude_servers_in_user_project_and_repo_configs() {
        let dir = std::env::temp_dir().join(format!("benri-claude-mcp-names-{}", random_hex(6)));
        let repo = dir.join("repo");
        let wt = dir.join("worktrees/feat");
        let claude_dir = dir.join("claude-cfg");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&wt).unwrap();
        fs::create_dir_all(&claude_dir).unwrap();

        fs::write(
            claude_dir.join(".claude.json"),
            json!({
                "mcpServers": {
                    "gomind-dev": { "type": "http", "url": "https://dev.mcp.gominddb.com/mcp" },
                    "gomind-amber": { "type": "http", "url": "https://amber.mcp.gominddb.com/mcp" }
                },
                "projects": {
                    repo.to_string_lossy().into_owned(): {
                        "mcpServers": {
                            "gomind-local": {
                                "command": "npx",
                                "args": ["-y", "mcp-remote", "https://dev.mcp.gominddb.com"]
                            }
                        }
                    },
                    "/unrelated/project": {
                        "mcpServers": {
                            "gomind-other": { "type": "http", "url": "https://dev.mcp.gominddb.com" }
                        }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let names = claude_server_names(
            &wt,
            Some(&repo),
            Some(&claude_dir),
            "https://dev.mcp.gominddb.com",
            false,
        );
        assert_eq!(names, vec!["gomind-dev", "gomind-local"]);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn discovers_codex_toml_servers_and_marks_url_backed_tables() {
        let dir = std::env::temp_dir().join(format!("benri-codex-mcp-names-{}", random_hex(6)));
        let wt = dir.join("wt");
        let codex_home = dir.join("codex-home");
        fs::create_dir_all(&wt).unwrap();
        fs::create_dir_all(&codex_home).unwrap();

        fs::write(
            wt.join(".mcp.json"),
            r#"{"mcpServers":{"gomind-ws":{"url":"https://dev.mcp.gominddb.com"}}}"#,
        )
        .unwrap();
        fs::write(
            codex_home.join("config.toml"),
            r#"
[mcp_servers."gomind-dev"]
url = "https://dev.mcp.gominddb.com/mcp"

[mcp_servers.other]
url = "https://other.invalid/mcp"
"#,
        )
        .unwrap();

        let disc = codex_server_discovery(
            &wt,
            None,
            Some(&codex_home),
            "https://dev.mcp.gominddb.com",
            false,
        );
        assert_eq!(disc.names, vec!["gomind-ws", "gomind-dev"]);
        assert!(disc.url_backed_in_toml.contains("gomind-dev"));
        assert!(!disc.url_backed_in_toml.contains("gomind-ws"));

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn merges_antigravity_overlay_without_secrets() {
        let dir = std::env::temp_dir().join(format!("benri-agy-names-{}", random_hex(6)));
        fs::create_dir_all(dir.join(".agents")).unwrap();
        fs::write(
            dir.join(".mcp.json"),
            r#"{"mcpServers":{"gomind-dev":{"url":"https://mcp.gominddb.com/mcp"},"bad name":{"url":"https://mcp.gominddb.com"},"other":{"url":"https://other.test"}}}"#,
        )
        .unwrap();
        let host_cfg = dir.join("host-mcp.json");
        fs::write(
            &host_cfg,
            r#"{"mcpServers":{"e2e":{"command":"node","args":["e2e.js"]},"gomind-dev":{"serverUrl":"https://mcp.gominddb.com"}}}"#,
        )
        .unwrap();

        let merged = build_antigravity_config_doc(
            &AntigravityOverlayParams {
                worktree: &dir,
                repo_root: None,
                gomind_url: "https://mcp.gominddb.com",
                project_chat: false,
                cli_path: Path::new("/tmp/benri-1000/cli-abc/benri"),
                socket: "/tmp/benri-1000/cli-sock.sock",
                key: "ephemeral-key",
                turn_id: None,
            },
            &host_cfg,
        );
        assert_eq!(merged["mcpServers"]["e2e"]["command"], "node");
        assert_eq!(
            merged["mcpServers"]["gomind-dev"]["command"],
            "/tmp/benri-1000/cli-abc/benri"
        );
        assert_eq!(
            merged["mcpServers"]["gomind-dev"]["args"],
            json!(["mcp", "gomind"])
        );
        let serialized = merged.to_string();
        assert!(!serialized.contains("Authorization"));
        assert!(!serialized.contains("Bearer"));

        let _ = fs::remove_dir_all(dir);
    }
}
