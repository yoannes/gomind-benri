//! Validate the coverage of an escalation independently of its free-text reason.
//! A finding never grants permission to edit, retry or advance the flow.
use super::{json_blocks_and_objects, sanitize_line};
use serde_json::Value;

pub(super) const SCHEMA: &str = r#"{"action":"escalate","needsInput":true,"reason":"exact decision required","investigations":[{"id":1,"evidence":"probe and result, or concrete access constraint","outcome":"fix and verification, or remaining blocker"}]}"#;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum DecisionError {
    Invalid,
    Incomplete,
}

impl DecisionError {
    pub(super) fn followup(&self, hint: &str) -> String {
        match self {
            Self::Invalid => format!("Your previous reply could not be parsed. Do not edit files or run commands. Reply with ONLY one fenced JSON block matching: {hint}"),
            Self::Incomplete => format!(
                "Your escalation omitted or misidentified findings. Finish investigating every numbered item, including independent failures beside a blocker. Use only safe, in-scope read-only checks. Do not change files, repeat external operations, change the decision or bypass approval. Explain any specific constraint preventing investigation. Return only one escalation with every ID exactly once, including earlier findings. Schema: {SCHEMA}"
            ),
        }
    }

    pub(super) fn message(&self) -> String {
        match self {
            Self::Invalid => "Recovery agent did not return a valid decision JSON object.",
            Self::Incomplete => "Recovery did not provide evidence and an outcome for every failure. Inspect Recovery before retrying.",
        }.to_owned()
    }
}

fn field(value: &Value, key: &str) -> Option<String> {
    let raw = value.get(key)?.as_str()?;
    (raw.len() <= 1024).then(|| sanitize_line(raw))?
}

fn report(value: &Value, issues: &[&str]) -> Option<String> {
    let findings = value.get("investigations")?.as_array()?;
    if issues.is_empty() || findings.len() != issues.len() {
        return None;
    }
    let mut notes = vec![None; issues.len()];
    for item in findings {
        let id = usize::try_from(item.get("id")?.as_u64()?)
            .ok()?
            .checked_sub(1)?;
        let slot = notes.get_mut(id)?;
        if slot.is_some() {
            return None;
        }
        let evidence = field(item, "evidence")?;
        let outcome = field(item, "outcome")?;
        *slot = Some(format!("{} — {evidence}. {outcome}", issues[id]));
    }
    let reason = field(value, "reason")?;
    Some(format!(
        "{reason}\n• {}",
        notes.into_iter().flatten().collect::<Vec<_>>().join("\n• ")
    ))
}

fn decision(raw: &str) -> Option<Value> {
    json_blocks_and_objects(raw.trim())
        .into_iter()
        .rev()
        .find(|v| v.get("action").is_some())
}

pub(super) fn is_escalation(raw: &str) -> bool {
    decision(raw).is_some_and(|v| v["action"].as_str().map(str::trim) == Some("escalate"))
}

pub(super) fn parse<T>(
    raw: &str,
    issues: &[&str],
    decode: impl FnOnce(&Value) -> Option<T>,
    escalate: impl FnOnce(bool, String) -> T,
) -> Result<T, DecisionError> {
    let value = decision(raw).ok_or(DecisionError::Invalid)?;
    if value["action"].as_str().map(str::trim) != Some("escalate") {
        return decode(&value).ok_or(DecisionError::Invalid);
    }
    let reason = report(&value, issues).ok_or(DecisionError::Incomplete)?;
    Ok(escalate(
        value["needsInput"].as_bool().unwrap_or(true),
        reason,
    ))
}

#[cfg(test)]
mod tests {
    use super::super::{parse_skill_decision, SkillRecoveryDecision};
    use super::*;
    use serde_json::json;

    #[test]
    fn escalation_requires_distinct_evidence_and_outcomes_for_all_reported_failures() {
        let parse = |items: Value| {
            parse_skill_decision(
                &json!({"action":"escalate","reason":"Approval required","investigations":items})
                    .to_string(),
                &["Locked fixture", "Unrelated timeout"],
            )
        };
        let locked =
            json!({"id":1,"evidence":"Also fails on base","outcome":"Requires permission"});
        let slow =
            json!({"id":2,"evidence":"Serial probe passed","outcome":"Load still unexplained"});
        for invalid in [
            json!(null),
            json!([locked]),
            json!([locked, locked]),
            json!([locked, {"id":2,"outcome":"unknown"}]),
            json!([locked, {"id":2,"evidence":"ran probe","outcome":" "}]),
            json!([locked, {"id":3,"evidence":"ran probe","outcome":"unknown"}]),
        ] {
            assert_eq!(parse(invalid), Err(DecisionError::Incomplete));
        }
        let SkillRecoveryDecision::Escalate {
            reason,
            needs_input,
        } = parse(json!([slow, locked])).unwrap()
        else {
            unreachable!();
        };
        assert!(needs_input);
        assert!(reason.contains("Locked fixture — Also fails on base"));
        assert!(reason.contains("Unrelated timeout — Serial probe passed"));
        assert!(reason.contains("Load still unexplained"));
    }
}
