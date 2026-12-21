//! Native code review. Benri selects the files and rules, owns the queues,
// and decides the outcome. A skill or output judge never controls this step.
mod editor;
mod git;
mod jev;
mod paths;
mod queue;
mod score;

use super::worker::{is_cancelled_or_stale, WorkerCtx};
use super::{
    read_run_meta, run_dir_for, run_meta_path, AutopilotPlanStep, AutopilotRunMeta,
    AutopilotStepMeta, DirLock,
};
use crate::protocol::unix_ts_secs;
use crate::sessions::{provider_cli_name, write_json_atomic};
use git::{Git, Snapshot};
use paths::Rule;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub(crate) use jev::{capture_key, pass_key};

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
    directory: String,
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
    base_branch: Option<String>,
}

impl Options {
    pub fn auto_fix(&self) -> bool {
        self.auto_fix.unwrap_or(true)
    }
    fn iterations(&self) -> u8 {
        self.max_iterations.unwrap_or(2)
    }
}

pub(super) fn verify_head(ctx: &WorkerCtx<'_>, expected: &str) -> Result<(), String> {
    let scope = ctx.plan.review.as_ref().ok_or(INVALID)?;
    let git = Git {
        root: &ctx.plan.worktree_path,
    };
    git.verify_head(&scope.branch, expected)
}

pub(super) fn check_server() -> Result<(), String> {
    jev::key()?;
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
}

fn report_path(dir: &Path, index: usize, attempt: usize) -> PathBuf {
    dir.join(format!("review-{index}-{attempt}.json"))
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
        let path = report_path(&dir, index, step.attempts.len() + 1);
        if let Ok(raw) = fs::read(path) {
            if let Ok(report) = serde_json::from_slice::<Report>(&raw) {
                wire["steps"][index]["review"] = serde_json::json!(report);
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

    fn classify<'a>(
        &self,
        snap: &'a Snapshot,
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
                let hits = score::misses(&self.client, path, &body, &assigned)?;
                Ok(Some(editor::Job {
                    path,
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
        check_server()?;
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
        self.record(|report| {
            report.base = snap.base.clone();
            report.head = snap.tip.clone();
            report.files = jobs
                .iter()
                .map(|job| FileReport {
                    path: job.path.to_owned(),
                    rules: job.rules.iter().map(|r| r.path.clone()).collect(),
                    sessions: Vec::new(),
                    commit: None,
                    final_edit: false,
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
        let fixes = self.repair(&snap, &jobs)?;
        drop(jobs);
        let commits = self.commit(&mut snap, fixes)?;
        self.git.verify(&snap)?;
        self.git.clean()?;
        Ok((
            format!(
                "{summary} Found {findings}. Created {commits} local fix {}.",
                plural(commits, "commit", "commits")
            ),
            snap.tip,
        ))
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
        client: jev::Client::default(),
        report: Mutex::default(),
    }
    .run(since)
}
