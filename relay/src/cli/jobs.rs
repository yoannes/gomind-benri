//! Only the foreground supervisor signals its own unreaped process group.
//! Other processes request cancellation in the member's registry. A locked
//! file proves the supervisor is alive without trusting a PID from disk.
mod desktop;
use super::{
    args::{valid_job_id, Launch},
    context::Scope,
    Error, Result,
};
use crate::protocol::{random_hex, sha256_hex, unix_ts_secs};
use crate::sessions::{write_json_atomic, AgentAutopilotTag};
pub(crate) use desktop::{busy, handle, subscribe};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::TryLockError;
use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;

const MAX_ACTIVE: usize = 64;
const HISTORY: usize = 256;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Job {
    job_id: String,
    title: String,
    worktree_path: String,
    session_id: Option<String>,
    parent_job_id: Option<String>,
    autopilot: Option<AgentAutopilotTag>,
    status: String,
    started_at: f64,
    finished_at: Option<f64>,
    exit_code: Option<i32>,
    signal: Option<i32>,
    reason: Option<String>,
}

impl Job {
    fn active(&self) -> bool {
        self.status == "running" || self.status == "stopping"
    }
    // A supervisor can observe the stop without reading the whole history
    // on every heartbeat. This file stays locked until the group is reaped.
    fn request_stop(&mut self) -> Result<()> {
        OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(root().join(&self.job_id))?
            .set_len(1)?;
        self.status = "stopping".into();
        Ok(())
    }
    fn finish(&mut self, state: &str, reason: Option<&str>) {
        self.status = state.into();
        self.finished_at = Some(unix_ts_secs());
        self.reason = reason.map(String::from);
    }
}

#[derive(Serialize, Deserialize)]
struct Record {
    owner: String,
    request: String,
    digest: String,
    job: Job,
}

impl Record {
    fn visible(&self, scope: &Scope) -> bool {
        self.owner == scope.owner
            && self.job.worktree_path == scope.workspace
            && (scope.tag.is_none()
                || (self.job.autopilot == scope.tag && self.job.session_id == scope.session))
    }

    fn belongs(&self, owner: &str, session: &str) -> bool {
        self.job.session_id.as_deref() == Some(session)
            && (self.owner == owner || (self.owner.is_empty() && crate::shared::owner().is_none()))
    }
}

fn request_key(scope: &Scope, request_id: &str) -> Result<String> {
    let key = serde_json::to_vec(&(&scope.owner, &scope.project, request_id))?;
    Ok(sha256_hex(&key))
}

fn root() -> PathBuf {
    crate::shared::storage("jobs")
}

fn alive(base: &Path, id: &str) -> Result<bool> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(base.join(id))
    {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    match file.try_lock() {
        Ok(()) => Ok(false),
        Err(TryLockError::WouldBlock) => Ok(true),
        Err(TryLockError::Error(e)) => Err(e.into()),
    }
}

struct Registry {
    _guard: File,
    path: PathBuf,
    records: Vec<Record>,
}

impl Registry {
    fn open(base: &Path) -> Result<Self> {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(base)?;
        let guard = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(base)?;
        guard.lock()?;
        let path = base.join("state.json");
        let records = match fs::read(&path) {
            Ok(data) if data.len() <= 8 * 1024 * 1024 => serde_json::from_slice(&data)?,
            Err(e) if e.kind() == ErrorKind::NotFound => Vec::new(),
            _ => return Err(Error::Storage),
        };
        let mut reg = Self {
            _guard: guard,
            path,
            records,
        };
        let mut changed = false;
        for record in &mut reg.records {
            let j = &mut record.job;
            if !valid_job_id(&j.job_id) {
                return Err(Error::Storage);
            }
            if j.active() && !alive(base, &j.job_id)? {
                j.finish("interrupted", Some("Supervisor exited"));
                let _ = fs::remove_file(base.join(&j.job_id));
                changed = true;
            }
        }
        if changed {
            reg.save()?;
        }
        Ok(reg)
    }

    fn save(&self) -> Result<()> {
        write_json_atomic(&self.path, &self.records).map_err(|_| Error::Storage)
    }

    fn get(&mut self, id: &str) -> Result<&mut Record> {
        self.records
            .iter_mut()
            .find(|r| r.job.job_id == id)
            .ok_or(Error::NotFound)
    }

    fn stop(&mut self, id: &str) -> Result<()> {
        if !self.get(id)?.job.active() {
            return Ok(());
        }
        let mut ids = vec![id.to_string()];
        // Children are registered after their parents. Include descendants
        // even if a child is already stopping.
        for record in &mut self.records {
            let job = &mut record.job;
            if job.parent_job_id.as_ref().is_some_and(|p| ids.contains(p)) {
                ids.push(job.job_id.clone());
            }
            if job.active() && ids.contains(&job.job_id) {
                job.request_stop()?;
            }
        }
        self.save()
    }

    fn reserve(&mut self, scope: &Scope, launch: &Launch) -> Result<Lease> {
        scope.active_job()?;
        if let Some(id) = &scope.parent_job {
            self.require_parent(scope, id)?;
        }
        let request = request_key(scope, &launch.request_id)?;
        let id = format!("benri-job-{}", random_hex(16));
        let fingerprint = serde_json::to_vec(&(
            &scope.session,
            &scope.workspace,
            &scope.tag,
            &scope.parent_job,
            &launch.title,
            &launch.argv,
        ))?;
        let digest = sha256_hex(&fingerprint);
        if let Some(existing) = self.records.iter().find(|r| r.request == request) {
            return Err(if existing.digest == digest {
                Error::Duplicate
            } else {
                Error::Conflict
            });
        }
        if self.records.iter().filter(|r| r.job.active()).count() >= MAX_ACTIVE {
            return Err(Error::Busy);
        }
        let file = root().join(&id);
        let lock = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&file)?;
        lock.lock()?;
        let lease = Lease {
            id: id.clone(),
            lock,
            file,
        };
        let job = Job {
            job_id: id,
            title: launch.title.clone(),
            worktree_path: scope.workspace.clone(),
            session_id: scope.session.clone(),
            parent_job_id: scope.parent_job.clone(),
            autopilot: scope.tag.clone(),
            status: "running".into(),
            started_at: unix_ts_secs(),
            finished_at: None,
            exit_code: None,
            signal: None,
            reason: None,
        };
        self.records.push(Record {
            owner: scope.owner.clone(),
            request,
            digest,
            job,
        });
        while self.records.len() > HISTORY + MAX_ACTIVE {
            let Some(index) = self.records.iter().position(|r| !r.job.active()) else {
                break;
            };
            self.records.remove(index);
        }
        self.save()?;
        Ok(lease)
    }

    fn require_parent(&mut self, scope: &Scope, id: &str) -> Result<()> {
        let parent = self.get(id)?;
        if !parent.visible(scope) || parent.job.status != "running" {
            return Err(Error::Stale);
        }
        Ok(())
    }
}

pub(super) struct Lease {
    pub id: String,
    lock: File,
    file: PathBuf,
}

impl Drop for Lease {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.file);
    }
}

impl Lease {
    pub fn reserve(scope: &Scope, launch: &Launch) -> Result<Self> {
        Registry::open(&root())?.reserve(scope, launch)
    }
    pub fn running(&self, scope: &Scope) -> bool {
        self.lock.metadata().is_ok_and(|m| m.len() == 0)
            && scope
                .parent_job
                .as_ref()
                .is_none_or(|id| alive(&root(), id).unwrap_or(false))
    }

    pub fn start(
        &self,
        scope: &Scope,
        cmd: &mut std::process::Command,
    ) -> Result<std::io::Result<std::process::Child>> {
        // Always lock the run before the job registry, like stop and progress.
        // A stop between reservation and spawn must prevent the launch.
        let _run = scope.lock_run()?;
        let mut reg = Registry::open(&root())?;
        scope.active_job()?;
        if let Some(parent) = &scope.parent_job {
            reg.require_parent(scope, parent)?;
        }
        if reg.get(&self.id)?.job.status != "running" || !self.running(scope) {
            return Err(Error::Stale);
        }
        Ok(cmd.spawn())
    }

    pub fn finish(&self, status: Option<ExitStatus>, cancel: Option<&str>) -> Result<()> {
        let mut reg = Registry::open(&root())?;
        let job = &mut reg.get(&self.id)?.job;
        job.exit_code = status.and_then(|s| s.code());
        job.signal = status.and_then(|s| s.signal());
        let state = if cancel.is_some() || job.status == "stopping" {
            "cancelled"
        } else if status.is_some_and(|s| s.success()) {
            "succeeded"
        } else {
            "failed"
        };
        job.finish(state, cancel);
        reg.save()
    }
}

pub(super) fn check_parent(scope: &Scope, id: &str) -> Result<()> {
    Registry::open(&root())?.require_parent(scope, id)
}

pub(super) fn list(scope: &Scope, run: Option<&str>) -> Result<Value> {
    let reg = Registry::open(&root())?;
    let jobs: Vec<_> = reg
        .records
        .iter()
        .filter(|r| r.visible(scope))
        .map(|r| &r.job)
        .filter(|j| run.is_none_or(|id| j.autopilot.as_ref().is_some_and(|t| t.run_id == id)))
        .collect();
    Ok(json!({"jobs":jobs}))
}

pub(super) fn lookup(scope: &Scope, key: &str) -> Result<Value> {
    let request = request_key(scope, key)?;
    let reg = Registry::open(&root())?;
    let record = reg
        .records
        .iter()
        .find(|r| r.request == request && r.visible(scope))
        .ok_or(Error::NotFound)?;
    Ok(json!({"job":record.job}))
}

pub(super) fn single(scope: &Scope, id: &str, stop: bool) -> Result<Value> {
    let mut reg = Registry::open(&root())?;
    if !reg.get(id)?.visible(scope) {
        return Err(Error::NotFound);
    }
    if stop {
        reg.stop(id)?
    }
    Ok(json!({"job":reg.get(id)?.job}))
}

// Load one consistent snapshot for all steps in an inspector. Release the
// registry lock before reading any progress files or writing to the client.
#[derive(Default)]
pub(crate) struct Snapshot(Option<Vec<Record>>);

impl Snapshot {
    pub fn load() -> Self {
        Self(match root().try_exists() {
            Ok(false) => Some(Vec::new()),
            Ok(true) => Registry::open(&root()).ok().map(|r| r.records),
            Err(_) => None,
        })
    }

    pub(super) fn for_session(&self, owner: &str, session: &str) -> Value {
        let Some(records) = &self.0 else {
            return Value::Null;
        };
        let jobs: Vec<_> = records
            .iter()
            .filter(|r| r.belongs(owner, session))
            .map(|r| &r.job)
            .collect();
        json!(jobs)
    }

    /// Historical evidence only. A matching session alone cannot attribute a
    /// job to a particular verification attempt (rechecks reuse sessions).
    pub(crate) fn passed_titles(
        &self,
        run: &crate::autopilot::AutopilotRunMeta,
        step: usize,
        attempt: &crate::autopilot::AutopilotStepAttempt,
    ) -> Option<Vec<&str>> {
        let session = attempt.step_session_id.as_ref()?;
        let owner = run.owner_user_id.as_deref().unwrap_or_default();
        let titles = self.0.as_ref()?.iter().rev().filter_map(|record| {
            let job = &record.job;
            let tag = job.autopilot.as_ref()?;
            (record.owner == owner
                && job.worktree_path == run.worktree_path
                && job.session_id.as_ref() == Some(session)
                && tag.run_id == run.run_id
                && tag.flow_id == run.flow_id
                && tag.step_index == step
                && tag.attempt == attempt.attempt
                && tag.role == "step"
                && job.status == "succeeded"
                && job.exit_code == Some(0))
            .then_some(job.title.as_str())
        });
        Some(titles.take(12).collect())
    }
}

fn session_jobs(owner: &str, session: &str) -> Value {
    Snapshot::load().for_session(owner, session)
}

pub(crate) fn active_paths(base: &Path) -> std::result::Result<Vec<String>, String> {
    if !base
        .try_exists()
        .map_err(|_| "Cannot verify job activity.")?
    {
        return Ok(Vec::new());
    }
    let reg = Registry::open(base).map_err(|_| "Cannot verify job activity.")?;
    Ok(reg
        .records
        .into_iter()
        .filter(|r| r.job.active())
        .map(|r| r.job.worktree_path)
        .collect())
}

pub(crate) fn stop_session_jobs(session: &str) -> std::result::Result<(), String> {
    if !root().exists() {
        return Ok(());
    }
    let mut reg = Registry::open(&root()).map_err(|_| "Could not verify running jobs.")?;
    let mut changed = false;
    for r in &mut reg.records {
        if r.job.active() && r.job.session_id.as_deref() == Some(session) {
            changed = true;
            r.job
                .request_stop()
                .map_err(|_| "Could not request job stop.")?;
        }
    }
    if changed {
        reg.save().map_err(|_| "Could not stop running jobs.")?;
    }
    Ok(())
}

pub(crate) fn clear_session(session: &str) -> std::result::Result<(), String> {
    if !root()
        .try_exists()
        .map_err(|_| "Cannot check job history.")?
    {
        return Ok(());
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        let mut reg = Registry::open(&root()).map_err(|_| "Cannot read job history.")?;
        if !reg
            .records
            .iter()
            .any(|r| r.job.session_id.as_deref() == Some(session) && r.job.active())
        {
            let before = reg.records.len();
            reg.records
                .retain(|r| r.job.session_id.as_deref() != Some(session));
            if reg.records.len() != before {
                reg.save().map_err(|_| "Could not remove job history.")?;
            }
            return Ok(());
        }
        drop(reg);
        if std::time::Instant::now() >= deadline {
            return Err("Jobs are still stopping. Try deleting the session again.".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(80));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::autopilot::{AutopilotRunMeta, AutopilotStepAttempt};

    #[test]
    fn review_evidence_requires_the_exact_owner_run_and_successful_step_attempt() {
        let run: AutopilotRunMeta = serde_json::from_value(json!({
            "runId":"run","flowId":"review","flowName":"Review","worktreePath":"worktree",
            "ownerUserId":"owner","status":"running","createdAt":0,"updatedAt":1,"steps":[]
        }))
        .unwrap();
        let attempt: AutopilotStepAttempt = serde_json::from_value(json!({
            "stepSessionId":"session","attempt":2,"outcome":"failed"
        }))
        .unwrap();
        let record = json!({"owner":"owner","request":"req","digest":"digest","job":{
            "jobId":"job","sessionId":"session","worktreePath":"worktree","title":"API checks",
            "status":"succeeded","exitCode":0,"startedAt":1,
            "autopilot":{"runId":"run","flowId":"review","role":"step","stepIndex":3,"attempt":2}
        }});
        let mut all = vec![record.clone()];
        for (key, other) in [
            ("/owner", json!("someone-else")),
            ("/job/worktreePath", json!("other")),
            ("/job/sessionId", json!("unrelated")),
            ("/job/status", json!("failed")),
            ("/job/autopilot/attempt", json!(1)),
            ("/job/autopilot/stepIndex", json!(4)),
            ("/job/autopilot/runId", json!("other")),
            ("/job/autopilot/role", json!("evaluator")),
        ] {
            let mut unrelated = record.clone();
            *unrelated.pointer_mut(key).unwrap() = other;
            unrelated["job"]["title"] = json!("private");
            all.push(unrelated);
        }
        let snapshot = Snapshot(Some(serde_json::from_value(json!(all)).unwrap()));
        assert_eq!(
            snapshot.passed_titles(&run, 3, &attempt).unwrap(),
            ["API checks"]
        );
    }
}
