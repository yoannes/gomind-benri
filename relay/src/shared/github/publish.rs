use super::{activity, api, field, git, Context, Grant, Result, Store};
use crate::sessions::{self, SessionMeta};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::path::Path;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    grant: String,
    session: String,
    turn: String,
    head: git::Head,
}

const APPROVAL: &str = "github-push.json";

fn read(dir: &Path) -> Option<Approval> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join(APPROVAL))
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > 8192 {
        return None;
    }
    serde_json::from_reader(file.take(8193)).ok()
}

fn eligible(c: &Context, agent: &SessionMeta, path: &str) -> bool {
    !agent.archived
        && agent.kind == "agent"
        && agent.state == "working"
        && agent.owner_user_id.as_deref() == Some(&c.owner())
        && agent.worktree_path == path
        && agent.autopilot.is_none()
        && agent.turn_id.is_some()
}

pub(super) fn agents(c: &Context, g: &Grant, head: &git::Head) -> Value {
    let list: Vec<Value> = sessions::list_agent_metas_for_worktree(&head.path)
        .into_iter()
        .filter(|a| eligible(c, a, &head.path))
        .take(64)
        .filter_map(|a| {
            let dir = sessions::session_dir_for(&a.id).ok()?;
            let approved = read(&dir).is_some_and(|p| p.grant == g.id && Some(p.turn) == a.turn_id);
            Some(json!({"session":a.id,"turn":a.turn_id,"approved":approved}))
        })
        .collect();
    json!(list)
}

fn approval(c: &Context, g: &Grant, head: git::Head, msg: &Value, enable: bool) -> Result<Value> {
    let session = field(msg, "session")?;
    let turn = field(msg, "turn")?;
    let dir = sessions::session_dir_for(session).map_err(|_| "denied")?;
    // Same directory lock used by the agent when completing a turn.
    let lock = File::open(&dir).map_err(|_| "stale")?;
    lock.try_lock().map_err(|_| "busy")?;
    let meta = sessions::read_reconciled_meta(&dir).ok_or("stale")?;
    if !eligible(c, &meta, &head.path)
        || meta.id != session
        || meta.turn_id.as_deref() != Some(turn)
    {
        return Err("stale");
    }
    let file = dir.join(APPROVAL);
    if enable {
        let data = Approval {
            grant: g.id.clone(),
            session: session.to_owned(),
            turn: turn.to_owned(),
            head: head.clone(),
        };
        sessions::write_json_atomic(&file, &data).map_err(|_| "storage")?;
    } else {
        fs::remove_file(file).map_err(|_| "stale")?;
    }
    drop(lock);
    activity::record(
        c,
        &head.path,
        if enable {
            "pushApproved"
        } else {
            "pushCanceled"
        },
    );
    Ok(json!({}))
}

fn open_pull(
    c: &Context,
    g: &Grant,
    store: &Store,
    head: &git::Head,
    msg: &Value,
) -> Result<Value> {
    let base = field(msg, "base")?;
    let title = field(msg, "title")?;
    if !git::valid_branch(base)
        || base == head.branch
        || title.trim().is_empty()
        || title.len() > 240
        || title.chars().any(char::is_control)
    {
        return Err("request");
    }
    if !git::published(g, head, &store.root)? {
        return Err("push_first");
    }
    head.verify(c, g)?;
    let result = api::pull(c, g, head, base, title)?;
    activity::record_commit(c, &head.path, "pullRequest", Some(&head.commit));
    Ok(result)
}

pub(super) fn action(
    c: &Context,
    store: &Store,
    g: &Grant,
    msg: &Value,
    action: &str,
) -> Result<Value> {
    let head = git::Head::load(c, field(msg, "workspace")?)?;
    if head.branch != field(msg, "branch")? || head.commit != field(msg, "commit")? {
        return Err("stale");
    }
    if !g.operations.iter().any(|op| op == "push") {
        return Err("denied");
    }
    match action {
        "push" => {
            let result = git::push(c, g, &head, &store.root);
            record_push(c, &head.path, result.map(|()| head.commit.as_str()));
            result.map(|_| json!({}))
        }
        "pull" => open_pull(c, g, store, &head, msg),
        "approve" | "withdraw" => approval(c, g, head, msg, action == "approve"),
        _ => Err("request"),
    }
}

fn publish(c: &Context, dir: &Path, meta: &SessionMeta, p: &Approval) -> Result<String> {
    let store = Store::open(c, true)?;
    let g = store.read()?.ok_or("disconnected")?;
    if !g.active(c, &p.grant)
        || p.head.path != meta.worktree_path
        || meta.state != "done"
        || meta.archived
        || meta.owner_user_id.as_deref() != Some(&c.owner())
        || meta.autopilot.is_some()
        || !sessions::still_current(dir, meta)
    {
        return Err("stale");
    }
    let head = p.head.advanced(c)?;
    git::push(c, &g, &head, &store.root)?;
    Ok(head.commit)
}

fn record_push(c: &Context, path: &str, result: Result<&str>) {
    match result {
        Ok(sha) => activity::record_commit(c, path, "pushed", Some(sha)),
        Err("stale" | "denied" | "disconnected" | "busy" | "hook") => {
            activity::record(c, path, "pushSkipped")
        }
        Err(_) => activity::record(c, path, "pushFailed"),
    }
}

// Called by the detached worker, including when no desktop is connected.
// Consume only this exact turn's approval. A follow-up never inherits it.
pub(super) fn finish(c: &Context, dir: &Path, meta: &SessionMeta, turn: &str) {
    let Some(p) = take_approval(dir, meta, turn) else {
        return;
    };
    let result = publish(c, dir, meta, &p);
    record_push(c, &meta.worktree_path, result.as_deref().map_err(|e| *e));
}

fn take_approval(dir: &Path, meta: &SessionMeta, turn: &str) -> Option<Approval> {
    if !dir.join(APPROVAL).exists() {
        return None;
    }
    let lock = File::open(dir).ok()?;
    lock.lock().ok()?;
    let p = read(dir)?;
    if p.session != meta.id || p.turn != turn {
        return None;
    }
    fs::remove_file(dir.join(APPROVAL)).ok()?;
    Some(p)
}
