//! Only publish summaries. Session metadata, terminal output and prompts
//! stay in the member's own relay namespace.
use super::{members, Context};
use crate::protocol::{random_hex, run_cmd, send, unix_ts_secs};
use crate::sessions::{ensure_dir_0700, read_reconciled_meta, write_json_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

const MAX_EVENTS: usize = 250;
static BUSY: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Deserialize, Default)]
struct Journal {
    events: Vec<Event>,
    heads: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize)]
struct Event {
    id: String,
    time: f64,
    member: Option<String>,
    workspace: String,
    action: String,
    commit: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Visit {
    member: String,
    workspace: String,
    time: f64,
}

#[derive(Serialize, Default)]
struct Presence {
    online: bool,
    viewing: BTreeSet<String>,
    terminals: BTreeSet<String>,
    agents: BTreeSet<String>,
    jobs: BTreeSet<String>,
}

fn visit_file(c: &Context) -> PathBuf {
    c.root().join("visits").join(&c.connection)
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| "Invalid shared activity file.".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("Could not read shared activity.".into()),
    }
}

fn history(c: &Context, update: impl FnOnce(&mut Journal) -> bool) -> Result<Vec<Event>, String> {
    let root = c.root();
    ensure_dir_0700(&root)?;
    let lock = File::open(&root).map_err(|_| "Activity storage unavailable.")?;
    lock.lock().map_err(|_| "Could not lock activity.")?;
    let path = root.join("activity.json");
    let mut journal: Journal = read(&path)?.unwrap_or_default();
    if update(&mut journal) {
        let excess = journal.events.len().saturating_sub(MAX_EVENTS);
        journal.events.drain(..excess);
        write_json_atomic(&path, &journal)?;
    }
    Ok(journal.events)
}

fn append(
    entries: &mut Vec<Event>,
    member: Option<String>,
    path: &str,
    action: &str,
    commit: Option<String>,
) {
    entries.push(Event {
        id: random_hex(12),
        time: unix_ts_secs(),
        member,
        workspace: path.to_owned(),
        action: action.to_owned(),
        commit,
    });
}

pub(super) fn record(c: &Context, path: &str, action: &str) {
    record_commit(c, path, action, None);
}

pub(super) fn record_commit(c: &Context, path: &str, action: &str, commit: Option<&str>) {
    if history(c, |journal| {
        append(
            &mut journal.events,
            Some(c.name.clone()),
            path,
            action,
            commit.map(str::to_owned),
        );
        true
    })
    .is_err()
    {
        eprintln!("shared_activity_write_failed");
    }
}

pub(super) fn event(c: &Context, msg: &Value) -> Result<Value, String> {
    let path = msg["workspace"].as_str().ok_or("Missing workspace.")?;
    let action = msg["action"].as_str().ok_or("Missing action.")?;
    if !matches!(
        action,
        "created" | "archiving" | "archived" | "archiveFailed"
    ) || !path.starts_with('/')
        || path.len() > 4096
    {
        return Err("Invalid workspace action.".into());
    }
    if matches!(action, "created" | "archiving") {
        c.check_workspace(Path::new(path))?;
    }
    if action == "archiving" {
        let visits = c.root().join("visits");
        ensure_dir_0700(&visits)?;
        if presence(c, &visits)?.iter().any(|(name, p)| {
            p.jobs.contains(path)
                || (name != &c.name && (p.agents.contains(path) || p.terminals.contains(path)))
        }) {
            return Err("A job or teammate session is running here.".into());
        }
    }
    if !c.allowed() {
        return Err("Project access revoked.".into());
    }
    record(c, path, action);
    Ok(json!(true))
}

// A diff is returned only to the member who requested it. It is never
// included in a heartbeat, presence record or the shared journal.
pub(super) fn staged(c: &Context, msg: &Value) -> Result<Value, String> {
    let path = msg["workspace"].as_str().ok_or("Missing workspace.")?;
    c.check_workspace(Path::new(path))?;
    let (code, text, _) = crate::protocol::run_cmd_limited(
        "git",
        &[
            "--no-optional-locks",
            "-C",
            path,
            "diff",
            "--cached",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--",
        ],
        5,
        None,
        1_048_577,
    );
    if code != 0 || text.len() > 1_048_576 || !c.allowed() {
        return Err("Cannot display this staged diff.".into());
    }
    Ok(json!(text))
}

fn git_locked(workspace: &str) -> bool {
    let root = Path::new(workspace);
    let marker = root.join(".git");
    let dir = if marker.is_file() {
        let Ok(text) = fs::read_to_string(&marker) else {
            return false;
        };
        let Some(dir) = text.trim().strip_prefix("gitdir: ") else {
            return false;
        };
        root.join(dir)
    } else {
        marker
    };
    dir.join("index.lock").exists() || dir.join("HEAD.lock").exists()
}

fn workspace_heads(c: &Context) -> Option<BTreeMap<String, String>> {
    if !Path::new(&c.repository).join(".git").exists() {
        return None;
    }
    let (code, output, _) = run_cmd(
        "git",
        &["-C", &c.repository, "worktree", "list", "--porcelain", "-z"],
        3,
        None,
    );
    if code != 0 {
        return None;
    }
    let mut heads = BTreeMap::new();
    for record in output.split("\0\0").take(1000) {
        let mut fields = record.split('\0');
        let path = fields.next()?.strip_prefix("worktree ");
        let head = fields.next().and_then(|s| s.strip_prefix("HEAD "));
        if let (Some(path), Some(head)) = (path, head) {
            heads.insert(path.to_owned(), head.to_owned());
        }
    }
    Some(heads)
}

// A changed HEAD may also be a checkout or a reset. Never infer the
// requesting member from an author email or from who happened to be online.
fn update_heads(journal: &mut Journal, heads: Option<BTreeMap<String, String>>) -> bool {
    let Some(current) = heads else { return false };
    if current == journal.heads {
        return false;
    }
    for (path, head) in &current {
        if journal.heads.get(path).is_some_and(|old| old != head) {
            append(&mut journal.events, None, path, "head", Some(head.clone()));
        }
    }
    journal.heads = current;
    true
}

fn running_sessions(scope: &Path, entry: &mut Presence) -> Result<(), String> {
    entry
        .jobs
        .extend(crate::cli::jobs::active_paths(&scope.join("jobs"))?);
    if let Ok(runs) = fs::read_dir(scope.join("autopilot")) {
        for run in runs.flatten() {
            if let Some(meta) = crate::autopilot::read_reconciled_run_meta(&run.path()) {
                if !meta.archived && meta.status == "running" {
                    entry.agents.insert(meta.worktree_path);
                }
            }
        }
    }
    let sessions = scope.join("sessions");
    if !sessions.exists() {
        return Ok(());
    }
    for file in fs::read_dir(sessions)
        .map_err(|_| "Cannot list shared sessions.")?
        .flatten()
    {
        if !file.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Some(meta) = read_reconciled_meta(&file.path()) else {
            continue;
        };
        if meta.archived {
            continue;
        }
        match (meta.kind.as_str(), meta.state.as_str()) {
            ("agent", "working") => {
                entry.agents.insert(meta.worktree_path);
            }
            ("terminal", "running") => {
                entry.terminals.insert(meta.worktree_path);
            }
            _ => {}
        }
    }
    Ok(())
}

fn presence(c: &Context, visits: &Path) -> Result<BTreeMap<String, Presence>, String> {
    let mut status = BTreeMap::<String, Presence>::new();
    let active = members(&c.policy, &c.repository).ok_or("Shared project access unavailable.")?;
    for (uid, name) in active {
        let entry = status.entry(name).or_default();
        let scope = c.root().join(format!("ssh-{uid}"));
        running_sessions(&scope, entry)?;
    }
    for file in fs::read_dir(visits)
        .map_err(|_| "Cannot list active viewers.")?
        .flatten()
    {
        // An atomic writer may still be filling its temporary file.
        if file.file_name().len() != 24 {
            continue;
        }
        let Some(visit) = read::<Visit>(&file.path())? else {
            continue;
        };
        if unix_ts_secs() - visit.time > 30.0 {
            let _ = fs::remove_file(file.path());
        } else if let Some(member) = status.get_mut(&visit.member) {
            member.online = true;
            if !visit.workspace.is_empty() {
                member.viewing.insert(visit.workspace);
            }
        }
    }
    Ok(status)
}

fn refresh(c: &Context, workspace: String) -> Result<Value, String> {
    let visits = c.root().join("visits");
    ensure_dir_0700(&visits)?;
    let path = visit_file(c);
    let prior: Option<Visit> = read(&path)?;
    let heads = workspace_heads(c);
    if !workspace.is_empty()
        && workspace != c.repository
        && !heads
            .as_ref()
            .is_some_and(|all| all.contains_key(&workspace))
    {
        return Err("Workspace no longer available.".into());
    }
    let opened = !workspace.is_empty() && prior.is_none_or(|v| v.workspace != workspace);
    write_json_atomic(
        &path,
        &Visit {
            member: c.name.clone(),
            workspace: workspace.clone(),
            time: unix_ts_secs(),
        },
    )?;
    let locked: Vec<_> = heads
        .iter()
        .flat_map(|map| map.keys())
        .filter(|path| git_locked(path))
        .cloned()
        .collect();
    let events = history(c, |journal| {
        let changed = update_heads(journal, heads);
        if opened {
            append(
                &mut journal.events,
                Some(c.name.clone()),
                &workspace,
                "opened",
                None,
            );
        }
        changed || opened
    })?;
    let status = presence(c, &visits)?;
    Ok(json!({"member":c.name,"people":status,"events":events,"locked":locked}))
}

pub(super) fn snapshot(c: &'static Context, msg: &Value) {
    let id = msg["reqId"].clone();
    let workspace = msg["workspace"].as_str().unwrap_or_default().to_owned();
    if workspace.len() > 4096 || BUSY.swap(true, Ordering::AcqRel) {
        send(&json!({"type":"rpc_result","reqId":id,"ok":false,"error":"Activity refresh busy."}));
        return;
    }
    thread::spawn(move || {
        let result = refresh(c, workspace);
        BUSY.store(false, Ordering::Release);
        match result {
            Ok(data) if c.allowed() => {
                send(&json!({"type":"rpc_result","reqId":id,"ok":true,"result":data}))
            }
            _ => send(
                &json!({"type":"rpc_result","reqId":id,"ok":false,"error":"Shared activity unavailable."}),
            ),
        }
    });
}

pub(super) fn disconnect(c: &Context) {
    let _ = fs::remove_file(visit_file(c));
}
