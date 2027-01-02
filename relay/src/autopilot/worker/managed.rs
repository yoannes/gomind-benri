//! A test failure goes back to the step's own chat. No supervisor, fresh
//! session or evaluator is needed to interpret process exit codes.
use super::{
    account_for_harness, commit_pass, evaluate_step_outcome, fail_run, is_cancelled_or_stale,
    read_run_meta, run_meta_path, simple_failure, start_step_agent, wait_for_agent, DirLock,
    Recheck, StepEvalResult, StepEvidence, WaitOutcome, WorkerCtx, MAX_RECOVERY_ATTEMPTS,
};
use crate::autopilot::{
    brief,
    checks::{self, Report, Status},
    recovery::{self, WorktreeSnapshot},
    retry, rounds, AutopilotRunMeta,
};
use crate::cli::jobs::{Snapshot, TestResults};
use crate::protocol::unix_ts_secs;
use crate::sessions::{
    continue_agent_session, force_stop_agent_session, session_dir_for, write_json_atomic,
    SessionMeta,
};
use serde_json::json;

const STALE: &str = "The managed test session or workspace changed. Refresh the run.";

pub(super) fn execute(
    ctx: &WorkerCtx<'_>,
    index: usize,
    skill_summary: &str,
    recheck: Option<&Recheck>,
) -> Option<usize> {
    let task = Task {
        ctx,
        index,
        skill_summary,
        recheck,
    };
    match task.run() {
        Ok(next) => next,
        Err(error) => {
            fail_run(ctx, Some(index), simple_failure(error, None));
            None
        }
    }
}

struct Task<'a> {
    ctx: &'a WorkerCtx<'a>,
    index: usize,
    skill_summary: &'a str,
    recheck: Option<&'a Recheck>,
}

enum Turn {
    Initial,
    Repair(Vec<String>),
    Refresh,
}

impl Task<'_> {
    fn meta(&self) -> Result<AutopilotRunMeta, String> {
        if is_cancelled_or_stale(self.ctx.dir, self.ctx.expected_gen) {
            return Err(STALE.into());
        }
        let run = read_run_meta(self.ctx.dir).ok_or(STALE)?;
        retry::scoped_step(self.ctx.plan, &run, self.index)?;
        Ok(run)
    }

    fn start(&self, head: &str, identity: &str) -> Result<(String, Turn), String> {
        let ctx = self.ctx;
        let run = self.meta()?;
        let step = &run.steps[self.index];
        if let Some(check) = self.recheck {
            check.verify_workspace(&ctx.plan.worktree_path)?;
            return Ok((step.step_session_id.clone().ok_or(STALE)?, Turn::Initial));
        }
        if let Some(id) = &step.step_session_id {
            // The suspended chat's last reply predates the new round. Reuse
            // only its matching jobs and ask it to record the new evidence.
            if step.state != "pending" || step.recovery_attempts == 0 {
                return Err(STALE.into());
            }
            if !rounds::is_verification(&ctx.plan.steps, self.index) {
                return Ok((id.clone(), Turn::Initial));
            }
            let session = self.wait(id)?;
            let attempt = self.validate(&run, &session, identity)?;
            let tests = Snapshot::load().checks(&run, self.index, attempt, id, head)?;
            let turn = self.refresh(&session, &tests, checks::used(&run, self.index)?)?;
            return Ok((id.clone(), turn));
        }
        let id =
            start_step_agent(ctx, &ctx.plan.steps[self.index], self.index, None)?.ok_or(STALE)?;
        Ok((id, Turn::Initial))
    }

    fn wait(&self, id: &str) -> Result<Box<SessionMeta>, String> {
        if let Some(check) = self.recheck {
            return check.with_chat(|_, session| Ok(Box::new(session.clone())));
        }
        match wait_for_agent(self.ctx, id, None) {
            WaitOutcome::Finished(session) if session.completed_agent() => Ok(session),
            WaitOutcome::Finished(session) => Err(format!(
                "Test agent exited unsuccessfully (exit {}). Inspect its session.",
                session
                    .exit_code
                    .map_or_else(|| "unknown".to_owned(), |c| c.to_string())
            )),
            WaitOutcome::Cancelled => {
                let _ = force_stop_agent_session(id, Some("Autopilot cancelled."));
                Err(STALE.into())
            }
            _ => Err("The test agent session disappeared.".into()),
        }
    }

    fn review_index(&self, run: &AutopilotRunMeta) -> Option<usize> {
        self.index
            .checked_sub(1)
            .filter(|i| run.steps[*i].step_type == "code_review" && run.steps[*i].state == "passed")
    }

    fn run(&self) -> Result<Option<usize>, String> {
        let ctx = self.ctx;
        let worktree = &ctx.plan.worktree_path;
        let mut before = recovery::snapshot_worktree(worktree)?;
        let identity = crate::autopilot::preflight::workspace_identity(worktree).ok_or(STALE)?;
        let (id, mut turn) = self.start(&before.head, &identity)?;
        loop {
            let session = self.wait(&id)?;
            let run = self.meta()?;
            let attempt = self.validate(&run, &session, &identity)?;
            let reply = session.last_reply.as_deref().unwrap_or_default();
            if rounds::verification_failure(&ctx.plan.steps, self.index, reply)
                .is_some_and(|report| report.confirmed_gap())
            {
                return self.gap(&session);
            }
            let report = Report::parse(reply)?;
            if report.status != Status::Complete {
                return Ok(self.stop(&report));
            }
            let head = self.checked_head(&before, &turn, &run)?;
            let mut tests = Snapshot::load().checks(&run, self.index, attempt, &id, &head)?;
            if head == before.head {
                Self::require_rerun(&tests, &turn)?;
            }
            let summary = report.assess(ctx.plan, self.index, &head, &mut tests)?;
            let used = checks::used(&run, self.index)?;
            if head != before.head {
                if let Some(review_idx) = self.review_index(&run) {
                    return rounds::loop_back_to_review(
                        ctx,
                        self.index,
                        review_idx,
                        &before.head,
                        &head,
                        &summary,
                        checks::limit(ctx.plan),
                    )
                    .map(Some);
                }
                before.head = head;
            }
            turn = if !tests.failed.is_empty() && tests.stale.is_empty() && !self.exhausted(used) {
                self.repair(&session, &tests, used, &summary)?
            } else if !tests.stale.is_empty() || !report.confirms(&run, self.index, &before.head) {
                if self.recheck.is_some() || matches!(turn, Turn::Refresh) {
                    return Err(refresh_error(&tests, &summary));
                }
                self.refresh(&session, &tests, used)?
            } else {
                return self.pass(&summary, &tests);
            };
        }
    }

    fn validate(
        &self,
        run: &AutopilotRunMeta,
        session: &SessionMeta,
        identity: &str,
    ) -> Result<u32, String> {
        let plan = self.ctx.plan;
        let tag = retry::validate_session(plan, run, self.index, session)?;
        let expected = run.steps[self.index].attempts.len() + 1;
        if crate::autopilot::preflight::workspace_identity(&plan.worktree_path).as_deref()
            != Some(identity)
            || (self.recheck.is_none() && usize::try_from(tag.attempt).ok() != Some(expected))
        {
            return Err(STALE.into());
        }
        Ok(tag.attempt)
    }

    fn checked_head(
        &self,
        before: &WorktreeSnapshot,
        turn: &Turn,
        run: &AutopilotRunMeta,
    ) -> Result<String, String> {
        let plan = self.ctx.plan;
        let (head, _, _) = recovery::verify_post_recovery_git(
            &plan.worktree_path,
            before,
            true,
            true,
            plan.review.as_ref().map(|r| r.directory.as_str()),
        )?;
        if (self.review_index(run).is_some() || matches!(turn, Turn::Refresh))
            && !matches!(turn, Turn::Repair(_))
            && before.head != head
        {
            return Err(
                "Verification changed the reviewed commit outside an authorized repair turn."
                    .into(),
            );
        }
        Ok(head)
    }

    fn require_rerun(tests: &TestResults, turn: &Turn) -> Result<(), String> {
        if let Turn::Repair(ids) = turn {
            if ids.iter().any(|id| tests.latest.contains(id)) {
                return Err(
                    "A repair left a required failed check without a matching rerun. Inspect Jobs."
                        .into(),
                );
            }
        }
        Ok(())
    }

    fn stop(&self, report: &Report) -> Option<usize> {
        let mut failure = simple_failure(&report.summary, Some(0));
        failure.needs_input = report.status == Status::NeedsInput;
        failure.verdict_reason = Some(report.summary.clone());
        fail_run(self.ctx, Some(self.index), failure);
        None
    }

    fn exhausted(&self, used: u8) -> bool {
        self.recheck.is_none()
            && used == MAX_RECOVERY_ATTEMPTS
            && checks::limit(self.ctx.plan) == MAX_RECOVERY_ATTEMPTS
    }

    fn pass(&self, summary: &str, tests: &TestResults) -> Result<Option<usize>, String> {
        rounds::verify_before_recheck(self.ctx, self.index)?;
        let reason = if tests.failed.is_empty() {
            format!("{} required checks passed. {summary}", tests.passed.len())
        } else {
            let issues = failures(tests);
            format!("SUCCESS after two repair attempts. Remaining failures are recorded in Jobs. {summary}\n{}",issues.join("\n"))
        };
        Ok(
            commit_pass(self.ctx, self.index, reason, None, self.recheck)?
                .then_some(self.index + 1),
        )
    }

    // Only a deliberate, SHA-bound coverage claim needs an independent
    // judgment. Even a rejected claim can never start another supervisor.
    fn gap(&self, session: &SessionMeta) -> Result<Option<usize>, String> {
        let ctx = self.ctx;
        let step = &ctx.plan.steps[self.index];
        let dir = session_dir_for(&session.id)?;
        let evidence = StepEvidence::read(ctx, self.index, &dir, session, &Snapshot::load())?;
        match evaluate_step_outcome(
            ctx,
            step,
            self.index,
            evidence,
            self.skill_summary,
            self.recheck,
            Some(session.id.clone()),
        ) {
            StepEvalResult::NextStep(i) => Ok(Some(i)),
            StepEvalResult::Aborted => Ok(None),
            StepEvalResult::Failed { failure, .. } => {
                fail_run(ctx, Some(self.index), failure);
                Ok(None)
            }
        }
    }

    fn refresh(
        &self,
        session: &SessionMeta,
        tests: &TestResults,
        used: u8,
    ) -> Result<Turn, String> {
        let ctx = self.ctx;
        let step = &ctx.plan.steps[self.index];
        let round = if rounds::is_verification(&ctx.plan.steps, self.index) {
            rounds::instructions(ctx, self.index)?
        } else {
            String::new()
        };
        let report = json!({
            "passed":tests.passed, "issues":tests.failed, "rerun":tests.stale
        });
        let file = brief::instruction(ctx, self.index, "verify", &report)?;
        let prompt = format!(
            "{file} Continue .agents/skills/{}/SKILL.md {} in verification mode. \
             Reuse listed passes on this clean commit when allowed. Rerun stale checks and run any missing checks. \
             Refresh the required evidence even if every check passed before review. Do not edit code or ship.\nRun constraints: {}\n{}{round}",
            step.skill, step.arguments, ctx.plan.context.as_deref().unwrap_or_default(),
            checks::instructions(ctx.plan, self.index, false)
        );
        self.send(
            session,
            prompt,
            "Refreshing verification evidence".into(),
            used,
        )?;
        Ok(Turn::Refresh)
    }

    fn repair(
        &self,
        session: &SessionMeta,
        tests: &TestResults,
        used: u8,
        summary: &str,
    ) -> Result<Turn, String> {
        let ctx = self.ctx;
        let limit = checks::limit(ctx.plan);
        if self.recheck.is_some() || used >= limit {
            let issues = failures(tests).join("\n");
            return Err(format!(
                "Required checks remain unresolved. {summary}\n{issues}"
            ));
        }
        let next = used + 1;
        let note = format!("Repairing tests · {next} of {limit}");
        let action = "Investigate ALL failures. Fix every authorized issue, commit local changes and rerun every failed command through Benri. All required tests must pass. Reuse passes only on the same clean commit. Never weaken checks, push, deploy, rewrite history or exceed explicit approval limits.";
        let report = json!({
            "diagnosis":summary,
            "issues":tests.failed,
            "rerun":tests.stale,
            "passed":tests.passed,
            "attempt":next,
            "limit":limit
        });
        let file = brief::instruction(ctx, self.index, "repair", &report)?;
        let step = &ctx.plan.steps[self.index];
        let prompt = format!(
            "{file} Continue .agents/skills/{}/SKILL.md {}. {action}\nRun constraints: {}\n{}",
            step.skill,
            step.arguments,
            ctx.plan.context.as_deref().unwrap_or_default(),
            checks::instructions(ctx.plan, self.index, true)
        );
        self.send(session, prompt, note, next)?;
        Ok(Turn::Repair(
            tests.failed.iter().map(|(id, _)| id.clone()).collect(),
        ))
    }

    fn send(
        &self,
        session: &SessionMeta,
        prompt: String,
        note: String,
        used: u8,
    ) -> Result<(), String> {
        let ctx = self.ctx;
        let _lock = DirLock::lock(ctx.dir)?;
        let mut run = self.meta()?;
        let tag = retry::validate_session(ctx.plan, &run, self.index, session)?;
        let step = &mut run.steps[self.index];
        if usize::try_from(tag.attempt).ok() != Some(step.attempts.len() + 1) {
            return Err(STALE.into());
        }
        step.recovery_attempts = used;
        step.wait_summary = Some(note);
        step.state = "running".into();
        run.current_step_index = Some(self.index);
        run.updated_at = unix_ts_secs();
        write_json_atomic(&run_meta_path(ctx.dir), &run)?;
        continue_agent_session(
            ctx.accounts,
            &session.id,
            &ctx.plan.owner_user_id,
            account_for_harness(ctx.plan, &ctx.plan.steps[self.index].harness),
            prompt,
            true,
            Some(session),
        )
    }
}

fn failures(tests: &TestResults) -> Vec<&str> {
    tests
        .failed
        .iter()
        .map(|(_, message)| message.as_str())
        .collect()
}

fn refresh_error(tests: &TestResults, summary: &str) -> String {
    if tests.stale.is_empty() {
        return format!("The verification report did not confirm evidence for this run, review round and commit. Ask the verifier to confirm it and recheck. {summary}");
    }
    let issues = failures(tests).join("\n");
    let missing = tests.stale.join(", ");
    format!("Required checks remain unresolved. {summary}\n{issues}\nMissing current results: {missing}")
}
