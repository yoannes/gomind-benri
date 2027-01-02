use super::{rate_limit, McpServerStatus, TranscriptLogEvent};
use crate::protocol::{strip_ansi, unix_ts_secs};
use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct ParsedStreamChunk {
    pub(super) control_event: bool,
    pub(super) session_id: Option<String>,
    pub(super) events: Vec<TranscriptLogEvent>,
    pub(super) emitted_assistant_text: bool,
    pub(super) emitted_system_text: bool,
    pub(super) had_denial_or_error: bool,
    /// Set when the line ends a turn that ran Claude's `/mcp` command.
    pub(super) mcp_snapshot: Option<Vec<McpServerStatus>>,
}

pub(super) struct StreamParserState {
    pub(super) suggestion: Option<String>,
    pub(super) codex_completed: bool,
    pub(super) context: super::chat::Context,
    turn_id: u64,
    pub(super) emitted_assistant: bool,
    pub(super) emitted_system: bool,
    pub(super) had_denial_or_error: bool,
    pub(super) missing_conversation: bool,
    pub(super) claude_limit: Option<rate_limit::Rejection>,
    pub(super) used_tools: bool,
    agy_conversation_seen: bool,
    agy_text_by_step: HashMap<String, String>,
    agy_last_flush: HashMap<String, Instant>,
    agy_flushed_text: HashMap<String, String>,
    /// MCP servers from the turn's latest Claude `system/init` event.
    mcp_servers: Option<Vec<McpServerStatus>>,
    /// The turn ran `/mcp` without a subcommand, so init status answers it.
    mcp_listed: bool,
}

impl StreamParserState {
    pub(super) fn new(turn_id: u64) -> Self {
        Self {
            suggestion: None,
            codex_completed: false,
            context: Default::default(),
            turn_id,
            emitted_assistant: false,
            emitted_system: false,
            had_denial_or_error: false,
            missing_conversation: false,
            claude_limit: None,
            used_tools: false,
            agy_conversation_seen: false,
            agy_text_by_step: HashMap::new(),
            agy_last_flush: HashMap::new(),
            agy_flushed_text: HashMap::new(),
            mcp_servers: None,
            mcp_listed: false,
        }
    }

    fn session_id(&mut self, provider: &str, value: &Value) -> Option<String> {
        if provider == "antigravity" {
            // --resume takes the conversation ID. A later process/session ID
            // must not replace it, even if the IDs arrived in separate events.
            let id = agy_conversation_id(value);
            self.agy_conversation_seen |= id.is_some();
            if self.agy_conversation_seen {
                return id;
            }
        }
        extract_provider_session_id(value)
    }

    pub(super) fn flush_pending_agy(&mut self) -> Vec<TranscriptLogEvent> {
        let mut out = Vec::new();
        let now = unix_ts_secs();
        let mut keys: Vec<String> = self.agy_text_by_step.keys().cloned().collect();
        keys.sort();
        for key in keys {
            let Some(buf) = self.agy_text_by_step.get(&key) else {
                continue;
            };
            let trimmed = buf.trim().to_string();
            if trimmed.is_empty()
                || self.agy_flushed_text.get(&key).map(String::as_str) == Some(trimmed.as_str())
            {
                continue;
            }
            self.agy_flushed_text.insert(key.clone(), trimmed.clone());
            self.emitted_assistant = true;
            out.push(TranscriptLogEvent {
                ts: now,
                kind: "message".to_string(),
                id: Some(key),
                role: Some("assistant".to_string()),
                text: Some(trimmed),
                name: None,
                state: None,
            });
        }
        out
    }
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
            v.get("step_update")
                .and_then(|s| s.as_object())
                .and_then(|o| non_empty_str(o.get("conversation_id")))
        })
        .or_else(|| {
            v.get("result").and_then(|r| r.as_object()).and_then(|o| {
                non_empty_str(o.get("session_id"))
                    .or_else(|| non_empty_str(o.get("conversation_id")))
                    .or_else(|| non_empty_str(o.get("thread_id")))
            })
        })
}

fn agy_conversation_id(v: &Value) -> Option<String> {
    [v, &v["init"], &v["step_update"], &v["result"]]
        .into_iter()
        .find_map(|item| {
            non_empty_str(item.get("conversation_id"))
                .or_else(|| non_empty_str(item.get("conversationId")))
        })
}

// The CLI can report the same refusal in stream-json or on stderr. Only the
// exact rejected resume ID is safe to retry, never a tool's "not found" error.
pub(super) fn missing_agy_conversation(sid: &str, message: &str) -> bool {
    if sid.trim().is_empty() || sid.contains(['\n', '\r', '"']) {
        return false;
    }
    let expected = format!("conversation \"{sid}\" not found");
    strip_ansi(message).lines().any(|line| {
        let line = line.trim();
        let detail = line.strip_prefix("Error: ").unwrap_or(line);
        detail == expected
    })
}

// Defer the notice until the worker has exited and we know whether the
// prompt can be recovered. Stderr warnings and later events must not mask it.
pub(super) fn defer_missing_conversation(
    state: &mut StreamParserState,
    chunk: &mut ParsedStreamChunk,
    sid: &str,
) {
    chunk.events.retain(|event| {
        let missing = event.role.as_deref() == Some("system")
            && event
                .text
                .as_deref()
                .is_some_and(|text| missing_agy_conversation(sid, text));
        state.missing_conversation |= missing;
        !missing
    });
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

pub(super) fn parse_agent_stream_line_stateful(
    provider: &str,
    line: &str,
    state: &mut StreamParserState,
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

    if provider == "claude"
        && matches!(
            v["type"].as_str(),
            Some("prompt_suggestion" | "control_response")
        )
    {
        out.control_event = true;
        if v["type"] == "prompt_suggestion" && v["parent_tool_use_id"].is_null() {
            state.suggestion = super::suggestions::text(&v["suggestion"]);
        }
        return out;
    }
    state.context.update(provider, &v);
    out.session_id = state.session_id(provider, &v);

    // Antigravity (`agy --output-format stream-json`) uses top-level `"event": "init" | "step_update" | "result" | "error"`.
    if let Some(agy_event) = v.get("event").and_then(|e| e.as_str()) {
        parse_agy_event(&mut out, &v, agy_event, state, now);
        return out;
    }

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
        if ev_type == "turn.completed" {
            state.codex_completed = true;
        }
        parse_codex_event(&mut out, &v, ev_type, now);
        return out;
    }

    if provider == "claude" {
        rate_limit::track(&mut state.claude_limit, &v, ev_type);
        track_claude_mcp_status(&mut out, &v, ev_type, state);
    }
    parse_claude_event(&mut out, &v, ev_type, state.emitted_assistant, now);
    out
}

const MAX_MCP_SERVERS: usize = 200;
pub(super) const MAX_MCP_FIELD_CHARS: usize = 200;

fn clipped_str(v: Option<&Value>) -> Option<String> {
    non_empty_str(v).map(|s| s.chars().take(MAX_MCP_FIELD_CHARS).collect())
}

fn parse_mcp_servers(v: Option<&Value>) -> Option<Vec<McpServerStatus>> {
    let items = v?.as_array()?;
    let servers: Vec<McpServerStatus> = items
        .iter()
        .filter_map(|item| {
            Some(McpServerStatus {
                name: clipped_str(item.get("name"))?,
                status: clipped_str(item.get("status")).unwrap_or_else(|| "unknown".to_string()),
                source: clipped_str(item.get("source")),
            })
        })
        .take(MAX_MCP_SERVERS)
        .collect();
    // An unrecognized row shape must not read as "no servers".
    (items.is_empty() || !servers.is_empty()).then_some(servers)
}

/// Claude reports MCP server status only in `system/init`, before the turn's
/// command runs. A bare `/mcp` turn ends with a `result` whose `local_command`
/// is `mcp`; attach that init status so the chat can show per-server details.
/// Subcommands such as `/mcp reconnect all` change status after init, so they
/// get no snapshot.
fn track_claude_mcp_status(
    out: &mut ParsedStreamChunk,
    v: &Value,
    ev_type: &str,
    state: &mut StreamParserState,
) {
    match ev_type {
        "system" if v.get("subtype").and_then(Value::as_str) == Some("init") => {
            state.mcp_servers = parse_mcp_servers(v.get("mcp_servers"));
        }
        "assistant" => {
            if let Some(run) = v.get("local_command_run") {
                state.mcp_listed = run.get("command").and_then(Value::as_str) == Some("mcp")
                    && run
                        .get("args")
                        .and_then(Value::as_str)
                        .is_none_or(|args| args.trim().is_empty());
            }
        }
        "result" if v.get("local_command").and_then(Value::as_str) == Some("mcp") => {
            let listed = std::mem::take(&mut state.mcp_listed);
            out.mcp_snapshot = state.mcp_servers.take().filter(|_| listed);
        }
        _ => {}
    }
}

#[cfg(test)]
pub(super) fn parse_agent_stream_line(
    provider: &str,
    line: &str,
    emitted_assistant_so_far: bool,
) -> ParsedStreamChunk {
    let mut state = StreamParserState::new(1);
    state.emitted_assistant = emitted_assistant_so_far;
    parse_agent_stream_line_stateful(provider, line, &mut state)
}

fn push_system_message(out: &mut ParsedStreamChunk, text: String, now: f64) {
    out.had_denial_or_error = true;
    out.emitted_system_text = true;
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

fn parse_agy_event(
    out: &mut ParsedStreamChunk,
    v: &Value,
    agy_event: &str,
    state: &mut StreamParserState,
    now: f64,
) {
    match agy_event {
        "step_update" => {
            if let Some(su) = v.get("step_update") {
                parse_agy_step_update(out, su, state, now);
            }
        }
        "result" => {
            if let Some(res) = v.get("result") {
                parse_agy_result(out, res, state, now);
            }
        }
        "error" => {
            if let Some(msg) = non_empty_str(v.get("message"))
                .or_else(|| non_empty_str(v.get("error").and_then(|e| e.get("message"))))
                .or_else(|| non_empty_str(v.get("error")))
            {
                push_system_message(out, msg, now);
            }
        }
        _ => {}
    }
}

fn parse_agy_step_update(
    out: &mut ParsedStreamChunk,
    su: &Value,
    state: &mut StreamParserState,
    now: f64,
) {
    let step_type = su.get("step_type").and_then(|s| s.as_str()).unwrap_or("");
    let raw_state = su.get("state").and_then(|s| s.as_str()).unwrap_or("");
    let step_id = su
        .get("step_index")
        .and_then(|i| i.as_i64())
        .map(|i| format!("agy-t{}-s{}", state.turn_id, i));

    if step_type == "tool" {
        parse_agy_tool_step(out, su, raw_state, step_id, now);
    } else if step_type == "agent_response" {
        parse_agy_response_step(out, su, raw_state, step_id, state, now);
    }
}

fn parse_agy_tool_step(
    out: &mut ParsedStreamChunk,
    su: &Value,
    raw_state: &str,
    step_id: Option<String>,
    now: f64,
) {
    let raw_name = non_empty_str(su.get("tool_name"))
        .or_else(|| non_empty_str(su.get("tool_info").and_then(|t| t.get("name"))))
        .unwrap_or_else(|| "tool".to_string());
    let norm_name = if raw_name.eq_ignore_ascii_case("run_command") {
        "shell".to_string()
    } else {
        raw_name
    };
    let norm_state = match raw_state.to_ascii_uppercase().as_str() {
        "ACTIVE" | "RUNNING" | "PENDING" => "running",
        "ERROR" | "FAILED" | "CANCELLED" => "failed",
        _ => "completed",
    };
    out.events.push(TranscriptLogEvent {
        ts: now,
        kind: "tool".to_string(),
        id: step_id,
        role: None,
        text: None,
        name: Some(norm_name),
        state: Some(norm_state.to_string()),
    });
}

fn parse_agy_response_step(
    out: &mut ParsedStreamChunk,
    su: &Value,
    raw_state: &str,
    step_id: Option<String>,
    state: &mut StreamParserState,
    now: f64,
) {
    let msg_id = step_id
        .map(|s| format!("{}-msg", s))
        .unwrap_or_else(|| format!("agy-t{}-msg", state.turn_id));
    let buf = state.agy_text_by_step.entry(msg_id.clone()).or_default();
    if let Some(delta) = su.get("text_delta").and_then(|s| s.as_str()) {
        buf.push_str(delta);
    } else if let Some(full) = su
        .get("text")
        .and_then(|s| s.as_str())
        .or_else(|| su.get("response").and_then(|s| s.as_str()))
    {
        *buf = full.to_string();
    }
    let is_done = matches!(
        raw_state.to_ascii_uppercase().as_str(),
        "DONE" | "COMPLETED"
    );
    let due = state
        .agy_last_flush
        .get(&msg_id)
        .map(|t| t.elapsed() >= Duration::from_millis(250))
        .unwrap_or(true);
    let trimmed_buf = buf.trim().to_string();
    let changed =
        state.agy_flushed_text.get(&msg_id).map(String::as_str) != Some(trimmed_buf.as_str());
    if (is_done || due) && !trimmed_buf.is_empty() && changed {
        state.agy_last_flush.insert(msg_id.clone(), Instant::now());
        state
            .agy_flushed_text
            .insert(msg_id.clone(), trimmed_buf.clone());
        out.emitted_assistant_text = true;
        out.events.push(TranscriptLogEvent {
            ts: now,
            kind: "message".to_string(),
            id: Some(msg_id),
            role: Some("assistant".to_string()),
            text: Some(trimmed_buf),
            name: None,
            state: None,
        });
    }
}

fn parse_agy_result(
    out: &mut ParsedStreamChunk,
    res: &Value,
    state: &mut StreamParserState,
    now: f64,
) {
    let flushed = state.flush_pending_agy();
    if !flushed.is_empty() {
        out.emitted_assistant_text = true;
        out.events.extend(flushed);
    }
    if !state.emitted_assistant {
        if let Some(text) =
            non_empty_str(res.get("response")).or_else(|| non_empty_str(res.get("text")))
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
    parse_agy_denied_actions(out, res, now);
    parse_agy_result_status(out, res, state.missing_conversation, now);
}

fn parse_agy_denied_actions(out: &mut ParsedStreamChunk, res: &Value, now: f64) {
    let Some(denied) = res.get("denied_actions").and_then(|a| a.as_array()) else {
        return;
    };
    if denied.is_empty() {
        return;
    }
    let names: Vec<String> = denied
        .iter()
        .filter_map(|item| {
            let disp = non_empty_str(item.get("display_name"));
            let act = non_empty_str(item.get("action"));
            match (disp, act) {
                (Some(d), Some(a)) if !d.eq_ignore_ascii_case(&a) => Some(format!("{} ({})", d, a)),
                (Some(d), _) => Some(d),
                (None, Some(a)) => Some(a),
                _ => None,
            }
        })
        .collect();
    let detail = if names.is_empty() {
        "Agent tool permission was denied in headless mode.".to_string()
    } else {
        format!(
            "Agent tool permission was denied in headless mode: {}.",
            names.join(", ")
        )
    };
    push_system_message(out, detail, now);
}

fn parse_agy_result_status(out: &mut ParsedStreamChunk, res: &Value, missing: bool, now: f64) {
    let status = non_empty_str(res.get("status"));
    let err_msg = non_empty_str(res.get("error").and_then(|e| e.get("message")))
        .or_else(|| non_empty_str(res.get("error")));
    // A trailing ERROR status can repeat an earlier, more specific rejection.
    if missing && err_msg.is_none() && status.as_deref() == Some("ERROR") {
        return;
    }
    let status_bad = status
        .as_deref()
        .map(|s| !s.eq_ignore_ascii_case("SUCCESS") && !s.eq_ignore_ascii_case("OK"))
        .unwrap_or(false);
    if err_msg.is_some() || status_bad {
        let msg = err_msg.unwrap_or_else(|| {
            format!(
                "Agent stopped with status: {}.",
                status.unwrap_or_else(|| "error".to_string())
            )
        });
        push_system_message(out, msg, now);
    }
}

fn parse_claude_event(
    out: &mut ParsedStreamChunk,
    v: &Value,
    ev_type: &str,
    emitted_assistant_so_far: bool,
    now: f64,
) {
    // Claude / Antigravity `stream-json` events
    match ev_type {
        "assistant" => parse_assistant(out, v, now),
        "user" => parse_user_tools(out, v, now),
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
            out.had_denial_or_error |= is_err;
            let res_text = non_empty_str(v.get("result"))
                .or_else(|| non_empty_str(v.get("text")))
                .or_else(|| non_empty_str(v.get("error")));
            if let Some(text) = res_text {
                if is_err {
                    push_system_message(out, text, now);
                } else if !emitted_assistant_so_far {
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
        }
        "error" => {
            if let Some(msg) = non_empty_str(v.get("message"))
                .or_else(|| non_empty_str(v.get("error").and_then(|e| e.get("message"))))
                .or_else(|| non_empty_str(v.get("error")))
            {
                push_system_message(out, msg, now);
            }
        }
        _ => {}
    }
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
                push_system_message(out, text, now);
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
