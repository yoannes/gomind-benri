//! Chat overrides belong to the turn, never to the account or the Autopilot plan.
use super::{suggestions::Prediction, SessionMeta};
use crate::autopilot::model::{valid_effort, valid_model};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Effort {
    // Session snapshots compare byte for byte, including the original null field.
    pub(super) reasoning_effort: Option<String>,
    // Remember the actual level for retries without pinning the next message to it.
    #[serde(default, skip_serializing_if = "super::is_false")]
    effort_from_default: bool,
}

impl Effort {
    pub(super) fn is_empty(&self) -> bool {
        self.reasoning_effort.is_none()
    }

    pub(super) fn parse(
        provider: &str,
        raw: Option<Value>,
        from_default: bool,
    ) -> Result<Self, &'static str> {
        let Some(raw) = raw else {
            return Ok(Self::default());
        };
        let level = raw
            .as_str()
            .filter(|level| valid_effort(provider, level))
            .ok_or("Invalid reasoning effort for this agent.")?;
        Ok(Self {
            reasoning_effort: Some(level.to_owned()),
            effort_from_default: from_default,
        })
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct ChatTurn {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) prediction: Option<Prediction>,
    #[serde(flatten)]
    pub(super) effort: Effort,
    #[serde(flatten)]
    pub(super) context: Context,
}

impl ChatTurn {
    pub(super) fn update_context(&mut self, current: &Context) -> bool {
        if self.context == *current {
            return false;
        }
        self.context.clone_from(current);
        true
    }

    // Keep the latest reading while the next request on this conversation runs.
    pub(super) fn start(meta: &mut SessionMeta, effort: Effort, resume: bool, suggestions: bool) {
        let mut chat = meta.chat.take().filter(|_| resume).unwrap_or_default();
        chat.prediction = Prediction::requested(
            suggestions && meta.autopilot.is_none(),
            meta.provider.as_deref(),
        );
        chat.effort = effort;
        chat.context.turn_input_tokens = None;
        meta.chat = Some(chat);
    }
}

pub(super) fn parse_effort(
    raw: Option<Value>,
    from_default: Option<Value>,
    meta: &SessionMeta,
) -> Result<Effort, &'static str> {
    let inherited = match from_default {
        None | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) if raw.is_some() && meta.autopilot.is_none() => true,
        _ => return Err("Invalid default effort for this chat."),
    };
    if raw.is_none() {
        return Ok(Effort::default());
    }
    if meta.archived
        || meta
            .autopilot
            .as_ref()
            .is_some_and(|tag| tag.role != "step")
    {
        return Err("Cannot change reasoning effort for this chat.");
    }
    // A detached worker started by an older relay would silently discard the override.
    if meta.state == "working" && meta.chat.is_none() {
        return Err("Wait for this turn to finish before changing reasoning effort.");
    }
    let provider = meta.provider.as_deref().unwrap_or_default();
    Effort::parse(provider, raw, inherited)
}

// Only the latest model request represents context. In particular, a whole
// Codex turn or Claude result can include many calls over the same history.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Context {
    model: Option<String>,
    used_tokens: Option<u64>,
    window_tokens: Option<u64>,
    #[serde(default)]
    estimated: bool,
    turn_input_tokens: Option<u64>,
}

fn count(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|&n| n <= 1_000_000_000)
}

fn capacity(value: &Value) -> Option<u64> {
    count(value).filter(|&n| n > 0)
}

fn claude_tokens(usage: &Value) -> Option<u64> {
    let mut total = count(&usage["input_tokens"])?;
    for key in [
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "output_tokens",
    ] {
        if let Some(value) = usage.get(key) {
            total += count(value)?;
        }
    }
    Some(total)
}

impl Context {
    fn model(&mut self, value: &Value) {
        if let Some(id) = value.as_str().filter(|id| valid_model(id)) {
            if self.model.as_deref().is_some_and(|current| current != id) {
                *self = Self::default();
            }
            self.model = Some(id.to_owned());
        }
    }

    fn record(&mut self, used: Option<u64>, window: Option<u64>, estimated: bool) {
        if let Some(tokens) = used {
            self.used_tokens = Some(tokens);
            self.estimated = estimated;
        }
        self.window_tokens = window.or(self.window_tokens);
    }

    fn claude(&mut self, v: &Value) {
        match v["type"].as_str() {
            Some("assistant") => {
                let message = &v["message"];
                self.model(&message["model"]);
                self.record(claude_tokens(&message["usage"]), None, false);
            }
            Some("result") => {
                let Some(models) = v["modelUsage"].as_object() else {
                    return;
                };
                let usage = match &self.model {
                    Some(id) => models.get(id),
                    None if models.len() == 1 => models.values().next(),
                    None => None,
                };
                if let Some(usage) = usage {
                    self.record(None, capacity(&usage["contextWindow"]), false);
                }
            }
            _ => {}
        }
    }

    fn codex(&mut self, v: &Value) {
        let info = match v["type"].as_str() {
            Some("turn.completed") => {
                self.turn_input_tokens = count(&v["usage"]["input_tokens"]);
                &v["usage"]
            }
            Some("token_count") => &v["info"],
            Some("event_msg") if v["payload"]["type"] == "token_count" => &v["payload"]["info"],
            _ => return,
        };
        self.record(
            count(&info["last_token_usage"]["total_tokens"]),
            capacity(&info["model_context_window"]),
            false,
        );
    }

    fn antigravity(&mut self, v: &Value) {
        let body = match v["event"].as_str() {
            Some("init") => &v["init"],
            Some("step_update") => &v["step_update"],
            Some("result") => &v["result"],
            _ => v,
        };
        self.model(&body["model"]);
        let usage = &body["context_window_usage"];
        self.record(
            count(&usage["estimated_tokens_used"]),
            capacity(&usage["max_context_tokens"]),
            true,
        );
        if v["event"] == "result" {
            self.turn_input_tokens = count(&body["usage"]["input_tokens"]);
        }
    }

    pub(super) fn update(&mut self, provider: &str, v: &Value) {
        // Ignore subagent results even when they report a different model or larger window.
        if !v["parent_tool_use_id"].is_null() {
            return;
        }
        self.model(&v["model"]);
        match provider {
            "claude" => self.claude(v),
            "codex" => self.codex(v),
            "antigravity" => self.antigravity(v),
            _ => return,
        }
        let window = &v["context_window"];
        self.record(
            count(&v["context_tokens"]).or_else(|| claude_tokens(&window["current_usage"])),
            capacity(window).or_else(|| capacity(&window["context_window_size"])),
            false,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn effort_keeps_the_level_and_origin_across_saved_turns_and_old_queues() {
        assert!(Effort::parse("claude", Some(json!("minimal")), true).is_err());
        assert!(Effort::parse("codex", Some(json!(false)), true).is_err());
        let turn = ChatTurn {
            effort: Effort::parse("codex", Some(json!("xhigh")), true).unwrap(),
            ..Default::default()
        };
        let saved = serde_json::to_value(turn).unwrap();
        assert_eq!(saved["reasoningEffort"], "xhigh");
        assert_eq!(saved["effortFromDefault"], true);
        let restored: ChatTurn = serde_json::from_value(saved).unwrap();
        assert_eq!(restored.effort.reasoning_effort.as_deref(), Some("xhigh"));
        assert!(restored.effort.effort_from_default);

        let old: ChatTurn =
            serde_json::from_value(json!({"reasoningEffort":"low","model":"m"})).unwrap();
        assert!(!old.effort.effort_from_default);
        assert_eq!(old.effort.reasoning_effort.as_deref(), Some("low"));
        assert_eq!(old.context.model.as_deref(), Some("m"));
        let queued: super::super::queue::QueuedPrompt =
            serde_json::from_value(json!({"text":"next","ts":1})).unwrap();
        assert!(queued.effort.reasoning_effort.is_none());
        let saved = serde_json::to_value(queued).unwrap();
        assert!(saved.get("reasoningEffort").is_none());
        let saved = serde_json::to_value(ChatTurn::default()).unwrap();
        assert_eq!(saved.get("reasoningEffort"), Some(&Value::Null));
        assert!(saved.get("effortFromDefault").is_none());
    }

    #[test]
    fn claude_tracks_the_last_request_including_cache_and_ignores_subagents() {
        let mut context = Context::default();
        for event in [
            json!({"type":"assistant","message":{"model":"main","usage":{"input_tokens":8000}}}),
            json!({"type":"assistant","message":{"model":"main","usage":{
                "input_tokens":100, "cache_read_input_tokens":700, "cache_creation_input_tokens":120, "output_tokens":80
            }}}),
            json!({"type":"assistant","parent_tool_use_id":"sub","message":{"model":"other","usage":{"input_tokens":9000}}}),
            json!({"type":"result","usage":{"input_tokens":78000},"modelUsage":{
                "main":{"contextWindow":200000},"other":{"contextWindow":500000}
            }}),
        ] {
            context.update("claude", &event);
        }
        assert_eq!(context.used_tokens, Some(1000));
        assert_eq!(context.window_tokens, Some(200000));
        assert_eq!(context.model.as_deref(), Some("main"));
    }

    #[test]
    fn keeps_turn_totals_separate_from_context_and_rejects_bad_metadata() {
        let mut context = Context::default();
        context.update("codex", &json!({"type":"turn.completed","usage":{"input_tokens":450000,"cached_input_tokens":400000}}));
        assert_eq!(context.turn_input_tokens, Some(450000));
        assert_eq!(context.used_tokens, None);
        context.update(
            "codex",
            &json!({"type":"token_count","info":{
                "model_context_window":250000, "last_token_usage":{"total_tokens":12450},
                "total_token_usage":{"total_tokens":999999}
            }}),
        );
        assert_eq!(context.window_tokens, Some(250000));
        assert_eq!(context.used_tokens, Some(12450));
        context.update(
            "codex",
            &json!({"model":"bad id\n", "context_window":0, "context_tokens":-1}),
        );
        assert_eq!(context.model, None);
        assert_eq!(context.window_tokens, Some(250000));
        assert_eq!(context.used_tokens, Some(12450));
    }

    #[test]
    fn antigravity_distinguishes_estimates_and_resets_on_model_change() {
        let mut context = Context::default();
        context.update("antigravity", &json!({"event":"step_update", "step_update":{
            "model":"alpha", "context_window_usage":{"estimated_tokens_used":"1030","max_context_tokens":65536}
        }}));
        assert!(context.estimated);
        assert_eq!(context.used_tokens, Some(1030));
        assert_eq!(context.window_tokens, Some(65536));
        context.update(
            "antigravity",
            &json!({"event":"init", "init":{"model":"beta"}}),
        );
        assert_eq!(context.window_tokens, None);
        assert_eq!(context.used_tokens, None);
        assert!(!context.estimated);
    }
}
