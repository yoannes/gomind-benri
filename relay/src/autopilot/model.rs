use super::AutopilotPlanStep;
use serde::{Deserialize, Serialize};
use std::process::Command;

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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
}
