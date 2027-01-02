mod brief;
pub(crate) mod catalog;
mod checks;
mod depend;
pub(crate) mod env;
pub(crate) mod model;
pub(crate) mod preflight;
mod recheck;
mod recovery;
mod retry;
mod review;
mod rounds;
pub(crate) use review::{capture_key, pass_key};
mod verdict;
mod worker;

use crate::accounts::AccountManager;
use crate::protocol::{random_hex, send, sha256_hex, unix_ts_secs, which, SHUTDOWN};
use crate::sessions::{
    ensure_dir_0700, force_stop_agent_session, is_pid_alive, provider_cli_name,
    spawn_detached_worker, validate_worktree_path, wait_stop, write_json_atomic,
};
use recheck::Recheck;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

pub use worker::run_autopilot_worker;

pub const AUTOPILOT_PREFIX: &str = "benri-auto-";
pub(super) const EVALUATOR_TIMEOUT_SECS: u64 = 180;
pub(crate) const MAX_RECOVERY_ATTEMPTS: u8 = 2;

pub fn is_autopilot_run_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix(AUTOPILOT_PREFIX) else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 64
        && rest
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub(super) fn autopilot_root() -> PathBuf {
    crate::shared::storage("autopilot")
}

pub(super) fn run_dir_for(run_id: &str) -> Result<PathBuf, String> {
    if !is_autopilot_run_id(run_id) {
        return Err("Invalid Autopilot run ID.".to_string());
    }
    Ok(autopilot_root().join(run_id))
}

pub(super) fn run_meta_path(dir: &Path) -> PathBuf {
    dir.join("meta.json")
}

pub(super) fn run_plan_path(dir: &Path) -> PathBuf {
    dir.join("plan.json")
}

pub(super) fn run_control_path(dir: &Path) -> PathBuf {
    dir.join("control.json")
}

pub(super) fn eval_cwd_path(dir: &Path) -> PathBuf {
    dir.join("eval-cwd")
}

pub(super) fn norm_path(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

pub(super) struct DirLock {
    _file: File,
}

impl DirLock {
    pub fn lock(dir: &Path) -> Result<Self, String> {
        let file =
            File::open(dir).map_err(|_| "Could not lock Autopilot directory.".to_string())?;
        file.lock()
            .map_err(|_| "Could not acquire Autopilot lock.".to_string())?;
        Ok(Self { _file: file })
    }
}

fn default_step_type() -> String {
    "skill".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotDependencyTarget {
    pub worktree_path: String,
    pub workspace_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotPlanStep {
    #[serde(flatten)]
    models: model::StepModels,
    #[serde(flatten)]
    review_options: review::Options,
    #[serde(default = "default_step_type")]
    pub step_type: String,
    #[serde(default)]
    pub harness: String,
    #[serde(default)]
    pub skill: String,
    #[serde(default)]
    pub arguments: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_output: Option<String>,
    #[serde(default)]
    pub evaluator_harness: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<AutopilotDependencyTarget>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotRecoveryPlan {
    pub harness: String,
    #[serde(default, skip_serializing_if = "model::ModelSettings::is_empty")]
    pub settings: model::ModelSettings,
    #[serde(default)]
    pub max_attempts: u8,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotPlan {
    pub run_id: String,
    pub flow_id: String,
    pub flow_name: String,
    pub repo_root: String,
    pub worktree_path: String,
    pub owner_user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_user_name: Option<String>,
    #[serde(default)]
    pub accounts: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    pub steps: Vec<AutopilotPlanStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    review: Option<review::Scope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<AutopilotRecoveryPlan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    test_attempts: Option<u8>,
    #[serde(default)]
    baseline_failures: checks::BaselinePolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gomind_mcp_url: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotControl {
    pub cancelled: bool,
    pub start_step: usize,
    pub generation: u64,
    #[serde(default)]
    pub skip_wait_step: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recheck: Option<Recheck>,
}

fn is_zero_u8(v: &u8) -> bool {
    *v == 0
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotStepAttempt {
    pub attempt: u32,
    pub step_session_id: Option<String>,
    pub evaluator_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_session_id: Option<String>,
    pub outcome: String, // "passed" | "failed" | "cancelled"
    pub reason: Option<String>,
    pub exit_code: Option<i32>,
    pub started_at: Option<f64>,
    pub finished_at: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotStepMeta {
    #[serde(flatten)]
    models: model::StepModels,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) review_round: Option<rounds::Round>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) review_active: Vec<String>,
    pub index: usize,
    #[serde(default = "default_step_type")]
    pub step_type: String,
    #[serde(default)]
    pub harness: String,
    #[serde(default)]
    pub skill: String,
    #[serde(default)]
    pub arguments: String,
    pub expected_output: Option<String>,
    #[serde(default)]
    pub evaluator_harness: String,
    #[serde(default)]
    pub depends_on: Vec<AutopilotDependencyTarget>,
    #[serde(default)]
    pub wait_summary: Option<String>,
    pub state: String, // "pending"|"waiting"|"running"|"evaluating"|"recovering"|"passed"|"failed"|"bypassed"|"cancelled"|"skipped"
    pub step_session_id: Option<String>,
    pub evaluator_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_summary: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_u8")]
    pub recovery_attempts: u8,
    pub exit_code: Option<i32>,
    pub verdict_reason: Option<String>,
    #[serde(default)]
    pub needs_input: bool,
    pub error: Option<String>,
    pub started_at: Option<f64>,
    pub finished_at: Option<f64>,
    #[serde(default)]
    pub attempts: Vec<AutopilotStepAttempt>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotRunMeta {
    pub run_id: String,
    pub flow_id: String,
    pub flow_name: String,
    pub worktree_path: String,
    pub owner_user_id: Option<String>,
    #[serde(default)]
    pub uses_private_account: bool,
    #[serde(default)]
    pub archived: bool,
    pub status: String, // "running"|"succeeded"|"failed"|"cancelled"
    pub current_step_index: Option<usize>,
    pub pid: Option<i32>,
    pub context: Option<String>,
    pub error: Option<String>,
    pub steps: Vec<AutopilotStepMeta>,
    pub created_at: f64,
    pub updated_at: f64,
}

pub(super) fn read_run_meta(dir: &Path) -> Option<AutopilotRunMeta> {
    let raw = fs::read_to_string(run_meta_path(dir)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub(super) fn read_plan(dir: &Path) -> Option<AutopilotPlan> {
    let raw = fs::read_to_string(run_plan_path(dir)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub(super) fn read_control(dir: &Path) -> Option<AutopilotControl> {
    let raw = fs::read_to_string(run_control_path(dir)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub(super) fn is_run_read_only_for(meta: &AutopilotRunMeta, caller_owner_user_id: &str) -> bool {
    if !meta.uses_private_account {
        return false;
    }
    let caller = caller_owner_user_id.trim();
    let owner = meta.owner_user_id.as_deref().map(str::trim).unwrap_or("");
    caller.is_empty() || owner.is_empty() || caller != owner
}

pub(super) fn read_reconciled_run_meta(dir: &Path) -> Option<AutopilotRunMeta> {
    let mut meta = read_run_meta(dir)?;
    if meta.status == "running" {
        let alive = meta.pid.is_some_and(is_pid_alive);
        if !alive && unix_ts_secs() - meta.updated_at > 2.5 {
            meta.status = "failed".to_string();
            meta.pid = None;
            meta.error = Some("Autopilot worker exited unexpectedly.".to_string());
            if let Some(idx) = meta.current_step_index {
                if let Some(step) = meta.steps.get_mut(idx) {
                    if matches!(
                        step.state.as_str(),
                        "waiting" | "running" | "evaluating" | "recovering"
                    ) {
                        for session in step.review_active.drain(..) {
                            let _ = force_stop_agent_session(
                                &session,
                                Some("Code review worker exited."),
                            );
                        }
                        step.state = "failed".to_string();
                        step.wait_summary = None;
                        step.error = Some("Autopilot worker exited unexpectedly.".to_string());
                        step.finished_at = Some(unix_ts_secs());
                    }
                }
            }
            for step in &mut meta.steps {
                if step.state == "pending" {
                    step.state = "skipped".to_string();
                }
            }
            meta.updated_at = unix_ts_secs();
            let _ = write_json_atomic(&run_meta_path(dir), &meta);
        }
    }
    Some(meta)
}

pub(super) fn run_to_wire(meta: &AutopilotRunMeta, caller_owner_user_id: &str) -> Value {
    let mut wire = run_summary(meta, caller_owner_user_id);
    crate::cli::progress::enrich(meta, caller_owner_user_id, &mut wire);
    review::enrich(meta, caller_owner_user_id, &mut wire);
    if !is_run_read_only_for(meta, caller_owner_user_id) {
        if let Some((step, session)) = recheck::available_step(meta) {
            wire["steps"][step.index]["recheckAvailable"] = json!(true);
            if rounds::manual::available(meta, step, &session) {
                wire["steps"][step.index]["repairReviewAvailable"] = json!(true);
            }
        }
    }
    wire
}

// The project list refreshes every run. Load job and progress details only
// for the selected run, including the first snapshot after reconnecting.
fn run_summary(meta: &AutopilotRunMeta, caller_owner_user_id: &str) -> Value {
    let mut summary = json!({
        "runId": meta.run_id,
        "flowId": meta.flow_id,
        "flowName": meta.flow_name,
        "worktreePath": meta.worktree_path,
        "ownerUserId": meta.owner_user_id,
        "readOnly": is_run_read_only_for(meta, caller_owner_user_id),
        "archived": meta.archived,
        "status": meta.status,
        "currentStepIndex": meta.current_step_index,
        "context": meta.context,
        "error": meta.error,
        "steps": meta.steps,
        "createdAt": meta.created_at,
        "updatedAt": meta.updated_at,
    });
    // The run list needs the counters. Keep commit evidence in the owner-scoped CLI.
    for (index, step) in meta.steps.iter().enumerate() {
        if let Some(round) = &step.review_round {
            summary["steps"][index]["reviewRound"] = round.progress();
        }
    }
    summary
}

fn has_active_run_on_worktree(worktree_path: &str, ignore_run_id: Option<&str>) -> bool {
    let target = norm_path(worktree_path);
    let Ok(entries) = fs::read_dir(autopilot_root()) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(meta) = read_reconciled_run_meta(&path) else {
            continue;
        };
        if ignore_run_id == Some(meta.run_id.as_str()) {
            continue;
        }
        if !meta.archived && meta.status == "running" && norm_path(&meta.worktree_path) == target {
            return true;
        }
    }
    false
}

fn kill_process_group(pid: i32) {
    if !is_pid_alive(pid) {
        return;
    }
    // SAFETY: is_pid_alive verified a positive PID; negative targets its detached setsid group.
    unsafe {
        libc::kill(-pid, libc::SIGTERM);
        libc::kill(pid, libc::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_millis(1200);
    while is_pid_alive(pid) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(30));
    }
    if is_pid_alive(pid) {
        // SAFETY: The worker remained alive after the grace period; positive PID can be negated safely.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
            libc::kill(pid, libc::SIGKILL);
        }
    }
}

fn collect_run_agent_ids(meta: &AutopilotRunMeta) -> Vec<String> {
    let mut ids = Vec::new();
    for step in &meta.steps {
        ids.extend(step.review_active.iter().cloned());
        if let Some(ref sid) = step.step_session_id {
            ids.push(sid.clone());
        }
        if let Some(ref sid) = step.evaluator_session_id {
            ids.push(sid.clone());
        }
        if let Some(ref sid) = step.recovery_session_id {
            ids.push(sid.clone());
        }
    }
    ids
}

fn validate_harnesses(
    accounts: &AccountManager,
    plan: &AutopilotPlan,
    harnesses: &[&String],
    validated: &mut HashSet<String>,
) -> Result<bool, String> {
    let mut uses_private = false;
    for &harness in harnesses {
        // One plan has exactly one selected account per provider.
        if !validated.insert(harness.clone()) {
            continue;
        }
        let bin = provider_cli_name(harness)?;
        if which(bin).is_none() {
            return Err(format!("Install `{bin}` on the project server."));
        }
        let account_id = plan.accounts.get(harness).map(String::as_str).unwrap_or("");
        if !account_id.trim().is_empty() || crate::shared::owner().is_some() {
            uses_private = true;
            accounts.resolve_account_env(&plan.owner_user_id, harness, account_id)?;
        }
    }
    Ok(uses_private)
}

fn validate_start_plan(
    accounts: &AccountManager,
    plan: &mut AutopilotPlan,
) -> Result<bool, String> {
    if plan.flow_id.trim().is_empty() || plan.flow_name.trim().is_empty() {
        return Err("Flow ID and name are required.".to_string());
    }
    if plan.steps.is_empty() || plan.steps.len() > 50 {
        return Err("Autopilot flows require between 1 and 50 steps.".to_string());
    }
    let repo_root = validate_worktree_path(&plan.repo_root)?;
    let worktree = validate_worktree_path(&plan.worktree_path)?;
    crate::shared::check_workspace(&repo_root)?;
    crate::shared::check_workspace(&worktree)?;
    preflight::verify_worktree_belongs_to_repo(&repo_root, &worktree)?;

    let mut uses_private = plan.gomind_mcp_url.is_some();
    if let Some(raw_url) = plan.gomind_mcp_url.as_deref() {
        let normalized = crate::gomind::normalize_mcp_url(raw_url)
            .ok_or_else(|| "Invalid GoMind MCP configuration.".to_string())?;
        crate::accounts::sanitize_owner_id(&plan.owner_user_id)?;
        plan.gomind_mcp_url = Some(normalized);
    }
    let plan_snapshot = plan.clone();
    let mut validated = HashSet::new();
    for (index, step) in plan.steps.iter_mut().enumerate() {
        model::validate(step)?;
        match step.step_type.as_str() {
            "depend_on" => {
                step.depends_on =
                    depend::validate_dependency_targets(&repo_root, &worktree, &step.depends_on)?;
            }
            "skill" | "" => {
                step.step_type = "skill".to_string();
                if !preflight::is_valid_skill_name(&step.skill) {
                    return Err(format!("Invalid skill name: {}", step.skill));
                }
                let harnesses = if checks::managed(&plan_snapshot.steps, index)
                    && !rounds::is_verification(&plan_snapshot.steps, index)
                {
                    vec![&step.harness]
                } else {
                    vec![&step.harness, &step.evaluator_harness]
                };
                uses_private |=
                    validate_harnesses(accounts, &plan_snapshot, &harnesses, &mut validated)?;
            }
            "code_review" => {
                review::validate(step, plan.review.as_ref())?;
                if step.review_options.auto_fix() {
                    uses_private |= validate_harnesses(
                        accounts,
                        &plan_snapshot,
                        &[&step.harness],
                        &mut validated,
                    )?;
                }
                uses_private |= crate::shared::owner().is_some();
            }
            other => return Err(format!("Unsupported Autopilot step type: {other}")),
        }
    }
    if plan
        .test_attempts
        .is_some_and(|n| n > MAX_RECOVERY_ATTEMPTS)
    {
        return Err("Test attempts must be 0, 1 or 2.".into());
    }
    if let Some(recovery) = &plan.recovery {
        if recovery.max_attempts > MAX_RECOVERY_ATTEMPTS {
            return Err("Recovery attempts must be 0, 1 or 2.".to_string());
        }
        let supervised =
            plan.steps
                .iter()
                .enumerate()
                .any(|(index, step)| match step.step_type.as_str() {
                    "skill" => !checks::managed(&plan.steps, index),
                    "code_review" => step.review_options.auto_fix(),
                    _ => false,
                });
        if recovery.max_attempts > 0 && supervised {
            recovery.settings.validate(&recovery.harness)?;
            uses_private |= validate_harnesses(
                accounts,
                &plan_snapshot,
                &[&recovery.harness],
                &mut validated,
            )?;
        }
    }
    rounds::validate(&plan.steps)?;
    Ok(uses_private)
}

fn initial_steps(steps: &[AutopilotPlanStep]) -> Vec<AutopilotStepMeta> {
    steps
        .iter()
        .enumerate()
        .map(|(index, step)| AutopilotStepMeta {
            models: step.models.clone(),
            review_round: rounds::Round::first(step),
            review_active: Vec::new(),
            index,
            step_type: step.step_type.clone(),
            harness: step.harness.clone(),
            skill: step.skill.clone(),
            arguments: step.arguments.clone(),
            expected_output: step.expected_output.clone(),
            evaluator_harness: step.evaluator_harness.clone(),
            depends_on: step.depends_on.clone(),
            wait_summary: None,
            state: "pending".to_string(),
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
            attempts: Vec::new(),
        })
        .collect()
}

pub fn handle_autopilot_start(accounts: Arc<AccountManager>, req_id: String, msg: Value) {
    thread::spawn(move || {
        // CLI checks use the login PATH; read it before taking the run locks.
        crate::shell_env::wait();
        let run = || -> Result<Value, String> {
            crate::sandbox::check()?;
            let run_id = format!("{}{}", AUTOPILOT_PREFIX, random_hex(8));
            let mut plan: AutopilotPlan = serde_json::from_value(json!({
                "runId": run_id,
                "flowId": msg.get("flowId").and_then(Value::as_str).unwrap_or(""),
                "flowName": msg.get("flowName").and_then(Value::as_str).unwrap_or(""),
                "repoRoot": msg.get("repoRoot").and_then(Value::as_str).unwrap_or(""),
                "worktreePath": msg.get("worktreePath").and_then(Value::as_str).unwrap_or(""),
                "ownerUserId": msg.get("ownerUserId").and_then(Value::as_str).unwrap_or(""),
                "ownerUserName": crate::sessions::sanitize_user_name(
                    msg.get("ownerUserName").and_then(Value::as_str),
                ),
                "accounts": msg.get("accounts").cloned().unwrap_or_else(|| json!({})),
                "context": msg.get("context").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
                "review": msg.get("review"),
                "recovery": msg.get("recovery"),
                "testAttempts": msg.get("testAttempts"),
                "baselineFailures": msg.get("baselineFailures").cloned().unwrap_or(json!("report")),
                "taskId": msg.get("taskId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
                "gomindMcpUrl": msg.get("gomindMcpUrl").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
                "steps": msg.get("steps").cloned().unwrap_or_else(|| json!([])),
            }))
            .map_err(|e| format!("Invalid autopilot start request: {e}"))?;

            let uses_private = validate_start_plan(&accounts, &mut plan)?;
            if plan.steps.iter().any(|s| s.step_type == "code_review") {
                review::check_server(&plan.repo_root)?;
            }
            let wt = validate_worktree_path(&plan.worktree_path)?;
            plan.worktree_path = wt.to_string_lossy().into_owned();

            let root = autopilot_root();
            ensure_dir_0700(&root)?;
            let _root_lock = DirLock::lock(&root)?;
            if has_active_run_on_worktree(&plan.worktree_path, None) {
                return Err(
                    "An Autopilot run is already active in this workspace. Stop it before starting another."
                        .to_string(),
                );
            }
            depend::check_dependency_cycles(&plan.worktree_path, &plan.steps, None)?;

            let dir = run_dir_for(&plan.run_id)?;
            ensure_dir_0700(&dir)?;
            let now = unix_ts_secs();
            let mut meta = AutopilotRunMeta {
                run_id: plan.run_id.clone(),
                flow_id: plan.flow_id.clone(),
                flow_name: plan.flow_name.clone(),
                worktree_path: plan.worktree_path.clone(),
                owner_user_id: (!plan.owner_user_id.trim().is_empty())
                    .then(|| plan.owner_user_id.trim().to_string()),
                uses_private_account: uses_private,
                archived: false,
                status: "running".to_string(),
                current_step_index: Some(0),
                pid: None,
                context: plan.context.clone(),
                error: None,
                steps: initial_steps(&plan.steps),
                created_at: now,
                updated_at: now,
            };
            let control = AutopilotControl {
                cancelled: false,
                start_step: 0,
                generation: 1,
                skip_wait_step: None,
                recheck: None,
            };
            write_json_atomic(&run_plan_path(&dir), &plan)?;
            write_json_atomic(&run_control_path(&dir), &control)?;
            write_json_atomic(&run_meta_path(&dir), &meta)?;

            let _run_lock = DirLock::lock(&dir)?;
            let pid = spawn_detached_worker("autopilot", &dir)?;
            meta.pid = Some(pid);
            write_json_atomic(&run_meta_path(&dir), &meta)?;
            Ok(json!({
                "runId": meta.run_id,
                "run": run_to_wire(&meta, &plan.owner_user_id),
            }))
        };
        send_rpc(&req_id, run());
    });
}

pub fn handle_autopilot_list(req_id: String, caller_owner_user_id: String) {
    thread::spawn(move || {
        let mut runs = Vec::new();
        if let Ok(entries) = fs::read_dir(autopilot_root()) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                if let Some(meta) = read_reconciled_run_meta(&path) {
                    runs.push((meta.updated_at, run_summary(&meta, &caller_owner_user_id)));
                }
            }
        }
        runs.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        let wire: Vec<Value> = runs.into_iter().map(|(_, v)| v).collect();
        send(&json!({
            "type": "rpc_result",
            "reqId": req_id,
            "ok": true,
            "result": { "runs": wire },
        }));
    });
}

pub fn handle_autopilot_stop(req_id: String, owner_user_id: String, run_id: String) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let dir = run_dir_for(&run_id)?;
            let _run_lock = DirLock::lock(&dir)?;
            let Some(mut meta) = read_reconciled_run_meta(&dir) else {
                return Err("Autopilot run not found.".to_string());
            };
            if is_run_read_only_for(&meta, &owner_user_id) {
                return Err(
                    "This Autopilot run uses another user's private account and is read-only for you."
                        .to_string(),
                );
            }
            if let Some(mut control) = read_control(&dir) {
                control.cancelled = true;
                write_json_atomic(&run_control_path(&dir), &control)?;
            }
            if let Some(pid) = meta.pid {
                kill_process_group(pid);
            }
            for sid in collect_run_agent_ids(&meta) {
                let _ =
                    force_stop_agent_session(&sid, Some("Stopped by user (Autopilot cancelled)."));
            }
            let now = unix_ts_secs();
            for step in &mut meta.steps {
                if matches!(
                    step.state.as_str(),
                    "waiting" | "running" | "evaluating" | "recovering"
                ) {
                    step.review_active.clear();
                    step.state = "cancelled".to_string();
                    step.wait_summary = None;
                    step.error = Some("Stopped by user.".to_string());
                    step.finished_at = Some(now);
                } else if step.state == "pending" {
                    step.state = "skipped".to_string();
                }
            }
            meta.status = "cancelled".to_string();
            meta.pid = None;
            meta.current_step_index = None;
            meta.error = Some("Stopped by user.".to_string());
            meta.updated_at = now;
            write_json_atomic(&run_meta_path(&dir), &meta)?;
            Ok(json!({ "ok": true, "run": run_to_wire(&meta, &owner_user_id) }))
        };
        send_rpc(&req_id, run());
    });
}

fn archive_current_attempt(step: &mut AutopilotStepMeta, outcome: &str) {
    if step.step_type != "code_review"
        && step.step_session_id.is_none()
        && step.evaluator_session_id.is_none()
        && step.recovery_session_id.is_none()
    {
        return;
    }
    let attempt_num = u32::try_from(step.attempts.len() + 1).unwrap_or(u32::MAX);
    let mut reason = step.verdict_reason.take().or_else(|| step.error.take());
    if step.step_type == "skill" && outcome == "failed" {
        if let Some(note) = step
            .recovery_summary
            .as_deref()
            .filter(|s| Some(*s) != reason.as_deref())
        {
            reason = Some(match reason {
                Some(why) => format!("{why} Recovery: {note}"),
                None => note.to_owned(),
            });
        }
    }
    step.attempts.push(AutopilotStepAttempt {
        attempt: attempt_num,
        step_session_id: step.step_session_id.take(),
        evaluator_session_id: step.evaluator_session_id.take(),
        recovery_session_id: step.recovery_session_id.take(),
        outcome: outcome.to_string(),
        reason,
        exit_code: step.exit_code.take(),
        started_at: step.started_at.take(),
        finished_at: step.finished_at.take(),
    });
    step.recovery_summary = None;
    step.recovery_attempts = 0;
    step.needs_input = false;
    step.error = None;
}

fn prepare_resume_steps(
    meta: &mut AutopilotRunMeta,
    mode: &str,
    step_index: usize,
) -> Result<usize, String> {
    if step_index >= meta.steps.len() {
        return Err("Invalid step index.".to_string());
    }
    let start_step = match mode {
        "retry" => {
            let outcome = match meta.steps[step_index].state.as_str() {
                "passed" => "passed",
                "cancelled" => "cancelled",
                _ => "failed",
            };
            archive_current_attempt(&mut meta.steps[step_index], outcome);
            for later in &mut meta.steps[step_index + 1..] {
                if matches!(later.state.as_str(), "failed" | "cancelled") {
                    let later_outcome = if later.state == "cancelled" {
                        "cancelled"
                    } else {
                        "failed"
                    };
                    archive_current_attempt(later, later_outcome);
                }
            }
            meta.steps[step_index].state = "pending".to_string();
            step_index
        }
        "continue" => {
            if step_index + 1 >= meta.steps.len() {
                return Err("There is no next step to continue to.".to_string());
            }
            meta.steps[step_index].state = "bypassed".to_string();
            meta.steps[step_index].error = None;
            meta.steps[step_index].needs_input = false;
            step_index + 1
        }
        "recheck" => {
            let step = &mut meta.steps[step_index];
            let session = step.step_session_id.clone();
            let started_at = step.started_at;
            archive_current_attempt(step, "failed");
            step.step_session_id = session;
            step.started_at = started_at;
            step.state = "evaluating".to_string();
            step.wait_summary = None;
            step_index
        }
        _ => return Err("Invalid Autopilot resume mode.".to_string()),
    };
    let reset_from = start_step + usize::from(mode == "recheck");
    reset_steps(&mut meta.steps[reset_from..]);
    Ok(start_step)
}

fn reset_steps(steps: &mut [AutopilotStepMeta]) {
    for step in steps {
        if let Some(round) = &mut step.review_round {
            round.reviewed_head = None;
        }
        step.state = "pending".to_string();
        step.error = None;
        step.wait_summary = None;
        step.needs_input = false;
        step.verdict_reason = None;
        step.review_active.clear();
        step.step_session_id = None;
        step.evaluator_session_id = None;
        step.recovery_session_id = None;
        step.recovery_summary = None;
        step.recovery_attempts = 0;
        step.exit_code = None;
        step.started_at = None;
        step.finished_at = None;
    }
}

fn apply_skip_wait(
    dir: &Path,
    meta: &mut AutopilotRunMeta,
    step_index: usize,
    owner_user_id: &str,
) -> Result<Value, String> {
    if meta.status != "running" {
        return Err("Only an active waiting step can be skipped.".to_string());
    }
    let Some(step) = meta.steps.get_mut(step_index) else {
        return Err("Invalid step index.".to_string());
    };
    if step.step_type != "depend_on" || step.state != "waiting" {
        return Err("Step is not currently waiting on a workspace dependency.".to_string());
    }
    let Some(mut control) = read_control(dir) else {
        return Err("Autopilot control state is missing.".to_string());
    };
    control.skip_wait_step = Some(step_index);
    write_json_atomic(&run_control_path(dir), &control)?;
    step.wait_summary = Some("Skipping wait…".to_string());
    meta.updated_at = unix_ts_secs();
    write_json_atomic(&run_meta_path(dir), meta)?;
    Ok(json!({ "ok": true, "run": run_to_wire(meta, owner_user_id) }))
}

fn apply_resume_gomind(
    meta: &mut AutopilotRunMeta,
    plan: &mut AutopilotPlan,
    owner_user_id: &str,
    gomind_mcp_url: Option<&str>,
) -> Result<bool, String> {
    let Some(raw_url) = gomind_mcp_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(false);
    };
    let normalized = crate::gomind::normalize_mcp_url(raw_url)
        .ok_or_else(|| "Invalid GoMind MCP configuration.".to_string())?;
    let safe_owner = crate::accounts::sanitize_owner_id(owner_user_id)?;
    let existing_owner = plan.owner_user_id.trim();
    if !existing_owner.is_empty() && existing_owner != safe_owner {
        return Ok(false);
    }
    if existing_owner.is_empty() {
        plan.owner_user_id = safe_owner.clone();
        meta.owner_user_id = Some(safe_owner);
    }
    meta.uses_private_account = true;
    let changed = plan.gomind_mcp_url.as_deref() != Some(normalized.as_str());
    plan.gomind_mcp_url = Some(normalized);
    Ok(changed)
}

pub struct AutopilotResumeRequest {
    pub req_id: String,
    pub owner_user_id: String,
    pub owner_user_name: Option<String>,
    pub run_id: String,
    pub mode: String,
    pub step_index: usize,
    pub expected_attempt: usize,
    pub gomind_mcp_url: Option<String>,
    /// `Some(Some(plan))` enables/updates recovery, `Some(None)` disables it, `None` keeps existing.
    pub recovery_update: Option<Option<AutopilotRecoveryPlan>>,
    pub recovery_account_id: Option<String>,
    pub task_id: Option<String>,
}

fn apply_resume_recovery(
    meta: &mut AutopilotRunMeta,
    plan: &mut AutopilotPlan,
    req: &AutopilotResumeRequest,
) -> Result<bool, String> {
    let mut changed = false;
    if let Some(next_recovery) = &req.recovery_update {
        let normalized = next_recovery
            .as_ref()
            .filter(|r| r.max_attempts > 0)
            .cloned();
        if plan.recovery != normalized {
            plan.recovery = normalized.clone();
            changed = true;
        }
        if let Some(rec) = normalized {
            if let Some(acct) = req
                .recovery_account_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let missing = plan
                    .accounts
                    .get(&rec.harness)
                    .is_none_or(|v| v.trim().is_empty());
                if missing {
                    let safe_owner = crate::accounts::sanitize_owner_id(&req.owner_user_id)?;
                    let existing_owner = plan.owner_user_id.trim();
                    if existing_owner.is_empty() || existing_owner == safe_owner {
                        if existing_owner.is_empty() {
                            plan.owner_user_id = safe_owner.clone();
                            meta.owner_user_id = Some(safe_owner);
                        }
                        meta.uses_private_account = true;
                        plan.accounts.insert(rec.harness, acct.to_owned());
                        changed = true;
                    }
                }
            }
        }
    }
    if plan.task_id.is_none() {
        if let Some(tid) = req
            .task_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            plan.task_id = Some(tid.to_owned());
            changed = true;
        }
    }
    if let Some(name) = crate::sessions::sanitize_user_name(req.owner_user_name.as_deref()) {
        let existing_owner = plan.owner_user_id.trim();
        let same_owner = existing_owner.is_empty()
            || crate::accounts::sanitize_owner_id(&req.owner_user_id)
                .is_ok_and(|safe| existing_owner == safe);
        if same_owner && plan.owner_user_name.as_deref() != Some(name.as_str()) {
            plan.owner_user_name = Some(name);
            changed = true;
        }
    }
    Ok(changed)
}

fn resume_stopped_run(
    accounts: &AccountManager,
    dir: &Path,
    meta: &mut AutopilotRunMeta,
    plan: &mut AutopilotPlan,
    req: &AutopilotResumeRequest,
) -> Result<(), String> {
    if meta.status == "running" || meta.status == "succeeded" {
        return Err("Only a failed or stopped Autopilot run can be resumed.".to_string());
    }
    if has_active_run_on_worktree(&meta.worktree_path, Some(&meta.run_id)) {
        return Err("Another Autopilot run is already active in this workspace.".to_string());
    }
    let gomind_changed = apply_resume_gomind(
        meta,
        plan,
        &req.owner_user_id,
        req.gomind_mcp_url.as_deref(),
    )?;
    let recovery_changed = apply_resume_recovery(meta, plan, req)?;
    let plan_changed = gomind_changed || recovery_changed;
    validate_start_plan(accounts, plan)?;
    depend::check_dependency_cycles(&plan.worktree_path, &plan.steps, Some(&meta.run_id))?;
    // A retry from a downstream failure replaces a passed verification.
    // Reject stale evidence before archiving either attempt.
    if req.mode == "retry"
        && rounds::is_verification(&plan.steps, req.step_index)
        && meta
            .steps
            .get(req.step_index)
            .is_some_and(|step| step.state == "passed")
    {
        rounds::verify_target(plan, meta, req.step_index)?;
    }
    let recheck = (req.mode == "recheck")
        .then(|| Recheck::prepare(meta, req.step_index, req.expected_attempt))
        .transpose()?;
    let start_step = if req.mode == "repair_review" {
        rounds::manual::prepare(meta, plan, req.step_index, req.expected_attempt)?
    } else {
        prepare_resume_steps(meta, &req.mode, req.step_index)?
    };
    if req.mode == "retry" {
        review::refresh_retry_base(plan, &mut meta.steps[start_step])?;
    }
    if plan_changed {
        write_json_atomic(&run_plan_path(dir), plan)?;
    }

    let next_gen = read_control(dir).map_or(1, |c| c.generation.saturating_add(1));
    // The worker waits for the run lock and the committed PID before it starts.
    // A failed spawn leaves the previous run state available for recovery.
    let pid = spawn_detached_worker("autopilot", dir)?;
    write_json_atomic(
        &run_control_path(dir),
        &AutopilotControl {
            cancelled: false,
            start_step,
            generation: next_gen,
            skip_wait_step: None,
            recheck,
        },
    )?;
    meta.status = "running".to_string();
    meta.archived = false;
    meta.current_step_index = Some(start_step);
    meta.pid = Some(pid);
    meta.error = None;
    meta.updated_at = unix_ts_secs();
    write_json_atomic(&run_meta_path(dir), meta)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AutoRecheckTarget {
    pub run_id: String,
    pub step_index: usize,
    pub expected_attempt: usize,
}

/// Validates that `session` can arm an automatic Autopilot recheck once its
/// follow-up turn finishes. Uses a lock-free atomic read so callers holding
/// `Queue::lock` on the agent session cannot invert lock order with Autopilot.
pub(crate) fn resolve_auto_recheck_target(
    session: &crate::sessions::SessionMeta,
    owner_user_id: &str,
) -> Result<AutoRecheckTarget, String> {
    let Some(tag) = session.autopilot.as_ref() else {
        return Err("Auto-recheck is only available on a failed Autopilot skill step.".to_string());
    };
    let dir = run_dir_for(&tag.run_id)?;
    let Some(run) = read_run_meta(&dir) else {
        return Err("Autopilot run not found.".to_string());
    };
    if is_run_read_only_for(&run, owner_user_id) {
        return Err(
            "This Autopilot run uses another user's private account and is read-only for you."
                .to_string(),
        );
    }
    let Some((step_index, expected_attempt)) = recheck::schedulable_step(&run, session) else {
        return Err(
            "Auto-recheck is only available for the failed skill step of a stopped Autopilot run."
                .to_string(),
        );
    };
    Ok(AutoRecheckTarget {
        run_id: run.run_id,
        step_index,
        expected_attempt,
    })
}

/// Starts a detached Autopilot `recheck` after an armed follow-up agent turn
/// finishes cleanly. Callers must not hold the session's `Queue` lock.
pub(crate) fn trigger_auto_recheck(
    target: &AutoRecheckTarget,
    owner_user_id: &str,
    gomind_mcp_url: Option<String>,
) -> Result<(), String> {
    let root = autopilot_root();
    ensure_dir_0700(&root)?;
    let _root_lock = DirLock::lock(&root)?;
    let dir = run_dir_for(&target.run_id)?;
    let _run_lock = DirLock::lock(&dir)?;
    let Some(mut meta) = read_reconciled_run_meta(&dir) else {
        return Err("Autopilot run not found.".to_string());
    };
    let Some(mut plan) = read_plan(&dir) else {
        return Err("Autopilot plan is missing.".to_string());
    };
    if is_run_read_only_for(&meta, owner_user_id) {
        return Err(
            "This Autopilot run uses another user's private account and is read-only for you."
                .to_string(),
        );
    }
    crate::sandbox::check()?;
    let accounts = AccountManager::new();
    let req = AutopilotResumeRequest {
        req_id: String::new(),
        owner_user_id: owner_user_id.to_owned(),
        owner_user_name: None,
        run_id: target.run_id.clone(),
        mode: "recheck".to_string(),
        step_index: target.step_index,
        expected_attempt: target.expected_attempt,
        gomind_mcp_url,
        recovery_update: None,
        recovery_account_id: None,
        task_id: None,
    };
    resume_stopped_run(&accounts, &dir, &mut meta, &mut plan, &req)
}

pub fn handle_autopilot_resume(accounts: Arc<AccountManager>, req: AutopilotResumeRequest) {
    thread::spawn(move || {
        // CLI checks use the login PATH; read it before taking the run locks.
        crate::shell_env::wait();
        let req_id = req.req_id.clone();
        let run = || -> Result<Value, String> {
            let root = autopilot_root();
            ensure_dir_0700(&root)?;
            let _root_lock = DirLock::lock(&root)?;
            let dir = run_dir_for(&req.run_id)?;
            let _run_lock = DirLock::lock(&dir)?;
            let Some(mut meta) = read_reconciled_run_meta(&dir) else {
                return Err("Autopilot run not found.".to_string());
            };
            let Some(mut plan) = read_plan(&dir) else {
                return Err("Autopilot plan is missing.".to_string());
            };
            if is_run_read_only_for(&meta, &req.owner_user_id) {
                return Err(
                    "This Autopilot run uses another user's private account and is read-only for you."
                        .to_string(),
                );
            }
            if req.mode == "skip_wait" {
                return apply_skip_wait(&dir, &mut meta, req.step_index, &req.owner_user_id);
            }
            crate::sandbox::check()?;
            resume_stopped_run(&accounts, &dir, &mut meta, &mut plan, &req)?;
            Ok(json!({ "ok": true, "run": run_to_wire(&meta, &req.owner_user_id) }))
        };
        send_rpc(&req_id, run());
    });
}

pub fn handle_autopilot_archive(req_id: String, owner_user_id: String, run_id: String) {
    thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let dir = run_dir_for(&run_id)?;
            let _run_lock = DirLock::lock(&dir)?;
            let Some(mut meta) = read_reconciled_run_meta(&dir) else {
                return Err("Autopilot run not found.".to_string());
            };
            if is_run_read_only_for(&meta, &owner_user_id) {
                return Err(
                    "This Autopilot run uses another user's private account and is read-only for you."
                        .to_string(),
                );
            }
            if meta.status == "running" {
                return Err("Stop the running Autopilot flow before archiving it.".to_string());
            }
            meta.archived = true;
            meta.updated_at = unix_ts_secs();
            write_json_atomic(&run_meta_path(&dir), &meta)?;
            Ok(json!({ "ok": true, "run": run_to_wire(&meta, &owner_user_id) }))
        };
        send_rpc(&req_id, run());
    });
}

pub fn start_autopilot_sub(
    sub_id: String,
    run_id: String,
    caller_owner_user_id: String,
    stop: Arc<AtomicBool>,
) {
    thread::spawn(move || {
        let dir = match run_dir_for(&run_id) {
            Ok(d) => d,
            Err(e) => {
                send(&json!({ "type": "autopilot_error", "subId": sub_id, "error": e }));
                return;
            }
        };
        let mut last_hash: Option<String> = None;
        while !stop.load(Ordering::SeqCst) && !SHUTDOWN.load(Ordering::SeqCst) {
            let Some(meta) = read_reconciled_run_meta(&dir) else {
                send(&json!({
                    "type": "autopilot_error",
                    "subId": sub_id,
                    "error": "Autopilot run not found on server.",
                }));
                return;
            };
            let wire = run_to_wire(&meta, &caller_owner_user_id);
            let digest = sha256_hex(wire.to_string().as_bytes());
            if last_hash.as_deref() != Some(digest.as_str()) {
                last_hash = Some(digest);
                send(&json!({
                    "type": "autopilot_state",
                    "subId": sub_id,
                    "run": wire,
                }));
            }
            let delay = if meta.status == "running" {
                Duration::from_millis(400)
            } else {
                Duration::from_millis(1200)
            };
            wait_stop(&stop, delay);
        }
    });
}

fn send_rpc(req_id: &str, outcome: Result<Value, String>) {
    match outcome {
        Ok(result) => send(&json!({
            "type": "rpc_result",
            "reqId": req_id,
            "ok": true,
            "result": result,
        })),
        Err(error) => send(&json!({
            "type": "rpc_result",
            "reqId": req_id,
            "ok": false,
            "error": error,
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_meta() -> AutopilotRunMeta {
        let now = unix_ts_secs();
        AutopilotRunMeta {
            run_id: "benri-auto-abcd1234".to_string(),
            flow_id: "ship".to_string(),
            flow_name: "Ship".to_string(),
            worktree_path: "/tmp/wt".to_string(),
            owner_user_id: Some("alice".to_string()),
            uses_private_account: true,
            archived: false,
            status: "failed".to_string(),
            current_step_index: Some(0),
            pid: None,
            context: None,
            error: Some("Step failed".to_string()),
            steps: vec![
                AutopilotStepMeta {
                    models: Default::default(),
                    review_round: None,
                    review_active: Vec::new(),
                    index: 0,
                    step_type: "skill".to_string(),
                    harness: "claude".to_string(),
                    skill: "s1".to_string(),
                    arguments: String::new(),
                    expected_output: None,
                    evaluator_harness: "claude".to_string(),
                    depends_on: Vec::new(),
                    wait_summary: None,
                    state: "failed".to_string(),
                    step_session_id: Some("benri-agent-11111111".to_string()),
                    evaluator_session_id: Some("benri-agent-22222222".to_string()),
                    recovery_session_id: None,
                    recovery_summary: None,
                    recovery_attempts: 0,
                    exit_code: Some(0),
                    verdict_reason: Some("Tests failed".to_string()),
                    needs_input: false,
                    error: Some("Tests failed".to_string()),
                    started_at: Some(now),
                    finished_at: Some(now),
                    attempts: Vec::new(),
                },
                AutopilotStepMeta {
                    models: Default::default(),
                    review_round: None,
                    review_active: Vec::new(),
                    index: 1,
                    step_type: "skill".to_string(),
                    harness: "codex".to_string(),
                    skill: "s2".to_string(),
                    arguments: String::new(),
                    expected_output: None,
                    evaluator_harness: "claude".to_string(),
                    depends_on: Vec::new(),
                    wait_summary: None,
                    state: "skipped".to_string(),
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
                    attempts: Vec::new(),
                },
            ],
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn enforces_cross_owner_read_only_and_resume_transitions() {
        let mut meta = sample_meta();
        assert!(!is_run_read_only_for(&meta, "alice"));
        assert!(is_run_read_only_for(&meta, "bob"));
        assert!(is_run_read_only_for(&meta, ""));

        let retry_idx = prepare_resume_steps(&mut meta, "retry", 0).unwrap();
        assert_eq!(retry_idx, 0);
        assert_eq!(meta.steps[0].state, "pending");
        assert_eq!(meta.steps[0].attempts.len(), 1);
        assert_eq!(
            meta.steps[0].attempts[0].step_session_id.as_deref(),
            Some("benri-agent-11111111")
        );
        assert_eq!(meta.steps[1].state, "pending");

        let cont_idx = prepare_resume_steps(&mut meta, "continue", 0).unwrap();
        assert_eq!(cont_idx, 1);
        assert_eq!(meta.steps[0].state, "bypassed");
        assert_eq!(meta.steps[1].state, "pending");
        assert!(prepare_resume_steps(&mut meta, "continue", 1).is_err());
    }

    #[test]
    fn archives_earlier_passed_and_later_failed_steps_on_back_retry() {
        let mut back = sample_meta();
        back.steps[0].state = "passed".into();
        back.steps[0].step_type = "code_review".into();
        back.steps[1].state = "failed".into();
        back.steps[1].step_session_id = Some("benri-agent-22222222".into());
        back.steps[1].error = Some("HEAD changed".into());
        assert_eq!(prepare_resume_steps(&mut back, "retry", 0).unwrap(), 0);
        assert_eq!(back.steps[0].attempts.len(), 1);
        assert_eq!(back.steps[0].attempts[0].outcome, "passed");
        assert_eq!(back.steps[1].attempts.len(), 1);
        assert_eq!(back.steps[1].attempts[0].outcome, "failed");
        assert_eq!(back.steps[1].state, "pending");
    }

    #[test]
    fn updates_gomind_mcp_url_on_resume_only_for_matching_owner() {
        let mut meta = sample_meta();
        let mut plan: AutopilotPlan = serde_json::from_value(json!({
            "runId": meta.run_id,
            "flowId": meta.flow_id,
            "flowName": meta.flow_name,
            "repoRoot": "/tmp/repo",
            "worktreePath": meta.worktree_path,
            "ownerUserId": "alice",
            "steps": [],
        }))
        .unwrap();
        assert!(apply_resume_gomind(
            &mut meta,
            &mut plan,
            "alice",
            Some("HTTPS://Dev.MCP.GomindDB.com/")
        )
        .unwrap());
        assert_eq!(
            plan.gomind_mcp_url.as_deref(),
            Some("https://dev.mcp.gominddb.com")
        );
        // Different owner must not overwrite the plan's GoMind URL.
        assert!(!apply_resume_gomind(
            &mut meta,
            &mut plan,
            "bob",
            Some("https://other.gominddb.com")
        )
        .unwrap());
        assert_eq!(
            plan.gomind_mcp_url.as_deref(),
            Some("https://dev.mcp.gominddb.com")
        );
    }

    #[test]
    fn updates_recovery_plan_and_task_id_on_resume() {
        let mut meta = sample_meta();
        let mut plan: AutopilotPlan = serde_json::from_value(json!({
            "runId": meta.run_id,
            "flowId": meta.flow_id,
            "flowName": meta.flow_name,
            "repoRoot": "/tmp/repo",
            "worktreePath": meta.worktree_path,
            "ownerUserId": "alice",
            "steps": [],
        }))
        .unwrap();
        let enable = AutopilotResumeRequest {
            req_id: String::new(),
            owner_user_id: "alice".into(),
            owner_user_name: Some("Alice".into()),
            run_id: meta.run_id.clone(),
            mode: "retry".into(),
            step_index: 0,
            expected_attempt: 0,
            gomind_mcp_url: None,
            recovery_update: Some(Some(AutopilotRecoveryPlan {
                harness: "codex".into(),
                settings: Default::default(),
                max_attempts: 2,
            })),
            recovery_account_id: Some("acct-codex".into()),
            task_id: Some("GO-148".into()),
        };
        assert!(apply_resume_recovery(&mut meta, &mut plan, &enable).unwrap());
        assert_eq!(plan.recovery.as_ref().map(|r| r.max_attempts), Some(2));
        assert_eq!(
            plan.accounts.get("codex").map(String::as_str),
            Some("acct-codex")
        );
        assert_eq!(plan.task_id.as_deref(), Some("GO-148"));
        assert_eq!(plan.owner_user_name.as_deref(), Some("Alice"));

        // Explicit None disables recovery while keeping task_id.
        let disable = AutopilotResumeRequest {
            recovery_update: Some(None),
            recovery_account_id: None,
            task_id: None,
            ..enable
        };
        assert!(apply_resume_recovery(&mut meta, &mut plan, &disable).unwrap());
        assert!(plan.recovery.is_none());
        assert_eq!(plan.task_id.as_deref(), Some("GO-148"));
        assert_eq!(plan.owner_user_name.as_deref(), Some("Alice"));
    }

    #[test]
    fn schedulable_step_checks_failed_skill_step_identity() {
        let mut run = sample_meta();
        let mut session = crate::sessions::SessionMeta {
            id: "benri-agent-11111111".to_string(),
            kind: "agent".to_string(),
            provider: Some("claude".to_string()),
            owner_user_id: Some("alice".to_string()),
            owner_user_name: Some("Alice".to_string()),
            account_id: None,
            title: "Step".to_string(),
            worktree_path: run.worktree_path.clone(),
            command: None,
            provider_session_id: None,
            turn_id: None,
            state: "done".to_string(),
            pid: None,
            exit_code: Some(0),
            last_prompt: None,
            last_reply: None,
            chat: None,
            rate_limit: None,
            autopilot: Some(crate::sessions::AgentAutopilotTag {
                settings: Default::default(),
                run_id: run.run_id.clone(),
                flow_id: run.flow_id.clone(),
                step_index: 0,
                attempt: 1,
                role: "step".to_string(),
            }),
            project_chat: false,
            system_prompt: None,
            gomind_mcp_url: None,
            autopilot_env_repo: None,
            archived: false,
            created_at: 1.0,
            updated_at: 2.0,
        };
        // Eligible when idle/done, working, or exited.
        assert_eq!(recheck::schedulable_step(&run, &session), Some((0, 1)));
        session.state = "working".to_string();
        assert_eq!(recheck::schedulable_step(&run, &session), Some((0, 1)));
        session.state = "exited".to_string();
        session.exit_code = Some(1);
        assert_eq!(recheck::schedulable_step(&run, &session), Some((0, 1)));

        // Rejects evaluator role, archived session, wrong owner, or code_review step.
        session.autopilot.as_mut().unwrap().role = "evaluator".to_string();
        assert_eq!(recheck::schedulable_step(&run, &session), None);
        session.autopilot.as_mut().unwrap().role = "step".to_string();
        session.archived = true;
        assert_eq!(recheck::schedulable_step(&run, &session), None);
        session.archived = false;
        session.owner_user_id = Some("bob".to_string());
        assert_eq!(recheck::schedulable_step(&run, &session), None);
        session.owner_user_id = Some("alice".to_string());

        run.steps[0].step_type = "code_review".to_string();
        assert_eq!(recheck::schedulable_step(&run, &session), None);
        run.steps[0].step_type = "skill".to_string();
        run.status = "running".to_string();
        assert_eq!(recheck::schedulable_step(&run, &session), None);
    }
}
