//! Advisory, per-attempt snapshots. The run worker remains the sole owner
//! of step outcomes. A new attempt always has a new step session ID.
use super::{args::Update, context::Scope, jobs, Error, Result};
use crate::autopilot::{self, AutopilotRunMeta, DirLock};
use crate::protocol::unix_ts_secs;
use crate::sessions::{is_benri_agent_id, write_json_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stage {
    sequence: u64,
    updated_at: f64,
    #[serde(flatten)]
    update: Update,
}

fn path(dir: &Path, session: &str) -> Result<PathBuf> {
    if !is_benri_agent_id(session) {
        return Err(Error::Invalid);
    }
    Ok(dir.join(format!("progress-{session}.json")))
}

fn read(file: &Path) -> Result<Vec<Stage>> {
    match fs::read(file) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Ok(bytes) if bytes.len() <= 65536 => {
            let stages: Vec<Stage> = serde_json::from_slice(&bytes)?;
            if stages.len() > 32 || stages.iter().any(|s| !s.update.valid()) {
                return Err(Error::Storage);
            }
            Ok(stages)
        }
        _ => Err(Error::Storage),
    }
}

pub(super) fn record(scope: &Scope, update: Update) -> Result<Value> {
    let tag = scope.tag.as_ref().ok_or(Error::NoRun)?;
    let dir = autopilot::run_dir_for(&tag.run_id).map_err(|_| Error::Stale)?;
    let _lock = DirLock::lock(&dir).map_err(|_| Error::Storage)?;
    // Serialize with stop and retry, then validate the original session again.
    scope.active()?;
    if let Some(parent) = &scope.parent_job {
        jobs::check_parent(scope, parent)?;
    }
    let file = path(&dir, scope.session.as_deref().ok_or(Error::Stale)?)?;
    let mut stages = read(&file)?;
    let sequence = stages.last().map_or(1, |s| s.sequence.saturating_add(1));
    stages.retain(|s| s.update.stage != update.stage);
    if stages.len() >= 32 {
        return Err(Error::Busy);
    }
    stages.push(Stage {
        sequence,
        updated_at: unix_ts_secs(),
        update,
    });
    write_json_atomic(&file, &stages).map_err(|_| Error::Storage)?;
    Ok(json!({"autopilot":tag,"sequence":sequence}))
}

fn snapshot(dir: &Path, id: &str) -> Value {
    match path(dir, id).and_then(|p| read(&p)) {
        Ok(stages) => json!(stages),
        Err(_) => Value::Null,
    }
}

pub(crate) fn enrich(meta: &AutopilotRunMeta, owner: &str, wire: &mut Value) {
    if meta.owner_user_id.as_deref().unwrap_or("") != owner || crate::shared::revoked() {
        return;
    }
    let Ok(dir) = autopilot::run_dir_for(&meta.run_id) else {
        return;
    };
    let history = jobs::Snapshot::load();
    for (index, step) in meta.steps.iter().enumerate() {
        let Some(id) = &step.step_session_id else {
            continue;
        };
        let target = &mut wire["steps"][index];
        target["progress"] = snapshot(&dir, id);
        target["jobs"] = history.for_session(owner, id);
    }
}

pub(super) fn status(scope: &Scope, id: Option<&str>) -> Result<Value> {
    let bound = scope.tag.as_ref().map(|t| t.run_id.as_str());
    let id = id.or(bound).ok_or(Error::NoRun)?;
    if bound.is_some_and(|t| t != id) {
        return Err(Error::Denied);
    }
    let dir = autopilot::run_dir_for(id).map_err(|_| Error::Invalid)?;
    let meta = autopilot::read_run_meta(&dir).ok_or(Error::NotFound)?;
    if meta.run_id != id
        || meta.owner_user_id.as_deref().unwrap_or("") != scope.owner
        || meta.worktree_path != scope.workspace
    {
        return Err(Error::NotFound);
    }
    let meta = autopilot::read_reconciled_run_meta(&dir).ok_or(Error::NotFound)?;
    let steps: Vec<_> = meta
        .steps
        .iter()
        .map(|step| {
            let progress = step.step_session_id.as_ref().map(|s| snapshot(&dir, s));
            json!({"stepIndex":step.index,"stepType":step.step_type,"skill":step.skill,"state":step.state,
            "reviewRound":step.review_round,
            "waitSummary":step.wait_summary,
            "attempt":step.attempts.len()+1,"sessionId":step.step_session_id,
            "progress":progress,"needsInput":step.needs_input,"exitCode":step.exit_code})
        })
        .collect();
    Ok(
        json!({"runId":meta.run_id,"flowId":meta.flow_id,"flowName":meta.flow_name,
        "status":meta.status,"currentStepIndex":meta.current_step_index,"steps":steps,
        "autopilot":scope.tag,"jobs":jobs::list(scope,Some(id))?["jobs"]}),
    )
}

// An ordinary terminal can find a run to inspect, but never attaches writes
// to a workspace's latest run. A step sees only its own run.
pub(super) fn runs(scope: &Scope) -> Result<Value> {
    let root = autopilot::autopilot_root();
    if !root.try_exists()? {
        return Ok(json!({"runs":[]}));
    }
    let mut runs = Vec::new();
    for file in fs::read_dir(root)? {
        let file = file?;
        let id = file.file_name();
        let Some(id) = id.to_str().filter(|s| autopilot::is_autopilot_run_id(s)) else {
            continue;
        };
        if !file.file_type()?.is_dir() || scope.tag.as_ref().is_some_and(|t| t.run_id != id) {
            continue;
        }
        let Some(meta) = autopilot::read_run_meta(&file.path()) else {
            continue;
        };
        if meta.archived
            || meta.run_id != id
            || meta.owner_user_id.as_deref().unwrap_or("") != scope.owner
            || meta.worktree_path != scope.workspace
        {
            continue;
        }
        runs.push((meta.updated_at,json!({"runId":id,"flowId":meta.flow_id,"flowName":meta.flow_name,
            "status":meta.status,"currentStepIndex":meta.current_step_index,"updatedAt":meta.updated_at})));
    }
    runs.sort_by(|a, b| b.0.total_cmp(&a.0));
    Ok(json!({"runs":runs.into_iter().take(100).map(|(_,v)|v).collect::<Vec<_>>()}))
}
