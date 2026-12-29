//! Per-user GoMind OAuth credential store and token refresh.
pub(crate) mod config;
pub(crate) mod proxy;

pub(crate) use config::{
    cleanup_antigravity_overlay, prepare_antigravity_overlay, AntigravityOverlayParams, McpOverlay,
};

use crate::accounts::{sanitize_owner_id, GomindMcpConfig};
use crate::protocol::{send, sha256_hex, unix_ts_secs};
use crate::sessions::{ensure_dir_0700, write_json_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;

pub(crate) const ANTIGRAVITY_MCP_CONFIG_ENV: &str = "BENRI_ANTIGRAVITY_MCP_CONFIG";
const MAX_AUTH_FILE_BYTES: u64 = 64 * 1024;
const MAX_REFRESH_RESPONSE_BYTES: u64 = 128 * 1024;
const REFRESH_SKEW_SECS: f64 = 60.0;
const CLOCK_SKEW_SECS: f64 = 60.0;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredAuth {
    pub mcp_url: String,
    pub resource: String,
    pub token_endpoint: String,
    pub client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_secs: Option<f64>,
    pub updated_at: f64,
}

enum StoreOutcome {
    Updated,
    Unchanged,
    KeptNewer(StoredAuth),
}

pub(crate) fn valid_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let valid_scheme = lower.starts_with("https://")
        || lower.starts_with("http://127.0.0.1:")
        || lower.starts_with("http://127.0.0.1/")
        || lower == "http://127.0.0.1"
        || lower.starts_with("http://localhost:")
        || lower.starts_with("http://localhost/")
        || lower == "http://localhost";
    valid_scheme
        && url.len() <= 512
        && !url.chars().any(|c| {
            c.is_control() || c.is_whitespace() || matches!(c, '"' | '\\' | '\'' | '`' | '$')
        })
}

fn strip_default_port<'a>(scheme: &str, authority: &'a str) -> &'a str {
    match scheme {
        "https" => authority.strip_suffix(":443").unwrap_or(authority),
        "http" => authority.strip_suffix(":80").unwrap_or(authority),
        _ => authority,
    }
}

pub(crate) fn normalize_mcp_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !valid_url(trimmed) {
        return None;
    }
    let (scheme, rest) = trimmed.split_once("://")?;
    let (authority, tail) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return None;
    }
    let scheme_lower = scheme.to_ascii_lowercase();
    let auth_lower = authority.to_ascii_lowercase();
    let clean_auth = strip_default_port(&scheme_lower, &auth_lower);
    let clean_tail = tail.trim_end_matches('/');
    Some(format!("{scheme_lower}://{clean_auth}{clean_tail}"))
}

pub(crate) fn valid_server_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(crate) fn safe_secret(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 8192
        && !value
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '\\'))
}

fn safe_client_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 512 && !value.chars().any(char::is_control)
}

fn users_root() -> PathBuf {
    crate::shared::storage("users")
}

fn user_gomind_dir_in(root: &Path, safe_owner: &str) -> PathBuf {
    root.join(safe_owner).join("gomind")
}

fn cred_path_in(root: &Path, safe_owner: &str, normalized_url: &str) -> PathBuf {
    user_gomind_dir_in(root, safe_owner)
        .join(format!("{}.json", sha256_hex(normalized_url.as_bytes())))
}

fn check_owner(owner_user_id: &str) -> Result<String, String> {
    let safe_owner = sanitize_owner_id(owner_user_id)?;
    if crate::shared::owner().is_some_and(|shared| shared != safe_owner) {
        return Err("GoMind credentials do not belong to the active user.".to_owned());
    }
    Ok(safe_owner)
}

fn lock_gomind_dir(dir: &Path) -> Result<File, String> {
    ensure_dir_0700(dir)?;
    let file =
        File::open(dir).map_err(|_| "Could not open GoMind credentials directory.".to_owned())?;
    file.lock()
        .map_err(|_| "Could not lock GoMind credentials directory.".to_owned())?;
    Ok(file)
}

fn read_private_auth(path: &Path, expected_url: &str) -> Option<StoredAuth> {
    let meta = fs::symlink_metadata(path).ok()?;
    // SAFETY: geteuid takes no arguments and only queries the current process.
    let uid = unsafe { libc::geteuid() };
    if !meta.is_file()
        || meta.uid() != uid
        || meta.mode() & 0o077 != 0
        || meta.len() > MAX_AUTH_FILE_BYTES
    {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let auth: StoredAuth = serde_json::from_str(&raw).ok()?;
    if normalize_mcp_url(&auth.mcp_url).as_deref() != Some(expected_url)
        || !valid_url(&auth.token_endpoint)
        || !safe_client_id(&auth.client_id)
        || !safe_secret(&auth.access_token)
    {
        return None;
    }
    if auth
        .refresh_token
        .as_deref()
        .is_some_and(|t| !safe_secret(t))
        || auth
            .client_secret
            .as_deref()
            .is_some_and(|s| !safe_secret(s))
    {
        return None;
    }
    Some(auth)
}

fn wire_relay_auth(auth: &StoredAuth) -> Value {
    json!({
        "mcpUrl": auth.mcp_url,
        "clientId": auth.client_id,
        "accessToken": auth.access_token,
        "refreshToken": auth.refresh_token,
        "expiresAtSecs": auth.expires_at_secs,
        "updatedAt": auth.updated_at,
    })
}

fn optional_secret(msg: &Value, key: &str) -> Result<Option<String>, String> {
    match msg.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if !safe_secret(trimmed) {
                return Err(format!("Invalid GoMind {key}."));
            }
            Ok(Some(trimmed.to_owned()))
        }
        Some(_) => Err(format!("Invalid GoMind {key}.")),
    }
}

fn parse_sync_auth(msg: &Value) -> Result<(StoredAuth, bool), String> {
    let mcp_url = msg
        .get("mcpUrl")
        .and_then(Value::as_str)
        .and_then(normalize_mcp_url)
        .ok_or_else(|| "Invalid GoMind MCP URL.".to_owned())?;
    let resource = msg
        .get("resource")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|u| valid_url(u))
        .map(str::to_owned)
        .unwrap_or_else(|| mcp_url.clone());
    let token_endpoint = msg
        .get("tokenEndpoint")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|u| valid_url(u))
        .map(str::to_owned)
        .ok_or_else(|| "Invalid GoMind token endpoint.".to_owned())?;
    let client_id = msg
        .get("clientId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| safe_client_id(id))
        .map(str::to_owned)
        .ok_or_else(|| "Invalid GoMind OAuth client ID.".to_owned())?;
    let access_token = msg
        .get("accessToken")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| safe_secret(t))
        .map(str::to_owned)
        .ok_or_else(|| "Invalid GoMind access token.".to_owned())?;
    let refresh_token = optional_secret(msg, "refreshToken")?;
    let client_secret = optional_secret(msg, "clientSecret")?;
    let expires_at_secs = msg
        .get("expiresAtSecs")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0);
    let updated_at = msg
        .get("updatedAt")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or_else(unix_ts_secs);
    let force = msg.get("force").and_then(Value::as_bool).unwrap_or(false);
    Ok((
        StoredAuth {
            mcp_url,
            resource,
            token_endpoint,
            client_id,
            client_secret,
            access_token,
            refresh_token,
            expires_at_secs,
            updated_at,
        },
        force,
    ))
}

fn existing_is_newer(existing: &StoredAuth, incoming: &StoredAuth) -> bool {
    if existing.updated_at > incoming.updated_at {
        return true;
    }
    match (existing.expires_at_secs, incoming.expires_at_secs) {
        (Some(ex_exp), Some(in_exp)) => {
            ex_exp > in_exp + 1.0 && existing.updated_at + CLOCK_SKEW_SECS >= incoming.updated_at
        }
        _ => false,
    }
}

fn store_auth_in(
    root: &Path,
    safe_owner: &str,
    incoming: StoredAuth,
    force: bool,
) -> Result<StoreOutcome, String> {
    let dir = user_gomind_dir_in(root, safe_owner);
    let _lock = lock_gomind_dir(&dir)?;
    let path = cred_path_in(root, safe_owner, &incoming.mcp_url);
    if !force {
        if let Some(existing) = read_private_auth(&path, &incoming.mcp_url) {
            if existing.client_id == incoming.client_id {
                let same_tokens = existing.access_token == incoming.access_token
                    && existing.refresh_token == incoming.refresh_token;
                if same_tokens {
                    if incoming.updated_at <= existing.updated_at {
                        return Ok(StoreOutcome::Unchanged);
                    }
                } else if existing_is_newer(&existing, &incoming) {
                    return Ok(StoreOutcome::KeptNewer(existing));
                }
            }
        }
    }
    write_json_atomic(&path, &incoming)?;
    Ok(StoreOutcome::Updated)
}

fn read_stored_for_client_in(
    root: &Path,
    safe_owner: &str,
    mcp_url: &str,
    client_id: &str,
) -> Result<Option<StoredAuth>, String> {
    let normalized =
        normalize_mcp_url(mcp_url).ok_or_else(|| "Invalid GoMind MCP URL.".to_owned())?;
    if !safe_client_id(client_id) {
        return Err("Invalid GoMind OAuth client ID.".to_owned());
    }
    let dir = user_gomind_dir_in(root, safe_owner);
    if !dir.is_dir() {
        return Ok(None);
    }
    let _lock = lock_gomind_dir(&dir)?;
    let path = cred_path_in(root, safe_owner, &normalized);
    Ok(read_private_auth(&path, &normalized).filter(|auth| auth.client_id == client_id))
}

fn clear_auth_in(root: &Path, safe_owner: &str, mcp_url: Option<&str>) -> Result<(), String> {
    let dir = user_gomind_dir_in(root, safe_owner);
    if !dir.is_dir() {
        return Ok(());
    }
    let _lock = lock_gomind_dir(&dir)?;
    if let Some(raw_url) = mcp_url {
        let normalized =
            normalize_mcp_url(raw_url).ok_or_else(|| "Invalid GoMind MCP URL.".to_owned())?;
        let path = cred_path_in(root, safe_owner, &normalized);
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        return Ok(());
    }
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("json") {
                let _ = fs::remove_file(path);
            }
        }
    }
    Ok(())
}

pub(crate) fn handle_auth_sync(msg: Value) {
    thread::spawn(move || {
        let req_id = msg
            .get("reqId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let owner = msg
            .get("ownerUserId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let result = check_owner(owner).and_then(|safe_owner| {
            let (auth, force) = parse_sync_auth(&msg)?;
            store_auth_in(&users_root(), &safe_owner, auth, force)
        });
        match result {
            Ok(StoreOutcome::Updated) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": { "synced": true, "updated": true },
            })),
            Ok(StoreOutcome::Unchanged) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": { "synced": true, "updated": false },
            })),
            Ok(StoreOutcome::KeptNewer(existing)) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": {
                    "synced": true,
                    "updated": false,
                    "relayAuth": wire_relay_auth(&existing),
                },
            })),
            Err(error) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": false,
                "error": error,
            })),
        }
    });
}

pub(crate) fn handle_auth_get(msg: Value) {
    thread::spawn(move || {
        let req_id = msg
            .get("reqId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let owner = msg
            .get("ownerUserId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mcp_url = msg
            .get("mcpUrl")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let client_id = msg
            .get("clientId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let result = check_owner(owner).and_then(|safe_owner| {
            read_stored_for_client_in(&users_root(), &safe_owner, mcp_url, client_id)
        });
        match result {
            Ok(Some(auth)) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": { "found": true, "relayAuth": wire_relay_auth(&auth) },
            })),
            Ok(None) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": { "found": false },
            })),
            Err(error) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": false,
                "error": error,
            })),
        }
    });
}

pub(crate) fn handle_auth_clear(msg: Value) {
    thread::spawn(move || {
        let req_id = msg
            .get("reqId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let owner = msg
            .get("ownerUserId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mcp_url = msg
            .get("mcpUrl")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let result = check_owner(owner)
            .and_then(|safe_owner| clear_auth_in(&users_root(), &safe_owner, mcp_url));
        match result {
            Ok(()) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": { "cleared": true },
            })),
            Err(error) => send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": false,
                "error": error,
            })),
        }
    });
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(crate) fn curl_proto_for(url: &str) -> &'static str {
    if url.starts_with("http://") {
        "=http"
    } else {
        "=https"
    }
}

fn escape_curl_config_value(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

struct RefreshedTokens {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<f64>,
}

fn refresh_oauth_token(auth: &StoredAuth) -> Result<RefreshedTokens, String> {
    let refresh_token = auth
        .refresh_token
        .as_deref()
        .filter(|t| safe_secret(t))
        .ok_or_else(|| "GoMind refresh token is unavailable.".to_owned())?;
    let mut pairs = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", &auth.client_id),
        ("resource", &auth.resource),
    ];
    if let Some(secret) = auth.client_secret.as_deref() {
        pairs.push(("client_secret", secret));
    }
    let body = pairs
        .into_iter()
        .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
        .collect::<Vec<_>>()
        .join("&");
    let config = format!("data-binary = \"{}\"\n", escape_curl_config_value(&body));
    let mut child = Command::new("/usr/bin/curl")
        .env_clear()
        .current_dir("/")
        .args([
            "--disable",
            "--silent",
            "--proto",
            curl_proto_for(&auth.token_endpoint),
            "--connect-timeout",
            "10",
            "--max-time",
            "30",
            "--max-filesize",
            "131072",
            "--header",
            "Content-Type: application/x-www-form-urlencoded",
            "--header",
            "Accept: application/json",
            "--url",
            &auth.token_endpoint,
            "--write-out",
            r"\n%{http_code}",
            "--config",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Could not run /usr/bin/curl to refresh GoMind sign-in.".to_owned())?;

    let wrote = child
        .stdin
        .take()
        .is_some_and(|mut pipe| pipe.write_all(config.as_bytes()).is_ok());
    let mut out = String::new();
    let read_ok = child.stdout.take().is_some_and(|pipe| {
        pipe.take(MAX_REFRESH_RESPONSE_BYTES + 1)
            .read_to_string(&mut out)
            .is_ok()
    });
    let status = child
        .wait()
        .map_err(|_| "GoMind token refresh did not complete.".to_owned())?;
    if !status.success()
        || !wrote
        || !read_ok
        || out.len() > usize::try_from(MAX_REFRESH_RESPONSE_BYTES).unwrap_or(128 * 1024)
    {
        return Err("GoMind token refresh request failed.".to_owned());
    }
    let (raw_body, raw_code) = out
        .rsplit_once('\n')
        .ok_or_else(|| "Malformed GoMind token refresh response.".to_owned())?;
    let http_code: u16 = raw_code
        .trim()
        .parse()
        .map_err(|_| "Malformed GoMind token refresh status.".to_owned())?;
    if !(200..300).contains(&http_code) {
        return Err(format!("GoMind token refresh failed (HTTP {http_code})."));
    }
    parse_refresh_body(raw_body)
}

fn parse_refresh_body(raw_body: &str) -> Result<RefreshedTokens, String> {
    let parsed: Value = serde_json::from_str(raw_body)
        .map_err(|_| "Invalid JSON from GoMind token refresh.".to_owned())?;
    let access_token = parsed
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| safe_secret(t))
        .map(str::to_owned)
        .ok_or_else(|| "GoMind token refresh succeeded without a valid access token.".to_owned())?;
    let refresh_token = parsed
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| safe_secret(t))
        .map(str::to_owned);
    let expires_in = parsed
        .get("expires_in")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0);
    Ok(RefreshedTokens {
        access_token,
        refresh_token,
        expires_in,
    })
}

fn refresh_stored_auth(
    path: &Path,
    expected_url: &str,
    stored: StoredAuth,
    force_refresh: bool,
) -> Result<GomindMcpConfig, String> {
    let now = unix_ts_secs();
    let expires_soon = stored
        .expires_at_secs
        .is_some_and(|exp| exp - now < REFRESH_SKEW_SECS);
    if !force_refresh && !expires_soon {
        return Ok(GomindMcpConfig {
            url: stored.mcp_url,
            token: stored.access_token,
        });
    }
    let refreshed = match refresh_oauth_token(&stored) {
        Ok(tokens) => tokens,
        Err(err) => {
            let hard_expired = stored.expires_at_secs.is_some_and(|exp| exp <= now);
            if !force_refresh && !hard_expired {
                return Ok(GomindMcpConfig {
                    url: stored.mcp_url,
                    token: stored.access_token,
                });
            }
            return Err(err);
        }
    };
    let next = StoredAuth {
        access_token: refreshed.access_token.clone(),
        refresh_token: refreshed.refresh_token.or(stored.refresh_token),
        expires_at_secs: refreshed.expires_in.map(|secs| unix_ts_secs() + secs),
        updated_at: unix_ts_secs(),
        ..stored
    };
    // Respect a disconnect or newer sync if one happened concurrently.
    if read_private_auth(path, expected_url).is_some() {
        let _ = write_json_atomic(path, &next);
    }
    Ok(GomindMcpConfig {
        url: next.mcp_url,
        token: next.access_token,
    })
}

fn resolve_fresh_in(
    root: &Path,
    owner_user_id: &str,
    raw_url: &str,
    fallback_token: Option<&str>,
    force_refresh: bool,
) -> Result<GomindMcpConfig, String> {
    let normalized =
        normalize_mcp_url(raw_url).ok_or_else(|| "Invalid GoMind MCP URL.".to_owned())?;
    let fallback = fallback_token.map(str::trim).filter(|t| safe_secret(t));
    if let Ok(safe_owner) = check_owner(owner_user_id) {
        let dir = user_gomind_dir_in(root, &safe_owner);
        if dir.is_dir() {
            let _lock = lock_gomind_dir(&dir)?;
            let path = cred_path_in(root, &safe_owner, &normalized);
            if let Some(stored) = read_private_auth(&path, &normalized) {
                match refresh_stored_auth(&path, &normalized, stored, force_refresh) {
                    Ok(cfg) => return Ok(cfg),
                    Err(err) => {
                        if let Some(tok) = fallback.filter(|_| !force_refresh) {
                            return Ok(GomindMcpConfig {
                                url: normalized,
                                token: tok.to_owned(),
                            });
                        }
                        return Err(err);
                    }
                }
            }
        }
    }
    if let Some(tok) = fallback.filter(|_| !force_refresh) {
        return Ok(GomindMcpConfig {
            url: normalized,
            token: tok.to_owned(),
        });
    }
    Err("Sign in to GoMind in Benri settings to connect GoMind MCP.".to_owned())
}

pub(crate) fn has_auth(owner_user_id: &str, raw_url: &str) -> bool {
    let Some(normalized) = normalize_mcp_url(raw_url) else {
        return false;
    };
    let Ok(safe_owner) = check_owner(owner_user_id) else {
        return false;
    };
    let path = cred_path_in(&users_root(), &safe_owner, &normalized);
    read_private_auth(&path, &normalized).is_some()
}

pub(crate) fn resolve_fresh(
    owner_user_id: &str,
    raw_url: &str,
    fallback_token: Option<&str>,
    force_refresh: bool,
) -> Result<GomindMcpConfig, String> {
    resolve_fresh_in(
        &users_root(),
        owner_user_id,
        raw_url,
        fallback_token,
        force_refresh,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::random_hex;
    use std::os::unix::fs::PermissionsExt;

    fn sample_auth(url: &str, token: &str, updated_at: f64) -> StoredAuth {
        StoredAuth {
            mcp_url: url.to_owned(),
            resource: url.to_owned(),
            token_endpoint: "https://mcp.gominddb.com/oauth/token".to_owned(),
            client_id: "benri-client".to_owned(),
            client_secret: None,
            access_token: token.to_owned(),
            refresh_token: Some("refresh-1".to_owned()),
            expires_at_secs: Some(unix_ts_secs() + 3600.0),
            updated_at,
        }
    }

    #[test]
    fn normalizes_urls_including_default_ports_and_rejects_unsafe_values() {
        assert_eq!(
            normalize_mcp_url("  HTTPS://MCP.GomindDB.com:443///  ").as_deref(),
            Some("https://mcp.gominddb.com")
        );
        assert_eq!(
            normalize_mcp_url("http://127.0.0.1:8787/mcp/").as_deref(),
            Some("http://127.0.0.1:8787/mcp")
        );
        assert_eq!(
            normalize_mcp_url("http://localhost:80/mcp").as_deref(),
            Some("http://localhost/mcp")
        );
        for bad in [
            "",
            "http://example.com/mcp",
            "https://mcp.gominddb.com/\"bad",
            "https://mcp.gominddb.com/a b",
            "file:///etc/passwd",
        ] {
            assert!(
                normalize_mcp_url(bad).is_none(),
                "expected rejection: {bad}"
            );
        }
    }

    #[test]
    fn isolates_credentials_per_owner_and_rejects_unsafe_permissions() {
        let root = std::env::temp_dir().join(format!("benri-gomind-store-{}", random_hex(6)));
        let url = "https://mcp.gominddb.com";
        let yo = sample_auth(url, "yo-tok-1", 100.0);
        let nanami = sample_auth(url, "nanami-tok-1", 100.0);

        assert!(matches!(
            store_auth_in(&root, "ssh-1000", yo, true).unwrap(),
            StoreOutcome::Updated
        ));
        assert!(matches!(
            store_auth_in(&root, "ssh-1001", nanami, true).unwrap(),
            StoreOutcome::Updated
        ));

        let yo_resolved = resolve_fresh_in(&root, "ssh-1000", url, None, false).unwrap();
        let nanami_resolved = resolve_fresh_in(&root, "ssh-1001", url, None, false).unwrap();
        assert_eq!(yo_resolved.token, "yo-tok-1");
        assert_eq!(nanami_resolved.token, "nanami-tok-1");

        // Clearing Yo's auth must not affect Nanami.
        clear_auth_in(&root, "ssh-1000", Some(url)).unwrap();
        assert!(resolve_fresh_in(&root, "ssh-1000", url, None, false).is_err());
        assert_eq!(
            resolve_fresh_in(&root, "ssh-1001", url, None, false)
                .unwrap()
                .token,
            "nanami-tok-1"
        );

        // Reject overly permissive files.
        let nanami_file = cred_path_in(&root, "ssh-1001", url);
        fs::set_permissions(&nanami_file, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(resolve_fresh_in(&root, "ssh-1001", url, None, false).is_err());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn keeps_and_returns_newer_relay_tokens_on_stale_sync_and_allows_forced_overwrite() {
        let root = std::env::temp_dir().join(format!("benri-gomind-sync-{}", random_hex(6)));
        let url = "https://mcp.gominddb.com";
        let newer = StoredAuth {
            refresh_token: Some("refresh-2".to_owned()),
            ..sample_auth(url, "yo-tok-2", 200.0)
        };
        assert!(matches!(
            store_auth_in(&root, "ssh-1000", newer, false).unwrap(),
            StoreOutcome::Updated
        ));

        let stale = sample_auth(url, "yo-tok-old", 150.0);
        let kept = match store_auth_in(&root, "ssh-1000", stale.clone(), false).unwrap() {
            StoreOutcome::KeptNewer(auth) => Some(auth),
            StoreOutcome::Updated | StoreOutcome::Unchanged => None,
        }
        .unwrap();
        assert_eq!(kept.access_token, "yo-tok-2");
        assert_eq!(kept.refresh_token.as_deref(), Some("refresh-2"));

        let fetched = read_stored_for_client_in(&root, "ssh-1000", url, "benri-client")
            .unwrap()
            .unwrap();
        assert_eq!(fetched.access_token, "yo-tok-2");
        assert!(
            read_stored_for_client_in(&root, "ssh-1000", url, "other-client")
                .unwrap()
                .is_none()
        );

        assert!(matches!(
            store_auth_in(&root, "ssh-1000", stale, true).unwrap(),
            StoreOutcome::Updated
        ));
        assert_eq!(
            resolve_fresh_in(&root, "ssh-1000", url, None, false)
                .unwrap()
                .token,
            "yo-tok-old"
        );

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn validates_sync_payloads_preserves_resource_and_parses_refresh_responses() {
        let valid = json!({
            "mcpUrl": "https://mcp.gominddb.com/",
            "resource": "https://mcp.gominddb.com/",
            "tokenEndpoint": "https://mcp.gominddb.com/oauth/token",
            "clientId": "benri-app",
            "accessToken": "tok-123",
            "refreshToken": "ref-456",
            "expiresAtSecs": 9_999_999_999.0,
            "force": true,
        });
        let (parsed, force) = parse_sync_auth(&valid).unwrap();
        assert!(force);
        assert_eq!(parsed.mcp_url, "https://mcp.gominddb.com");
        assert_eq!(parsed.resource, "https://mcp.gominddb.com/");
        assert_eq!(parsed.refresh_token.as_deref(), Some("ref-456"));

        let bad_token = json!({
            "mcpUrl": "https://mcp.gominddb.com",
            "tokenEndpoint": "https://mcp.gominddb.com/oauth/token",
            "clientId": "benri-app",
            "accessToken": "tok with space",
        });
        assert!(parse_sync_auth(&bad_token).is_err());

        let refreshed = parse_refresh_body(
            r#"{"access_token":"new-tok","refresh_token":"new-ref","expires_in":3600}"#,
        )
        .unwrap();
        assert_eq!(refreshed.access_token, "new-tok");
        assert_eq!(refreshed.refresh_token.as_deref(), Some("new-ref"));
        assert_eq!(refreshed.expires_in, Some(3600.0));
        assert!(parse_refresh_body(r#"{"expires_in":3600}"#).is_err());
    }
}
