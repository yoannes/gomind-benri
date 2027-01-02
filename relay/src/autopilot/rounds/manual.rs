//! Each manual retry authorizes one more repair. Keep the automatic counter
//! at its limit so another failure stops at verification again.
use super::{begin_repair, limit, review, verified_head, Round, VerificationFailure, STALE};
use crate::autopilot::{
    recheck, verdict::parse_evaluator_verdict, AutopilotPlan, AutopilotRunMeta, AutopilotStepMeta,
};
use crate::sessions::{read_meta, session_dir_for, SessionMeta};

const UNAVAILABLE: &str =
    "This verification no longer has a confirmed branch failure. Refresh the run before retrying.";

// Use the same verifier and judge evidence as automatic repair, never a
// displayed error or a renderer-supplied diagnosis.
fn diagnosis(
    run: &AutopilotRunMeta,
    step: &AutopilotStepMeta,
    verifier: &SessionMeta,
) -> Option<String> {
    let index = step.index;
    let repair = run.steps.get(index.checked_sub(2)?)?;
    let review = run.steps.get(index - 1)?;
    let round = review.review_round.as_ref()?;
    let head = verified_head(run, index, round).ok()?;
    let report = VerificationFailure::parse(verifier.last_reply.as_deref()?)?;
    let attempt = u32::try_from(step.attempts.len() + 1).ok()?;
    if review.step_type != "code_review"
        || review.index != index - 1
        || repair.step_type != "skill"
        || repair.index != index - 2
        || repair.step_session_id.is_none()
        || !(2..=3).contains(&round.limit)
        || round.number != round.limit
        || step.needs_input
        || step.exit_code != Some(0)
        || verifier.updated_at > step.finished_at?
        || verifier.autopilot.as_ref()?.attempt != attempt
        || report.head != head
    {
        return None;
    }
    let id = step.evaluator_session_id.as_deref()?;
    let judge = read_meta(&session_dir_for(id).ok()?)?;
    let verdict = judge_verdict(run, step, &judge)?;
    report.diagnosis(&repair.skill, &verdict)
}

fn judge_verdict(
    run: &AutopilotRunMeta,
    step: &AutopilotStepMeta,
    judge: &SessionMeta,
) -> Option<super::ParsedVerdict> {
    let tag = judge.autopilot.as_ref()?;
    if !judge.completed_agent()
        || judge.updated_at > step.finished_at?
        || Some(judge.id.as_str()) != step.evaluator_session_id.as_deref()
        || judge.owner_user_id != run.owner_user_id
        || judge.worktree_path != run.worktree_path
        || judge.provider.as_deref() != Some(step.evaluator_harness.as_str())
        || tag.run_id != run.run_id
        || tag.flow_id != run.flow_id
        || tag.role != "evaluator"
        || tag.step_index != step.index
        || usize::try_from(tag.attempt).ok()? != step.attempts.len() + 1
    {
        return None;
    }
    parse_evaluator_verdict(judge.last_reply.as_deref()?).ok()
}

pub(in crate::autopilot) fn available(
    run: &AutopilotRunMeta,
    step: &AutopilotStepMeta,
    verifier: &SessionMeta,
) -> bool {
    diagnosis(run, step, verifier).is_some()
}

pub(in crate::autopilot) fn prepare(
    meta: &mut AutopilotRunMeta,
    plan: &AutopilotPlan,
    index: usize,
    expected_attempt: usize,
) -> Result<usize, String> {
    let start = index.checked_sub(2).ok_or(STALE)?;
    let current = super::round(meta, index - 1)?;
    let head = verified_head(meta, index, current)?;
    if meta.run_id != plan.run_id
        || meta.flow_id != plan.flow_id
        || meta.worktree_path != plan.worktree_path
        || meta.owner_user_id.as_deref().unwrap_or_default() != plan.owner_user_id
        || !super::is_verification(&plan.steps, index)
        || current.limit != limit(&plan.steps[index - 1])
        || meta.steps.len() != plan.steps.len()
    {
        return Err(STALE.into());
    }
    review::verify_head(plan, head)?;
    let reason = recheck::with_failed_step(meta, index, expected_attempt, |step, verifier| {
        diagnosis(meta, step, verifier).ok_or_else(|| UNAVAILABLE.to_owned())
    })?;
    let next = Round {
        number: current.limit,
        limit: current.limit,
        manual_attempt: Some(
            current
                .manual_attempt
                .unwrap_or(0)
                .checked_add(1)
                .ok_or(STALE)?,
        ),
        since: Some(head.to_owned()),
        recovery_head: None,
        reviewed_head: None,
    };
    begin_repair(meta, start, index, &reason, next);
    // Verification stopped the run and marked the remaining steps skipped.
    super::reset_steps(&mut meta.steps[index + 1..]);
    Ok(start)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn repair_requires_the_same_owners_completed_judgment_for_this_attempt() {
        let run: AutopilotRunMeta = serde_json::from_value(json!({
            "runId":"review-1","flowId":"review","flowName":"Review","worktreePath":"/fixture",
            "ownerUserId":"alice","status":"failed","currentStepIndex":2,"createdAt":1,"updatedAt":4,
            "steps":[{"index":2,"state":"failed","evaluatorSessionId":"judge",
                      "evaluatorHarness":"claude","finishedAt":4}]
        })).unwrap();
        let judge: SessionMeta = serde_json::from_value(json!({
            "id":"judge","kind":"agent","title":"Judge","state":"done","exitCode":0,
            "ownerUserId":"alice","provider":"claude","worktreePath":"/fixture",
            "createdAt":2,"updatedAt":3,
            "autopilot":{"runId":"review-1","flowId":"review","stepIndex":2,"role":"evaluator","attempt":1},
            "lastReply":json!({"success":false,"needsInput":false,"branchFailure":true,"reason":"failed check"}).to_string()
        })).unwrap();
        let diagnosis = |session: &SessionMeta| {
            judge_verdict(&run, &run.steps[0], session).map(|verdict| verdict.reason)
        };
        assert_eq!(diagnosis(&judge).as_deref(), Some("failed check"));
        for (key, value) in [
            ("/ownerUserId", json!("bob")),
            ("/worktreePath", json!("/other")),
            ("/autopilot/runId", json!("another")),
            ("/autopilot/role", json!("step")),
            ("/autopilot/stepIndex", json!(1)),
            ("/autopilot/attempt", json!(2)),
            ("/state", json!("working")),
            ("/updatedAt", json!(5)),
            (
                "/lastReply",
                json!("Review stopped after 3 rounds. failed check"),
            ),
        ] {
            let mut other = serde_json::to_value(&judge).unwrap();
            *other.pointer_mut(key).unwrap() = value;
            assert_eq!(
                diagnosis(&serde_json::from_value(other).unwrap()),
                None,
                "{key}"
            );
        }
    }
}
