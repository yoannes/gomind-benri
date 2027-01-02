//! Follow-up prompts belong to one completed chat turn. Only an owner viewing
//! that chat can claim a Codex sample, even across concurrent relay connections.
use super::{
    apply_account_env, effective_prompt, is_session_owned_by, meta_path, read_meta,
    write_json_atomic, AgentTurnSpec, Queue, SessionMeta, StreamParserState,
};
use crate::accounts::{codex_rpc, initialize_codex, AccountManager, GOMIND_MCP_TOKEN_ENV};
use crate::protocol::{augmented_path, cli_json_request_until, which};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{OpenOptions, TryLockError};
use std::io::{BufRead, ErrorKind, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

const SAMPLE_LOCK: &str = "codex-sample.lock";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Prediction {
    Requested,
    Pending(String),
    Sampling(String),
    Ready(String),
}

impl Prediction {
    pub(super) fn requested(enabled: bool, provider: Option<&str>) -> Option<Self> {
        (enabled && matches!(provider, Some("codex" | "claude"))).then_some(Self::Requested)
    }
}

fn prediction(meta: &SessionMeta) -> Option<&Prediction> {
    meta.chat.as_ref()?.prediction.as_ref()
}

pub(super) fn requested(meta: &SessionMeta) -> bool {
    prediction(meta) == Some(&Prediction::Requested)
        && meta.last_prompt.as_deref().map(str::trim) != Some("/mcp")
}

pub(super) fn text(value: &Value) -> Option<String> {
    let text = value.as_str()?.trim();
    if text.is_empty()
        || text.len() > 1000
        || text.eq_ignore_ascii_case("NO_PREDICTION")
        || text.chars().any(char::is_control)
        || matches!(
            serde_json::from_str::<Value>(text),
            Ok(Value::Object(_) | Value::Array(_))
        )
    {
        return None;
    }
    Some(text.to_owned())
}

// Request native suggestions through the SDK handshake. Older versions can
// ignore the optional initialize field and still receive the user message.
pub(super) fn claude_input(
    spec: &AgentTurnSpec,
    meta: &SessionMeta,
) -> Result<Vec<u8>, &'static str> {
    let prompt = effective_prompt(spec);
    let mut user = if let Some(images) = &spec.images {
        images.claude_input(&prompt)?
    } else {
        let message = json!({"type":"user","message":{"role":"user","content":prompt}});
        format!("{message}\n").into_bytes()
    };
    if !requested(meta) {
        return Ok(user);
    }
    let init = json!({
        "type":"control_request", "request_id":"benri",
        "request":{"subtype":"initialize", "promptSuggestions":true}
    });
    user.splice(..0, format!("{init}\n").bytes());
    Ok(user)
}

pub(super) fn finish(meta: &mut SessionMeta, stream: &mut StreamParserState, turn: &str) {
    let next = if requested(meta) && meta.completed_agent() && stream.emitted_assistant {
        match meta.provider.as_deref() {
            Some("claude") => stream.suggestion.take().map(Prediction::Ready),
            Some("codex") if stream.codex_completed => Some(Prediction::Pending(turn.to_owned())),
            _ => None,
        }
    } else {
        None
    };
    if let Some(chat) = &mut meta.chat {
        chat.prediction = next;
    }
}

pub(super) fn snapshot(
    dir: &Path,
    meta: &SessionMeta,
    owner: &str,
    enabled: bool,
    accounts: &Arc<AccountManager>,
    stop: &Arc<AtomicBool>,
) -> Option<Value> {
    let mut chat = meta.chat.clone()?;
    let prediction = chat.prediction.take();
    let mut fields = json!(chat);
    if enabled
        && meta.completed_agent()
        && is_session_owned_by(meta, owner)
        && meta.autopilot.is_none()
    {
        match prediction {
            Some(Prediction::Ready(text)) => fields["promptSuggestion"] = Value::String(text),
            Some(Prediction::Pending(turn)) if meta.provider.as_deref() == Some("codex") => {
                start_sample(dir, meta, turn, Arc::clone(accounts), Arc::clone(stop));
            }
            _ => {}
        }
    }
    Some(fields)
}

fn same_turn(current: &SessionMeta, expected: &SessionMeta) -> bool {
    current.completed_agent()
        && current.id == expected.id
        && current.provider == expected.provider
        && current.provider_session_id == expected.provider_session_id
        && current.owner_user_id == expected.owner_user_id
        && current.account_id == expected.account_id
        && current.worktree_path == expected.worktree_path
        && prediction(current) == prediction(expected)
}

// Serialize with sends and archive. Never keep the queue lock across a CLI call.
fn replace(dir: &Path, expected: &SessionMeta, next: Option<Prediction>) -> Option<SessionMeta> {
    let _lock = Queue::lock(dir).ok()?;
    let mut current = read_meta(dir).filter(|m| same_turn(m, expected))?;
    current.chat.as_mut()?.prediction = next;
    write_json_atomic(&meta_path(dir), &current).ok()?;
    Some(current)
}

fn start_sample(
    dir: &Path,
    meta: &SessionMeta,
    turn: String,
    accounts: Arc<AccountManager>,
    stop: Arc<AtomicBool>,
) {
    let Some(source) = replace(dir, meta, Some(Prediction::Sampling(turn))) else {
        return;
    };
    let dir = dir.to_owned();
    thread::spawn(move || {
        let cancelled = || {
            stop.load(Ordering::SeqCst)
                || crate::shared::revoked()
                || !read_meta(&dir).is_some_and(|current| same_turn(&current, &source))
        };
        let result = sample(&dir, &source, &accounts, cancelled).filter(|_| !cancelled());
        replace(&dir, &source, result.map(Prediction::Ready));
    });
}

// Codex allows only one writer, even for a sample. A new worker has already
// published its turn ID, which cancels the sample. Wait for the server to exit.
pub(super) fn wait_for_codex(dir: &Path) -> bool {
    let lock = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join(SAMPLE_LOCK))
    {
        Ok(file) => file,
        Err(e) => return e.kind() == ErrorKind::NotFound,
    };
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match lock.try_lock() {
            Ok(()) => return true,
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(20))
            }
            Err(_) => return false,
        }
    }
}

fn sample(
    dir: &Path,
    meta: &SessionMeta,
    accounts: &AccountManager,
    cancelled: impl Fn() -> bool,
) -> Option<String> {
    let thread_id = meta.provider_session_id.clone()?;
    let workspace = Path::new(&meta.worktree_path);
    crate::shared::check_workspace(workspace).ok()?;
    crate::shell_env::wait();
    let env = accounts
        .resolve_account_env(
            meta.owner_user_id.as_deref().unwrap_or_default(),
            "codex",
            meta.account_id.as_deref().unwrap_or_default(),
        )
        .ok()?;
    let mut cmd = Command::new(which("codex")?);
    crate::shell_env::apply(&mut cmd);
    cmd.args(["app-server", "-c", "mcp_servers={}"])
        .current_dir(workspace)
        .env("PATH", augmented_path())
        .env_remove(GOMIND_MCP_TOKEN_ENV);
    apply_account_env(&mut cmd, &env);
    let mut cmd = crate::sandbox::protect(cmd, None).ok()?;
    let finished_at = meta.updated_at;
    let lock = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join(SAMPLE_LOCK))
        .ok()?;
    lock.try_lock().ok()?;
    let response = cli_json_request_until(
        &mut cmd,
        &Default::default(),
        Duration::from_secs(45),
        cancelled,
        move |input, output| sample_thread(input, output, &thread_id, finished_at),
    )?;
    text(&response)
}

const PREDICT: &str = "Predict the user's next message based on the latest reply. Match their language and writing style. Return only one short, concrete request of at most 20 words. Do not use tools or perform any work. If the user is finished or there is no clear next step, return NO_PREDICTION.";

fn sample_thread(
    input: &mut dyn Write,
    output: &mut dyn BufRead,
    thread_id: &str,
    finished_at: f64,
) -> Option<Value> {
    initialize_codex(input, output, true)?;
    // exec reports the thread ID but omits the turn ID. Load only the newest
    // turn's metadata and pin the sample to it without starting a new turn.
    let resume = codex_rpc(
        input,
        output,
        2,
        "thread/resume",
        Some(json!({
            "threadId":thread_id, "excludeTurns":true,
            "initialTurnsPage":{"limit":1, "itemsView":"notLoaded"},
            "approvalPolicy":"never", "sandbox":"read-only"
        })),
    )?;
    let turn = &resume["initialTurnsPage"]["data"][0];
    if resume["thread"]["id"] != thread_id
        || turn["status"] != "completed"
        || turn["completedAt"]
            .as_f64()
            .is_some_and(|ts| ts > finished_at)
    {
        return None;
    }
    let turn_id = turn["id"].as_str()?;
    let mut sample = codex_rpc(
        input,
        output,
        3,
        "thread/sample",
        Some(json!({
            "threadId":thread_id, "expectedTurnId":turn_id, "prompt":PREDICT,
            "effort":"low", "disableMcp":true, "threadSource":"composer_predictions",
            "turnTrigger":"composer_predictions",
            "responsesapiClientMetadata":{"generation_trigger":"composer_prediction"}
        })),
    )?;
    if sample["sourceTurnId"] != turn_id || !sample["responseId"].is_string() {
        return None;
    }
    Some(sample["text"].take())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::transcript::parse_agent_stream_line_stateful;

    #[test]
    fn claude_suggestions_are_control_events_and_cannot_replace_the_session() {
        let mut state = StreamParserState::new(1);
        let event = json!({
            "type":"prompt_suggestion", "suggestion":"  run the tests  ", "session_id":"other"
        });
        let parsed = parse_agent_stream_line_stateful("claude", &event.to_string(), &mut state);
        assert!(parsed.control_event && parsed.events.is_empty() && parsed.session_id.is_none());
        assert_eq!(state.suggestion.as_deref(), Some("run the tests"));
        let nested = json!({
            "type":"prompt_suggestion", "suggestion":"nested", "parent_tool_use_id":"child"
        });
        parse_agent_stream_line_stateful("claude", &nested.to_string(), &mut state);
        assert_eq!(state.suggestion.as_deref(), Some("run the tests"));
        for invalid in [
            json!("NO_PREDICTION"),
            json!(" "),
            json!("line\nbreak"),
            json!("a".repeat(1001)),
            json!(r#"{"message":"other"}"#),
            json!(null),
        ] {
            assert!(text(&invalid).is_none());
        }
    }

    #[test]
    fn codex_requires_the_same_completed_turn_on_resume_and_sample() {
        let resume = json!({"id":2,"result":{
            "thread":{"id":"chat"},
            "initialTurnsPage":{"data":[{"id":"last","status":"completed","completedAt":100}]}
        }});
        let predict = |source: &str, finished_at| {
            let response = json!({"id":3,"result":{
                "responseId":"sample","sourceTurnId":source,"text":"run tests"
            }});
            let replies = format!("{}\n{resume}\n{response}\n", json!({"id":1,"result":{}}));
            sample_thread(
                &mut Vec::new(),
                &mut replies.as_bytes(),
                "chat",
                finished_at,
            )
        };
        assert_eq!(predict("last", 100.0), Some(json!("run tests")));
        assert!(predict("different", 100.0).is_none());
        assert!(predict("last", 99.0).is_none());
    }
}
