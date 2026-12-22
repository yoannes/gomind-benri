//! GO-145. The desktop sees authorization links during setup and a limited
//! status projection. Credentials, token requests and Git traffic stay here.
mod api;
mod git;
mod process;
mod publish;

use super::{activity, Context};
use crate::protocol::{home_dir, sha256_hex, unix_ts_secs};
use crate::sessions::write_json_atomic;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, &'static str>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    secret: String,
    repository: String,
    operations: Vec<String>,
    attempt: String,
    id: String,
    repository_id: u64,
    closing: bool,
}

fn valid_id(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn valid_operations(ops: &[String]) -> bool {
    ops.iter()
        .map(String::as_str)
        .eq(api::OPERATIONS.iter().copied().take(ops.len()))
        && (1..=3).contains(&ops.len())
}

impl Grant {
    fn valid(&self) -> bool {
        self.secret.strip_prefix("br_").is_some_and(|s| {
            s.len() == 43
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        }) && git::valid_repo(&self.repository)
            && valid_operations(&self.operations)
            && valid_id(&self.attempt, 32)
            && (valid_id(&self.id, 26) || (self.repository_id == 0 && self.id.is_empty()))
    }
    fn matches(&self, c: &Context) -> bool {
        git::origin(&c.repository).is_ok_and(|name| name.eq_ignore_ascii_case(&self.repository))
    }
    fn url(&self) -> String {
        format!("https://github.com/{}.git", self.repository)
    }
    fn active(&self, c: &Context, id: &str) -> bool {
        self.repository_id != 0 && !self.closing && self.id == id && self.matches(c) && c.allowed()
    }
}

fn admin(c: &Context) -> bool {
    c.policy
        .parent()
        .and_then(Path::parent)
        .and_then(|dir| fs::read_to_string(dir.join("admin")).ok())
        .is_some_and(|value| value.trim() == c.uid.to_string())
}

// Scope grants to the server's configured checkout, never a client project ID
// or the individual SSH user's workspace. Same-UID shells must be trusted.
struct Store {
    root: PathBuf,
    lock: Option<File>,
}

fn private_dir(path: &Path) -> Result<()> {
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err("storage"),
        _ => {}
    }
    let meta = fs::symlink_metadata(path).map_err(|_| "storage")?;
    // SAFETY: geteuid takes no parameters and has no preconditions.
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
        return Err("storage");
    }
    Ok(())
}

impl Store {
    fn open(c: &Context, write: bool) -> Result<Self> {
        let base = home_dir().join(".benri-github");
        let root = base.join(sha256_hex(c.repository.as_bytes()));
        // Do not put credentials under a checkout, even if a project was
        // accidentally pointed at the service account's entire home.
        if write
            && fs::canonicalize(home_dir())
                .map_err(|_| "storage")?
                .starts_with(
                    fs::canonicalize(&c.repository)
                        .unwrap_or_else(|_| PathBuf::from(&c.repository)),
                )
        {
            return Err("storage");
        }
        private_dir(&base)?;
        private_dir(&root)?;
        // Status reads use the atomic on-disk snapshot. Opening the UI must
        // never contend with a detached worker completing an approved push.
        let lock = if write {
            let file = File::open(&root).map_err(|_| "storage")?;
            file.try_lock().map_err(|_| "busy")?;
            Some(file)
        } else {
            None
        };
        if !c.allowed() {
            return Err("denied");
        }
        Ok(Self { root, lock })
    }

    fn path(&self) -> PathBuf {
        self.root.join("grant.json")
    }

    fn read(&self) -> Result<Option<Grant>> {
        let file = match File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.path())
        {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("storage"),
        };
        let meta = file.metadata().map_err(|_| "storage")?;
        if !meta.is_file() || meta.nlink() != 1 || meta.mode() & 0o077 != 0 || meta.len() > 4096 {
            return Err("storage");
        }
        // SAFETY: geteuid takes no parameters and has no preconditions.
        if meta.uid() != unsafe { libc::geteuid() } {
            return Err("storage");
        }
        let grant: Grant = serde_json::from_reader(file.take(4097)).map_err(|_| "storage")?;
        if !grant.valid() {
            return Err("storage");
        }
        Ok(Some(grant))
    }

    fn save(&self, g: &Grant) -> Result<()> {
        if self.lock.is_none() || !g.valid() {
            return Err("invalid_response");
        }
        write_json_atomic(&self.path(), g).map_err(|_| "storage")
    }

    fn disconnect(&self, mut grant: Grant) -> Result<Value> {
        // Even if the server reply is lost, prevent local use and keep the
        // credential so the admin can complete revocation.
        grant.closing = true;
        self.save(&grant)?;
        match api::broker(&grant, "grant", None) {
            Ok(_) | Err("invalid_credential" | "revoked") => {}
            Err(_) => return Err("revoking"),
        }
        fs::remove_file(self.path()).map_err(|_| "storage")?;
        Ok(json!({}))
    }

    fn start(&self, c: &Context, msg: &Value) -> Result<Value> {
        let repository = git::origin(&c.repository)?;
        let attempt = field(msg, "attempt")?;
        let level = msg["level"]
            .as_u64()
            .filter(|v| (1..=3).contains(v))
            .ok_or("request")?;
        if !valid_id(attempt, 32) || repository != field(msg, "repository")? {
            return Err("stale");
        }
        let redirect = field(msg, "redirect")?;
        if !matches!(
            redirect,
            "http://127.0.0.1:32145/github/callback" | "http://127.0.0.1:32146/github/callback"
        ) {
            return Err("request");
        }
        let mut grant = Grant {
            secret: api::credential()?,
            repository,
            operations: api::OPERATIONS
                .iter()
                .take(usize::try_from(level).map_err(|_| "request")?)
                .map(|s| s.to_string())
                .collect(),
            attempt: attempt.to_owned(),
            id: String::new(),
            repository_id: 0,
            closing: false,
        };
        self.save(&grant)?;
        let result = api::broker(
            &grant,
            "github/setup",
            Some(json!({
                "repository":grant.repository,"operations":grant.operations,"redirect_uri":redirect
            })),
        )?;
        grant.id = field(&result, "grant_id")?.to_owned();
        if !valid_id(&grant.id, 26)
            || result["expires_at"]
                .as_f64()
                .is_none_or(|t| t <= unix_ts_secs())
        {
            return Err("setup");
        }
        self.save(&grant)?;
        Ok(
            json!({"install":field(&result,"install_url")?,"authorize":field(&result,"authorize_url")?}),
        )
    }

    fn complete(&self, c: &Context, mut g: Grant, msg: &Value) -> Result<Value> {
        if g.repository_id != 0 || g.closing || g.attempt != field(msg, "attempt")? || !g.matches(c)
        {
            return Err("stale");
        }
        let code = field(msg, "code")?;
        let state = field(msg, "state")?;
        if code.is_empty() || code.len() > 512 || state.len() != 43 {
            return Err("setup");
        }
        let result = api::broker(
            &g,
            "github/callback",
            Some(json!({"grant_id":g.id,"code":code,"state":state})),
        )?;
        if result["grant_id"] != g.id
            || result["operations"] != json!(g.operations)
            || !field(&result, "repository")?.eq_ignore_ascii_case(&g.repository)
            || !admin(c)
            || !c.allowed()
            || !g.matches(c)
        {
            return Err("stale");
        }
        g.repository_id = result["repository_id"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or("invalid_response")?;
        self.save(&g)?;
        Ok(json!({}))
    }
}

fn field<'a>(msg: &'a Value, key: &str) -> Result<&'a str> {
    msg[key].as_str().ok_or("request")
}

fn status(c: &Context, grant: Option<Grant>, msg: &Value) -> Result<Value> {
    let Some(g) = grant else {
        return Ok(
            json!({"state":"disconnected","repository":git::origin(&c.repository)?,"admin":admin(c),"operations":[],"id":""}),
        );
    };
    let state = if g.closing {
        "revoking"
    } else if g.repository_id == 0 {
        "pending"
    } else if !g.matches(c) {
        "mismatch"
    } else {
        "connected"
    };
    let mut result = json!({"state":state,"repository":g.repository,"admin":admin(c),"operations":g.operations,"id":g.attempt});
    if state == "connected" {
        if let Some(path) = msg["workspace"].as_str() {
            let head = git::Head::load(c, path)?;
            result["branch"] = json!(head.branch);
            result["commit"] = json!(head.commit);
            result["agents"] = publish::agents(c, &g, &head);
        }
    }
    Ok(result)
}

fn dispatch(c: &Context, msg: &Value) -> Result<Value> {
    let action = field(msg, "action")?;
    let store = Store::open(c, action != "status")?;
    let grant = store.read()?;
    if action == "status" {
        return status(c, grant, msg);
    }
    if matches!(action, "start" | "complete" | "disconnect" | "cancel") && !admin(c) {
        return Err("denied");
    }
    if action == "start" && grant.is_none() {
        return store.start(c, msg);
    }
    let g = grant.ok_or("disconnected")?;
    if field(msg, "attempt")? != g.attempt {
        return Err("stale");
    }
    match action {
        "disconnect" => store.disconnect(g),
        "cancel" if g.repository_id == 0 => store.disconnect(g),
        "complete" => store.complete(c, g, msg),
        _ if !g.active(c, &g.id) => Err("stale"),
        "fetch" => {
            git::fetch(c, &g, &store.root)?;
            Ok(json!({}))
        }
        _ => publish::action(c, &store, &g, msg, action),
    }
}

fn acquire_slot(active: &std::sync::atomic::AtomicUsize, limit: usize) -> bool {
    use std::sync::atomic::Ordering;
    let mut current = active.load(Ordering::Relaxed);
    while current < limit {
        match active.compare_exchange_weak(
            current,
            current + 1,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return true,
            Err(next) => current = next,
        }
    }
    false
}

pub(super) fn request(c: &'static Context, msg: &Value) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static ACTIVE: AtomicUsize = AtomicUsize::new(0);
    if !acquire_slot(&ACTIVE, 4) {
        super::reply(&msg["reqId"], Ok(json!({"ok":false,"code":"busy"})));
        return;
    }
    let request = msg.clone();
    if std::thread::Builder::new()
        .spawn(move || {
            let result = handle(c, &request);
            ACTIVE.fetch_sub(1, Ordering::Relaxed);
            super::reply(&request["reqId"], Ok(result));
        })
        .is_err()
    {
        ACTIVE.fetch_sub(1, Ordering::Relaxed);
        super::reply(&msg["reqId"], Ok(json!({"ok":false,"code":"busy"})));
    }
}

fn handle(c: &Context, msg: &Value) -> Value {
    match dispatch(c, msg) {
        Ok(data) if c.allowed() => json!({"ok":true,"data":data}),
        Ok(_) => json!({"ok":false,"code":"denied"}),
        Err(code) => json!({"ok":false,"code":code}),
    }
}

pub(crate) fn finish(dir: &Path, session: &crate::sessions::SessionMeta, turn: &str) {
    if let Some(c) = super::MEMBER.get() {
        publish::finish(c, dir, session, turn);
    }
}
