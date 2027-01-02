mod managed;
use super::depend::{evaluate_dependencies, DependencyEval};
use super::preflight::{prepare_flow_skills, read_skill_summary, verify_worktree_belongs_to_repo};
use super::recheck::Recheck;
use super::recovery::{
    self, RecoveryRun, SkillRecoveryDecision, SkillRecoveryInput, WorktreeSnapshot,
};
use super::verdict::{
    build_evaluator_prompt, build_step_prompt, extract_step_output_summary,
    parse_evaluator_verdict, EvalPromptInput, ParsedVerdict,
};
use super::{brief, checks, retry, rounds};
use super::{
    eval_cwd_path, read_control, read_plan, read_run_meta, run_control_path, run_meta_path,
    AutopilotControl, AutopilotDependencyTarget, AutopilotPlan, AutopilotPlanStep,
    AutopilotRecoveryPlan, DirLock, EVALUATOR_TIMEOUT_SECS, MAX_RECOVERY_ATTEMPTS,
};
use crate::accounts::AccountManager;
use crate::cli::jobs::Snapshot;
use crate::protocol::unix_ts_secs;
use crate::sessions::{
    continue_agent_session, ensure_dir_0700, force_stop_agent_session, read_agent_entries,
    read_reconciled_meta, session_dir_for, spawn_agent_session, write_json_atomic,
    AgentAutopilotTag, InternalAgentStart, SessionMeta,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

pub(super) struct WorkerCtx<'a> {
    pub(super) dir: &'a Path,
    pub(super) accounts: &'a AccountManager,
    pub(super) plan: &'a AutopilotPlan,
    pub(super) expected_gen: u64,
}

struct StepFailure {
    reason: String,
    failures: Vec<String>,
    verdict_reason: Option<String>,
    needs_input: bool,
    exit_code: Option<i32>,
}

struct StepEvidence {
    exit_code: Option<i32>,
    tool_summary: String,
    output: String,
    verification_failure: Option<Box<rounds::VerificationFailure>>,
    test_failures: Vec<String>,
}

impl StepEvidence {
    fn read(
        ctx: &WorkerCtx<'_>,
        index: usize,
        dir: &Path,
        session: &SessionMeta,
        jobs: &Snapshot,
    ) -> Result<Self, String> {
        let meta = read_run_meta(ctx.dir).ok_or("Autopilot run state disappeared.")?;
        let (report, test_failures) = retry::current_jobs(ctx.plan, &meta, index, jobs, session)?;
        let (mut tool_summary, output) =
            extract_step_output_summary(dir, session.last_reply.as_deref());
        tool_summary.push_str(&report);
        tool_summary.push_str(&retry::judge_context(ctx.plan, &meta, index)?);
        Ok(Self {
            exit_code: session.exit_code,
            tool_summary,
            output,
            // Only a final step reply can request a repair. The Judge also
            // sees intermediate output and system messages.
            verification_failure: session
                .last_reply
                .as_deref()
                .and_then(|reply| rounds::verification_failure(&ctx.plan.steps, index, reply))
                .map(Box::new),
            test_failures,
        })
    }
}

pub(super) enum WaitOutcome {
    Finished(Box<SessionMeta>),
    Cancelled,
    TimedOut,
    Missing,
}

pub(super) fn is_cancelled_or_stale(dir: &Path, expected_gen: u64) -> bool {
    match read_control(dir) {
        Some(ctrl) => ctrl.cancelled || ctrl.generation != expected_gen,
        None => true,
    }
}

pub(super) fn account_for_harness<'a>(plan: &'a AutopilotPlan, harness: &str) -> &'a str {
    plan.accounts.get(harness).map(String::as_str).unwrap_or("")
}

fn fail_run(ctx: &WorkerCtx<'_>, step_idx: Option<usize>, failure: StepFailure) {
    let Ok(_lock) = DirLock::lock(ctx.dir) else {
        return;
    };
    if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
        return;
    }
    let Some(mut meta) = read_run_meta(ctx.dir) else {
        return;
    };
    let now = unix_ts_secs();
    if let Some(idx) = step_idx {
        meta.current_step_index = Some(idx);
        if let Some(step) = meta.steps.get_mut(idx) {
            step.state = "failed".to_string();
            step.error = Some(failure.reason.clone());
            step.verdict_reason = failure.verdict_reason;
            step.needs_input = failure.needs_input;
            if failure.exit_code.is_some() {
                step.exit_code = failure.exit_code;
            }
            step.finished_at = Some(now);
        }
        for step in meta.steps.iter_mut().skip(idx + 1) {
            if step.state == "pending" {
                step.state = "skipped".to_string();
            }
        }
    } else {
        for step in &mut meta.steps {
            if step.state == "pending" {
                step.state = "skipped".to_string();
            }
        }
    }
    meta.status = "failed".to_string();
    meta.pid = None;
    meta.error = Some(failure.reason);
    meta.updated_at = now;
    let _ = write_json_atomic(&run_meta_path(ctx.dir), &meta);
}

fn simple_failure(reason: impl Into<String>, exit_code: Option<i32>) -> StepFailure {
    StepFailure {
        reason: reason.into(),
        failures: Vec::new(),
        verdict_reason: None,
        needs_input: false,
        exit_code,
    }
}

fn preceding_dependencies(plan: &AutopilotPlan, step_idx: usize) -> Vec<AutopilotDependencyTarget> {
    let mut out = Vec::new();
    for step in plan.steps.iter().take(step_idx) {
        if step.step_type == "depend_on" {
            out.extend(step.depends_on.iter().cloned());
        }
    }
    out
}

fn mark_step_bypassed(ctx: &WorkerCtx<'_>, step_idx: usize, reason: String) -> bool {
    let Ok(_lock) = DirLock::lock(ctx.dir) else {
        return false;
    };
    if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
        return false;
    }
    if let Some(mut ctrl) = read_control(ctx.dir) {
        if ctrl.skip_wait_step == Some(step_idx) {
            ctrl.skip_wait_step = None;
            let _ = write_json_atomic(&run_control_path(ctx.dir), &ctrl);
        }
    }
    let Some(mut meta) = read_run_meta(ctx.dir) else {
        return false;
    };
    let now = unix_ts_secs();
    if let Some(step) = meta.steps.get_mut(step_idx) {
        step.state = "bypassed".to_string();
        step.verdict_reason = Some(reason);
        step.wait_summary = None;
        step.needs_input = false;
        step.error = None;
        step.finished_at = Some(now);
    }
    meta.updated_at = now;
    write_json_atomic(&run_meta_path(ctx.dir), &meta).is_ok()
}

fn update_wait_state(
    ctx: &WorkerCtx<'_>,
    step_idx: usize,
    started_at: f64,
    needs_input: bool,
    summary: &str,
) -> bool {
    let Ok(_lock) = DirLock::lock(ctx.dir) else {
        return false;
    };
    if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
        return false;
    }
    let Some(mut meta) = read_run_meta(ctx.dir) else {
        return false;
    };
    let now = unix_ts_secs();
    if let Some(step) = meta.steps.get_mut(step_idx) {
        step.state = "waiting".to_string();
        step.wait_summary = Some(summary.to_string());
        step.needs_input = needs_input;
        step.error = None;
        if step.started_at.is_none() {
            step.started_at = Some(started_at);
        }
        step.finished_at = None;
    }
    meta.current_step_index = Some(step_idx);
    meta.updated_at = now;
    write_json_atomic(&run_meta_path(ctx.dir), &meta).is_ok()
}

fn should_skip_wait(dir: &Path, step_idx: usize) -> bool {
    read_control(dir).is_some_and(|c| c.skip_wait_step == Some(step_idx))
}

fn wait_poll_slice(ctx: &WorkerCtx<'_>, step_idx: usize) -> bool {
    let deadline = Instant::now() + Duration::from_millis(1500);
    while Instant::now() < deadline {
        if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) || should_skip_wait(ctx.dir, step_idx) {
            return true;
        }
        thread::sleep(Duration::from_millis(250));
    }
    false
}

fn execute_depend_on_step(ctx: &WorkerCtx<'_>, step: &AutopilotPlanStep, step_idx: usize) -> bool {
    let started_at = unix_ts_secs();
    if step.depends_on.is_empty() {
        return mark_step_passed(
            ctx,
            step_idx,
            "No upstream workspace dependency selected.".to_string(),
        );
    }
    if !update_wait_state(
        ctx,
        step_idx,
        started_at,
        false,
        "Checking upstream workspace status…",
    ) {
        return false;
    }

    let mut last_state: Option<(bool, String)> = None;

    loop {
        if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
            return false;
        }
        if should_skip_wait(ctx.dir, step_idx) {
            return mark_step_bypassed(ctx, step_idx, "Wait skipped by user.".to_string());
        }
        match evaluate_dependencies(
            &step.depends_on,
            &ctx.plan.run_id,
            started_at,
            &ctx.plan.owner_user_id,
        ) {
            DependencyEval::AllReady(summary) => return mark_step_passed(ctx, step_idx, summary),
            DependencyEval::Failed(reason) => {
                fail_run(ctx, Some(step_idx), simple_failure(reason, None));
                return false;
            }
            DependencyEval::Waiting {
                needs_input,
                summary,
            } => {
                let next = (needs_input, summary);
                if last_state.as_ref() != Some(&next) {
                    if !update_wait_state(ctx, step_idx, started_at, next.0, &next.1) {
                        return false;
                    }
                    last_state = Some(next);
                }
            }
        }
        wait_poll_slice(ctx, step_idx);
    }
}

fn mark_step_passed(ctx: &WorkerCtx<'_>, step_idx: usize, reason: String) -> bool {
    commit_pass(ctx, step_idx, reason, None, None).unwrap_or(false)
}

fn commit_pass(
    ctx: &WorkerCtx<'_>,
    step_idx: usize,
    reason: String,
    reviewed_head: Option<String>,
    recheck: Option<&Recheck>,
) -> Result<bool, String> {
    if let Some(check) = recheck {
        check.verify_workspace(&ctx.plan.worktree_path)?;
    }
    let _lock = DirLock::lock(ctx.dir)?;
    if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
        return Ok(false);
    }
    let record = || record_pass(ctx.dir, step_idx, reason, reviewed_head);
    if let Some(check) = recheck {
        // Stop takes the run lock before the agent queue lock as well.
        check.with_chat(|_, _| record())?;
    } else {
        record()?;
    }
    Ok(true)
}

fn record_pass(
    dir: &Path,
    step_idx: usize,
    reason: String,
    reviewed_head: Option<String>,
) -> Result<(), String> {
    let mut meta = read_run_meta(dir).ok_or("Autopilot run state disappeared.")?;
    let now = unix_ts_secs();
    if let Some(step) = meta.steps.get_mut(step_idx) {
        if let Some(round) = &mut step.review_round {
            round.reviewed_head = Some(reviewed_head.ok_or("Missing reviewed commit.")?);
        }
        step.state = "passed".to_string();
        step.verdict_reason = Some(reason);
        step.wait_summary = None;
        step.needs_input = false;
        step.error = None;
        step.finished_at = Some(now);
    }
    meta.updated_at = now;
    write_json_atomic(&run_meta_path(dir), &meta)
}

fn mark_run_succeeded(ctx: &WorkerCtx<'_>) {
    let Ok(_lock) = DirLock::lock(ctx.dir) else {
        return;
    };
    if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
        return;
    }
    let Some(mut meta) = read_run_meta(ctx.dir) else {
        return;
    };
    meta.status = "succeeded".to_string();
    meta.current_step_index = None;
    meta.pid = None;
    meta.error = None;
    meta.updated_at = unix_ts_secs();
    let _ = write_json_atomic(&run_meta_path(ctx.dir), &meta);
}

pub(super) fn wait_for_agent(
    ctx: &WorkerCtx<'_>,
    session_id: &str,
    timeout: Option<Duration>,
) -> WaitOutcome {
    let Ok(session_dir) = session_dir_for(session_id) else {
        return WaitOutcome::Missing;
    };
    let deadline = timeout.map(|d| Instant::now() + d);
    loop {
        if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
            return WaitOutcome::Cancelled;
        }
        let Some(meta) = read_reconciled_meta(&session_dir) else {
            return WaitOutcome::Missing;
        };
        if meta.state != "working" {
            return WaitOutcome::Finished(Box::new(meta));
        }
        if deadline.is_some_and(|limit| Instant::now() >= limit) {
            return WaitOutcome::TimedOut;
        }
        thread::sleep(Duration::from_millis(250));
    }
}

fn start_step_agent(
    ctx: &WorkerCtx<'_>,
    step: &AutopilotPlanStep,
    step_idx: usize,
    prior_failure: Option<&StepFailure>,
) -> Result<Option<String>, String> {
    let round_instructions = rounds::instructions(ctx, step_idx)?;
    let jobs = Snapshot::load();
    let _lock = DirLock::lock(ctx.dir)?;
    if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
        return Ok(None);
    }
    let Some(mut meta) = read_run_meta(ctx.dir) else {
        return Err("Autopilot run state disappeared.".to_string());
    };
    let current = meta
        .steps
        .get_mut(step_idx)
        .ok_or("Missing Autopilot step.")?;
    if let Some(failure) = prior_failure {
        retry::archive(current, &failure.reason);
    }
    let attempt = u32::try_from(current.attempts.len() + 1).map_err(|_| "Too many attempts.")?;
    let completed_deps = preceding_dependencies(ctx.plan, step_idx);
    let user_name = ctx
        .plan
        .owner_user_name
        .clone()
        .or_else(|| crate::sessions::git_user_name(&ctx.plan.worktree_path));
    let author = crate::sessions::format_agent_author(user_name.as_deref(), Some(&step.harness));
    let managed = checks::managed(&ctx.plan.steps, step_idx);
    let mut prompt = build_step_prompt(
        &step.skill,
        &step.arguments,
        ctx.plan.context.as_deref(),
        step.expected_output.as_deref(),
        &completed_deps,
        author.as_deref(),
        managed,
    );
    let history = retry::history(ctx.plan, &meta, step_idx, &jobs)?;
    if !history.is_empty() {
        let report = json!({
            "previousAttempts":history,
            "issues":prior_failure.map(|f| &f.failures),
            "diagnosis":prior_failure.map(|f| &f.reason),
        });
        let instruction = brief::instruction(ctx, step_idx, "retry", &report)?;
        prompt.push_str(&format!("\n\n{instruction} {}", retry::INSTRUCTIONS));
    }
    if managed {
        prompt.push_str(&checks::instructions(ctx.plan, step_idx, false));
    }
    prompt.push_str(&round_instructions);
    let title = format!("[Autopilot] {} · {}", ctx.plan.flow_name, step.skill);
    let (session_id, _) = spawn_agent_session(
        ctx.accounts,
        InternalAgentStart {
            owner_user_id: ctx.plan.owner_user_id.clone(),
            owner_user_name: ctx.plan.owner_user_name.clone(),
            account_id: account_for_harness(ctx.plan, &step.harness).to_string(),
            provider: step.harness.clone(),
            worktree_path: ctx.plan.worktree_path.clone(),
            title,
            prompt,
            autopilot: Some(AgentAutopilotTag {
                run_id: ctx.plan.run_id.clone(),
                flow_id: ctx.plan.flow_id.clone(),
                step_index: step_idx,
                attempt,
                role: "step".to_string(),
                settings: step.models.agent.clone(),
            }),
            eval_only: false,
            exec_cwd: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp: None,
            gomind_mcp_url: ctx.plan.gomind_mcp_url.clone(),
            autopilot_env_repo: Some(ctx.plan.repo_root.clone()),
        },
    )?;
    let now = unix_ts_secs();
    if let Some(s) = meta.steps.get_mut(step_idx) {
        s.state = "running".to_string();
        s.step_session_id = Some(session_id.clone());
        s.evaluator_session_id = None;
        s.exit_code = None;
        s.verdict_reason = None;
        s.needs_input = false;
        s.error = None;
        s.started_at = Some(now);
        s.finished_at = None;
    }
    meta.current_step_index = Some(step_idx);
    meta.updated_at = now;
    write_json_atomic(&run_meta_path(ctx.dir), &meta)?;
    Ok(Some(session_id))
}

fn prepare_empty_eval_dir(run_dir: &Path) -> Result<PathBuf, String> {
    let eval_dir = eval_cwd_path(run_dir);
    let _ = fs::remove_dir_all(&eval_dir);
    ensure_dir_0700(&eval_dir)?;
    Ok(eval_dir)
}

fn start_evaluator_agent(
    ctx: &WorkerCtx<'_>,
    step: &AutopilotPlanStep,
    step_idx: usize,
    step_exit_code: Option<i32>,
    eval_prompt: String,
) -> Result<Option<String>, String> {
    let eval_cwd = prepare_empty_eval_dir(ctx.dir)?;
    let _lock = DirLock::lock(ctx.dir)?;
    if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
        return Ok(None);
    }
    let Some(mut meta) = read_run_meta(ctx.dir) else {
        return Err("Autopilot run state disappeared.".to_string());
    };
    let attempt = meta.steps.get(step_idx).map_or(1, |s| {
        u32::try_from(s.attempts.len() + 1).unwrap_or(u32::MAX)
    });
    let title = format!("[Autopilot Judge] {} · {}", ctx.plan.flow_name, step.skill);
    let (session_id, _) = spawn_agent_session(
        ctx.accounts,
        InternalAgentStart {
            owner_user_id: ctx.plan.owner_user_id.clone(),
            owner_user_name: ctx.plan.owner_user_name.clone(),
            account_id: account_for_harness(ctx.plan, &step.evaluator_harness).to_string(),
            provider: step.evaluator_harness.clone(),
            worktree_path: ctx.plan.worktree_path.clone(),
            title,
            prompt: eval_prompt,
            autopilot: Some(AgentAutopilotTag {
                run_id: ctx.plan.run_id.clone(),
                flow_id: ctx.plan.flow_id.clone(),
                step_index: step_idx,
                attempt,
                role: "evaluator".to_string(),
                settings: step.models.evaluator_settings.clone(),
            }),
            eval_only: true,
            exec_cwd: Some(eval_cwd.to_string_lossy().into_owned()),
            project_chat: false,
            system_prompt: None,
            gomind_mcp: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
        },
    )?;
    if let Some(s) = meta.steps.get_mut(step_idx) {
        s.state = "evaluating".to_string();
        s.exit_code = step_exit_code;
        s.evaluator_session_id = Some(session_id.clone());
    }
    meta.updated_at = unix_ts_secs();
    write_json_atomic(&run_meta_path(ctx.dir), &meta)?;
    Ok(Some(session_id))
}

pub(super) fn read_assistant_text(session_id: &str, fallback: Option<&str>) -> String {
    let Ok(dir) = session_dir_for(session_id) else {
        return fallback.unwrap_or("").to_string();
    };
    let texts: Vec<String> = read_agent_entries(&dir)
        .into_iter()
        .filter(|e| e.get("kind").and_then(Value::as_str) == Some("message"))
        .filter(|e| e.get("role").and_then(Value::as_str) == Some("assistant"))
        .filter_map(|e| e.get("text").and_then(Value::as_str).map(String::from))
        .collect();
    if texts.is_empty() {
        fallback.unwrap_or("").to_string()
    } else {
        texts.join("\n\n")
    }
}

enum StepEvalResult {
    NextStep(usize),
    Failed {
        failure: StepFailure,
        evidence: StepEvidence,
        step_sid: Option<String>,
    },
    Aborted,
}

fn evaluate_step_outcome(
    ctx: &WorkerCtx<'_>,
    step: &AutopilotPlanStep,
    step_idx: usize,
    evidence: StepEvidence,
    skill_summary: &str,
    recheck: Option<&Recheck>,
    step_sid: Option<String>,
) -> StepEvalResult {
    let exit_code = evidence.exit_code;
    let eval_prompt = build_evaluator_prompt(&EvalPromptInput {
        flow_name: &ctx.plan.flow_name,
        step_number: step_idx + 1,
        total_steps: ctx.plan.steps.len(),
        harness: &step.harness,
        skill: &step.skill,
        skill_summary,
        arguments: &step.arguments,
        run_context: ctx.plan.context.as_deref(),
        expected_output: step.expected_output.as_deref(),
        tool_summary: &evidence.tool_summary,
        step_output: &evidence.output,
        assess_branch_failure: evidence.verification_failure.is_some(),
    });

    let eval_sid = match start_evaluator_agent(ctx, step, step_idx, exit_code, eval_prompt) {
        Ok(Some(id)) => id,
        Ok(None) => return StepEvalResult::Aborted,
        Err(err) => {
            fail_run(
                ctx,
                Some(step_idx),
                simple_failure(format!("Could not start evaluator: {err}"), exit_code),
            );
            return StepEvalResult::Aborted;
        }
    };

    let eval_meta = match wait_for_agent(
        ctx,
        &eval_sid,
        Some(Duration::from_secs(EVALUATOR_TIMEOUT_SECS)),
    ) {
        WaitOutcome::Finished(m) => m,
        WaitOutcome::Cancelled => {
            let _ =
                force_stop_agent_session(&eval_sid, Some("Stopped by user (Autopilot cancelled)."));
            return StepEvalResult::Aborted;
        }
        WaitOutcome::TimedOut => {
            let _ = force_stop_agent_session(
                &eval_sid,
                Some("Evaluator agent timed out after 3 minutes."),
            );
            fail_run(
                ctx,
                Some(step_idx),
                simple_failure("Evaluator agent timed out after 3 minutes.", exit_code),
            );
            return StepEvalResult::Aborted;
        }
        WaitOutcome::Missing => {
            fail_run(
                ctx,
                Some(step_idx),
                simple_failure("Evaluator session disappeared.", exit_code),
            );
            return StepEvalResult::Aborted;
        }
    };

    if eval_meta.state != "done" || eval_meta.exit_code != Some(0) {
        let detail = eval_meta
            .last_reply
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Evaluator agent exited with an error.");
        fail_run(
            ctx,
            Some(step_idx),
            simple_failure(format!("Evaluator failed: {detail}"), exit_code),
        );
        return StepEvalResult::Aborted;
    }

    let eval_text = read_assistant_text(&eval_sid, eval_meta.last_reply.as_deref());
    let mut verdict = match parse_evaluator_verdict(&eval_text) {
        Ok(v) => v,
        Err(err) => {
            fail_run(ctx, Some(step_idx), simple_failure(err, exit_code));
            return StepEvalResult::Aborted;
        }
    };
    verdict.require_passing_tests(&evidence.test_failures);
    apply_verdict(
        ctx,
        verdict,
        VerdictContext {
            step_idx,
            recheck,
            exit_code,
            evidence,
            step_sid,
        },
    )
}

struct VerdictContext<'a> {
    step_idx: usize,
    recheck: Option<&'a Recheck>,
    exit_code: Option<i32>,
    evidence: StepEvidence,
    step_sid: Option<String>,
}

fn apply_verdict(
    ctx: &WorkerCtx<'_>,
    verdict: ParsedVerdict,
    vc: VerdictContext<'_>,
) -> StepEvalResult {
    match rounds::decide(
        ctx,
        vc.step_idx,
        vc.evidence.verification_failure.as_deref(),
        &verdict,
        vc.recheck.is_some(),
    ) {
        Ok(Some(start)) => return StepEvalResult::NextStep(start),
        Ok(None) => (),
        Err(err) => {
            fail_run(ctx, Some(vc.step_idx), simple_failure(err, vc.exit_code));
            return StepEvalResult::Aborted;
        }
    }
    if verdict.success && !verdict.needs_input {
        return match commit_pass(ctx, vc.step_idx, verdict.reason, None, vc.recheck) {
            Ok(true) => StepEvalResult::NextStep(vc.step_idx + 1),
            Ok(false) => StepEvalResult::Aborted,
            Err(err) => {
                fail_run(ctx, Some(vc.step_idx), simple_failure(err, vc.exit_code));
                StepEvalResult::Aborted
            }
        };
    }
    StepEvalResult::Failed {
        failure: StepFailure {
            reason: verdict.reason.clone(),
            failures: verdict.failures,
            verdict_reason: Some(verdict.reason),
            needs_input: verdict.needs_input,
            exit_code: vc.exit_code,
        },
        evidence: vc.evidence,
        step_sid: vc.step_sid,
    }
}

fn latest_passed_review_before(ctx: &WorkerCtx<'_>, step_idx: usize) -> Option<usize> {
    let meta = read_run_meta(ctx.dir)?;
    ctx.plan
        .steps
        .iter()
        .take(step_idx)
        .enumerate()
        .rev()
        .find_map(|(i, s)| {
            (s.step_type == "code_review"
                && s.review_options.auto_fix()
                && meta.steps.get(i).is_some_and(|m| m.state == "passed"))
            .then_some(i)
        })
}

fn set_step_running_note(ctx: &WorkerCtx<'_>, step_idx: usize, note: &str) {
    let Ok(_lock) = DirLock::lock(ctx.dir) else {
        return;
    };
    if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
        return;
    }
    let Some(mut meta) = read_run_meta(ctx.dir) else {
        return;
    };
    if let Some(step) = meta.steps.get_mut(step_idx) {
        step.state = "running".to_owned();
        step.wait_summary = Some(note.to_owned());
    }
    meta.updated_at = unix_ts_secs();
    let _ = write_json_atomic(&run_meta_path(ctx.dir), &meta);
}

fn wait_and_evaluate_step(
    ctx: &WorkerCtx<'_>,
    step: &AutopilotPlanStep,
    step_idx: usize,
    step_sid: String,
    summary: &str,
    before_evaluation: impl FnOnce() -> Result<Option<usize>, String>,
) -> StepEvalResult {
    let step_meta = match wait_for_agent(ctx, &step_sid, None) {
        WaitOutcome::Finished(m) => m,
        WaitOutcome::Cancelled => {
            let _ =
                force_stop_agent_session(&step_sid, Some("Stopped by user (Autopilot cancelled)."));
            return StepEvalResult::Aborted;
        }
        WaitOutcome::TimedOut | WaitOutcome::Missing => {
            fail_run(
                ctx,
                Some(step_idx),
                simple_failure("Step agent session disappeared.", None),
            );
            return StepEvalResult::Aborted;
        }
    };
    let Ok(step_dir) = session_dir_for(&step_sid) else {
        fail_run(
            ctx,
            Some(step_idx),
            simple_failure("Step session log missing.", step_meta.exit_code),
        );
        return StepEvalResult::Aborted;
    };
    let evidence = match StepEvidence::read(ctx, step_idx, &step_dir, &step_meta, &Snapshot::load())
    {
        Ok(evidence) => evidence,
        Err(error) => {
            fail_run(
                ctx,
                Some(step_idx),
                simple_failure(error, step_meta.exit_code),
            );
            return StepEvalResult::Aborted;
        }
    };
    if step_meta.state != "done" || step_meta.exit_code != Some(0) {
        let code = step_meta.exit_code.unwrap_or(1);
        let detail = format!(
            "{} exited with code {}. Inspect the step session for details.",
            step.harness, code
        );
        return StepEvalResult::Failed {
            failure: StepFailure {
                failures: std::iter::once(format!("Step agent exited with code {code}."))
                    .chain(evidence.test_failures.iter().cloned())
                    .collect(),
                ..simple_failure(detail, step_meta.exit_code)
            },
            evidence,
            step_sid: Some(step_sid),
        };
    }
    // A completed follow-up may have committed a repair. Route that commit
    // before the evaluator checks the previous reviewed HEAD.
    match before_evaluation() {
        Ok(Some(next)) => StepEvalResult::NextStep(next),
        Ok(None) => {
            evaluate_step_outcome(ctx, step, step_idx, evidence, summary, None, Some(step_sid))
        }
        Err(error) => {
            fail_run(
                ctx,
                Some(step_idx),
                simple_failure(error, step_meta.exit_code),
            );
            StepEvalResult::Aborted
        }
    }
}

fn run_step_attempt(
    ctx: &WorkerCtx<'_>,
    step: &AutopilotPlanStep,
    step_idx: usize,
    summary: &str,
    prior_failure: Option<&StepFailure>,
) -> StepEvalResult {
    let step_sid = match start_step_agent(ctx, step, step_idx, prior_failure) {
        Ok(Some(id)) => id,
        Ok(None) => return StepEvalResult::Aborted,
        Err(err) => {
            fail_run(ctx, Some(step_idx), simple_failure(err, None));
            return StepEvalResult::Aborted;
        }
    };
    wait_and_evaluate_step(ctx, step, step_idx, step_sid, summary, || Ok(None))
}

fn handle_post_review_git_change(
    ctx: &WorkerCtx<'_>,
    step_idx: usize,
    review_idx: usize,
    before: &WorktreeSnapshot,
    summary: &str,
    max_recovery: u8,
) -> Result<Option<usize>, String> {
    let rules_dir = ctx.plan.review.as_ref().map(|r| r.directory.as_str());
    let (head_after, clean, _) = recovery::verify_post_recovery_git(
        &ctx.plan.worktree_path,
        before,
        false,
        true,
        rules_dir,
    )?;
    if !clean {
        return Err(
            "Recovery left uncommitted code edits after Code review. Inspect the Recovery chat and working tree."
                .into(),
        );
    }
    if head_after == before.head {
        return Ok(None);
    }
    let note = format!("Committed an in-scope fix. Restarting the review flow. {summary}");
    recovery::record_recovery_summary(ctx, step_idx, note.clone());
    rounds::loop_back_to_review(
        ctx,
        step_idx,
        review_idx,
        &before.head,
        &head_after,
        &note,
        max_recovery,
    )
    .map(Some)
}

fn followup_prompt(
    ctx: &WorkerCtx<'_>,
    rc: &RecoveryAttemptContext<'_>,
    session: &str,
    report: &Value,
) -> Result<String, String> {
    let _lock = DirLock::lock(ctx.dir)?;
    let run = read_run_meta(ctx.dir).ok_or("Missing Autopilot run.")?;
    if is_cancelled_or_stale(ctx.dir, ctx.expected_gen)
        || run.current_step_index != Some(rc.step_idx)
        || retry::scoped_step(ctx.plan, &run, rc.step_idx)?
            .step_session_id
            .as_deref()
            != Some(session)
    {
        return Err("Autopilot changed before the follow-up.".into());
    }
    let file = brief::instruction(ctx, rc.step_idx, "followup", report)?;
    Ok(format!(
        "{file} Follow .agents/skills/{}/SKILL.md for {}. Complete only remaining authorized work. \
         Rerun failed managed tests through benri job run. Never repeat an uncertain operation. {}\n\
         Expected outcome: {}\nRun constraints: {}",
        rc.step.skill, rc.step.arguments, retry::INSTRUCTIONS,
        rc.step.expected_output.as_deref().unwrap_or_default(), ctx.plan.context.as_deref().unwrap_or_default()
    ))
}

fn execute_recovery_reply(
    ctx: &WorkerCtx<'_>,
    rc: &RecoveryAttemptContext<'_>,
    step_sid: String,
    report: Value,
    review_idx: Option<usize>,
    before: &WorktreeSnapshot,
) -> StepEvalResult {
    set_step_running_note(ctx, rc.step_idx, "Running follow-up from recovery…");
    let account = account_for_harness(ctx.plan, &rc.step.harness);
    let followup = followup_prompt(ctx, rc, &step_sid, &report).and_then(|prompt| {
        continue_agent_session(
            ctx.accounts,
            &step_sid,
            &ctx.plan.owner_user_id,
            account,
            prompt,
            true,
            None,
        )
    });
    if let Err(err) = followup {
        fail_run(
            ctx,
            Some(rc.step_idx),
            simple_failure(format!("Could not send recovery follow-up: {err}"), None),
        );
        return StepEvalResult::Aborted;
    }
    wait_and_evaluate_step(ctx, rc.step, rc.step_idx, step_sid, rc.summary, || {
        let Some(rev_idx) = review_idx else {
            return Ok(None);
        };
        handle_post_review_git_change(
            ctx,
            rc.step_idx,
            rev_idx,
            before,
            "Follow-up committed code changes",
            rc.recovery_plan.max_attempts,
        )
    })
}

struct RecoveryAttemptContext<'a> {
    step: &'a AutopilotPlanStep,
    step_idx: usize,
    summary: &'a str,
    recovery_plan: &'a AutopilotRecoveryPlan,
    attempt_num: u8,
}

fn attempt_skill_recovery(
    ctx: &WorkerCtx<'_>,
    rc: &RecoveryAttemptContext<'_>,
    failure: StepFailure,
    evidence: StepEvidence,
    step_sid: Option<String>,
) -> StepEvalResult {
    let review_idx = latest_passed_review_before(ctx, rc.step_idx);
    let before = match recovery::snapshot_worktree(&ctx.plan.worktree_path) {
        Ok(snap) => snap,
        Err(err) => {
            fail_run(
                ctx,
                Some(rc.step_idx),
                simple_failure(err, failure.exit_code),
            );
            return StepEvalResult::Aborted;
        }
    };
    let input = SkillRecoveryInput {
        flow_name: &ctx.plan.flow_name,
        step_number: rc.step_idx + 1,
        total_steps: ctx.plan.steps.len(),
        attempt_num: rc.attempt_num,
        max_attempts: rc.recovery_plan.max_attempts,
        harness: &rc.step.harness,
        skill: &rc.step.skill,
        expected_output: rc.step.expected_output.as_deref(),
        run_context: ctx.plan.context.as_deref(),
        task_id: ctx.plan.task_id.as_deref(),
        failure_reason: &failure.reason,
        failures: &failure.failures,
        needs_input: failure.needs_input,
        exit_code: failure.exit_code,
        tool_summary: &evidence.tool_summary,
        has_step_session: step_sid.is_some(),
        post_review_step: review_idx.is_some(),
    };
    let (decision, rec_tools, rec_output) =
        match recovery::run_skill_recovery(ctx, rc.recovery_plan, rc.step_idx, &input) {
            RecoveryRun::Cancelled => return StepEvalResult::Aborted,
            RecoveryRun::Failed(err) => {
                recovery::record_recovery_summary(ctx, rc.step_idx, err);
                fail_run(ctx, Some(rc.step_idx), failure);
                return StepEvalResult::Aborted;
            }
            RecoveryRun::Completed {
                decision,
                tool_summary,
                output,
                ..
            } => (decision, tool_summary, output),
        };
    if let SkillRecoveryDecision::Escalate {
        needs_input,
        reason,
    } = decision
    {
        recovery::record_recovery_summary(ctx, rc.step_idx, reason.clone());
        fail_run(
            ctx,
            Some(rc.step_idx),
            StepFailure {
                reason: reason.clone(),
                failures: failure.failures,
                verdict_reason: Some(reason),
                needs_input,
                exit_code: failure.exit_code,
            },
        );
        return StepEvalResult::Aborted;
    }
    let note = match &decision {
        SkillRecoveryDecision::ReplyStep { summary, .. }
        | SkillRecoveryDecision::RetryStep { summary }
        | SkillRecoveryDecision::Recheck { summary } => summary,
        SkillRecoveryDecision::Escalate { .. } => unreachable!(),
    };
    if let Some(rev_idx) = review_idx {
        match handle_post_review_git_change(
            ctx,
            rc.step_idx,
            rev_idx,
            &before,
            &format!("{} Recovery: {note}", failure.reason),
            rc.recovery_plan.max_attempts,
        ) {
            Ok(Some(next)) => return StepEvalResult::NextStep(next),
            Ok(None) => (),
            Err(err) => {
                fail_run(
                    ctx,
                    Some(rc.step_idx),
                    simple_failure(err, failure.exit_code),
                );
                return StepEvalResult::Aborted;
            }
        }
    }
    recovery::record_recovery_summary(ctx, rc.step_idx, note.clone());
    match decision {
        SkillRecoveryDecision::ReplyStep { message, summary } => match step_sid {
            Some(sid) => execute_recovery_reply(
                ctx,
                rc,
                sid,
                json!({"issues":failure.failures, "diagnosis":failure.reason, "recovery":summary,"proposedAction":message}),
                review_idx,
                &before,
            ),
            None => run_step_attempt(ctx, rc.step, rc.step_idx, rc.summary, Some(&failure)),
        },
        SkillRecoveryDecision::RetryStep { .. } => {
            run_step_attempt(ctx, rc.step, rc.step_idx, rc.summary, Some(&failure))
        }
        SkillRecoveryDecision::Recheck { .. }
            if !evidence.test_failures.is_empty() || evidence.exit_code != Some(0) =>
        {
            // Recovery has no managed CLI. Regrading the same failed exit
            // cannot turn it green. Send it back through the bounded loop.
            StepEvalResult::Failed {
                failure,
                evidence,
                step_sid,
            }
        }
        SkillRecoveryDecision::Recheck { .. } => {
            let combined = StepEvidence {
                exit_code: evidence.exit_code,
                test_failures: evidence.test_failures,
                verification_failure: None,
                tool_summary: if rec_tools.is_empty() {
                    evidence.tool_summary
                } else {
                    format!("{} | Recovery: {}", evidence.tool_summary, rec_tools)
                },
                output: format!(
                    "{}\n\n[Recovery supervisor report]\n{}",
                    evidence.output, rec_output
                ),
            };
            evaluate_step_outcome(
                ctx,
                rc.step,
                rc.step_idx,
                combined,
                rc.summary,
                None,
                step_sid,
            )
        }
        SkillRecoveryDecision::Escalate { .. } => unreachable!(),
    }
}

fn finish_exhausted_skill(
    ctx: &WorkerCtx<'_>,
    step_idx: usize,
    recovery_used: u8,
    failure: StepFailure,
    evidence: &StepEvidence,
) -> Option<usize> {
    // Only the full two-attempt policy accepts outstanding managed tests.
    // An agent exit, a request for approval or a Judge-only failure still stops.
    if recovery_used != MAX_RECOVERY_ATTEMPTS
        || evidence.test_failures.is_empty()
        || evidence.exit_code != Some(0)
        || failure.verdict_reason.is_none()
        || failure.needs_input
    {
        fail_run(ctx, Some(step_idx), failure);
        return None;
    }
    let reason = format!(
        "Benri marked this step successful after {recovery_used} recovery attempts. Remaining test failures are recorded in Jobs."
    );
    match commit_pass(ctx, step_idx, reason, None, None) {
        Ok(passed) => passed.then_some(step_idx + 1),
        Err(err) => {
            fail_run(ctx, Some(step_idx), simple_failure(err, evidence.exit_code));
            None
        }
    }
}

fn execute_skill_step(
    ctx: &WorkerCtx<'_>,
    step: &AutopilotPlanStep,
    step_idx: usize,
    summary: &str,
) -> Option<usize> {
    let mut recovery_used: u8 = 0;
    let mut outcome = run_step_attempt(ctx, step, step_idx, summary, None);
    loop {
        match outcome {
            StepEvalResult::NextStep(next) => return Some(next),
            StepEvalResult::Aborted => return None,
            StepEvalResult::Failed {
                failure,
                evidence,
                step_sid,
            } => {
                let Some(recovery_plan) = ctx
                    .plan
                    .recovery
                    .as_ref()
                    .filter(|r| recovery_used < r.max_attempts)
                else {
                    return finish_exhausted_skill(
                        ctx,
                        step_idx,
                        recovery_used,
                        failure,
                        &evidence,
                    );
                };
                recovery_used += 1;
                let rc = RecoveryAttemptContext {
                    step,
                    step_idx,
                    summary,
                    recovery_plan,
                    attempt_num: recovery_used,
                };
                outcome = attempt_skill_recovery(ctx, &rc, failure, evidence, step_sid);
            }
        }
    }
}

fn execute_single_step(
    ctx: &WorkerCtx<'_>,
    step_idx: usize,
    summaries: &HashMap<String, String>,
) -> Option<usize> {
    let step = ctx.plan.steps.get(step_idx)?;
    if step.step_type == "depend_on" {
        return execute_depend_on_step(ctx, step, step_idx).then_some(step_idx + 1);
    }
    if let Err(err) = verify_worktree_belongs_to_repo(
        Path::new(&ctx.plan.repo_root),
        Path::new(&ctx.plan.worktree_path),
    ) {
        fail_run(ctx, Some(step_idx), simple_failure(err, None));
        return None;
    }
    if step.step_type == "code_review" {
        let result = super::review::execute(ctx, step, step_idx)
            .and_then(|(reason, head)| commit_pass(ctx, step_idx, reason, Some(head), None));
        return match result {
            Ok(passed) => passed.then_some(step_idx + 1),
            Err(err) => {
                fail_run(ctx, Some(step_idx), simple_failure(err, None));
                None
            }
        };
    }
    let summary = summaries.get(&step.skill).map(String::as_str).unwrap_or("");
    if checks::managed(&ctx.plan.steps, step_idx) {
        return managed::execute(ctx, step_idx, summary, None);
    }
    execute_skill_step(ctx, step, step_idx, summary)
}

fn execute_recheck(ctx: &WorkerCtx<'_>, step_idx: usize, check: &Recheck) -> bool {
    let Some(step) = ctx.plan.steps.get(step_idx) else {
        return false;
    };
    if let Err(err) = rounds::verify_before_recheck(ctx, step_idx) {
        fail_run(ctx, Some(step_idx), simple_failure(err, None));
        return false;
    }
    if checks::managed(&ctx.plan.steps, step_idx) {
        return managed::execute(ctx, step_idx, "", Some(check)).is_some();
    }
    let jobs = Snapshot::load();
    let evidence = check
        .verify_workspace(&ctx.plan.worktree_path)
        .and_then(|()| {
            check.with_chat(|dir, session| StepEvidence::read(ctx, step_idx, dir, session, &jobs))
        });
    let evidence = match evidence {
        Ok(output) => output,
        Err(err) => {
            fail_run(ctx, Some(step_idx), simple_failure(err, None));
            return false;
        }
    };
    let summary = read_skill_summary(
        Path::new(&ctx.plan.repo_root),
        Path::new(&ctx.plan.worktree_path),
        &step.skill,
    );
    match evaluate_step_outcome(ctx, step, step_idx, evidence, &summary, Some(check), None) {
        StepEvalResult::NextStep(_) => true,
        StepEvalResult::Failed { failure, .. } => {
            fail_run(ctx, Some(step_idx), failure);
            false
        }
        StepEvalResult::Aborted => false,
    }
}

fn load_startup_state(dir: &Path) -> Option<(AutopilotPlan, AutopilotControl)> {
    let _startup = DirLock::lock(dir).ok()?;
    let meta = read_run_meta(dir)?;
    let plan = read_plan(dir)?;
    let control = read_control(dir)?;
    let my_pid = i32::try_from(std::process::id()).ok();
    if meta.pid != my_pid || meta.status != "running" || control.cancelled {
        return None;
    }
    Some((plan, control))
}

pub fn run_autopilot_worker(dir: &Path) {
    let Some((plan, control)) = load_startup_state(dir) else {
        return;
    };
    let accounts = AccountManager::new();
    let ctx = WorkerCtx {
        dir,
        accounts: &accounts,
        plan: &plan,
        expected_gen: control.generation,
    };
    let mut start_step = control.start_step;
    if let Err(err) =
        verify_worktree_belongs_to_repo(Path::new(&plan.repo_root), Path::new(&plan.worktree_path))
    {
        fail_run(
            &ctx,
            control.recheck.as_ref().map(|_| start_step),
            simple_failure(err, None),
        );
        return;
    }
    if let Some(check) = &control.recheck {
        if !execute_recheck(&ctx, start_step, check) {
            return;
        }
        start_step += 1;
    }
    let prepare_from = if control.recheck.is_some() {
        start_step
    } else {
        0
    };
    let skills: Vec<String> = plan
        .steps
        .iter()
        .skip(prepare_from)
        .filter(|s| s.step_type == "skill")
        .map(|s| s.skill.clone())
        .collect();
    let summaries = match prepare_flow_skills(
        Path::new(&plan.repo_root),
        Path::new(&plan.worktree_path),
        &skills,
    ) {
        Ok(map) => map,
        Err(err) => {
            fail_run(
                &ctx,
                control.recheck.as_ref().map(|_| start_step),
                simple_failure(err, None),
            );
            return;
        }
    };

    let mut step_idx = start_step;
    while step_idx < plan.steps.len() {
        if is_cancelled_or_stale(dir, control.generation) {
            return;
        }
        let Some(next) = execute_single_step(&ctx, step_idx, &summaries) else {
            return;
        };
        step_idx = next;
    }
    mark_run_succeeded(&ctx);
}
