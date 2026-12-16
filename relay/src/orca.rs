use crate::protocol::{detect_orca_binary, run_cmd, send, sha256_hex, SHUTDOWN};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

fn wait_stop(stop: &AtomicBool, dur: Duration) {
    let deadline = Instant::now() + dur;
    while !stop.load(Ordering::SeqCst)
        && !SHUTDOWN.load(Ordering::SeqCst)
        && Instant::now() < deadline
    {
        let rem = deadline.saturating_duration_since(Instant::now());
        thread::sleep(rem.min(Duration::from_millis(100)));
    }
}

// Share the reader's resolved Orca executable and terminal handle. Input RPCs
// cannot select a different terminal or become part of a reconnect subscription.
pub struct TerminalControl {
    binary: Option<String>,
    handle: String,
    reader: thread::Thread,
    benri: bool,
}

impl TerminalControl {
    pub fn benri(handle: String, reader: thread::Thread) -> Self {
        Self {
            binary: None,
            handle,
            reader,
            benri: true,
        }
    }

    pub fn write(&self, req_id: String, input: &Value) {
        let binary = self.binary.clone();
        let handle = self.handle.clone();
        let reader = self.reader.clone();
        let input = input.clone();
        let benri = self.benri;
        thread::spawn(move || {
            let fail = |error: &str| {
                send(&json!({
                    "type": "rpc_result", "reqId": req_id, "ok": false, "error": error,
                }))
            };
            if benri {
                match crate::sessions::send_benri_terminal_input(&handle, &input) {
                    Ok(receipt) => {
                        reader.unpark();
                        send(&json!({
                            "type": "rpc_result", "reqId": req_id, "ok": true, "result": receipt,
                        }));
                    }
                    Err(error) => fail(&error),
                }
                return;
            }
            let Some(bin) = binary else {
                return fail("Orca CLI not found on remote host.");
            };
            let Some(flags) = input_flags(&input) else {
                return fail("Invalid terminal input.");
            };
            let mut args = vec!["terminal", "send", "--terminal", &handle, "--json"];
            args.extend(flags.iter().map(String::as_str));
            let (_, out, err) = run_cmd(&bin, &args, 10, None);
            reader.unpark();
            send(&json!({
                "type": "rpc_result", "reqId": req_id, "ok": true,
                "result": if out.is_empty() { err } else { out },
            }));
        });
    }
}

fn input_flags(input: &Value) -> Option<Vec<String>> {
    let kind = input["kind"].as_str()?;
    if kind == "interrupt" {
        return Some(vec!["--interrupt".into()]);
    }
    let text = input["text"].as_str()?;
    if text.contains('\0') {
        return None;
    }
    match kind {
        "line" if text.is_empty() => Some(vec!["--enter".into()]),
        "line" if !text.contains(['\r', '\n']) => {
            Some(vec![format!("--text={text}"), "--enter".into()])
        }
        "keys" if !text.is_empty() => Some(vec![format!("--text={text}")]),
        _ => None,
    }
}

pub fn start_terminal_sub(
    sub_id: String,
    handle: String,
    mode: String,
    binary_path: String,
    interval_ms: u64,
    stop: Arc<AtomicBool>,
) -> TerminalControl {
    let binary = detect_orca_binary(&binary_path);
    let resolved = binary.clone();
    let terminal_handle = handle.clone();
    let reader = thread::spawn(move || {
        let Some(orca_bin) = resolved else {
            send(&json!({
                "type": "terminal_error",
                "subId": sub_id,
                "error": "Orca CLI not found on remote host",
            }));
            return;
        };

        let mut last_hash: Option<String> = None;
        let mut cursor: Option<String> = None;
        let mut last_status = None;
        let interval = Duration::from_millis(interval_ms.clamp(400, 5000));

        while !stop.load(Ordering::SeqCst) && !SHUTDOWN.load(Ordering::SeqCst) {
            if mode == "stream" {
                let cursor_owned = cursor.clone();
                let (_, out, err) = if let Some(ref c) = cursor_owned {
                    run_cmd(
                        &orca_bin,
                        &[
                            "terminal",
                            "read",
                            "--terminal",
                            &handle,
                            "--cursor",
                            c,
                            "--limit",
                            "300",
                            "--json",
                        ],
                        10,
                        None,
                    )
                } else {
                    run_cmd(
                        &orca_bin,
                        &["terminal", "read", "--terminal", &handle, "--json"],
                        10,
                        None,
                    )
                };
                let raw = if !out.is_empty() { out } else { err };
                let pos = raw.find('{').unwrap_or(0);
                match serde_json::from_str::<Value>(&raw[pos..]) {
                    Ok(parsed) => {
                        if parsed.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                            last_status = None;
                            let msg = parsed
                                .get("error")
                                .and_then(|e| e.get("message"))
                                .and_then(|m| m.as_str())
                                .unwrap_or("Orca error");
                            send(&json!({
                                "type": "terminal_error",
                                "subId": sub_id,
                                "error": msg,
                            }));
                        } else {
                            let res = parsed.get("result").unwrap_or(&parsed);
                            let term = res.get("terminal").unwrap_or(res);
                            let tail: Vec<String> = term
                                .get("tail")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .map(|x| {
                                            x.as_str()
                                                .map(String::from)
                                                .unwrap_or_else(|| x.to_string())
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            let is_reset = cursor.is_none();
                            let status = term["status"].as_str().unwrap_or("unknown");
                            if is_reset
                                || !tail.is_empty()
                                || last_status.as_deref() != Some(status)
                            {
                                last_status = Some(status.to_owned());
                                send(&json!({
                                    "type": "terminal_data",
                                    "subId": sub_id,
                                    "handle": handle,
                                    "mode": "stream",
                                    "reset": is_reset,
                                    "status": status,
                                    "source": term.get("source").and_then(|v| v.as_str()).unwrap_or("stream"),
                                    "lines": tail,
                                }));
                            }
                            if let Some(nc) = term.get("nextCursor") {
                                if let Some(s) = nc.as_str() {
                                    cursor = Some(s.to_string());
                                } else if let Some(n) = nc.as_i64() {
                                    cursor = Some(n.to_string());
                                }
                            }
                        }
                    }
                    Err(e) => {
                        last_status = None;
                        send(&json!({
                            "type": "terminal_error",
                            "subId": sub_id,
                            "error": e.to_string(),
                        }));
                    }
                }
            } else {
                let (_, out, err) = run_cmd(
                    &orca_bin,
                    &[
                        "terminal",
                        "read",
                        "--terminal",
                        &handle,
                        "--screen",
                        "--json",
                    ],
                    10,
                    None,
                );
                let raw = if !out.is_empty() { out } else { err };
                let digest = sha256_hex(raw.as_bytes());
                if last_hash.as_deref() != Some(digest.as_str()) {
                    last_hash = Some(digest);
                    send(&json!({
                        "type": "terminal_raw",
                        "subId": sub_id,
                        "handle": handle,
                        "raw": raw,
                    }));
                }
            }

            thread::park_timeout(interval);
        }
    });
    TerminalControl {
        binary,
        handle: terminal_handle,
        reader: reader.thread().clone(),
        benri: false,
    }
}

pub fn start_agent_sub(
    sub_id: String,
    session_id: String,
    binary_path: String,
    interval_ms: u64,
    stop: Arc<AtomicBool>,
) {
    thread::spawn(move || {
        let Some(orca_bin) = detect_orca_binary(&binary_path) else {
            send(&json!({
                "type": "agent_error",
                "subId": sub_id,
                "error": "Orca CLI not found on remote host",
            }));
            return;
        };

        let mut last_hash: Option<String> = None;
        let interval = Duration::from_millis(interval_ms.clamp(500, 5000));

        while !stop.load(Ordering::SeqCst) && !SHUTDOWN.load(Ordering::SeqCst) {
            let (_, out, err) = run_cmd(
                &orca_bin,
                &["agent", "read", &session_id, "--limit", "100", "--json"],
                12,
                None,
            );
            let raw = if !out.is_empty() { out } else { err };
            let digest = sha256_hex(raw.as_bytes());
            if last_hash.as_deref() != Some(digest.as_str()) {
                last_hash = Some(digest);
                send(&json!({
                    "type": "agent_raw",
                    "subId": sub_id,
                    "sessionId": session_id,
                    "raw": raw,
                }));
            }
            wait_stop(&stop, interval);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_commands_from_keystrokes() {
        let flags = |kind: &str, text: &str| input_flags(&json!({ "kind": kind, "text": text }));
        assert_eq!(flags("line", "").unwrap(), ["--enter"]);
        assert_eq!(
            flags("line", "--help $(pwd) 日本語").unwrap(),
            ["--text=--help $(pwd) 日本語", "--enter"]
        );
        assert_eq!(flags("keys", "\x1b[A\r").unwrap(), ["--text=\x1b[A\r"]);
        assert_eq!(
            input_flags(&json!({ "kind": "interrupt" })).unwrap(),
            ["--interrupt"]
        );
        assert!(flags("line", "one\ntwo").is_none());
        assert!(flags("line", "one\rtwo").is_none());
        assert!(flags("keys", "").is_none());
        assert!(flags("keys", "bad\0input").is_none());
        assert!(flags("other", "ignored").is_none());
    }
}
