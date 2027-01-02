//! Test skills own the assessment of scope. The relay owns job exits,
//! commit identity, the automatic budget and advancement.
use super::{review, rounds, AutopilotPlan, AutopilotPlanStep, MAX_RECOVERY_ATTEMPTS};
use crate::cli::jobs::TestResults;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum BaselinePolicy {
    Block,
    #[default]
    Report,
    Repair,
}

// A repeating review with a general-purpose repair skill retains its
// existing branch-repair contract. Never identify a role by task prose.
pub(super) fn managed(steps: &[AutopilotPlanStep], index: usize) -> bool {
    let Some(step) = steps.get(index).filter(|s| s.step_type == "skill") else {
        return false;
    };
    if rounds::is_verification(steps, index) {
        return index
            .checked_sub(2)
            .is_some_and(|i| rounds::is_coverage(&steps[i].skill));
    }
    rounds::is_coverage(&step.skill)
        || step
            .skill
            .rsplit(['-', '_', '.'])
            .next()
            .is_some_and(|part| {
                matches!(
                    part.to_ascii_lowercase().as_str(),
                    "tests" | "test" | "e2e" | "verification" | "verify"
                )
            })
}

pub(super) fn used(run: &super::AutopilotRunMeta, index: usize) -> Result<u8, String> {
    let current = run.steps.get(index).ok_or("Missing test step.")?;
    let previous = index
        .checked_sub(2)
        .filter(|i| {
            run.steps[i + 1].review_round.is_some() && rounds::is_coverage(&run.steps[*i].skill)
        })
        .map_or(0, |i| run.steps[i].recovery_attempts);
    Ok(current.recovery_attempts.max(previous))
}

pub(super) fn limit(plan: &AutopilotPlan) -> u8 {
    plan.test_attempts
        .or_else(|| plan.recovery.as_ref().map(|r| r.max_attempts))
        .unwrap_or(MAX_RECOVERY_ATTEMPTS)
}

pub(super) fn instructions(plan: &AutopilotPlan, index: usize, repair: bool) -> String {
    let role = if repair {
        "This is the local repair turn. The earlier verification-only instruction applies to the verification phase. Respect project and skill approval locks. If code changes, commit locally before checking the clean result. Benri will review the change again."
    } else if rounds::is_coverage(&plan.steps[index].skill) {
        "Map every applicable acceptance criterion to an actual test and assertion. Add missing coverage within scope, commit it, then run only affected checks. Leave the full suite to verification unless explicitly required here. Leave optional and future-ticket checks outside the required set."
    } else {
        "Verify the clean current commit without editing it. Run required checks, collect required evidence and investigate every failure. Benri will return failures to you for a separate repair turn."
    };
    let policy = match plan.baseline_failures {
        BaselinePolicy::Block => "Stop for input for confirmed unrelated baseline failures. Do not repair them.",
        BaselinePolicy::Repair => "Repair pre-existing defects only within already authorized scope. Stop for any required approval.",
        BaselinePolicy::Report => "Only when project rules allow it, report a wholly unrelated failure reproduced on the merge base without changing scope. Include a baseline array in the JSON, one per failed job, each with jobId, probeId (failed managed --probe on the base), base (full merge-base SHA), evidence (same failures, why unrelated). Get IDs from benri job list --json. Never exempt a mixed failure or a mandatory green check.",
    };
    format!(
        r#"

Benri managed checks. {role}
Use benri job run --check --title 'suite name' -- <command> for every required suite, including custom launchers. Use --probe instead of --check for optional diagnostics only. Preserve selectors. Queue custom browser launchers with --resource playwright. Wait for jobs to finish. Run on a clean commit. {policy}
Your final line must be BENRI_CHECKS {{"status":"complete","required":2,"summary":"brief findings and evidence"}} with the number of distinct outermost required commands, including failed checks and still-valid passes. Count a managed wrapper once, regardless of nested jobs or retries. To verify a repair, rerun the same wrapper with the same selectors. Omit secrets and logs. Complete means all required checks have run and all other obligations are met, even if checks failed. Benri reads the actual exits. Use status "needs_input" for permissions or human decisions and "blocked" for missing work or evidence. Never grant yourself permission. Only use coverage marker lines instead if explicitly requested below."#
    )
}

#[derive(Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(super) enum Status {
    Complete,
    NeedsInput,
    Blocked,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Baseline {
    job_id: String,
    probe_id: String,
    base: String,
    evidence: String,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub(super) struct Report {
    pub status: Status,
    pub summary: String,
    pub required: usize,
    verification: Option<rounds::Verification>,
    #[serde(default)]
    baseline: Vec<Baseline>,
}

impl Report {
    pub fn confirms(&self, run: &super::AutopilotRunMeta, index: usize, head: &str) -> bool {
        index
            .checked_sub(1)
            .and_then(|i| run.steps.get(i))
            .and_then(|s| s.review_round.as_ref())
            .and_then(|round| rounds::Verification::target(&run.run_id, round, head))
            .is_none_or(|target| self.verification.as_ref() == Some(&target))
    }

    pub fn parse(reply: &str) -> Result<Self, String> {
        let reply = reply.trim_end();
        let raw = reply
            .strip_suffix("\n```")
            .unwrap_or(reply)
            .lines()
            .next_back()
            .and_then(|line|line.trim().strip_prefix("BENRI_CHECKS "))
            .filter(|line|line.len()<=32768)
            .ok_or("Missing final BENRI_CHECKS report. Ask the step agent to finish its report and recheck.")?;
        let report: Self = serde_json::from_str(raw).map_err(|_| {
            "Invalid BENRI_CHECKS report. Check the status, required count and summary."
        })?;
        if report.summary.trim().is_empty()
            || report.summary.len() > 2048
            || report.summary.contains(char::is_control)
            || report.baseline.len() > 64
            || report.required > 320
        {
            return Err("Invalid or oversized managed check report.".into());
        }
        Ok(report)
    }

    pub fn assess(
        &self,
        plan: &AutopilotPlan,
        index: usize,
        head: &str,
        tests: &mut TestResults,
    ) -> Result<String, String> {
        if self.required == 0 && !rounds::is_coverage(&plan.steps[index].skill) {
            return Err("Verification requires at least one managed check on this commit.".into());
        }
        if self.required != tests.latest.len() {
            return Err(format!(
                "Expected {} required checks, found {}. Run each required suite through benri job run --check. Count a managed wrapper once, excluding nested jobs and retries.",
                self.required, tests.latest.len()
            ));
        }
        let mut summary = self.summary.clone();
        if !self.baseline.is_empty() {
            if plan.baseline_failures != BaselinePolicy::Report {
                return Err("The project does not allow baseline exceptions.".into());
            }
            let base = review::local_base(plan, index, head)?;
            if base == head {
                return Err("Cannot distinguish the reviewed change from its base.".into());
            }
            self.exclude_confirmed(tests, &base)?;
            for proof in &self.baseline {
                summary.push_str(&format!("\nBaseline failure recorded · {}", proof.evidence));
            }
        }
        Ok(summary)
    }

    fn exclude_confirmed(&self, tests: &mut TestResults, base: &str) -> Result<(), String> {
        let mut seen = HashSet::new();
        let mut probes = HashSet::new();
        for item in &self.baseline {
            if item.base != base
                || item.evidence.trim().is_empty()
                || item.evidence.len() > 512
                || item.evidence.contains(char::is_control)
                || !seen.insert(&item.job_id)
                || !probes.insert(&item.probe_id)
                || !tests.failed_probes.contains(&item.probe_id)
                || !tests.failed.iter().any(|(id, _)| id == &item.job_id)
            {
                return Err("Baseline evidence needs a current failed job, distinct failed probe and matching merge base.".into());
            }
        }
        tests.failed.retain(|(id, _)| !seen.contains(id));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn check_reports_require_a_final_typed_status_and_bound_baseline_evidence() {
        let mut value = json!({"status":"complete","required":1,"summary":"one check","baseline":[{"jobId":"failure","probeId":"probe","base":"base","evidence":"same missing row"}]});
        let parse = |v: &serde_json::Value| Report::parse(&format!("note\nBENRI_CHECKS {v}"));
        let report = parse(&value).unwrap();
        assert!(Report::parse(&format!("```text\nBENRI_CHECKS {value}\n```")).is_ok());
        let mut jobs = TestResults::default();
        jobs.failed.push(("failure".into(), "failed".into()));
        assert!(report.exclude_confirmed(&mut jobs, "base").is_err());
        jobs.failed_probes.insert("probe".into());
        assert!(report.exclude_confirmed(&mut jobs, "different").is_err());
        report.exclude_confirmed(&mut jobs, "base").unwrap();
        assert!(jobs.failed.is_empty());
        assert!(Report::parse(&format!("BENRI_CHECKS {value}\nLater reply")).is_err());
        for bad in [json!("success"), json!(true), json!(null)] {
            value["status"] = bad;
            assert!(parse(&value).is_err());
        }
        value["status"] = json!("needs_input");
        assert_eq!(parse(&value).unwrap().status, Status::NeedsInput);
        value["required"] = json!(-1);
        assert!(parse(&value).is_err());
    }
}
