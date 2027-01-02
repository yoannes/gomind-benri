//! Only the foreground supervisor signals its own unreaped process group.
//! Other processes request cancellation in the member's registry. A locked
//! file proves the supervisor is alive without trusting a PID from disk.
mod desktop;
mod lease;
mod test_results;
use super::{
    args::{valid_job_id, Launch},
    context::Scope,
    playwright::{Monitor, Report},
    Error, Result,
};
use crate::protocol::{random_hex, sha256_hex, unix_ts_secs};
use crate::sessions::{write_json_atomic, AgentAutopilotTag};
pub(crate) use desktop::{busy, handle, subscribe};
pub(super) use lease::Lease;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::TryLockError;
use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
pub(crate) use test_results::TestResults;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    playwright: Option<Report>,
}

impl Job {
    fn active(&self) -> bool {
        matches!(self.status.as_str(), "queued" | "running" | "stopping")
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    test_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tested_head: Option<String>,
    #[serde(default)]
    probe: bool,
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

    fn check_resource_ancestors(&mut self, scope: &Scope) -> Result<()> {
        // A child waiting on its own ancestor would deadlock a one-slot host.
        let mut next = scope.parent_job.clone();
        for _ in 0..MAX_ACTIVE {
            let Some(id) = next else { return Ok(()) };
            self.require_parent(scope, &id)?;
            let parent = &self.get(&id)?.job;
            if parent.playwright.is_some() {
                return Err(Error::NestedResource);
            }
            next = parent.parent_job_id.clone();
        }
        Err(Error::Storage)
    }

    fn reserve(
        &mut self,
        scope: &Scope,
        launch: &Launch,
        monitor: Option<Monitor>,
    ) -> Result<Lease> {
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
        let fingerprint = match launch.check {
            Some(check) => serde_json::to_vec(&(check, fingerprint))?,
            None => fingerprint,
        };
        // Preserve the pre-queue digest for existing untagged requests.
        let digest = if launch.playwright {
            sha256_hex(&[b"playwright:".as_slice(), &fingerprint].concat())
        } else {
            sha256_hex(&fingerprint)
        };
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
        if monitor.is_some() {
            self.check_resource_ancestors(scope)?;
        }
        let test_key = test_results::key(scope, launch)?;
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
            monitor,
            test_workspace: test_key.is_some().then(|| scope.workspace.clone()),
            start_head: None,
        };
        let job = Job {
            job_id: id,
            title: launch.title.clone(),
            worktree_path: scope.workspace.clone(),
            session_id: scope.session.clone(),
            parent_job_id: scope.parent_job.clone(),
            autopilot: scope.tag.clone(),
            status: if launch.playwright {
                "queued"
            } else {
                "running"
            }
            .into(),
            playwright: lease.monitor.as_ref().map(|m| m.report.clone()),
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
            test_key,
            probe: launch.check == Some(false),
            tested_head: None,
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

    /// Newest first. The session alone cannot identify a particular attempt.
    fn attempt_records(
        &self,
        run: &crate::autopilot::AutopilotRunMeta,
        step: usize,
        attempt: u32,
        session: &str,
    ) -> Option<Vec<&Record>> {
        let owner = run.owner_user_id.as_deref().unwrap_or_default();
        let jobs = self.0.as_ref()?.iter().rev().filter_map(|record| {
            let job = &record.job;
            let tag = job.autopilot.as_ref()?;
            (record.owner == owner
                && job.worktree_path == run.worktree_path
                && job.session_id.as_deref() == Some(session)
                && tag.run_id == run.run_id
                && tag.flow_id == run.flow_id
                && tag.step_index == step
                && tag.attempt == attempt
                && tag.role == "step")
                .then_some(record)
        });
        Some(jobs.collect())
    }

    pub(crate) fn passed_titles(
        &self,
        run: &crate::autopilot::AutopilotRunMeta,
        step: usize,
        attempt: &crate::autopilot::AutopilotStepAttempt,
    ) -> Option<Vec<&str>> {
        let jobs = self.attempt_records(
            run,
            step,
            attempt.attempt,
            attempt.step_session_id.as_deref()?,
        )?;
        Some(
            jobs.into_iter()
                .map(|r| &r.job)
                .filter(|job| job.status == "succeeded" && job.exit_code == Some(0))
                .take(12)
                .map(|job| job.title.as_str())
                .collect(),
        )
    }

    /// Keep recent failures first. Never forward command arguments, IDs or raw errors.
    pub(crate) fn outcomes(
        &self,
        run: &crate::autopilot::AutopilotRunMeta,
        step: usize,
        attempt: u32,
        session: &str,
    ) -> Option<Vec<Value>> {
        let mut jobs = self.attempt_records(run, step, attempt, session)?;
        jobs.sort_by_key(|r| r.job.status == "succeeded");
        Some(
            jobs.into_iter()
                .take(12)
                .map(|r| &r.job)
                .map(|job| {
                    let mut outcome = json!({
                        "title": &job.title[..job.title.floor_char_boundary(120)],
                        "status": &job.status[..job.status.floor_char_boundary(16)],
                        "exitCode": job.exit_code,
                        "seconds": job.finished_at.map(|end| (end - job.started_at).round())
                    });
                    if let Some(report) = &job.playwright {
                        outcome["seconds"] = json!(report.run_ms.map(|ms| ms / 1000));
                        outcome["playwright"] = json!(report);
                    }
                    outcome
                })
                .collect(),
        )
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
        let mut failed = record.clone();
        failed["test_key"] = json!("fixture-check");
        failed["job"]["status"] = json!("failed");
        failed["job"]["title"] = json!("dashboard");
        failed["job"]["exitCode"] = json!(1);
        failed["job"]["finishedAt"] = json!(108.1);
        failed["job"]["reason"] = json!("private output");
        let mut all = vec![failed, record.clone()];
        for (key, other) in [
            ("/owner", json!("someone-else")),
            ("/job/worktreePath", json!("other")),
            ("/job/sessionId", json!("unrelated")),
            ("/job/autopilot/attempt", json!(1)),
            ("/job/autopilot/stepIndex", json!(4)),
            ("/job/autopilot/runId", json!("other")),
            ("/job/autopilot/flowId", json!("other")),
            ("/job/autopilot/role", json!("evaluator")),
        ] {
            let mut unrelated = record.clone();
            *unrelated.pointer_mut(key).unwrap() = other;
            unrelated["job"]["title"] = json!("private");
            unrelated["test_key"] = json!("fixture-check");
            all.push(unrelated);
        }
        let snapshot = Snapshot(Some(serde_json::from_value(json!(all)).unwrap()));
        let failures = snapshot.test_failures(&run, 3, 2, "session").unwrap();
        assert_eq!(failures.len(), 1);
        assert!(failures[0].contains("dashboard") && !failures[0].contains("private"));
        assert_eq!(
            snapshot.passed_titles(&run, 3, &attempt).unwrap(),
            ["API checks"]
        );
        assert_eq!(
            snapshot.outcomes(&run, 3, 2, "session").unwrap(),
            [
                json!({"title":"dashboard","status":"failed","exitCode":1,"seconds":107.0}),
                json!({"title":"API checks","status":"succeeded","exitCode":0,"seconds":null}),
            ]
        );
    }
}
