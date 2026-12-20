use super::{process, Grant, Result};
use crate::protocol::unix_ts_secs;
use serde_json::{json, Value};
use std::io::Read;

const BROKER: &str = "https://api.gominddb.com/v1/benri/relay";
pub(super) const OPERATIONS: [&str; 3] = ["fetch", "push", "create_pull_request"];

pub(super) fn credential() -> Result<String> {
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .map_err(|_| "storage")?;
    Ok(format!("br_{}", base64url(&bytes)))
}

fn base64url(bytes: &[u8]) -> String {
    const ABC: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut result = String::new();
    let (mut buffer, mut bits) = (0usize, 0);
    for b in bytes {
        buffer = (buffer << 8) | usize::from(*b);
        bits += 8;
        while bits >= 6 {
            bits -= 6;
            result.push(char::from(ABC[(buffer >> bits) & 63]));
        }
    }
    if bits != 0 {
        result.push(char::from(ABC[(buffer << (6 - bits)) & 63]));
    }
    result
}

fn request(url: &str, secret: &str, body: Option<Value>) -> Result<(u16, Value)> {
    if !safe_secret(secret) {
        return Err("invalid_response");
    }
    let mut config = format!("header = \"Authorization: Bearer {secret}\"\n");
    let verb = if let Some(body) = body {
        let data = body.to_string().replace('\\', "\\\\").replace('"', "\\\"");
        config.push_str(&format!("data-binary = \"{data}\"\n"));
        "POST"
    } else {
        "DELETE"
    };
    let mut cmd = process::tool("/usr/bin/curl");
    cmd.arg("--disable");
    // Allow one bounded retry with curl's backoff for token issuance only.
    // Never replay setup, an OAuth code or a pull request.
    if url == format!("{BROKER}/github/token") {
        cmd.args([
            "--retry",
            "1",
            "--retry-max-time",
            "12",
            "--retry-connrefused",
        ]);
    }
    cmd.args([
        "--silent",
        "--proto",
        "=https",
        "--connect-timeout",
        "8",
        "--max-time",
        "45",
        "--header",
        "Content-Type: application/json",
        "--header",
        "Accept: application/json",
        "--request",
        verb,
        "--url",
        url,
        "--write-out",
        r"\n%{http_code} %{size_download}",
        "--config",
        "-",
    ]);
    let raw = process::run(&mut cmd, config.as_bytes(), 48)?;
    parse_response(&raw)
}

fn parse_response(raw: &str) -> Result<(u16, Value)> {
    // stdout may also contain an earlier attempt's error body. Decode only
    // the last transfer, whose size and status curl appends after the body.
    let (data, info) = raw.rsplit_once('\n').ok_or("invalid_response")?;
    let (status, size) = info.split_once(' ').ok_or("invalid_response")?;
    let size: usize = size.parse().map_err(|_| "invalid_response")?;
    let start = data.len().checked_sub(size).ok_or("invalid_response")?;
    let body = data.get(start..).ok_or("invalid_response")?;
    Ok((
        status.parse().map_err(|_| "invalid_response")?,
        serde_json::from_str(body).map_err(|_| "invalid_response")?,
    ))
}

fn safe_secret(s: &str) -> bool {
    (1..=1024).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.~+/=".contains(&b))
}

pub(super) fn broker(grant: &Grant, route: &str, body: Option<Value>) -> Result<Value> {
    let (status, mut reply) = request(&format!("{BROKER}/{route}"), &grant.secret, body)?;
    if status == 200 && reply["status"] == "OK" {
        return Ok(reply["result"].take());
    }
    // Never forward upstream response text.
    Err(match reply["code"].as_str() {
        Some("credential_revoked") => "revoked",
        Some("credential_invalid") => "invalid_credential",
        Some("operation_not_allowed" | "repository_mismatch") => "denied",
        Some("app_uninstalled" | "app_suspended" | "repository_unavailable") => "unavailable",
        Some("repository_not_verified") => "admin",
        Some("github_not_configured") => "not_configured",
        Some("setup_invalid" | "authorization_rejected" | "redirect_uri_invalid") => "setup",
        Some("github_rate_limited") => "limited",
        _ => "broker",
    })
}

pub(super) fn token(grant: &Grant, operation: &str) -> Result<String> {
    if !grant.operations.iter().any(|op| op == operation) {
        return Err("denied");
    }
    let result = broker(
        grant,
        "github/token",
        Some(json!({
            "grant_id":grant.id,"repository_id":grant.repository_id,"operation":operation
        })),
    )?;
    let expiry = result["expires_at"].as_f64().ok_or("invalid_response")?;
    let now = unix_ts_secs();
    if expiry <= now + 30.0 || expiry > now + 3720.0 {
        return Err("invalid_response");
    }
    result["token"]
        .as_str()
        .filter(|s| safe_secret(s))
        .map(str::to_owned)
        .ok_or("invalid_response")
}

pub(super) fn pull(
    c: &super::Context,
    grant: &Grant,
    head: &super::git::Head,
    base: &str,
    title: &str,
) -> Result<Value> {
    let token = token(grant, "create_pull_request")?;
    head.verify(c, grant)?;
    let url = format!("https://api.github.com/repos/{}/pulls", grant.repository);
    let (status, reply) = request(
        &url,
        &token,
        Some(json!({"head":head.branch,"base":base,"title":title})),
    )
    .map_err(|_| "pr_unknown")?;
    if status != 201 {
        return Err(if (400..500).contains(&status) {
            "pr_rejected"
        } else {
            "pr_unknown"
        });
    }
    let number = reply["number"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("pr_unknown")?;
    Ok(json!({"number":number}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_final_http_transfer_counts() {
        let (status, body) = parse_response("{\"status\":\"ERROR\"}{\"ok\":true}\n200 11").unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, json!({"ok":true}));
        assert!(parse_response("{}\n200 12").is_err());
        assert!(parse_response("é{}\n200 3").is_err());
    }

    #[test]
    fn strict_unpadded_relay_credential() {
        assert_eq!(base64url(&[255, 254, 253, 252]), "__79_A");
        let secret = credential().unwrap();
        assert!(secret.starts_with("br_") && secret.len() == 46);
        assert_ne!(secret, credential().unwrap());
        assert!(!safe_secret("abc\nheader = bad"));
        assert!(!safe_secret("abc\""));
    }
}
