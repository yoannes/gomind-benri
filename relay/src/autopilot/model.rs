use super::{send_rpc, AutopilotPlanStep};
use crate::accounts::{codex_request, AccountManager};
use crate::protocol::which;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StepModels {
    #[serde(flatten)]
    pub agent: ModelSettings,
    #[serde(default, skip_serializing_if = "ModelSettings::is_empty")]
    pub evaluator_settings: ModelSettings,
}

pub(crate) fn valid_model(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/+[]-".contains(&b))
}

pub(crate) fn valid_effort(provider: &str, effort: &str) -> bool {
    if !matches!(provider, "codex" | "claude" | "antigravity") {
        return false;
    }
    match effort {
        "low" | "medium" | "high" | "xhigh" | "max" => true,
        "none" => matches!(provider, "codex" | "antigravity"),
        "minimal" | "ultra" | "persistent" => provider == "codex",
        _ => false,
    }
}

impl ModelSettings {
    pub(crate) fn with_effort(mut self, level: Option<&str>) -> Self {
        if let Some(level) = level {
            self.reasoning_effort = Some(level.to_owned());
        }
        self
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.model.is_none() && self.reasoning_effort.is_none()
    }

    pub(super) fn validate(&self, provider: &str) -> Result<(), String> {
        if self.model.as_deref().is_some_and(|id| !valid_model(id)) {
            return Err("Invalid Autopilot model ID.".into());
        }
        if self
            .reasoning_effort
            .as_deref()
            .is_some_and(|level| !valid_effort(provider, level))
        {
            return Err("Invalid reasoning effort for the selected agent.".into());
        }
        Ok(())
    }

    pub(crate) fn apply(&self, provider: &str, cmd: &mut Command) -> Result<(), String> {
        // Session metadata is read back from disk for every follow-up turn.
        self.validate(provider)?;
        if let Some(id) = &self.model {
            cmd.args(["--model", id]);
        }
        if let Some(level) = &self.reasoning_effort {
            if provider == "codex" {
                cmd.arg("-c")
                    .arg(format!(r#"model_reasoning_effort="{level}""#));
            } else {
                cmd.args(["--effort", level]);
            }
        }
        Ok(())
    }
}

pub(super) fn validate(step: &AutopilotPlanStep) -> Result<(), String> {
    let skill = matches!(step.step_type.as_str(), "skill" | "");
    let editor = step.step_type == "code_review" && step.review_options.auto_fix();
    if (!skill && !editor && !step.models.agent.is_empty())
        || (!skill && !step.models.evaluator_settings.is_empty())
    {
        return Err("Model settings require an active Autopilot agent.".into());
    }
    step.models.agent.validate(&step.harness)?;
    step.models
        .evaluator_settings
        .validate(&step.evaluator_harness)
}

fn codex_choice(raw: &Value) -> Option<Value> {
    let model = raw["model"].as_str()?;
    if !valid_model(model) || raw["hidden"] == true {
        return None;
    }
    let efforts: Vec<_> = raw["supportedReasoningEfforts"]
        .as_array()?
        .iter()
        .filter_map(|item| item["reasoningEffort"].as_str())
        .filter(|level| valid_effort("codex", level))
        .take(16)
        .collect();
    let mut choice = json!({ "model": model, "efforts": efforts });
    if raw["isDefault"] == true {
        choice["isDefault"] = json!(true);
    }
    if let Some(level) = raw["defaultReasoningEffort"]
        .as_str()
        .filter(|e| efforts.contains(e))
    {
        choice["defaultEffort"] = json!(level);
    }
    Some(choice)
}

pub(crate) fn list_codex_models(
    accounts: Arc<AccountManager>,
    req_id: String,
    owner: String,
    account_id: String,
) {
    std::thread::spawn(move || {
        crate::shell_env::wait();
        let list = || -> Option<Value> {
            let bin = which("codex")?;
            let env = accounts
                .resolve_account_env(&owner, "codex", &account_id)
                .ok()?;
            let response = codex_request(
                &bin,
                &env,
                "model/list",
                Some(json!({"limit": 100, "includeHidden": false})),
                Duration::from_secs(5),
            )?;
            let choices: Vec<_> = response["data"]
                .as_array()?
                .iter()
                .take(100)
                .filter_map(codex_choice)
                .collect();
            Some(json!(choices))
        };
        send_rpc(
            &req_id,
            list().ok_or_else(|| "Could not list Codex models.".to_owned()),
        );
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_model_arguments_from_plans_and_saved_sessions() {
        let old: AutopilotPlanStep = serde_json::from_value(json!({"harness":"codex"})).unwrap();
        let mut cmd = Command::new("codex");
        old.models.agent.apply("codex", &mut cmd).unwrap();
        assert_eq!(cmd.get_args().count(), 0);
        assert!(serde_json::to_value(&old).unwrap().get("model").is_none());
        let step: AutopilotPlanStep = serde_json::from_value(json!({
            "harness":"codex", "model":"Org/Test-v1", "reasoningEffort":"high",
            "evaluatorHarness":"claude", "evaluatorSettings":{"model":"sonnet","reasoningEffort":"low"}
        })).unwrap();
        validate(&step).unwrap();
        step.models.agent.apply("codex", &mut cmd).unwrap();
        assert!(cmd.get_args().eq([
            "--model",
            "Org/Test-v1",
            "-c",
            r#"model_reasoning_effort="high""#
        ]));
        let mut judge = Command::new("claude");
        step.models
            .evaluator_settings
            .apply("claude", &mut judge)
            .unwrap();
        assert!(judge
            .get_args()
            .eq(["--model", "sonnet", "--effort", "low"]));
        for raw in [
            json!({"model":"--config"}),
            json!({"model":"id\n--help"}),
            json!({"model":"a".repeat(129)}),
            json!({"reasoningEffort":"low\"\nmodel=\"bad"}),
            json!({"stepType":"depend_on","model":"id"}),
            json!({"stepType":"code_review","autoFix":false,"model":"id"}),
            json!({"evaluatorHarness":"claude","evaluatorSettings":{"reasoningEffort":"minimal"}}),
        ] {
            let invalid: AutopilotPlanStep = serde_json::from_value(raw).unwrap();
            assert!(validate(&invalid).is_err());
        }
    }

    #[test]
    fn limits_catalog_entries_to_visible_model_ids_and_known_levels() {
        let mut raw = json!({
            "model":"test-a", "other":"private", "isDefault":true, "defaultReasoningEffort":"high",
            "supportedReasoningEfforts":[{"reasoningEffort":"high"},{"reasoningEffort":"other"}],
        });
        assert_eq!(
            codex_choice(&raw),
            Some(
                json!({"model":"test-a","efforts":["high"],"isDefault":true,"defaultEffort":"high"})
            )
        );
        raw["hidden"] = json!(true);
        assert!(codex_choice(&raw).is_none());
    }
}
