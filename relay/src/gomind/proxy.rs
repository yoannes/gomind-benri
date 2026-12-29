//! Stdio MCP proxy (`benri mcp gomind`) and unsandboxed Streamable HTTP forwarder.
//! Keeps GoMind OAuth tokens out of MCP configs and out of the agent sandbox.
use super::{curl_proto_for, escape_curl_config_value, resolve_fresh};
use crate::accounts::GOMIND_MCP_TOKEN_ENV;
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::process::{Command, ExitCode, Stdio};

const MAX_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LINE_BYTES: u64 = 2 * 1024 * 1024;

fn valid_session_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && !value
            .chars()
            .any(|c| c.is_control() || matches!(c, '"' | '\\'))
}

fn error_response(id: Value, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32000, "message": message },
    })
}

fn is_initialize_request(msg: &Value) -> bool {
    msg.get("method").and_then(Value::as_str) == Some("initialize")
}

pub(crate) fn run() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut out = stdout.lock();
    let mut session_id: Option<String> = None;
    let mut init_request: Option<Value> = None;
    loop {
        let mut raw = String::new();
        let Ok(n) = (&mut reader).take(MAX_LINE_BYTES).read_line(&mut raw) else {
            break;
        };
        if n == 0 {
            break;
        }
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let is_init = is_initialize_request(&msg);
        if is_init {
            init_request = Some(msg.clone());
        }
        let init_for_call = (!is_init && session_id.is_some())
            .then_some(init_request.as_ref())
            .flatten();
        let id = msg.get("id").cloned();
        let reply = match crate::cli::call_gomind_mcp(&msg, session_id.as_deref(), init_for_call) {
            Ok(result) => {
                if let Some(next_sid) = result.get("sessionId").and_then(Value::as_str) {
                    if valid_session_id(next_sid) {
                        session_id = Some(next_sid.to_owned());
                    }
                }
                match id {
                    Some(req_id) => result
                        .get("response")
                        .filter(|v| !v.is_null())
                        .cloned()
                        .or_else(|| {
                            Some(error_response(req_id, "Empty response from GoMind MCP."))
                        }),
                    None => None,
                }
            }
            Err(err) => id.map(|req_id| error_response(req_id, &err)),
        };
        if let Some(response) = reply {
            if serde_json::to_writer(&mut out, &response).is_err()
                || writeln!(out).is_err()
                || out.flush().is_err()
            {
                break;
            }
        }
    }
    ExitCode::SUCCESS
}

struct HttpReply {
    status: u16,
    content_type: String,
    session_id: Option<String>,
    body: String,
}

fn split_headers_and_body(raw: &str) -> Option<(&str, &str)> {
    let mut rest = raw;
    loop {
        let (head, tail) = rest
            .split_once("\r\n\r\n")
            .or_else(|| rest.split_once("\n\n"))?;
        let status = parse_status_code(head)?;
        if (100..200).contains(&status) {
            rest = tail;
            continue;
        }
        return Some((head, tail));
    }
}

fn parse_status_code(headers: &str) -> Option<u16> {
    let first = headers.lines().next()?.trim();
    let mut parts = first.split_whitespace();
    let proto = parts.next()?;
    if !proto.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse().ok()
}

fn parse_http_reply(raw: &str) -> Result<HttpReply, String> {
    let (headers, body) =
        split_headers_and_body(raw).ok_or_else(|| "Malformed GoMind MCP HTTP reply.".to_owned())?;
    let status =
        parse_status_code(headers).ok_or_else(|| "Malformed GoMind MCP HTTP status.".to_owned())?;
    let mut content_type = String::new();
    let mut session_id = None;
    for line in headers.lines().skip(1) {
        let Some((key, val)) = line.split_once(':') else {
            continue;
        };
        let val = val.trim();
        if key.eq_ignore_ascii_case("content-type") {
            content_type = val.to_owned();
        } else if key.eq_ignore_ascii_case("mcp-session-id") && valid_session_id(val) {
            session_id = Some(val.to_owned());
        }
    }
    Ok(HttpReply {
        status,
        content_type,
        session_id,
        body: body.to_owned(),
    })
}

fn parse_sse_json(raw: &str) -> Option<Value> {
    let normalized = raw.replace("\r\n", "\n");
    let mut last_json = None;
    for block in normalized.split("\n\n") {
        let joined = block
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .map(str::trim_start)
            .collect::<Vec<_>>()
            .join("\n");
        let trimmed = joined.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            if parsed.get("result").is_some() || parsed.get("error").is_some() {
                return Some(parsed);
            }
            last_json = Some(parsed);
        }
    }
    last_json
}

fn parse_mcp_body(body: &str, content_type: &str) -> Result<Option<Value>, String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let is_sse = content_type
        .to_ascii_lowercase()
        .contains("text/event-stream");
    if !is_sse && (trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return serde_json::from_str::<Value>(trimmed)
            .map(Some)
            .map_err(|_| "Invalid JSON response from GoMind MCP.".to_owned());
    }
    parse_sse_json(trimmed)
        .or_else(|| serde_json::from_str::<Value>(trimmed).ok())
        .map(Some)
        .ok_or_else(|| "Invalid event-stream response from GoMind MCP.".to_owned())
}

fn http_post_mcp(
    url: &str,
    token: &str,
    session_id: Option<&str>,
    request: &Value,
) -> Result<HttpReply, String> {
    let body =
        serde_json::to_string(request).map_err(|_| "Invalid MCP request JSON.".to_owned())?;
    let mut config = format!(
        "header = \"Authorization: Bearer {}\"\n",
        escape_curl_config_value(token)
    );
    if let Some(sid) = session_id.filter(|s| valid_session_id(s)) {
        config.push_str(&format!(
            "header = \"Mcp-Session-Id: {}\"\n",
            escape_curl_config_value(sid)
        ));
    }
    config.push_str(&format!(
        "data-binary = \"{}\"\n",
        escape_curl_config_value(&body)
    ));

    let mut child = Command::new("/usr/bin/curl")
        .env_clear()
        .current_dir("/")
        .args([
            "--disable",
            "--silent",
            "--include",
            "--proto",
            curl_proto_for(url),
            "--connect-timeout",
            "10",
            "--max-time",
            "60",
            "--max-filesize",
            "4194304",
            "--header",
            "Content-Type: application/json",
            "--header",
            "Accept: application/json, text/event-stream",
            "--header",
            "Expect:",
            "--url",
            url,
            "--config",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Could not run /usr/bin/curl for GoMind MCP.".to_owned())?;

    let wrote = child
        .stdin
        .take()
        .is_some_and(|mut pipe| pipe.write_all(config.as_bytes()).is_ok());
    let mut out = String::new();
    let read_ok = child.stdout.take().is_some_and(|pipe| {
        pipe.take(MAX_RESPONSE_BYTES + 1)
            .read_to_string(&mut out)
            .is_ok()
    });
    let status = child
        .wait()
        .map_err(|_| "GoMind MCP request did not complete.".to_owned())?;
    if !status.success()
        || !wrote
        || !read_ok
        || out.len() > usize::try_from(MAX_RESPONSE_BYTES).unwrap_or(4 * 1024 * 1024)
    {
        return Err("GoMind MCP request failed.".to_owned());
    }
    parse_http_reply(&out)
}

fn reopen_session(url: &str, token: &str, init_request: &Value) -> Result<Option<String>, String> {
    let init_reply = http_post_mcp(url, token, None, init_request)?;
    if !(200..300).contains(&init_reply.status) {
        return Err(format!("GoMind MCP returned HTTP {}.", init_reply.status));
    }
    let next_sid = init_reply.session_id;
    let notif = json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
    });
    let _ = http_post_mcp(url, token, next_sid.as_deref(), &notif);
    Ok(next_sid)
}

pub(crate) fn forward(
    owner_user_id: &str,
    mcp_url: &str,
    payload: &Value,
) -> Result<Value, String> {
    let request = payload
        .get("request")
        .filter(|v| v.is_object())
        .ok_or_else(|| "Invalid GoMind MCP request.".to_owned())?;
    let session_id = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| valid_session_id(s));
    let init_request = payload
        .get("initRequest")
        .filter(|v| v.is_object() && is_initialize_request(v));
    let fallback = std::env::var(GOMIND_MCP_TOKEN_ENV)
        .ok()
        .filter(|s| !s.is_empty());

    let mut mcp = resolve_fresh(owner_user_id, mcp_url, fallback.as_deref(), false)?;
    let mut active_sid = session_id.map(str::to_owned);
    let mut reply = http_post_mcp(&mcp.url, &mcp.token, active_sid.as_deref(), request)?;
    if reply.status == 401 {
        mcp = resolve_fresh(owner_user_id, mcp_url, None, true)?;
        reply = http_post_mcp(&mcp.url, &mcp.token, active_sid.as_deref(), request)?;
    }
    if session_id.is_some() && matches!(reply.status, 400 | 401 | 404) {
        if let Some(init_req) = init_request {
            let reopened = reopen_session(&mcp.url, &mcp.token, init_req)?;
            active_sid = reopened;
            reply = http_post_mcp(&mcp.url, &mcp.token, active_sid.as_deref(), request)?;
        }
    }
    let next_sid = reply.session_id.or(active_sid);
    if matches!(reply.status, 202 | 204) {
        return Ok(json!({ "sessionId": next_sid, "response": Value::Null }));
    }
    if !(200..300).contains(&reply.status) {
        return Err(format!("GoMind MCP returned HTTP {}.", reply.status));
    }
    let response = parse_mcp_body(&reply.body, &reply.content_type)?;
    Ok(json!({ "sessionId": next_sid, "response": response }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plain_json_and_sse_http_replies_including_100_continue() {
        let raw_json = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-42\r\n\r\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}";
        let reply = parse_http_reply(raw_json).unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.session_id.as_deref(), Some("sess-42"));
        let parsed = parse_mcp_body(&reply.body, &reply.content_type)
            .unwrap()
            .unwrap();
        assert_eq!(parsed["result"]["ok"], true);

        let raw_sse = "HTTP/2 200 \r\ncontent-type: text/event-stream; charset=utf-8\r\n\r\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[]}}\n\n";
        let sse_reply = parse_http_reply(raw_sse).unwrap();
        let sse_parsed = parse_mcp_body(&sse_reply.body, &sse_reply.content_type)
            .unwrap()
            .unwrap();
        assert_eq!(sse_parsed["id"], 2);
        assert_eq!(sse_parsed["result"]["tools"], json!([]));
    }
}
