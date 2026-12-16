use super::TranscriptLogEvent;
use crate::protocol::{strip_ansi, unix_ts_secs};
use serde_json::Value;
#[derive(Default)]
pub(super) struct ParsedStreamChunk {
    pub(super) session_id: Option<String>,
    pub(super) events: Vec<TranscriptLogEvent>,
    pub(super) emitted_assistant_text: bool,
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(|x| x.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn extract_provider_session_id(v: &Value) -> Option<String> {
    non_empty_str(v.get("session_id"))
        .or_else(|| non_empty_str(v.get("thread_id")))
        .or_else(|| non_empty_str(v.get("conversation_id")))
        .or_else(|| non_empty_str(v.get("conversationId")))
        .or_else(|| non_empty_str(v.get("sessionId")))
        .or_else(|| {
            v.get("result").and_then(|r| r.as_object()).and_then(|o| {
                non_empty_str(o.get("session_id"))
                    .or_else(|| non_empty_str(o.get("conversation_id")))
                    .or_else(|| non_empty_str(o.get("thread_id")))
            })
        })
}

fn summarize_codex_item_name(item: &Value) -> String {
    match item.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "command_execution" => "shell".to_string(),
        "mcp_tool_call" => non_empty_str(item.get("tool"))
            .or_else(|| non_empty_str(item.get("name")))
            .unwrap_or_else(|| "mcp".to_string()),
        "file_change" => "file_change".to_string(),
        "web_search" => "web_search".to_string(),
        other if !other.is_empty() => other.to_string(),
        _ => "tool".to_string(),
    }
}

pub(super) fn parse_agent_stream_line(
    provider: &str,
    line: &str,
    emitted_assistant_so_far: bool,
) -> ParsedStreamChunk {
    let mut out = ParsedStreamChunk::default();
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return out;
    }
    let now = unix_ts_secs();

    let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
        // Non-JSON line (e.g., plain text fallback or stub CLI)
        out.emitted_assistant_text = true;
        out.events.push(TranscriptLogEvent {
            ts: now,
            kind: "message".to_string(),
            id: None,
            role: Some("assistant".to_string()),
            text: Some(strip_ansi(trimmed)),
            name: None,
            state: None,
        });
        return out;
    };

    out.session_id = extract_provider_session_id(&v);
    let ev_type = v.get("type").and_then(|t| t.as_str()).unwrap_or("");

    // Codex JSONL events (`codex exec --json`)
    if provider == "codex"
        || matches!(
            ev_type,
            "thread.started"
                | "turn.started"
                | "turn.completed"
                | "turn.failed"
                | "item.started"
                | "item.completed"
        )
    {
        parse_codex_event(&mut out, &v, ev_type, now);
        return out;
    }

    // Claude / Antigravity `stream-json` events
    match ev_type {
        "assistant" => parse_assistant(&mut out, &v, now),
        "user" => parse_user_tools(&mut out, &v, now),
        "message" => {
            let role = non_empty_str(v.get("role")).unwrap_or_else(|| "assistant".to_string());
            if role != "user" {
                if let Some(text) =
                    non_empty_str(v.get("text")).or_else(|| non_empty_str(v.get("content")))
                {
                    if role == "assistant" {
                        out.emitted_assistant_text = true;
                    }
                    out.events.push(TranscriptLogEvent {
                        ts: now,
                        kind: "message".to_string(),
                        id: None,
                        role: Some(role),
                        text: Some(text),
                        name: None,
                        state: None,
                    });
                }
            }
        }
        "tool_use" | "tool_call" => {
            let name = non_empty_str(v.get("name"))
                .or_else(|| non_empty_str(v.get("tool")))
                .or_else(|| non_empty_str(v.get("tool_name")))
                .unwrap_or_else(|| "tool".to_string());
            let state = non_empty_str(v.get("state"))
                .or_else(|| non_empty_str(v.get("status")))
                .unwrap_or_else(|| "running".to_string());
            out.events.push(TranscriptLogEvent {
                ts: now,
                kind: "tool".to_string(),
                id: non_empty_str(v.get("id")).or_else(|| non_empty_str(v.get("tool_use_id"))),
                role: None,
                text: None,
                name: Some(name),
                state: Some(state),
            });
        }
        "tool_result" => {
            let is_err = v.get("is_error").and_then(|b| b.as_bool()).unwrap_or(false)
                || v.get("error").map(|e| !e.is_null()).unwrap_or(false);
            out.events.push(TranscriptLogEvent {
                ts: now,
                kind: "tool".to_string(),
                id: non_empty_str(v.get("tool_use_id")).or_else(|| non_empty_str(v.get("id"))),
                role: None,
                text: None,
                name: non_empty_str(v.get("name")),
                state: Some(if is_err { "failed" } else { "completed" }.to_string()),
            });
        }
        "result" => {
            let is_err = v.get("is_error").and_then(|b| b.as_bool()).unwrap_or(false);
            let res_text = non_empty_str(v.get("result"))
                .or_else(|| non_empty_str(v.get("text")))
                .or_else(|| non_empty_str(v.get("error")));
            if let Some(text) = res_text {
                if is_err || !emitted_assistant_so_far {
                    if !is_err {
                        out.emitted_assistant_text = true;
                    }
                    out.events.push(TranscriptLogEvent {
                        ts: now,
                        kind: "message".to_string(),
                        id: None,
                        role: Some(if is_err { "system" } else { "assistant" }.to_string()),
                        text: Some(text),
                        name: None,
                        state: None,
                    });
                }
            }
        }
        "error" => {
            if let Some(msg) = non_empty_str(v.get("message"))
                .or_else(|| non_empty_str(v.get("error").and_then(|e| e.get("message"))))
                .or_else(|| non_empty_str(v.get("error")))
            {
                out.events.push(TranscriptLogEvent {
                    ts: now,
                    kind: "message".to_string(),
                    id: None,
                    role: Some("system".to_string()),
                    text: Some(msg),
                    name: None,
                    state: None,
                });
            }
        }
        _ => {}
    }

    out
}
fn parse_codex_event(out: &mut ParsedStreamChunk, v: &Value, ev_type: &str, now: f64) {
    match ev_type {
        "item.started" => {
            if let Some(item) = v.get("item") {
                let itype = item.get("type").and_then(|x| x.as_str()).unwrap_or("");
                if matches!(
                    itype,
                    "command_execution" | "mcp_tool_call" | "file_change" | "web_search"
                ) {
                    out.events.push(TranscriptLogEvent {
                        ts: now,
                        kind: "tool".to_string(),
                        id: non_empty_str(item.get("id")),
                        role: None,
                        text: None,
                        name: Some(summarize_codex_item_name(item)),
                        state: Some("running".to_string()),
                    });
                }
            }
        }
        "item.completed" => {
            if let Some(item) = v.get("item") {
                let itype = item.get("type").and_then(|x| x.as_str()).unwrap_or("");
                if itype == "agent_message" || itype == "message" {
                    if let Some(text) = non_empty_str(item.get("text"))
                        .or_else(|| non_empty_str(item.get("content")))
                    {
                        out.emitted_assistant_text = true;
                        out.events.push(TranscriptLogEvent {
                            ts: now,
                            kind: "message".to_string(),
                            id: None,
                            role: Some("assistant".to_string()),
                            text: Some(text),
                            name: None,
                            state: None,
                        });
                    }
                } else if itype == "error" {
                    if let Some(msg) = non_empty_str(item.get("message")) {
                        out.events.push(TranscriptLogEvent {
                            ts: now,
                            kind: "message".to_string(),
                            id: None,
                            role: Some("system".to_string()),
                            text: Some(msg),
                            name: None,
                            state: None,
                        });
                    }
                } else if matches!(
                    itype,
                    "command_execution" | "mcp_tool_call" | "file_change" | "web_search"
                ) {
                    let exit_nonzero = item
                        .get("exit_code")
                        .and_then(|c| c.as_i64())
                        .map(|c| c != 0)
                        .unwrap_or(false);
                    let status_failed = item
                        .get("status")
                        .and_then(|s| s.as_str())
                        .map(|s| {
                            s.eq_ignore_ascii_case("failed") || s.eq_ignore_ascii_case("error")
                        })
                        .unwrap_or(false);
                    let has_err = item.get("error").map(|e| !e.is_null()).unwrap_or(false);
                    let state = if exit_nonzero || status_failed || has_err {
                        "failed"
                    } else {
                        "completed"
                    };
                    out.events.push(TranscriptLogEvent {
                        ts: now,
                        kind: "tool".to_string(),
                        id: non_empty_str(item.get("id")),
                        role: None,
                        text: None,
                        name: Some(summarize_codex_item_name(item)),
                        state: Some(state.to_string()),
                    });
                }
            }
        }
        "turn.failed" | "error" => {
            let msg = non_empty_str(v.get("error").and_then(|e| e.get("message")))
                .or_else(|| non_empty_str(v.get("message")));
            if let Some(text) = msg {
                out.events.push(TranscriptLogEvent {
                    ts: now,
                    kind: "message".to_string(),
                    id: None,
                    role: Some("system".to_string()),
                    text: Some(text),
                    name: None,
                    state: None,
                });
            }
        }
        _ => {}
    }
}

fn parse_assistant(out: &mut ParsedStreamChunk, v: &Value, now: f64) {
    if let Some(content) = v
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_array())
    {
        for block in content {
            let btype = block.get("type").and_then(|t| t.as_str()).unwrap_or("");
            if btype == "text" {
                if let Some(text) = non_empty_str(block.get("text")) {
                    out.emitted_assistant_text = true;
                    out.events.push(TranscriptLogEvent {
                        ts: now,
                        kind: "message".to_string(),
                        id: None,
                        role: Some("assistant".to_string()),
                        text: Some(text),
                        name: None,
                        state: None,
                    });
                }
            } else if btype == "tool_use" {
                let name = non_empty_str(block.get("name")).unwrap_or_else(|| "tool".into());
                let norm_name = if name.eq_ignore_ascii_case("bash") {
                    "shell".to_string()
                } else {
                    name
                };
                out.events.push(TranscriptLogEvent {
                    ts: now,
                    kind: "tool".to_string(),
                    id: non_empty_str(block.get("id")),
                    role: None,
                    text: None,
                    name: Some(norm_name),
                    state: Some("running".to_string()),
                });
            }
        }
    } else if let Some(text) =
        non_empty_str(v.get("text")).or_else(|| non_empty_str(v.get("content")))
    {
        out.emitted_assistant_text = true;
        out.events.push(TranscriptLogEvent {
            ts: now,
            kind: "message".to_string(),
            id: None,
            role: Some("assistant".to_string()),
            text: Some(text),
            name: None,
            state: None,
        });
    }
}

fn parse_user_tools(out: &mut ParsedStreamChunk, v: &Value, now: f64) {
    if let Some(content) = v
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_array())
    {
        for block in content {
            if block.get("type").and_then(|t| t.as_str()) == Some("tool_result") {
                let is_err = block
                    .get("is_error")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false);
                out.events.push(TranscriptLogEvent {
                    ts: now,
                    kind: "tool".to_string(),
                    id: non_empty_str(block.get("tool_use_id")),
                    role: None,
                    text: None,
                    name: None,
                    state: Some(if is_err { "failed" } else { "completed" }.to_string()),
                });
            }
        }
    }
}
