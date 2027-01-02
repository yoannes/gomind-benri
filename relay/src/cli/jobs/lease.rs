use super::{alive, root, Error, Launch, Monitor, Registry, Result, Scope};
use crate::protocol::unix_ts_secs;
use std::fs::{self, File};
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::ExitStatus;

pub(in crate::cli) struct Lease {
    pub id: String,
    pub(super) lock: File,
    pub(super) file: PathBuf,
    pub(super) monitor: Option<Monitor>,
    pub(super) test_workspace: Option<String>,
    pub(super) start_head: Option<String>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.file);
    }
}

impl Lease {
    pub fn reserve(scope: &Scope, launch: &Launch) -> Result<Self> {
        let monitor = launch.playwright.then(Monitor::join).transpose()?;
        let mut lease = Registry::open(&root())?.reserve(scope, launch, monitor)?;
        if let Some(monitor) = &mut lease.monitor {
            monitor.queued(&lease.id);
        }
        Ok(lease)
    }

    pub fn running(&self, scope: &Scope) -> bool {
        self.lock.metadata().is_ok_and(|m| m.len() == 0)
            && scope
                .parent_job
                .as_ref()
                .is_none_or(|id| alive(&root(), id).unwrap_or(false))
    }

    fn publish(&self) -> Result<()> {
        let Some(monitor) = &self.monitor else {
            return Ok(());
        };
        let mut reg = Registry::open(&root())?;
        let job = &mut reg.get(&self.id)?.job;
        job.playwright = Some(monitor.report.clone());
        reg.save()
    }

    pub fn admitted(&mut self) -> Result<bool> {
        let Some(monitor) = &mut self.monitor else {
            return Ok(true);
        };
        let before = (monitor.report.position, monitor.report.limit);
        if monitor.admitted()? {
            return Ok(true);
        }
        if monitor.waiting(&self.id) || before != (monitor.report.position, monitor.report.limit) {
            self.publish()?;
        }
        Ok(false)
    }

    pub fn sample(&mut self) {
        if self.monitor.as_mut().is_some_and(|m| m.tick(&self.id)) {
            // The next sample and final write retry publishing the snapshot.
            let _ = self.publish();
        }
    }

    pub fn start(
        &mut self,
        scope: &Scope,
        cmd: &mut std::process::Command,
    ) -> Result<std::io::Result<std::process::Child>> {
        // Snapshot outside both locks, after waiting in the Playwright queue.
        self.start_head = self
            .test_workspace
            .as_deref()
            .and_then(super::test_results::clean_head);
        // Always lock the run before the job registry, like stop and progress.
        // A stop between reservation and spawn must prevent the launch.
        let _run = scope.lock_run()?;
        let mut reg = Registry::open(&root())?;
        scope.active_job()?;
        if let Some(parent) = &scope.parent_job {
            reg.require_parent(scope, parent)?;
        }
        let job = &mut reg.get(&self.id)?.job;
        let expected = if self.monitor.is_some() {
            "queued"
        } else {
            "running"
        };
        if job.status != expected || !self.running(scope) {
            return Err(Error::Stale);
        }
        if let Some(monitor) = &mut self.monitor {
            monitor.start();
            job.playwright = Some(monitor.report.clone());
            job.started_at = unix_ts_secs();
            job.status = "running".into();
            reg.save()?;
        }
        Ok(cmd.spawn())
    }

    pub fn finish(&mut self, status: Option<ExitStatus>, cancel: Option<&str>) -> Result<()> {
        let sample = self.monitor.as_mut().and_then(Monitor::finish);
        let end_head = self
            .test_workspace
            .as_deref()
            .and_then(super::test_results::clean_head);
        let mut reg = Registry::open(&root())?;
        let record = reg.get(&self.id)?;
        if self.start_head == end_head {
            record.tested_head = end_head;
        }
        let job = &mut record.job;
        job.exit_code = status.and_then(|s| s.code());
        job.signal = status.and_then(|s| s.signal());
        let state = if cancel.is_some() || job.status == "stopping" {
            "cancelled"
        } else if status.is_some_and(|s| s.success()) {
            "succeeded"
        } else {
            "failed"
        };
        let exit = job.exit_code;
        job.playwright = self.monitor.as_ref().map(|m| m.report.clone());
        job.finish(state, cancel);
        let result = reg.save();
        drop(reg);

        // Logs have a separate lock. Never block other jobs on diagnostics.
        if let Some(monitor) = &mut self.monitor {
            if monitor.log_result(&self.id, state, sample, exit) {
                // A removed session no longer needs the incomplete-log warning.
                let _ = self.publish();
            }
        }
        result
    }
}
