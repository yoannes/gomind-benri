//! Local Unix-socket bridge allowing verified project-chat tool calls to ask the
//! connected Electron main process to run workspace operations on the project.
use crate::protocol::{random_hex, send, sha256_hex};
use crate::sessions::{
    ensure_socket_dir, is_pid_alive, read_meta, session_dir_for, term_socket_dir,
};
use crate::shared::transport::{peer_uid, read_bytes, write_bytes};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const MAX_MSG_BYTES: usize = 2 * 1024 * 1024;
const CALL_TIMEOUT: Duration = Duration::from_secs(125);
const IO_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgePointer {
    socket: String,
    key: String,
    pid: i32,
    #[serde(default)]
    owner: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeRequest {
    key: String,
    session_id: String,
    owner_user_id: String,
    action: String,
    params: Value,
}

struct PendingCall {
    result: Mutex<Option<Value>>,
    ready: Condvar,
}

pub(crate) struct Bridge {
    socket_path: PathBuf,
    pointer_path: PathBuf,
    stop: Arc<AtomicBool>,
    pending: Arc<Mutex<HashMap<String, Arc<PendingCall>>>>,
    listener: Option<JoinHandle<()>>,
}

fn pointer_path() -> PathBuf {
    crate::shared::storage("project-chat").join("host-bridge.json")
}

fn same_user(stream: &UnixStream) -> io::Result<()> {
    // SAFETY: geteuid takes no arguments and only queries the current process.
    if peer_uid(stream)? != unsafe { libc::geteuid() } {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

fn write_pointer(path: &Path, pointer: &BridgePointer) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let data = serde_json::to_vec(pointer).map_err(io::Error::other)?;
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), random_hex(4)));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let res = file.write_all(&data).and_then(|()| fs::rename(&tmp, path));
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

fn read_pointer(path: &Path) -> Result<BridgePointer, String> {
    let meta =
        fs::symlink_metadata(path).map_err(|_| "Benri desktop is disconnected.".to_owned())?;
    // SAFETY: geteuid takes no arguments and only queries the current process.
    let uid = unsafe { libc::geteuid() };
    if !meta.is_file() || meta.uid() != uid || meta.mode() & 0o077 != 0 || meta.len() > 16_384 {
        return Err("Host tool bridge metadata is unavailable.".to_owned());
    }
    let raw = fs::read(path).map_err(|_| "Benri desktop is disconnected.".to_owned())?;
    serde_json::from_slice(&raw).map_err(|_| "Host tool bridge metadata is invalid.".to_owned())
}

fn generate_key() -> io::Result<String> {
    let mut random = [0u8; 32];
    fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    Ok(sha256_hex(&random))
}

fn allowed_action(action: &str) -> bool {
    matches!(
        action,
        "list_workspaces" | "create_workspace" | "remove_workspace"
    )
}

fn verify_project_chat_session(session_id: &str, owner: &str) -> Result<(), String> {
    if crate::shared::owner().is_some_and(|shared| shared != owner) {
        return Err("Project chat session owner mismatch.".to_owned());
    }
    let dir = session_dir_for(session_id)?;
    let Some(meta) = read_meta(&dir) else {
        return Err("Project chat session not found.".to_owned());
    };
    let owner_ok = meta.owner_user_id.as_deref().unwrap_or("") == owner;
    if !meta.project_chat || meta.archived || meta.state != "working" || !owner_ok {
        return Err("Project chat session is not active.".to_owned());
    }
    Ok(())
}

fn reply_socket(stream: &mut UnixStream, value: &Value) {
    if let Ok(bytes) = serde_json::to_vec(value) {
        let _ = write_bytes(stream, &bytes);
    }
}

fn wait_for_result(slot: &PendingCall, timeout: Duration) -> Value {
    let Ok(mut guard) = slot.result.lock() else {
        return json!({ "ok": false, "error": "Host tool bridge state error." });
    };
    if let Some(value) = guard.take() {
        return value;
    }
    let Ok((mut guard, _)) = slot
        .ready
        .wait_timeout_while(guard, timeout, |v| v.is_none())
    else {
        return json!({ "ok": false, "error": "Host tool call failed." });
    };
    guard.take().unwrap_or_else(|| {
        json!({ "ok": false, "error": "Workspace operation timed out waiting for Benri desktop." })
    })
}

fn handle_client(
    mut stream: UnixStream,
    expected_key: &str,
    pending: &Arc<Mutex<HashMap<String, Arc<PendingCall>>>>,
) {
    if same_user(&stream).is_err() {
        return;
    }
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    let Ok(raw) = read_bytes(&mut stream, MAX_MSG_BYTES) else {
        return;
    };
    let Ok(req) = serde_json::from_slice::<BridgeRequest>(&raw) else {
        reply_socket(
            &mut stream,
            &json!({ "ok": false, "error": "Invalid tool request." }),
        );
        return;
    };
    if req.key != expected_key {
        reply_socket(
            &mut stream,
            &json!({ "ok": false, "error": "Unauthorized tool bridge call." }),
        );
        return;
    }
    if !allowed_action(&req.action) {
        reply_socket(
            &mut stream,
            &json!({ "ok": false, "error": "Unsupported workspace action." }),
        );
        return;
    }
    if let Err(err) = verify_project_chat_session(&req.session_id, &req.owner_user_id) {
        reply_socket(&mut stream, &json!({ "ok": false, "error": err }));
        return;
    }

    let call_id = random_hex(16);
    let slot = Arc::new(PendingCall {
        result: Mutex::new(None),
        ready: Condvar::new(),
    });
    if let Ok(mut map) = pending.lock() {
        map.insert(call_id.clone(), Arc::clone(&slot));
    } else {
        reply_socket(
            &mut stream,
            &json!({ "ok": false, "error": "Host tool bridge unavailable." }),
        );
        return;
    }

    send(&json!({
        "type": "host_tool_call",
        "callId": call_id,
        "sessionId": req.session_id,
        "ownerUserId": req.owner_user_id,
        "action": req.action,
        "params": req.params,
    }));

    let response = wait_for_result(&slot, CALL_TIMEOUT);
    if let Ok(mut map) = pending.lock() {
        map.remove(&call_id);
    }
    reply_socket(&mut stream, &response);
}

fn accept_loop(
    listener: UnixListener,
    key: String,
    stop: Arc<AtomicBool>,
    pending: Arc<Mutex<HashMap<String, Arc<PendingCall>>>>,
) {
    let mut workers: Vec<JoinHandle<()>> = Vec::new();
    while !stop.load(Ordering::Acquire) {
        let Ok((stream, _)) = listener.accept() else {
            thread::park_timeout(Duration::from_millis(40));
            continue;
        };
        workers.retain(|handle| !handle.is_finished());
        if workers.len() >= 16 {
            continue;
        }
        let key = key.clone();
        let pending = Arc::clone(&pending);
        if let Ok(handle) =
            thread::Builder::new().spawn(move || handle_client(stream, &key, &pending))
        {
            workers.push(handle);
        }
    }
}

impl Bridge {
    pub(crate) fn start() -> io::Result<Self> {
        ensure_socket_dir().map_err(io::Error::other)?;
        let socket_path = term_socket_dir().join(format!("bridge-{}.sock", random_hex(12)));
        let key = generate_key()?;
        let listener = UnixListener::bind(&socket_path)?;
        let _ = fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600));
        listener.set_nonblocking(true)?;

        let pid = i32::try_from(std::process::id()).map_err(io::Error::other)?;
        let pointer = BridgePointer {
            socket: socket_path.to_string_lossy().into_owned(),
            key: key.clone(),
            pid,
            owner: crate::shared::owner(),
        };
        let pointer_file = pointer_path();
        if let Err(err) = write_pointer(&pointer_file, &pointer) {
            let _ = fs::remove_file(&socket_path);
            return Err(err);
        }

        let stop = Arc::new(AtomicBool::new(false));
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let handle = {
            let stop = Arc::clone(&stop);
            let pending = Arc::clone(&pending);
            thread::Builder::new().spawn(move || accept_loop(listener, key, stop, pending))?
        };
        Ok(Self {
            socket_path,
            pointer_path: pointer_file,
            stop,
            pending,
            listener: Some(handle),
        })
    }

    pub(crate) fn resolve(&self, msg: &Value) {
        let Some(call_id) = msg.get("callId").and_then(Value::as_str) else {
            return;
        };
        let slot = self
            .pending
            .lock()
            .ok()
            .and_then(|mut map| map.remove(call_id));
        let Some(slot) = slot else {
            return;
        };
        let ok = msg.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let payload = if ok {
            json!({ "ok": true, "result": msg.get("result").cloned().unwrap_or(Value::Null) })
        } else {
            let error = msg
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Workspace operation failed.");
            json!({ "ok": false, "error": error })
        };
        if let Ok(mut guard) = slot.result.lock() {
            *guard = Some(payload);
            slot.ready.notify_all();
        };
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = fs::remove_file(&self.socket_path);
        if let Ok(current) = read_pointer(&self.pointer_path) {
            if current.socket == self.socket_path.to_string_lossy() {
                let _ = fs::remove_file(&self.pointer_path);
            }
        }
        if let Ok(mut map) = self.pending.lock() {
            for (_, slot) in map.drain() {
                if let Ok(mut guard) = slot.result.lock() {
                    *guard = Some(json!({ "ok": false, "error": "Benri desktop disconnected." }));
                    slot.ready.notify_all();
                }
            }
        }
        if let Some(handle) = self.listener.take() {
            handle.thread().unpark();
            let _ = handle.join();
        }
    }
}

pub(crate) fn call_host_tool(
    session_id: &str,
    owner_user_id: &str,
    action: &str,
    params: Value,
) -> Result<Value, String> {
    if !allowed_action(action) {
        return Err("Unsupported workspace action.".to_owned());
    }
    let pointer = read_pointer(&pointer_path())?;
    if !is_pid_alive(pointer.pid) {
        return Err("Benri desktop is disconnected. Reconnect to manage workspaces.".to_owned());
    }
    if pointer.owner != crate::shared::owner() {
        return Err("Host tool bridge does not match the active project owner.".to_owned());
    }
    let mut stream = UnixStream::connect(&pointer.socket)
        .map_err(|_| "Benri desktop is disconnected. Reconnect to manage workspaces.".to_owned())?;
    same_user(&stream).map_err(|_| "Unauthorized host tool bridge socket.".to_owned())?;
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_read_timeout(Some(CALL_TIMEOUT + Duration::from_secs(5)));

    let request = BridgeRequest {
        key: pointer.key,
        session_id: session_id.to_owned(),
        owner_user_id: owner_user_id.to_owned(),
        action: action.to_owned(),
        params,
    };
    let bytes = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
    write_bytes(&mut stream, &bytes).map_err(|_| "Failed to send workspace request.".to_owned())?;
    let raw = read_bytes(&mut stream, MAX_MSG_BYTES)
        .map_err(|_| "Workspace operation failed or Benri desktop disconnected.".to_owned())?;
    let response: Value =
        serde_json::from_slice(&raw).map_err(|_| "Invalid workspace tool response.".to_owned())?;
    if response.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(response.get("result").cloned().unwrap_or(Value::Null))
    } else {
        Err(response
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Workspace operation failed.")
            .to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_pending_bridge_calls_by_call_id() {
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let slot = Arc::new(PendingCall {
            result: Mutex::new(None),
            ready: Condvar::new(),
        });
        pending
            .lock()
            .unwrap()
            .insert("call-1".into(), Arc::clone(&slot));
        let bridge = Bridge {
            socket_path: PathBuf::from("/tmp/benri-nonexistent-test-bridge.sock"),
            pointer_path: PathBuf::from("/tmp/benri-nonexistent-test-bridge.json"),
            stop: Arc::new(AtomicBool::new(true)),
            pending: Arc::clone(&pending),
            listener: None,
        };
        bridge.resolve(&json!({
            "type": "host_tool_result",
            "callId": "call-1",
            "ok": true,
            "result": { "workspaces": [] },
        }));
        let out = wait_for_result(&slot, Duration::from_secs(1));
        assert_eq!(out["ok"], true);
        assert_eq!(out["result"]["workspaces"], json!([]));
    }
}
