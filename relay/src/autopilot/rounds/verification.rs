//! A failed check alone does not invalidate a coverage pass.
use super::{ParsedVerdict, MARKER};
use serde::{Deserialize, Serialize};

const GAP: &str = "BENRI_REVIEW_COVERAGE_GAP ";

// Repeating reviews can also use a general repair skill. Only classify
// the configured skill ID, never prose in the task, errors or tool output.
pub(in crate::autopilot) fn is_coverage(skill: &str) -> bool {
    skill
        .split(['-', '_', '.'])
        .any(|part| part.eq_ignore_ascii_case("coverage"))
}

// Job exits belong to a commit. The verifier's confirmation that it recorded
// the required evidence belongs to one specific review of that commit.
#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::autopilot) struct Verification {
    run_id: String,
    round: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    manual_attempt: Option<u32>,
    head: String,
}

impl Verification {
    pub(in crate::autopilot) fn target(
        run_id: &str,
        round: &super::Round,
        head: &str,
    ) -> Option<Self> {
        (round.number > 1).then(|| Self {
            run_id: run_id.to_owned(),
            round: round.number,
            manual_attempt: round.manual_attempt,
            head: head.to_owned(),
        })
    }
}

pub(super) fn evidence_instructions(run_id: &str, round: &super::Round, head: &str) -> String {
    let mut text = format!(
        "For run {run_id}, record the current round, reviewed SHA, check results, acceptance results and any required screenshot evidence wherever the skill requires. \
         If a tracker update is required, check for a matching record before writing, then verify it there and cite it in the summary. Respect approval limits. \
         Earlier rounds cannot satisfy this requirement. Report blocked or needs_input if evidence is missing. "
    );
    if let Some(target) = Verification::target(run_id, round, head) {
        let target = serde_json::json!(target);
        text.push_str(&format!(
            "Once the evidence is recorded, include \"verification\":{target} inside the final BENRI_CHECKS object for status complete, even when recording failed checks. "
        ));
    }
    text
}

pub(super) fn coverage_instructions(skill: &str) -> &'static str {
    if !is_coverage(skill) {
        return "";
    }
    "If a required behavior introduced by this branch lacks a test or assertion, cite the requirement and what you inspected that proves the gap. \
     Only for such a confirmed, locally repairable gap, put BENRI_REVIEW_COVERAGE_GAP followed by a space and a JSON object on the line immediately before the final branch failure line. \
     Use two nonempty strings (384 bytes each at most), \"requirement\" for the required behavior and \"evidence\" for the missing assertion and where you checked. \
     A failing or skipped test, lint error, timeout, missing screenshot or unavailable evidence alone is not a coverage gap. \
     Omit secrets and raw logs. "
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Gap {
    requirement: String,
    evidence: String,
}

fn reported_gap(line: &str) -> Option<Gap> {
    let line = line.trim().strip_prefix(GAP)?;
    if line.len() > 2048 {
        return None;
    }
    let gap: Gap = serde_json::from_str(line).ok()?;
    for field in [&gap.requirement, &gap.evidence] {
        if field.trim().is_empty() || field.len() > 384 || field.contains(char::is_control) {
            return None;
        }
    }
    Some(gap)
}

pub(in crate::autopilot) struct VerificationFailure {
    pub(super) head: String,
    gap: Option<Gap>,
}

impl VerificationFailure {
    pub(super) fn parse(output: &str) -> Option<Self> {
        let mut lines = output.trim_end().lines().rev();
        let head = lines.next()?.trim().strip_prefix(MARKER)?;
        // Keep malformed markers as a mismatch without retaining arbitrary output.
        Some(Self {
            head: if head.len() <= 64 {
                head.to_owned()
            } else {
                String::new()
            },
            gap: lines.next().and_then(reported_gap),
        })
    }

    pub(in crate::autopilot) fn confirmed_gap(&self) -> bool {
        self.gap.is_some()
    }

    pub(super) fn diagnosis(&self, skill: &str, verdict: &ParsedVerdict) -> Option<String> {
        if !verdict.branch_failure {
            return None;
        }
        if !is_coverage(skill) {
            return Some(verdict.reason.clone());
        }
        if !verdict.coverage_gap {
            return None;
        }
        let gap = self.gap.as_ref()?;
        Some(format!(
            "Coverage gap: {}\nEvidence: {}\n{}",
            gap.requirement, gap.evidence, verdict.reason
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::autopilot::verdict::parse_evaluator_verdict;
    use serde_json::json;

    fn diagnosis(skill: &str, output: &str, verdict: &ParsedVerdict) -> Option<String> {
        let report = VerificationFailure::parse(output)?;
        report.diagnosis(skill, verdict)
    }

    #[test]
    fn coverage_requires_a_concrete_gap_and_an_independent_verdict() {
        let head = "BENRI_REVIEW_BRANCH_FAILURE abc";
        let gap = json!({"requirement":"Reject expired links","evidence":"links.test.ts only asserts valid links"});
        let output = format!("{GAP}{gap}\n{head}");
        let raw = json!({"success":false,"needsInput":false,"branchFailure":true,"coverageGap":true,"reason":"Missing expiry assertion"});
        let verdict = parse_evaluator_verdict(&raw.to_string()).unwrap();
        for skill in ["coverage", "app-test-coverage", "check_Coverage.v2"] {
            let reason = diagnosis(skill, &output, &verdict).unwrap();
            assert!(reason.contains("Reject expired links"));
            assert!(reason.contains("links.test.ts"));
            assert!(diagnosis(skill, head, &verdict).is_none());
        }
        for invalid in [
            format!("Coverage gap: missing test\n{head}"),
            format!("{GAP}{gap}\nNo marker"),
            format!("{GAP}{gap}\n{head}\nNo gap\n{head}"),
            format!("{GAP}true\n{head}"),
            format!("{GAP}{}\n{head}", json!({"requirement":"case"})),
            format!(
                "{GAP}{}\n{head}",
                json!({"requirement":"case","evidence":" "})
            ),
            format!(
                "{GAP}{}\n{head}",
                json!({"requirement":"case","evidence":"x".repeat(385)})
            ),
        ] {
            assert!(diagnosis("coverage", &invalid, &verdict).is_none());
        }
        for (key, value) in [
            ("success", json!(true)),
            ("needsInput", json!(true)),
            ("branchFailure", json!(false)),
            ("coverageGap", json!(false)),
            ("coverageGap", json!("true")),
            ("coverageGap", json!(null)),
        ] {
            let mut other = raw.clone();
            other[key] = value;
            let parsed = parse_evaluator_verdict(&other.to_string()).unwrap();
            assert!(diagnosis("coverage", &output, &parsed).is_none());
        }
        let mut legacy = raw;
        legacy.as_object_mut().unwrap().remove("coverageGap");
        let legacy = parse_evaluator_verdict(&legacy.to_string()).unwrap();
        assert!(diagnosis("coverage", &output, &legacy).is_none());
        assert!(diagnosis("repair", head, &legacy).is_some());
    }
}
