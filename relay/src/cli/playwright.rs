//! One host queue, with job details and diagnostics kept in member storage.
mod detect;
mod metrics;
mod queue;

use super::{Error, Result};
use crate::protocol::unix_ts_secs;
pub(super) use detect::{browser_suite, test_suite};
use metrics::{Cpu, Sample};
use queue::Ticket;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::time::{Duration, Instant};

const INTERVAL: Duration = Duration::from_secs(10);
const LOG_BYTES: u64 = 4 * 1024 * 1024;

fn locked_dir(path: &Path) -> io::Result<File> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    let dir = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)?;
    require_private(&dir)?;
    let deadline = Instant::now() + Duration::from_millis(500);
    loop {
        match dir.try_lock() {
            Ok(()) => return Ok(dir),
            Err(fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

fn require_private(file: &File) -> io::Result<()> {
    let meta = file.metadata()?;
    // SAFETY: geteuid takes no arguments and only queries the current process.
    let uid = unsafe { libc::geteuid() };
    if meta.uid() != uid || meta.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

fn append(mut line: Vec<u8>) -> io::Result<()> {
    line.push(b'\n');
    let dir = crate::shared::storage("playwright-logs");
    let _guard = locked_dir(&dir)?;
    let path = dir.join("events.jsonl");
    let open = || -> io::Result<File> {
        let file = OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)?;
        require_private(&file)?;
        let meta = file.metadata()?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(file)
    };
    let mut file = open()?;
    if file.metadata()?.len().saturating_add(line.len() as u64) > LOG_BYTES {
        fs::rename(&path, dir.join("previous.jsonl"))?;
        file = open()?;
    }
    file.write_all(&line)
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    pub queued_at: f64,
    pub position: Option<usize>,
    pub limit: usize,
    pub wait_ms: u64,
    pub run_ms: Option<u64>,
    active_on_arrival: usize,
    active_at_admission: Option<usize>,
    cpu_count: Option<usize>,
    peak_load1: Option<f64>,
    peak_cpu_percent: Option<u8>,
    peak_io_wait_percent: Option<u8>,
    min_available_mib: Option<u64>,
    samples: u64,
    log_incomplete: bool,
}

impl Report {
    fn include(&mut self, sample: &Sample) {
        self.samples += 1;
        if let Some(load) = sample.load1 {
            self.peak_load1 = Some(self.peak_load1.unwrap_or_default().max(load));
        }
        self.peak_cpu_percent = self.peak_cpu_percent.max(sample.cpu_percent);
        self.peak_io_wait_percent = self.peak_io_wait_percent.max(sample.io_wait_percent);
        if let Some(mib) = sample.available_mib {
            self.min_available_mib = Some(self.min_available_mib.unwrap_or(mib).min(mib));
        }
    }
}

pub(super) struct Monitor {
    ticket: Ticket,
    pub report: Report,
    queued: Instant,
    started: Option<Instant>,
    previous: Option<Cpu>,
    last_sample: Instant,
}

fn elapsed_ms(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

impl Monitor {
    pub fn join() -> Result<Self> {
        let ticket = Ticket::join()?;
        let queued = Instant::now();
        // SAFETY: sysconf only reads the online processor count for a fixed key.
        let cpus = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
        let report = Report {
            queued_at: unix_ts_secs(),
            limit: ticket.limit,
            active_on_arrival: ticket.active,
            position: Some(ticket.position),
            cpu_count: usize::try_from(cpus).ok().filter(|n| *n > 0),
            ..Report::default()
        };
        Ok(Self {
            ticket,
            queued,
            report,
            started: None,
            previous: None,
            last_sample: queued,
        })
    }

    fn log(&mut self, id: &str, event: &str, sample: Option<Sample>, exit: Option<i32>) {
        // Only opaque relay IDs, fixed labels, timings and numeric readings.
        let line = json!({
            "event":event, "jobId":id, "timeUnixSeconds":unix_ts_secs(),
            "playwright":self.report, "host":sample, "exitCode":exit,
        });
        if append(line.to_string().into_bytes()).is_err() {
            // A diagnostic failure cannot change the child's exit status.
            self.report.log_incomplete = true;
        }
    }

    pub fn queued(&mut self, id: &str) {
        self.log(id, "queued", Some(Sample::read(&mut None)), None);
    }

    pub fn waiting(&mut self, id: &str) -> bool {
        if self.last_sample.elapsed() < INTERVAL {
            return false;
        }
        self.last_sample = Instant::now();
        self.log(id, "waiting", Some(Sample::read(&mut None)), None);
        true
    }

    pub fn admitted(&mut self) -> Result<bool> {
        let ready = self.ticket.poll()?;
        self.report.limit = self.ticket.limit;
        self.report.position = (!ready).then_some(self.ticket.position);
        self.report.wait_ms = elapsed_ms(self.queued);
        Ok(ready)
    }

    pub fn start(&mut self) {
        self.started = Some(Instant::now());
        self.report.wait_ms = elapsed_ms(self.queued);
        self.report.active_at_admission = Some(self.ticket.active + 1);
        self.report.run_ms = Some(0);
    }

    fn sample(&mut self) -> Sample {
        self.last_sample = Instant::now();
        let sample = Sample::read(&mut self.previous);
        self.report.run_ms = self.started.map(elapsed_ms);
        self.report.include(&sample);
        sample
    }

    pub fn tick(&mut self, id: &str) -> bool {
        let first = self.report.samples == 0;
        if !first && self.last_sample.elapsed() < INTERVAL {
            return false;
        }
        let sample = self.sample();
        self.log(
            id,
            if first { "started" } else { "sample" },
            Some(sample),
            None,
        );
        true
    }

    pub fn finish(&mut self) -> Option<Sample> {
        if self.started.is_some() {
            return Some(self.sample());
        }
        self.report.position = None;
        self.report.wait_ms = elapsed_ms(self.queued);
        None
    }

    pub fn log_result(
        &mut self,
        id: &str,
        state: &str,
        sample: Option<Sample>,
        exit: Option<i32>,
    ) -> bool {
        let incomplete = self.report.log_incomplete;
        self.log(id, state, sample, exit);
        !incomplete && self.report.log_incomplete
    }
}
