//! Native code review. Benri selects the files and rules, owns the queues,
// and decides the outcome. A skill or output judge never controls this step.
mod diff;
mod editor;
mod git;
mod jev;
mod memory;
mod paths;
mod queue;
mod reply;
mod score;

use super::worker::{is_cancelled_or_stale, WorkerCtx};
use super::{
    read_run_meta, run_dir_for, run_meta_path, AutopilotPlan, AutopilotPlanStep, AutopilotRunMeta,
    AutopilotStepMeta, DirLock,
};
use crate::protocol::unix_ts_secs;
use crate::sessions::{force_stop_agent_session, provider_cli_name, write_json_atomic};
use git::{Git, Snapshot};
use paths::Rule;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub(crate) use jev::{capture_key, pass_key, valid_key};

const INVALID: &str =
    "Invalid code review settings. Check the base branch, edit limit and Code Rules.";
const STOPPED: &str = "The code review is no longer active.";
const STORAGE: &str = "Could not save code review progress.";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuleScope {
    path: String,
    digest: String,
    patterns: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Scope {
    pub(super) directory: String,
    branch: String,
    rules: Vec<RuleScope>,
    #[serde(default)]
    task_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Options {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_fix: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_iterations: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) max_rounds: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) base_branch: Option<String>,
}

impl Options {
    pub fn auto_fix(&self) -> bool {
        self.auto_fix.unwrap_or(true)
    }
    fn iterations(&self) -> u8 {
        self.max_iterations.unwrap_or(2)
    }
}

pub(super) fn check_eligible(path: &str, directory: &str) -> Result<bool, String> {
    paths::eligible(path, directory)
}

pub(super) fn local_base(plan: &AutopilotPlan, index: usize, tip: &str) -> Result<String, String> {
    let requested = [index.saturating_sub(1), index + 1]
        .into_iter()
        .filter_map(|i| plan.steps.get(i))
        .find(|s| s.step_type == "code_review")
        .and_then(|s| s.review_options.base_branch.as_deref());
    Git {
        root: &plan.worktree_path,
    }
    .local_base(&plan.repo_root, requested, tip)
}

pub(super) fn verify_head(plan: &AutopilotPlan, expected: &str) -> Result<(), String> {
    let scope = plan.review.as_ref().ok_or(INVALID)?;
    let git = Git {
        root: &plan.worktree_path,
    };
    git.verify_head(&scope.branch, expected)
}

pub(super) fn repair_history(
    ctx: &WorkerCtx<'_>,
    meta: &AutopilotRunMeta,
    index: usize,
) -> Result<String, String> {
    Ok(memory::Memory::load(ctx, meta, index)?.prompt(None))
}

// A manual retry of Code review can follow a rebase. Discard only an
// obsolete incremental base. The worker still validates the branch and
// clean checkout and must record a new reviewed HEAD before verification.
pub(super) fn refresh_retry_base(
    plan: &AutopilotPlan,
    step: &mut AutopilotStepMeta,
) -> Result<(), String> {
    let Some(round) = &mut step.review_round else {
        return Ok(());
    };
    let Some(previous) = &round.since else {
        return Ok(());
    };
    let scope = plan.review.as_ref().ok_or(INVALID)?;
    let git = Git {
        root: &plan.worktree_path,
    };
    round.since = git.retry_base(previous, &scope.branch)?;
    Ok(())
}

pub(super) fn check_server(repo_root: &str) -> Result<(), String> {
    jev::key_for(repo_root)?;
    if !crate::protocol::is_executable(Path::new("/usr/bin/curl")) {
        return Err("Code review requires /usr/bin/curl on the project server.".into());
    }
    Ok(())
}

pub(super) fn validate(step: &mut AutopilotPlanStep, scope: Option<&Scope>) -> Result<(), String> {
    let scope = scope.ok_or(INVALID)?;
    let options = &step.review_options;
    if !paths::safe(&scope.directory)
        || scope.directory.split('/').any(|p| p.starts_with('.'))
        || !paths::safe(&scope.branch)
        || !(1..=512).contains(&scope.rules.len())
        || scope
            .task_id
            .as_ref()
            .is_some_and(|id| id.len() > 256 || id.chars().any(char::is_control))
        || !(1..=3).contains(&options.iterations())
        || options.base_branch.as_deref().is_some_and(|b| {
            !paths::safe(b) || b.starts_with('-') || b.contains("..") || b.len() > 480
        })
        || scope.rules.iter().any(|r| {
            !paths::safe(&r.path)
                || !r.path.ends_with(".md")
                || r.digest.len() != 64
                || r.patterns.as_ref().is_some_and(|p| p.len() > 128)
        })
    {
        return Err(INVALID.into());
    }
    provider_cli_name(&step.harness)?;
    step.arguments = if options.auto_fix() {
        format!("Fix and commit locally · {}", step.harness)
    } else {
        "Review only".into()
    };
    step.skill = "Code review".to_owned();
    step.expected_output = None;
    step.evaluator_harness.clear();
    step.depends_on.clear();
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum FileStatus {
    Pending,
    Fixed,
    NoViolation,
    Blocked,
    Failed,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    base: String,
    head: String,
    files: Vec<FileReport>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileReport {
    path: String,
    rules: Vec<String>,
    sessions: Vec<String>,
    commit: Option<String>,
    final_edit: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<FileStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<String>,
}

fn report_path(dir: &Path, index: usize, attempt: usize) -> PathBuf {
    dir.join(format!("review-{index}-{attempt}.json"))
}

fn candidate_report_attempts(step: &AutopilotStepMeta) -> Vec<usize> {
    let current = step.attempts.len() + 1;
    let mut attempts = vec![current];
    if step.state == "running" {
        return attempts;
    }
    for (idx, prior) in step.attempts.iter().enumerate().rev() {
        if prior.outcome == "passed" {
            break;
        }
        attempts.push(idx + 1);
    }
    attempts
}

pub(super) fn enrich(meta: &AutopilotRunMeta, owner: &str, wire: &mut Value) {
    if meta.owner_user_id.as_deref().unwrap_or("") != owner || crate::shared::revoked() {
        return;
    }
    let Ok(dir) = run_dir_for(&meta.run_id) else {
        return;
    };
    for (index, step) in meta
        .steps
        .iter()
        .enumerate()
        .filter(|(_, s)| s.step_type == "code_review")
    {
        for attempt in candidate_report_attempts(step) {
            let path = report_path(&dir, index, attempt);
            if let Ok(raw) = fs::read(path) {
                if let Ok(report) = serde_json::from_slice::<Report>(&raw) {
                    wire["steps"][index]["review"] = serde_json::json!(report);
                    break;
                }
            }
        }
    }
}

struct Coordinator<'a> {
    ctx: &'a WorkerCtx<'a>,
    step: &'a AutopilotPlanStep,
    scope: &'a Scope,
    index: usize,
    attempt: usize,
    git: Git<'a>,
    client: jev::Client,
    report: Mutex<Report>,
    memory: memory::Memory,
}

impl Coordinator<'_> {
    fn active(&self) -> Result<(), String> {
        if is_cancelled_or_stale(self.ctx.dir, self.ctx.expected_gen) || crate::shared::revoked() {
            return Err(STOPPED.into());
        }
        Ok(())
    }

    fn update<T>(
        &self,
        change: impl FnOnce(&mut AutopilotStepMeta) -> Result<T, String>,
    ) -> Result<T, String> {
        let _lock = DirLock::lock(self.ctx.dir)?;
        self.active()?;
        let mut meta = read_run_meta(self.ctx.dir).ok_or(STOPPED)?;
        let step = meta.steps.get_mut(self.index).ok_or(STOPPED)?;
        if meta.status != "running" || step.attempts.len() + 1 != self.attempt {
            return Err(STOPPED.into());
        }
        let value = change(step)?;
        meta.current_step_index = Some(self.index);
        meta.updated_at = unix_ts_secs();
        write_json_atomic(&run_meta_path(self.ctx.dir), &meta).map_err(|_| STORAGE)?;
        Ok(value)
    }

    fn progress(&self, summary: String) -> Result<(), String> {
        self.update(|step| {
            step.state = "running".into();
            step.started_at.get_or_insert_with(unix_ts_secs);
            step.wait_summary = Some(summary);
            Ok(())
        })
    }

    fn record(&self, change: impl FnOnce(&mut Report)) -> Result<(), String> {
        self.active()?;
        let mut report = self.report.lock().map_err(|_| STORAGE)?;
        change(&mut report);
        write_json_atomic(
            &report_path(self.ctx.dir, self.index, self.attempt),
            &*report,
        )
        .map_err(|_| STORAGE.into())
    }

    fn set_file_outcome(
        &self,
        path: &str,
        status: FileStatus,
        error: Option<String>,
    ) -> Result<(), String> {
        let cleaned = error.and_then(|msg| reply::sanitize_text(&msg));
        self.record(|report| {
            if let Some(item) = report.files.iter_mut().find(|f| f.path == path) {
                item.status = Some(status);
                item.error = cleaned;
                item.note = None;
            }
        })
    }

    fn set_file_no_violation(&self, path: &str, reason: Option<String>) -> Result<(), String> {
        let cleaned = reason.and_then(|msg| reply::sanitize_text(&msg));
        self.record(|report| {
            if let Some(item) = report.files.iter_mut().find(|f| f.path == path) {
                item.status = Some(FileStatus::NoViolation);
                item.error = None;
                item.note = cleaned;
            }
        })
    }

    fn stop_active_editors(&self, note: &str) {
        let active = DirLock::lock(self.ctx.dir)
            .ok()
            .and_then(|_lock| read_run_meta(self.ctx.dir))
            .and_then(|meta| meta.steps.get(self.index).map(|s| s.review_active.clone()))
            .unwrap_or_default();
        for id in active {
            let _ = force_stop_agent_session(&id, Some(note));
        }
    }

    fn classify<'a>(
        &self,
        snap: &Snapshot,
        rules: &'a [Rule],
    ) -> Result<(usize, Vec<editor::Job<'a>>), String> {
        let files: Vec<_> = snap.files.iter().collect();
        let results = queue::run(
            &files,
            20,
            |_, _| false,
            |(path, blob)| {
                self.active()?;
                let body = self.git.blob(blob)?;
                let assigned: Vec<_> = rules.iter().filter(|r| r.applies(path)).collect();
                if assigned.is_empty() {
                    return Ok(None);
                }
                let source = self.git.source(snap, path, body, Some(&snap.tip))?;
                let hits = score::misses(&self.client, path, &source, &assigned)?;
                Ok(Some(editor::Job {
                    path: (*path).clone(),
                    rules: hits,
                    extra: Vec::new(),
                }))
            },
            |n, total| self.progress(format!("Checking files with Jev · {n}/{total}")),
        )?;
        let checked = results.iter().flatten().count();
        let jobs = results
            .into_iter()
            .flatten()
            .filter(|job| !job.rules.is_empty())
            .collect();
        Ok((checked, jobs))
    }

    fn run(&self, since: Option<&str>) -> Result<(String, String), String> {
        self.progress("Checking the branch and Code Rules…".into())?;
        check_server(&self.ctx.plan.repo_root)?;
        let mut snap = self.git.snapshot(
            &self.ctx.plan.repo_root,
            self.step.review_options.base_branch.as_deref(),
            self.scope,
            since,
        )?;
        let changed = snap.files.keys().cloned().collect();
        let rules = paths::rules(&self.git, &snap.tip, self.scope, &changed)?;
        self.git.verify(&snap)?;
        self.git.clean()?;
        let (checked, jobs) = self.classify(&snap, &rules)?;
        self.git.verify(&snap)?;
        self.git.clean()?;
        let misses: usize = jobs.iter().map(|j| j.rules.len()).sum();
        if misses > 4000 {
            return Err("Over 4,000 rule violations. Split the change and retry.".into());
        }
        let initial_status = self
            .step
            .review_options
            .auto_fix()
            .then_some(FileStatus::Pending);
        self.record(|report| {
            report.base = snap.base.clone();
            report.head = snap.tip.clone();
            report.files = jobs
                .iter()
                .map(|job| FileReport {
                    path: job.path.clone(),
                    rules: job.rules.iter().map(|r| r.path.clone()).collect(),
                    sessions: Vec::new(),
                    commit: None,
                    final_edit: false,
                    status: initial_status,
                    error: None,
                    note: None,
                })
                .collect();
        })?;
        let summary = format!(
            "Jev checked {checked} of {} eligible {}.",
            snap.files.len(),
            plural(snap.files.len(), "file", "files")
        );
        if jobs.is_empty() {
            return Ok((format!("{summary} No violations found."), snap.tip));
        }
        let count = jobs.len();
        let findings = format!(
            "{misses} {} across {count} {}",
            plural(misses, "finding", "findings"),
            plural(count, "file", "files")
        );
        if !self.step.review_options.auto_fix() {
            return Err(format!(
                "{summary} Found {findings}. Review only was selected."
            ));
        }
        let outcome = self.repair_and_commit(&mut snap, &jobs)?;
        drop(jobs);
        self.git.verify(&snap)?;
        self.git.clean()?;
        let detail = match (outcome.commits, outcome.no_violation) {
            (0, n) if n > 0 => format!(
                "{n} {} had no justified violations; no edits needed.",
                plural(n, "file", "files")
            ),
            (c, n) if n > 0 => format!(
                "Created {c} local fix {}; {n} {} had no justified violations.",
                plural(c, "commit", "commits"),
                plural(n, "file", "files")
            ),
            (c, _) => format!("Created {c} local fix {}.", plural(c, "commit", "commits")),
        };
        Ok((format!("{summary} Found {findings}. {detail}"), snap.tip))
    }
}

fn plural<'a>(n: usize, one: &'a str, many: &'a str) -> &'a str {
    if n == 1 {
        one
    } else {
        many
    }
}

pub(super) fn execute(
    ctx: &WorkerCtx<'_>,
    step: &AutopilotPlanStep,
    index: usize,
) -> Result<(String, String), String> {
    let meta = read_run_meta(ctx.dir).ok_or(STOPPED)?;
    let current = meta.steps.get(index).ok_or(STOPPED)?;
    let attempt = current.attempts.len() + 1;
    let since = current
        .review_round
        .as_ref()
        .and_then(|round| round.since.as_deref());
    Coordinator {
        ctx,
        step,
        scope: ctx.plan.review.as_ref().ok_or(INVALID)?,
        index,
        attempt,
        git: Git {
            root: &ctx.plan.worktree_path,
        },
        client: jev::Client::for_repo(&ctx.plan.repo_root)?,
        report: Mutex::default(),
        memory: memory::Memory::load(ctx, &meta, index)?,
    }
    .run(since)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::autopilot::AutopilotStepAttempt;

    fn sample_step(state: &str, outcomes: &[&str]) -> AutopilotStepMeta {
        AutopilotStepMeta {
            models: Default::default(),
            review_round: None,
            review_active: Vec::new(),
            index: 2,
            step_type: "code_review".into(),
            harness: "claude".into(),
            skill: "Code review".into(),
            arguments: String::new(),
            expected_output: None,
            evaluator_harness: String::new(),
            depends_on: Vec::new(),
            wait_summary: None,
            state: state.into(),
            step_session_id: None,
            evaluator_session_id: None,
            recovery_session_id: None,
            recovery_summary: None,
            recovery_attempts: 0,
            exit_code: None,
            verdict_reason: None,
            needs_input: false,
            error: None,
            started_at: None,
            finished_at: None,
            attempts: outcomes
                .iter()
                .enumerate()
                .map(|(i, outcome)| AutopilotStepAttempt {
                    attempt: u32::try_from(i + 1).unwrap_or(u32::MAX),
                    step_session_id: None,
                    evaluator_session_id: None,
                    recovery_session_id: None,
                    outcome: (*outcome).into(),
                    reason: None,
                    exit_code: None,
                    started_at: None,
                    finished_at: None,
                })
                .collect(),
        }
    }

    #[test]
    fn falls_back_to_prior_failed_reports_without_crossing_passed_rounds() {
        assert_eq!(
            candidate_report_attempts(&sample_step("failed", &["failed"])),
            vec![2, 1]
        );
        assert_eq!(
            candidate_report_attempts(&sample_step("running", &["failed"])),
            vec![2]
        );
        assert_eq!(
            candidate_report_attempts(&sample_step("failed", &["passed", "failed"])),
            vec![3, 2]
        );
        assert_eq!(
            candidate_report_attempts(&sample_step("failed", &["passed"])),
            vec![2]
        );
    }
}
