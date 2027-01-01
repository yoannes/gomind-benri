//! Offline System One boundary for the review E2E fixture only.
use super::FAILED;
use serde_json::{json, Value};
use std::fs::OpenOptions;
use std::io::Write;

pub(super) fn request(key: &str, body: &str) -> Result<(u16, String), &'static str> {
    if key != "synthetic-only" {
        return Err(FAILED);
    }
    let payload: Value = serde_json::from_str(body).map_err(|_| FAILED)?;
    let code = payload["state"]["code"].as_str().ok_or(FAILED)?;
    let path = crate::protocol::home_dir().join("scores.jsonl");
    let mut log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|_| FAILED)?;
    writeln!(log, "{body}").map_err(|_| FAILED)?;
    let pass = !code.contains("sharedInvitee()") && !code.contains("result=repairedValue()");
    let reply = json!({"answers":{
        "b0":{"type":"noul","noul":1},
        "f0":{"type":"noul","noul":u8::from(pass)}
    }});
    Ok((200, reply.to_string()))
}
