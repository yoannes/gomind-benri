//! Project-wide Autopilot environment variables stored on the relay (`0o600`).
//! Secrets are write-only over RPC: raw secret values are never returned to the UI.
use super::review::valid_key as valid_typesafe_key;
use super::{send_rpc, DirLock};
use crate::protocol::{home_dir, sha256_hex};
use crate::sessions::{ensure_dir_0700, validate_worktree_path, write_json_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::thread;

const MAX_ENTRIES: usize = 64;
const MAX_VALUE_BYTES: usize = 16 * 1024;
const MAX_FILE_BYTES: u64 = 256 * 1024;
const TYPESAFE_KEY_NAME: &str = "TYPESAFE_API_KEY";

const RESERVED_EXACT: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TERM",
    "TZ",
    "EDITOR",
    "BROWSER",
    "DISPLAY",
    "PWD",
    "OLDPWD",
    "SHLVL",
    "IFS",
    "ENV",
    "BASH_ENV",
    "ZDOTDIR",
    "NODE_OPTIONS",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "RUBYOPT",
    "PERL5OPT",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "JETSKI_APP_DATA_DIR",
    "ANTIGRAVITY_GEMINI_DIR",
    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
    "DOCKER_HOST",
    "LISTEN_PID",
    "LISTEN_FDS",
];

const RESERVED_PREFIXES: &[&str] = &["BENRI_", "LD_", "DYLD_", "GIT_", "SSH_"];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredEnvEntry {
    pub name: String,
    pub value: String,
    pub secret: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredEnvFile {
    version: u32,
    entries: Vec<StoredEnvEntry>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IncomingEnvEntry {
    name: String,
    secret: bool,
    #[serde(default)]
    value: Option<String>,
    #[serde(default)]
    keep_existing: bool,
}

pub(crate) fn valid_env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    name.len() <= 128
        && (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

pub(crate) fn is_reserved_env_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    RESERVED_EXACT.contains(&upper.as_str())
        || RESERVED_PREFIXES.iter().any(|p| upper.starts_with(p))
}

fn env_file_for(repo_root: &str) -> Result<PathBuf, String> {
    if let Some(shared_path) = crate::shared::project_storage("autopilot-env.json") {
        if crate::shared::revoked() {
            return Err("Shared project access revoked.".to_owned());
        }
        let trimmed = repo_root.trim().trim_end_matches('/');
        if let Some(expected) = crate::shared::repository() {
            let expected_clean = expected.trim().trim_end_matches('/');
            if !trimmed.is_empty() && trimmed != expected_clean {
                return Err("Repository path does not match the shared project.".to_owned());
            }
        }
        return Ok(shared_path);
    }
    let validated = validate_worktree_path(repo_root)?;
    let canonical = fs::canonicalize(&validated).unwrap_or(validated);
    let key = sha256_hex(canonical.as_os_str().as_encoded_bytes());
    Ok(home_dir()
        .join(".local/share/benri/autopilot-env")
        .join(format!("{key}.json")))
}

fn read_entries_at(path: &Path) -> Result<Vec<StoredEnvEntry>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("Could not read Autopilot environment settings.".to_owned()),
    };
    // SAFETY: geteuid takes no arguments and only queries the current process.
    let uid = unsafe { libc::geteuid() };
    if !meta.is_file()
        || meta.uid() != uid
        || meta.mode() & 0o077 != 0
        || meta.len() > MAX_FILE_BYTES
    {
        return Err("Autopilot environment file has unsafe permissions or size.".to_owned());
    }
    let raw = fs::read_to_string(path)
        .map_err(|_| "Could not read Autopilot environment settings.".to_owned())?;
    let parsed: StoredEnvFile = serde_json::from_str(&raw)
        .map_err(|_| "Autopilot environment file is corrupt.".to_owned())?;
    if parsed.version != 1 || parsed.entries.len() > MAX_ENTRIES {
        return Err("Unsupported Autopilot environment file version.".to_owned());
    }
    Ok(parsed.entries)
}

fn wire_entries(entries: &[StoredEnvEntry]) -> Vec<Value> {
    entries
        .iter()
        .map(|entry| {
            if entry.secret {
                json!({
                    "name": entry.name,
                    "secret": true,
                    "hasValue": !entry.value.is_empty(),
                })
            } else {
                json!({
                    "name": entry.name,
                    "secret": false,
                    "hasValue": true,
                    "value": entry.value,
                })
            }
        })
        .collect()
}

fn validate_value(name: &str, value: &str, secret: bool) -> Result<(), String> {
    if value.len() > MAX_VALUE_BYTES || value.contains('\0') {
        return Err(format!("Invalid value for {name}."));
    }
    if secret && value.is_empty() {
        return Err(format!("Enter a value for secret variable {name}."));
    }
    if name == TYPESAFE_KEY_NAME && !valid_typesafe_key(value) {
        return Err(
            "TYPESAFE_API_KEY must be 1-1024 characters using letters, numbers, or -_.~+/=."
                .to_owned(),
        );
    }
    Ok(())
}

fn resolve_incoming(
    incoming: &[IncomingEnvEntry],
    existing: &[StoredEnvEntry],
) -> Result<Vec<StoredEnvEntry>, String> {
    if incoming.len() > MAX_ENTRIES {
        return Err(format!(
            "Autopilot supports up to {MAX_ENTRIES} environment variables."
        ));
    }
    let existing_map: HashMap<&str, &StoredEnvEntry> =
        existing.iter().map(|e| (e.name.as_str(), e)).collect();
    let mut seen = HashSet::new();
    let mut next = Vec::with_capacity(incoming.len());
    for item in incoming {
        let name = item.name.trim();
        if !valid_env_name(name) {
            return Err(format!(
                "Invalid variable name \"{name}\". Use letters, numbers, and underscores."
            ));
        }
        if is_reserved_env_name(name) {
            return Err(format!(
                "{name} is reserved by Benri and cannot be overridden."
            ));
        }
        if !seen.insert(name.to_owned()) {
            return Err(format!("Duplicate environment variable: {name}."));
        }
        let value = if item.keep_existing {
            let Some(prev) = existing_map.get(name) else {
                return Err(format!(
                    "Saved value for {name} was not found. Enter a new value."
                ));
            };
            if prev.secret && !item.secret {
                return Err(format!(
                    "Enter a new value when turning off Secret for {name}."
                ));
            }
            prev.value.clone()
        } else {
            let raw = item.value.clone().unwrap_or_default();
            validate_value(name, &raw, item.secret)?;
            raw
        };
        next.push(StoredEnvEntry {
            name: name.to_owned(),
            value,
            secret: item.secret,
        });
    }
    Ok(next)
}

fn save_entries_at(
    path: &Path,
    incoming: &[IncomingEnvEntry],
) -> Result<Vec<StoredEnvEntry>, String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid Autopilot environment path.".to_owned())?;
    ensure_dir_0700(parent)?;
    let _lock = DirLock::lock(parent)?;
    let existing = read_entries_at(path)?;
    let resolved = resolve_incoming(incoming, &existing)?;
    let payload = StoredEnvFile {
        version: 1,
        entries: resolved.clone(),
    };
    write_json_atomic(path, &payload)?;
    Ok(resolved)
}

pub(crate) fn handle_get(req_id: String, repo_root: String) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let path = env_file_for(&repo_root)?;
            let entries = read_entries_at(&path)?;
            Ok(json!({
                "canEdit": crate::shared::is_admin(),
                "entries": wire_entries(&entries),
            }))
        };
        send_rpc(&req_id, run());
    });
}

pub(crate) fn handle_set(req_id: String, msg: Value) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            if !crate::shared::is_admin() {
                return Err(
                    "Only the project host can edit shared Autopilot environment variables."
                        .to_owned(),
                );
            }
            let repo_root = msg
                .get("repoRoot")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let raw_entries = msg
                .get("entries")
                .cloned()
                .ok_or_else(|| "Missing environment variable entries.".to_owned())?;
            let incoming: Vec<IncomingEnvEntry> = serde_json::from_value(raw_entries)
                .map_err(|_| "Invalid environment variable entries.".to_owned())?;
            let path = env_file_for(repo_root)?;
            let saved = save_entries_at(&path, &incoming)?;
            Ok(json!({
                "canEdit": true,
                "entries": wire_entries(&saved),
            }))
        };
        send_rpc(&req_id, run());
    });
}

fn typesafe_api_key_at(path: &Path) -> Option<String> {
    let entries = read_entries_at(path).ok()?;
    entries
        .into_iter()
        .find(|e| e.name == TYPESAFE_KEY_NAME)
        .map(|e| e.value)
        .filter(|v| valid_typesafe_key(v))
}

pub(crate) fn typesafe_api_key(repo_root: &str) -> Option<String> {
    let path = env_file_for(repo_root).ok()?;
    typesafe_api_key_at(&path)
}

fn agent_env_at(path: &Path) -> Vec<(String, String)> {
    let Ok(entries) = read_entries_at(path) else {
        return Vec::new();
    };
    entries
        .into_iter()
        .filter(|e| {
            e.name != TYPESAFE_KEY_NAME
                && valid_env_name(&e.name)
                && !is_reserved_env_name(&e.name)
                && !e.value.contains('\0')
        })
        .map(|e| (e.name, e.value))
        .collect()
}

pub(crate) fn agent_env(repo_root: &str) -> Vec<(String, String)> {
    let Ok(path) = env_file_for(repo_root) else {
        return Vec::new();
    };
    agent_env_at(&path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::random_hex;

    #[test]
    fn stores_write_only_secrets_prevents_downgrade_and_blocks_reserved_names() {
        let dir = std::env::temp_dir().join(format!("benri-autopilot-env-{}", random_hex(6)));
        let file = dir.join("autopilot-env.json");

        let initial = vec![
            IncomingEnvEntry {
                name: "TYPESAFE_API_KEY".into(),
                secret: true,
                value: Some("ts_secret_12345".into()),
                keep_existing: false,
            },
            IncomingEnvEntry {
                name: "E2E_TARGET".into(),
                secret: false,
                value: Some("staging".into()),
                keep_existing: false,
            },
        ];
        let saved = save_entries_at(&file, &initial).unwrap();
        let wire = wire_entries(&saved);
        assert_eq!(wire[0]["name"], "TYPESAFE_API_KEY");
        assert_eq!(wire[0]["secret"], true);
        assert_eq!(wire[0]["hasValue"], true);
        assert!(wire[0].get("value").is_none());
        assert_eq!(wire[1]["value"], "staging");

        // Preserving an existing secret keeps its stored value.
        let kept = vec![IncomingEnvEntry {
            name: "TYPESAFE_API_KEY".into(),
            secret: true,
            value: None,
            keep_existing: true,
        }];
        let resaved = save_entries_at(&file, &kept).unwrap();
        assert_eq!(resaved[0].value, "ts_secret_12345");

        // Turning off secret with keepExisting must fail rather than expose the secret.
        let downgrade = vec![IncomingEnvEntry {
            name: "TYPESAFE_API_KEY".into(),
            secret: false,
            value: None,
            keep_existing: true,
        }];
        assert!(save_entries_at(&file, &downgrade).is_err());

        // Reserved names are rejected.
        for reserved in [
            "PATH",
            "LD_PRELOAD",
            "BENRI_CLI_SOCKET",
            "CLAUDE_CONFIG_DIR",
            "GIT_SSH_COMMAND",
        ] {
            let bad = vec![IncomingEnvEntry {
                name: reserved.into(),
                secret: false,
                value: Some("x".into()),
                keep_existing: false,
            }];
            assert!(save_entries_at(&file, &bad).is_err(), "{reserved}");
        }

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn separates_typesafe_key_from_agent_env() {
        let dir = std::env::temp_dir().join(format!("benri-autopilot-env-sep-{}", random_hex(6)));
        let file = dir.join("env.json");
        let saved = save_entries_at(
            &file,
            &[
                IncomingEnvEntry {
                    name: "TYPESAFE_API_KEY".into(),
                    secret: true,
                    value: Some("ts_live_abc".into()),
                    keep_existing: false,
                },
                IncomingEnvEntry {
                    name: "CUSTOM_FLAG".into(),
                    secret: false,
                    value: Some("1".into()),
                    keep_existing: false,
                },
            ],
        )
        .unwrap();
        assert_eq!(saved.len(), 2);
        assert_eq!(typesafe_api_key_at(&file).as_deref(), Some("ts_live_abc"));
        assert_eq!(
            agent_env_at(&file),
            vec![("CUSTOM_FLAG".into(), "1".into())]
        );
        let _ = fs::remove_dir_all(dir);
    }
}
