//! Image bytes travel in the private turn/queue, never in chat events or session summaries.
use super::{write_atomic, write_json_atomic, SessionMeta};
use crate::cli::Endpoint;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

const INVALID: &str = "Invalid or oversized image attachments.";
const UNAVAILABLE: &str = "Could not prepare the attached images.";
const MAX_CHARS: usize = 6 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Images {
    urls: Vec<String>,
    owner: Option<String>,
    account: Option<String>,
}

fn digit(byte: u8) -> Result<u8, &'static str> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(INVALID),
    }
}

fn decode(data: &str) -> Result<Vec<u8>, &'static str> {
    if !(32..=MAX_CHARS).contains(&data.len()) || !data.len().is_multiple_of(4) {
        return Err(INVALID);
    }
    let raw = data.trim_end_matches('=');
    if data.len() - raw.len() > 2 {
        return Err(INVALID);
    }
    let mut bytes = Vec::with_capacity(data.len() / 4 * 3);
    let mut bits = 0u8;
    let mut remaining = 0;
    for c in raw.bytes() {
        let next = digit(c)?;
        remaining += 6;
        if remaining >= 8 {
            remaining -= 8;
            bytes.push(bits | (next >> remaining));
        }
        // Keep the unused low bits left-aligned for the next byte.
        bits = if remaining == 0 {
            0
        } else {
            next << (8 - remaining)
        };
    }
    if bits != 0 {
        return Err(INVALID);
    }
    Ok(bytes)
}

fn parts(url: &str) -> Result<(&str, &str), &'static str> {
    if let Some(data) = url.strip_prefix("data:image/png;base64,") {
        return Ok(("image/png", data));
    }
    if let Some(data) = url.strip_prefix("data:image/jpeg;base64,") {
        return Ok(("image/jpeg", data));
    }
    Err(INVALID)
}

fn image_bytes(url: &str) -> Result<(&str, Vec<u8>), &'static str> {
    let (mime, data) = parts(url)?;
    let bytes = decode(data)?;
    match mime {
        "image/png" if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => Ok(("png", bytes)),
        "image/jpeg" if bytes.starts_with(&[255, 216, 255]) => Ok(("jpg", bytes)),
        _ => Err(INVALID),
    }
}

fn check_batch(urls: &[String]) -> Result<(), &'static str> {
    if !(1..=4).contains(&urls.len()) || urls.iter().map(String::len).sum::<usize>() > MAX_CHARS {
        return Err(INVALID);
    }
    Ok(())
}

impl Images {
    pub(super) fn parse(
        raw: Option<Value>,
        meta: &SessionMeta,
        account: &str,
    ) -> Result<Option<Self>, &'static str> {
        let Some(value) = raw else { return Ok(None) };
        if meta.archived
            || meta
                .autopilot
                .as_ref()
                .is_some_and(|tag| tag.role != "step")
        {
            return Err("This chat does not accept images.");
        }
        let urls: Vec<String> = serde_json::from_value(value).map_err(|_| INVALID)?;
        check_batch(&urls)?;
        for url in &urls {
            image_bytes(url)?;
        }
        Ok(Some(Self {
            urls,
            owner: meta.owner_user_id.clone(),
            account: (!account.is_empty()).then(|| account.to_owned()),
        }))
    }

    pub(super) fn check_scope(&self, meta: &SessionMeta) -> Result<(), &'static str> {
        if self.owner != meta.owner_user_id
            || self.account.as_deref().unwrap_or("") != meta.account_id.as_deref().unwrap_or("")
        {
            return Err("The image attachment belongs to a different account.");
        }
        Ok(())
    }

    pub(super) fn claude_input(&self, prompt: &str) -> Result<Vec<u8>, &'static str> {
        let mut content = Vec::new();
        for url in &self.urls {
            let (mime, data) = parts(url)?;
            content.push(
                json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}}),
            );
        }
        content.push(json!({"type":"text","text":prompt}));
        let user = json!({"type":"user","message":{"role":"user","content":content}});
        let mut input = serde_json::to_vec(&user).map_err(|_| UNAVAILABLE)?;
        input.push(b'\n');
        Ok(input)
    }

    pub(super) fn files(
        &self,
        endpoint: Option<&mut Endpoint>,
        meta: &SessionMeta,
    ) -> Result<Vec<PathBuf>, &'static str> {
        self.check_scope(meta)?;
        check_batch(&self.urls)?;
        if meta.provider.as_deref() == Some("claude") {
            for url in &self.urls {
                image_bytes(url)?;
            }
            return Ok(Vec::new());
        }
        let dir = endpoint
            .ok_or(UNAVAILABLE)?
            .image_dir(meta)
            .map_err(|_| UNAVAILABLE)?;
        let mut paths = Vec::new();
        for (index, url) in self.urls.iter().enumerate() {
            let (ext, bytes) = image_bytes(url)?;
            let file = dir.join(format!("image-{}.{ext}", index + 1));
            write_atomic(&file, &bytes).map_err(|_| UNAVAILABLE)?;
            paths.push(file);
        }
        Ok(paths)
    }

    pub(super) fn save_retry(&self, dir: &Path) -> Result<(), &'static str> {
        write_json_atomic(&dir.join("retry-images.json"), self).map_err(|_| UNAVAILABLE)
    }

    pub(super) fn load_retry(dir: &Path) -> Result<Self, &'static str> {
        use std::io::Read;
        use std::os::unix::fs::OpenOptionsExt;
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(dir.join("retry-images.json"))
            .map_err(|_| UNAVAILABLE)?;
        if !file.metadata().is_ok_and(|meta| meta.is_file()) {
            return Err(UNAVAILABLE);
        }
        let mut data = Vec::new();
        file.take(7 * 1024 * 1024)
            .read_to_end(&mut data)
            .map_err(|_| UNAVAILABLE)?;
        serde_json::from_slice(&data).map_err(|_| UNAVAILABLE)
    }
}

pub(super) fn clear_retry(dir: &Path) {
    let _ = fs::remove_file(dir.join("retry-images.json"));
}
