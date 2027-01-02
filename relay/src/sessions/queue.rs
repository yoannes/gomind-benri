//! The relay and detached worker are separate processes. Lock the stable session
//! directory across queue changes and the decision to finish or start another turn.
use super::chat::Effort;
use super::images::Images;
use super::{
    append_jsonl, is_pid_alive, is_session_read_only_for, random_hex, read_meta, unix_ts_secs,
    write_atomic, write_json_atomic, SessionMeta,
};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::ErrorKind;
use std::path::Path;
use std::process::{Child, ExitStatus};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Serialize, Deserialize)]
pub(super) struct QueuedPrompt {
    #[serde(
        default,
        rename = "promptSuggestions",
        skip_serializing_if = "super::is_false"
    )]
    pub prompt_suggestions: bool,
    // Earlier workers wrote just text and ts. Those prompts still run in FIFO order.
    pub id: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Images>,
    #[serde(flatten, skip_serializing_if = "Effort::is_empty")]
    pub effort: Effort,
    ts: f64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Steer {
    turn_id: String,
    queue_id: String,
}

pub(super) struct Queue<'a> {
    dir: &'a Path,
    _lock: File,
}

const UNAVAILABLE: &str = "Could not access the agent queue.";
const STALE: &str = "This turn or queued message is no longer available.";

fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn steerable_turn(meta: &SessionMeta) -> Option<&str> {
    if meta.kind != "agent"
        || meta.archived
        || meta.state != "working"
        || meta
            .provider_session_id
            .as_deref()
            .is_none_or(|sid| sid.trim().is_empty())
    {
        return None;
    }
    meta.turn_id.as_deref().filter(|id| valid_id(id))
}

impl<'a> Queue<'a> {
    pub fn lock(dir: &'a Path) -> Result<Self, String> {
        let file = File::open(dir).map_err(|_| UNAVAILABLE)?;
        file.lock().map_err(|_| UNAVAILABLE)?;
        Ok(Self { dir, _lock: file })
    }

    pub fn push(
        &self,
        text: String,
        images: Option<Images>,
        effort: Effort,
        prompt_suggestions: bool,
        meta: &SessionMeta,
    ) -> Result<String, String> {
        if let Some(batch) = &images {
            batch.check_scope(meta)?;
            // A detached worker can predate the relay. Never let it silently
            // consume only the text of an image message.
            let ready = fs::read_to_string(self.dir.join("image-worker")).ok();
            if meta.pid.is_none_or(|pid| ready != Some(pid.to_string())) {
                return Err("Wait for this turn to finish before sending images.".into());
            }
            if fs::metadata(self.dir.join("queue.jsonl")).is_ok_and(|m| m.len() > 18 * 1024 * 1024)
            {
                return Err("Wait for queued images to finish before adding more.".into());
            }
        }
        let id = random_hex(16);
        let item = QueuedPrompt {
            prompt_suggestions,
            id: Some(id.clone()),
            images,
            effort,
            text,
            ts: unix_ts_secs(),
        };
        append_jsonl(&self.dir.join("queue.jsonl"), &item)?;
        Ok(id)
    }

    fn read(&self) -> Result<String, String> {
        match fs::read_to_string(self.dir.join("queue.jsonl")) {
            Ok(raw) => Ok(raw),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(String::new()),
            Err(_) => Err(UNAVAILABLE.into()),
        }
    }

    pub fn steer(&self, owner: &str, session: &str, turn: &str, id: &str) -> Result<(), String> {
        let meta = read_meta(self.dir).ok_or(STALE)?;
        if meta.id != session
            || is_session_read_only_for(&meta, owner)
            || steerable_turn(&meta) != Some(turn)
            || !meta.pid.is_some_and(is_pid_alive)
            || !valid_id(id)
        {
            return Err(STALE.into());
        }
        if selected(self.dir, turn)?.is_some() || self.find(Some(id))?.is_none() {
            return Err(STALE.into());
        }
        // Only the worker that owns this turn can interrupt it. Never signal a
        // PID from disk or resubmit text from the UI.
        write_json_atomic(
            &self.dir.join("steer.json"),
            &Steer {
                turn_id: turn.into(),
                queue_id: id.into(),
            },
        )
        .map_err(|_| UNAVAILABLE.into())
    }

    fn find(&self, selected: Option<&str>) -> Result<Option<(QueuedPrompt, String)>, String> {
        let mut raw = self.read()?;
        let mut offset = 0;
        for line in raw.split_inclusive('\n') {
            let end = offset + line.len();
            if !line.trim().is_empty() {
                let item: QueuedPrompt = serde_json::from_str(line).map_err(|_| UNAVAILABLE)?;
                if selected.is_none() || item.id.as_deref() == selected {
                    raw.replace_range(offset..end, "");
                    return Ok(Some((item, raw)));
                }
            }
            offset = end;
        }
        Ok(None)
    }

    pub fn pop(&self, selected: Option<&str>) -> Result<Option<QueuedPrompt>, String> {
        if let Some((next, remaining)) = self.find(selected)? {
            write_atomic(&self.dir.join("queue.jsonl"), remaining.as_bytes())
                .map_err(|_| UNAVAILABLE)?;
            return Ok(Some(next));
        }
        if selected.is_some() {
            return Err(STALE.into());
        }
        Ok(None)
    }
}

pub(super) fn selected(dir: &Path, turn: &str) -> Result<Option<String>, String> {
    let raw = match fs::read(dir.join("steer.json")) {
        Ok(raw) => raw,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(UNAVAILABLE.into()),
    };
    let request: Steer = serde_json::from_slice(&raw).map_err(|_| UNAVAILABLE)?;
    Ok((request.turn_id == turn).then_some(request.queue_id))
}

extern "C" fn keep_worker_alive(_: libc::c_int) {}

fn interrupt_turn() -> std::io::Result<()> {
    // SAFETY: Only signal our own detached group, after verifying we lead it.
    // This signal handler has the C ABI, does no work and resets on exec, so
    // the next provider inherits the default SIGINT behavior.
    unsafe {
        let pid = libc::getpid();
        if pid <= 1 || libc::getpgrp() != pid {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        if libc::signal(
            libc::SIGINT,
            keep_worker_alive as *const () as libc::sighandler_t,
        ) == libc::SIG_ERR
            || libc::kill(-pid, libc::SIGINT) != 0
        {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

// The provider can be silent for minutes. Wait independently of its output,
// including when the desktop that started this worker has disconnected.
pub(super) fn wait_for_turn(
    dir: &Path,
    turn: &str,
    child: &mut Child,
) -> std::io::Result<ExitStatus> {
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if let Ok(Some(_)) = selected(dir, turn) {
            if interrupt_turn().is_ok() {
                let deadline = Instant::now() + Duration::from_secs(2);
                while Instant::now() < deadline {
                    if let Some(status) = child.try_wait()? {
                        return Ok(status);
                    }
                    thread::sleep(Duration::from_millis(40));
                }
            }
            let _ = child.kill();
            return child.wait();
        }
        thread::sleep(Duration::from_millis(100));
    }
}
