//! A dispatcher owns one locked ticket until its process group is reaped.
//! The directory lock serializes admission across processes. It is never
//! held during a wait or while touching a member's job registry.
use super::{locked_dir, Error, Result};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const MAX_TICKETS: usize = 128;

fn limit(dir: &Path) -> Result<usize> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join("limit"))
    {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(1),
        Err(e) => return Err(e.into()),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > 32 {
        return Err(Error::InvalidLimit);
    }
    let mut value = String::new();
    file.take(33).read_to_string(&mut value)?;
    value
        .trim()
        .parse()
        .ok()
        .filter(|n| (1..=16).contains(n))
        .ok_or(Error::InvalidLimit)
}

// Ticket names contain only their FIFO sequence. File length marks admission.
// Never infer the owner, workspace, command or process ID from this directory.
#[derive(Default)]
struct Queue {
    last: u64,
    active: usize,
    waiting: usize,
    ahead: usize,
}

fn live_ticket(path: &Path) -> Result<Option<bool>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() > 1 || meta.len() > 1 {
        return Err(Error::Storage);
    }
    match file.try_lock() {
        Ok(()) => {
            // A crashed supervisor cannot keep its place or block capacity.
            fs::remove_file(path)?;
            Ok(None)
        }
        Err(TryLockError::WouldBlock) => Ok(Some(meta.len() == 1)),
        Err(TryLockError::Error(e)) => Err(e.into()),
    }
}

impl Queue {
    fn scan(dir: &Path, before: u64) -> Result<Self> {
        let mut queue = Self::default();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(suffix) = name.to_str().and_then(|n| n.strip_prefix("ticket-")) else {
                continue;
            };
            let seq = suffix.parse::<u64>().map_err(|_| Error::Storage)?;
            let Some(active) = live_ticket(&entry.path())? else {
                continue;
            };
            queue.last = queue.last.max(seq);
            if active {
                queue.active += 1;
            } else {
                queue.waiting += 1;
                queue.ahead += usize::from(seq < before);
            }
        }
        Ok(queue)
    }
}

pub(super) struct Ticket {
    dir: PathBuf,
    seq: u64,
    file: File,
    pub active: usize,
    pub limit: usize,
    pub position: usize,
}

impl Ticket {
    pub fn join() -> Result<Self> {
        let dir = crate::protocol::home_dir().join(".local/share/benri/playwright");
        let _guard = locked_dir(&dir)?;
        let limit = limit(&dir)?;
        let queue = Queue::scan(&dir, u64::MAX)?;
        if queue.active + queue.waiting >= MAX_TICKETS {
            return Err(Error::Busy);
        }
        let seq = queue.last.checked_add(1).ok_or(Error::Storage)?;
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(dir.join(format!("ticket-{seq}")))?;
        file.lock()?;
        Ok(Self {
            dir,
            seq,
            file,
            active: queue.active,
            limit,
            position: queue.waiting + 1,
        })
    }

    pub fn poll(&mut self) -> Result<bool> {
        let _guard = locked_dir(&self.dir)?;
        if self.file.metadata()?.nlink() != 1 {
            return Err(Error::Storage);
        }
        self.limit = limit(&self.dir)?;
        let queue = Queue::scan(&self.dir, self.seq)?;
        self.active = queue.active;
        self.position = queue.ahead + 1;
        if queue.active >= self.limit || queue.ahead > 0 {
            return Ok(false);
        }
        self.file.set_len(1)?;
        Ok(true)
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        // Unlink while still locked. If interrupted, the next scan cleans up.
        let Ok(_guard) = locked_dir(&self.dir) else {
            return;
        };
        if self.file.metadata().is_ok_and(|m| m.nlink() == 1) {
            let _ = fs::remove_file(self.dir.join(format!("ticket-{}", self.seq)));
        }
    }
}
