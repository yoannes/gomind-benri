use super::{active_paths, root, session_jobs, Error, Registry, Result};
use serde_json::{json, Value};
use std::path::Path;

pub(crate) fn handle(msg: &Value) {
    let (id, owner, session, job) = (
        msg["reqId"].clone(),
        crate::str_field(msg, "ownerUserId"),
        crate::str_field(msg, "sessionId"),
        crate::str_field(msg, "jobId"),
    );
    let stop = msg["type"] == "benri_job_stop";
    let workspace = crate::str_field(msg, "worktreePath");
    std::thread::spawn(move || {
        let result = desktop(&owner, &session, &job, &workspace, stop);
        let frame = match result {
            Ok(data) if !crate::shared::revoked() => {
                json!({"type":"rpc_result","reqId":id,"ok":true,"result":data})
            }
            _ => {
                json!({"type":"rpc_result","reqId":id,"ok":false,"error":"Job unavailable for this session."})
            }
        };
        crate::protocol::send(&frame);
    });
}

fn desktop(owner: &str, session: &str, id: &str, workspace: &str, stop: bool) -> Result<Value> {
    let dir = crate::sessions::session_dir_for(session).map_err(|_| Error::Denied)?;
    let meta = crate::sessions::read_meta(&dir).ok_or(Error::Denied)?;
    if meta.id != session
        || (!workspace.is_empty() && workspace != meta.worktree_path)
        || meta.archived
        || crate::sessions::is_session_read_only_for(&meta, owner)
    {
        return Err(Error::Denied);
    }
    crate::shared::check_workspace(Path::new(&meta.worktree_path)).map_err(|_| Error::Denied)?;
    if crate::shared::revoked() {
        return Err(Error::Denied);
    }
    if id.is_empty() && !stop {
        return Ok(json!({"jobs":session_jobs(owner,session)}));
    }
    let mut reg = Registry::open(&root())?;
    let record = reg.get(id)?;
    if !record.belongs(owner, session)
        || record.job.worktree_path != meta.worktree_path
        || record.job.autopilot != meta.autopilot
    {
        return Err(Error::Denied);
    }
    if stop {
        reg.stop(id)?;
    }
    Ok(json!({"job":reg.get(id)?.job}))
}

pub(crate) fn busy(msg: &Value) {
    let (req_id, path) = (msg["reqId"].clone(), crate::str_field(msg, "worktreePath"));
    std::thread::spawn(move || {
        let idle = active_paths(&root())
            .is_ok_and(|paths| !paths.iter().any(|p| Path::new(p) == Path::new(&path)));
        crate::protocol::send(
            &json!({"type":"rpc_result","reqId":req_id,"ok":true,"result":{"busy":!idle}}),
        );
    });
}

// Job changes share the parent inspector's subscription and cancellation
// token. They never reset the terminal buffer or resend chat transcripts.
pub(crate) fn subscribe(
    sub_id: String,
    session: String,
    owner: String,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    use crate::{
        protocol::{send, SHUTDOWN},
        sessions,
    };
    use std::sync::atomic::Ordering;
    std::thread::spawn(move || {
        let Ok(dir) = sessions::session_dir_for(&session) else {
            return;
        };
        let mut last = None;
        let kind = if sessions::is_benri_agent_id(&session) {
            "agent"
        } else {
            "terminal"
        };
        while !stop.load(Ordering::Acquire) && !SHUTDOWN.load(Ordering::Acquire) {
            let Some(meta) = sessions::read_meta(&dir) else {
                return;
            };
            if meta.id != session
                || meta.archived
                || sessions::is_session_read_only_for(&meta, &owner)
                || crate::shared::revoked()
            {
                return;
            }
            let jobs = session_jobs(&owner, &session);
            if last.as_ref() != Some(&jobs)
                && !stop.load(Ordering::Acquire)
                && !crate::shared::revoked()
            {
                send(
                    &json!({"type":"benri_jobs_state","subId":sub_id,"sessionId":session,"kind":kind,"jobs":jobs}),
                );
                last = Some(jobs);
            }
            sessions::wait_stop(&stop, std::time::Duration::from_millis(650));
        }
    });
}
