use super::depend::{evaluate_dependencies, probe_orca_agents, DependencyEval, OrcaAgentSample};
use super::preflight::{prepare_flow_skills, read_skill_summary, verify_worktree_belongs_to_repo};
use super::recheck::Recheck;
use super::rounds;
use super::verdict::{
    build_evaluator_prompt, build_step_prompt, extract_step_output_summary,
    parse_evaluator_verdict, EvalPromptInput, ParsedVerdict,
};
use super::{
    eval_cwd_path, read_control, read_plan, read_run_meta, run_control_path, run_meta_path,
    AutopilotControl, AutopilotDependencyTarget, AutopilotPlan, AutopilotPlanStep, DirLock,
    EVALUATOR_TIMEOUT_SECS,
};
use crate::accounts::AccountManager;
use crate::protocol::unix_ts_secs;
use crate::sessions::{
    ensure_dir_0700, force_stop_agent_session, read_agent_entries, read_reconciled_meta,
    session_dir_for, spawn_agent_session, write_json_atomic, AgentAutopilotTag, InternalAgentStart,
    SessionMeta,
};
use serde_json::Value;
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
    verdict_reason: Option<String>,
    needs_input: bool,
    exit_code: Option<i32>,
}

struct StepEvidence {
    exit_code: Option<i32>,
    tool_summary: String,
    output: String,
}

impl StepEvidence {
    fn read(dir: &Path, session: &SessionMeta) -> Self {
        let (tool_summary, output) =
            extract_step_output_summary(dir, session.last_reply.as_deref());
        Self {
            exit_code: session.exit_code,
            tool_summary,
            output,
        }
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
            if failure.verdict_reason.is_some() {
                step.verdict_reason = failure.verdict_reason;
            }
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
    let mut cached_orca: Vec<OrcaAgentSample> = Vec::new();
    let mut last_orca_probe: Option<Instant> = None;

    loop {
        if is_cancelled_or_stale(ctx.dir, ctx.expected_gen) {
            return false;
        }
        if should_skip_wait(ctx.dir, step_idx) {
            return mark_step_bypassed(ctx, step_idx, "Wait skipped by user.".to_string());
        }
        if last_orca_probe.is_none_or(|t| t.elapsed() >= Duration::from_secs(4)) {
            cached_orca = probe_orca_agents();
            last_orca_probe = Some(Instant::now());
        }
        match evaluate_dependencies(
            &step.depends_on,
            &ctx.plan.run_id,
            started_at,
            &ctx.plan.owner_user_id,
            &cached_orca,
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
) -> Result<Option<String>, String> {
    let round_instructions = rounds::instructions(ctx, step_idx)?;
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
    let completed_deps = preceding_dependencies(ctx.plan, step_idx);
    let mut prompt = build_step_prompt(
        &step.skill,
        &step.arguments,
        ctx.plan.context.as_deref(),
        step.expected_output.as_deref(),
        &completed_deps,
    );
    prompt.push_str(&round_instructions);
    let title = format!("[Autopilot] {} · {}", ctx.plan.flow_name, step.skill);
    let (session_id, _) = spawn_agent_session(
        ctx.accounts,
        InternalAgentStart {
            owner_user_id: ctx.plan.owner_user_id.clone(),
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
            }),
            eval_only: false,
            exec_cwd: None,
            project_chat: false,
            system_prompt: None,
            gomind_mcp: None,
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
            }),
            eval_only: true,
            exec_cwd: Some(eval_cwd.to_string_lossy().into_owned()),
            project_chat: false,
            system_prompt: None,
            gomind_mcp: None,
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

fn read_assistant_text(session_id: &str, fallback: Option<&str>) -> String {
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

fn evaluate_step_result(
    ctx: &WorkerCtx<'_>,
    step: &AutopilotPlanStep,
    step_idx: usize,
    evidence: StepEvidence,
    skill_summary: &str,
    recheck: Option<&Recheck>,
) -> Option<usize> {
    let exit_code = evidence.exit_code;
    let failure_head = rounds::failure_head(&ctx.plan.steps, step_idx, &evidence.output);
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
        assess_branch_failure: failure_head.is_some(),
    });

    let eval_sid = match start_evaluator_agent(ctx, step, step_idx, exit_code, eval_prompt) {
        Ok(Some(id)) => id,
        Ok(None) => return None,
        Err(err) => {
            fail_run(
                ctx,
                Some(step_idx),
                simple_failure(format!("Could not start evaluator: {err}"), exit_code),
            );
            return None;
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
            return None;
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
            return None;
        }
        WaitOutcome::Missing => {
            fail_run(
                ctx,
                Some(step_idx),
                simple_failure("Evaluator session disappeared.", exit_code),
            );
            return None;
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
        return None;
    }

    let eval_text = read_assistant_text(&eval_sid, eval_meta.last_reply.as_deref());
    let result = parse_evaluator_verdict(&eval_text).and_then(|verdict| {
        apply_verdict(ctx, step_idx, verdict, failure_head, recheck, exit_code)
    });
    match result {
        Ok(next) => next,
        Err(err) => {
            fail_run(ctx, Some(step_idx), simple_failure(err, exit_code));
            None
        }
    }
}

fn apply_verdict(
    ctx: &WorkerCtx<'_>,
    step_idx: usize,
    verdict: ParsedVerdict,
    failure_head: Option<&str>,
    recheck: Option<&Recheck>,
    exit_code: Option<i32>,
) -> Result<Option<usize>, String> {
    if let Some(start) = rounds::decide(ctx, step_idx, failure_head, &verdict, recheck.is_some())? {
        return Ok(Some(start));
    }
    if verdict.success && !verdict.needs_input {
        let passed = commit_pass(ctx, step_idx, verdict.reason, None, recheck)?;
        return Ok(passed.then_some(step_idx + 1));
    }
    fail_run(
        ctx,
        Some(step_idx),
        StepFailure {
            reason: verdict.reason.clone(),
            verdict_reason: Some(verdict.reason),
            needs_input: verdict.needs_input,
            exit_code,
        },
    );
    Ok(None)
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
    let step_sid = match start_step_agent(ctx, step, step_idx) {
        Ok(Some(id)) => id,
        Ok(None) => return None,
        Err(err) => {
            fail_run(ctx, Some(step_idx), simple_failure(err, None));
            return None;
        }
    };
    let step_meta = match wait_for_agent(ctx, &step_sid, None) {
        WaitOutcome::Finished(m) => m,
        WaitOutcome::Cancelled => {
            let _ =
                force_stop_agent_session(&step_sid, Some("Stopped by user (Autopilot cancelled)."));
            return None;
        }
        WaitOutcome::TimedOut | WaitOutcome::Missing => {
            fail_run(
                ctx,
                Some(step_idx),
                simple_failure("Step agent session disappeared.", None),
            );
            return None;
        }
    };
    if step_meta.state != "done" || step_meta.exit_code != Some(0) {
        let code = step_meta.exit_code.unwrap_or(1);
        let detail = step_meta
            .last_reply
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("{} exited with code {}.", step.harness, code));
        fail_run(
            ctx,
            Some(step_idx),
            simple_failure(detail, step_meta.exit_code),
        );
        return None;
    }
    let Ok(step_dir) = session_dir_for(&step_sid) else {
        fail_run(
            ctx,
            Some(step_idx),
            simple_failure("Step session log missing.", step_meta.exit_code),
        );
        return None;
    };
    let summary = summaries.get(&step.skill).map(String::as_str).unwrap_or("");
    evaluate_step_result(
        ctx,
        step,
        step_idx,
        StepEvidence::read(&step_dir, &step_meta),
        summary,
        None,
    )
}

fn execute_recheck(ctx: &WorkerCtx<'_>, step_idx: usize, check: &Recheck) -> bool {
    let Some(step) = ctx.plan.steps.get(step_idx) else {
        return false;
    };
    let evidence = check
        .verify_workspace(&ctx.plan.worktree_path)
        .and_then(|()| check.with_chat(|dir, session| Ok(StepEvidence::read(dir, session))));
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
    evaluate_step_result(ctx, step, step_idx, evidence, &summary, Some(check)).is_some()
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
