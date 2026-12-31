use crate::protocol::{
    augmented_path, extract_device_code, extract_first_https_url, home_dir, random_hex, run_cmd,
    send, strip_ansi, unix_ts_secs, which, SHUTDOWN,
};
use crate::usage::fetch_usage;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::CString;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Default)]
struct AccountStatus {
    logged_in: bool,
    email: Option<String>,
    plan: Option<String>,
    auth_method: Option<String>,
    status_text: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAccount {
    pub id: String,
    pub provider: String,
    pub owner_user_id: String,
    pub label: String,
    pub auth_mode: String,
    pub created_at: String,
}

pub(crate) fn sanitize_owner_id(owner_user_id: &str) -> Result<String, String> {
    let trimmed = owner_user_id.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return Err("Sign in with Gomind first (missing owner user ID).".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Invalid owner user ID.".to_string());
    }
    Ok(trimmed.to_string())
}

fn cli_name(provider: &str) -> &str {
    if provider == "antigravity" {
        "agy"
    } else {
        provider
    }
}

fn provider_label(provider: &str) -> &str {
    match provider {
        "claude" => "Claude",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        _ => "Account",
    }
}

fn fallback_label(provider: &str, id: &str) -> String {
    format!(
        "{} {}",
        provider_label(provider),
        &id[id.len().saturating_sub(4)..]
    )
}

pub(crate) const ANTIGRAVITY_APP_DATA_ENV: &str = "BENRI_ANTIGRAVITY_APP_DATA_DIR";

fn is_safe_account_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= 96
        && segment
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Relative path under `$HOME/.gemini/` that `agy --app_data_dir` accepts for an isolated account.
pub(crate) fn antigravity_app_data_rel(cdir: &Path) -> Option<String> {
    let id = cdir.file_name()?.to_str()?;
    let provider_dir = cdir.parent()?;
    if provider_dir.file_name()?.to_str()? != "antigravity" {
        return None;
    }
    let accounts_dir = provider_dir.parent()?;
    if accounts_dir.file_name()?.to_str()? != "accounts" {
        return None;
    }
    let owner = accounts_dir.parent()?.file_name()?.to_str()?;
    if !is_safe_account_segment(owner) || !is_safe_account_segment(id) {
        return None;
    }
    Some(format!("benri/{owner}/{id}"))
}

fn ensure_antigravity_app_data_link_in(gemini_dir: &Path, cdir: &Path) -> Result<String, String> {
    let rel = antigravity_app_data_rel(cdir)
        .ok_or_else(|| "Invalid Antigravity account directory.".to_string())?;
    let link = gemini_dir.join(&rel);
    let parent = link
        .parent()
        .ok_or_else(|| "Invalid Antigravity link path.".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("Cannot prepare Antigravity directory: {e}"))?;
    let _ = fs::set_permissions(gemini_dir.join("benri"), fs::Permissions::from_mode(0o700));
    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    match fs::symlink_metadata(&link) {
        Ok(meta) if meta.file_type().is_symlink() => {
            if fs::read_link(&link).ok().as_deref() == Some(cdir) {
                return Ok(rel);
            }
            fs::remove_file(&link)
                .map_err(|e| format!("Cannot update Antigravity account link: {e}"))?;
        }
        Ok(_) => {
            return Err("Antigravity account link path is occupied by a non-symlink.".to_string());
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(format!("Cannot inspect Antigravity account link: {err}"));
        }
    }
    match std::os::unix::fs::symlink(cdir, &link) {
        Ok(()) => Ok(rel),
        Err(err)
            if err.kind() == std::io::ErrorKind::AlreadyExists
                && fs::read_link(&link).ok().as_deref() == Some(cdir) =>
        {
            Ok(rel)
        }
        Err(err) => Err(format!("Cannot link Antigravity account directory: {err}")),
    }
}

pub(crate) fn ensure_antigravity_app_data_dir(cdir: &Path) -> Result<String, String> {
    ensure_antigravity_app_data_link_in(&home_dir().join(".gemini"), cdir)
}

fn remove_antigravity_app_data_link_in(gemini_dir: &Path, cdir: &Path) {
    let Some(rel) = antigravity_app_data_rel(cdir) else {
        return;
    };
    let link = gemini_dir.join(rel);
    if fs::symlink_metadata(&link).is_ok_and(|m| m.file_type().is_symlink()) {
        let _ = fs::remove_file(&link);
    }
}

fn remove_antigravity_app_data_dir(cdir: &Path) {
    remove_antigravity_app_data_link_in(&home_dir().join(".gemini"), cdir);
}

fn build_login_argv(
    provider: &str,
    bin_path: &str,
    resolved_mode: &str,
    cdir: &Path,
) -> Result<Vec<String>, String> {
    if provider == "claude" {
        Ok(vec![
            bin_path.to_owned(),
            "auth".into(),
            "login".into(),
            if resolved_mode == "console" {
                "--console".into()
            } else {
                "--claudeai".into()
            },
        ])
    } else if provider == "antigravity" {
        let app_data_dir = ensure_antigravity_app_data_dir(cdir)?;
        Ok(vec![
            bin_path.to_owned(),
            "--app_data_dir".into(),
            app_data_dir,
            "login".into(),
            "--no-browser".into(),
        ])
    } else {
        Ok(vec![
            bin_path.to_owned(),
            "login".into(),
            "--device-auth".into(),
        ])
    }
}

// `agy login --status` prints "Signed in as name@example.com (Google OAuth)."
fn antigravity_status_email(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let marker = "signed in as ";
    let start = lower.find(marker)? + marker.len();
    let rest = text.get(start..)?.trim();
    let token = rest
        .split_whitespace()
        .next()?
        .trim_matches(|c: char| matches!(c, '.' | ',' | '(' | ')'));
    (token.contains('@') && !token.contains('/')).then(|| token.to_string())
}

fn login_needs_code_paste(provider: &str, output: &str) -> bool {
    let low = output.to_ascii_lowercase();
    match provider {
        "claude" => low.contains("paste code"),
        "antigravity" => low.contains("authorization code"),
        _ => false,
    }
}

fn account_email(account: &Value) -> Option<String> {
    ["email", "accountEmail"].iter().find_map(|key| {
        let email = account.get(key)?.as_str()?.trim();
        (!email.is_empty()).then(|| email.to_owned())
    })
}

// `codex login status` only reports the sign-in method. Ask the same isolated
// Codex installation for its account metadata without refreshing credentials.
fn codex_email(bin: &str, env: &HashMap<String, Option<String>>) -> Option<String> {
    let result = codex_request(
        bin,
        env,
        "account/read",
        Some(json!({"refreshToken": false})),
        Duration::from_secs(3),
    )?;
    account_email(&result["account"])
}

pub(crate) fn codex_request(
    bin: &str,
    env: &HashMap<String, Option<String>>,
    method: &'static str,
    params: Option<Value>,
    timeout: Duration,
) -> Option<Value> {
    let mut cmd = Command::new(bin);
    cmd.arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (key, value) in env {
        if let Some(value) = value {
            cmd.env(key, value);
        } else {
            cmd.env_remove(key);
        }
    }
    let mut child = cmd.spawn().ok()?;
    let input = child.stdin.take()?;
    let output = BufReader::new(child.stdout.take()?.take(4 * 1024 * 1024));
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(read_codex_request(input, output, method, params));
    });
    let result = rx.recv_timeout(timeout).ok().flatten();
    let _ = child.kill();
    let _ = child.wait();
    result
}

fn read_codex_request(
    mut input: impl Write,
    output: impl BufRead,
    method: &str,
    params: Option<Value>,
) -> Option<Value> {
    let init = json!({
        "id": 1, "method": "initialize",
        "params": {"clientInfo": {"name":"benri", "version": env!("CARGO_PKG_VERSION")}}
    });
    writeln!(input, "{}", init).ok()?;
    for line in output.lines().map_while(Result::ok) {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        match msg["id"].as_u64() {
            Some(1) => {
                msg.get("result")?;
                writeln!(input, "{}", json!({"method":"initialized"})).ok()?;
                let mut read = json!({"id":2, "method":method});
                if let Some(params) = &params {
                    read["params"] = params.clone();
                }
                writeln!(input, "{}", read).ok()?;
            }
            Some(2) => return msg.get("result").cloned(),
            _ => continue,
        }
    }
    None
}

#[derive(Serialize, Deserialize, Default)]
struct AccountsIndexFile {
    accounts: Vec<StoredAccount>,
}

pub struct LoginSession {
    pub owner_user_id: String,
    pub stop: Arc<AtomicBool>,
    pub master_fd: Mutex<Option<libc::c_int>>,
    pub child_pid: Mutex<Option<libc::pid_t>>,
}

impl LoginSession {
    fn read_output(&self, master_fd: libc::c_int, buf: &mut [u8]) -> Option<String> {
        let guard = self.master_fd.lock().ok()?;
        if *guard != Some(master_fd) {
            return None;
        }
        let n = crate::pty::read(master_fd, buf).ok()?;
        if n == 0 {
            return None;
        }
        Some(strip_ansi(&String::from_utf8_lossy(&buf[..n])).replace("\r\n", "\n"))
    }

    pub fn write_line(&self, text: &str) -> Result<(), String> {
        let guard = self.master_fd.lock().expect("master fd mutex poisoned");
        let Some(fd) = *guard else {
            return Err("Login session is no longer active".to_string());
        };
        let payload = format!("{}\r", text.trim());
        let bytes = payload.as_bytes();
        // SAFETY: guard prevents the master being closed and bytes stays readable for its full length.
        let n = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        if n < 0 {
            Err("Failed writing input to PTY".to_string())
        } else {
            Ok(())
        }
    }

    pub fn cancel(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(pid) = *self.child_pid.lock().expect("child pid mutex poisoned") {
            // SAFETY: The session records a positive child PID returned by fork.
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
        }
        if let Some(fd) = self
            .master_fd
            .lock()
            .expect("master fd mutex poisoned")
            .take()
        {
            // SAFETY: Taking the descriptor under the lock transfers sole ownership to this cleanup.
            unsafe {
                libc::close(fd);
            }
        }
    }
}

struct RulePrompt {
    owner: String,
    id: String,
    stopped: AtomicBool,
}

fn stop_prompt(child: &mut std::process::Child, group: bool) {
    if group {
        if let Ok(pid) = i32::try_from(child.id()) {
            if pid > 1 {
                // SAFETY: only rule prompts use process_group(0). The child
                // is still unreaped, so its process group cannot be reused.
                unsafe {
                    libc::kill(-pid, libc::SIGKILL);
                }
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub(crate) fn wait_for_prompt(
    child: &mut std::process::Child,
    limit: Duration,
    group: bool,
    stopped: impl Fn() -> bool,
) -> (i32, bool) {
    let deadline = Instant::now() + limit;
    loop {
        if SHUTDOWN.load(Ordering::SeqCst) || stopped() {
            stop_prompt(child, group);
            return (-1, false);
        }
        match child.try_wait() {
            Ok(Some(status)) => return (status.code().unwrap_or(1), false),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(80)),
            result => {
                stop_prompt(child, group);
                return (-1, result.is_ok());
            }
        }
    }
}

pub struct AccountManager {
    index_lock: Mutex<()>,
    sessions: Mutex<HashMap<String, Arc<LoginSession>>>,
    // One foreground settings assistant per connection. The worker releases
    // its registration on every exit, including account and spawn failures.
    rule_prompt: Mutex<Weak<RulePrompt>>,
    rule_worker: Mutex<Option<thread::JoinHandle<()>>>,
}

impl AccountManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            index_lock: Mutex::new(()),
            sessions: Mutex::new(HashMap::new()),
            rule_prompt: Mutex::default(),
            rule_worker: Mutex::default(),
        })
    }

    fn users_root() -> PathBuf {
        home_dir().join(".local/share/benri/users")
    }

    fn user_accounts_root(owner_user_id: &str) -> Result<PathBuf, String> {
        let safe_owner = sanitize_owner_id(owner_user_id)?;
        Ok(Self::users_root().join(safe_owner).join("accounts"))
    }

    fn accounts_index_path(owner_user_id: &str) -> Result<PathBuf, String> {
        Ok(Self::user_accounts_root(owner_user_id)?.join("accounts.json"))
    }

    fn account_dir(
        owner_user_id: &str,
        provider: &str,
        account_id: &str,
    ) -> Result<PathBuf, String> {
        let safe_provider = match provider {
            "claude" => "claude",
            "codex" => "codex",
            "antigravity" => "antigravity",
            _ => return Err(format!("Unsupported provider: {}", provider)),
        };
        let safe_id: String = account_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if safe_id.is_empty() {
            return Err("Invalid account id".to_string());
        }
        Ok(Self::user_accounts_root(owner_user_id)?
            .join(safe_provider)
            .join(safe_id))
    }

    fn load_index(&self, owner_user_id: &str) -> Vec<StoredAccount> {
        let Ok(p) = Self::accounts_index_path(owner_user_id) else {
            return Vec::new();
        };
        let Ok(raw) = fs::read_to_string(&p) else {
            return Vec::new();
        };
        serde_json::from_str::<AccountsIndexFile>(&raw)
            .map(|f| f.accounts)
            .unwrap_or_default()
    }

    // Connections for the same member have separate dispatchers and
    // mutexes. Hold a per-owner lock across each read/modify/rename.
    fn lock_index(owner: &str) -> Result<Option<fs::File>, String> {
        if crate::shared::owner().is_none() {
            return Ok(None);
        }
        let root = Self::user_accounts_root(owner)?;
        crate::sessions::ensure_dir_0700(&root)?;
        let file = fs::File::open(root).map_err(|_| "Cannot open account directory.")?;
        file.lock().map_err(|_| "Cannot lock account directory.")?;
        Ok(Some(file))
    }

    fn save_index(&self, owner_user_id: &str, accounts: &[StoredAccount]) -> Result<(), String> {
        let root = Self::user_accounts_root(owner_user_id)?;
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let _ = fs::set_permissions(Self::users_root(), fs::Permissions::from_mode(0o700));
        if let Some(user_dir) = root.parent() {
            let _ = fs::set_permissions(user_dir, fs::Permissions::from_mode(0o700));
        }
        let _ = fs::set_permissions(&root, fs::Permissions::from_mode(0o700));
        let path = root.join("accounts.json");
        let tmp = root.join("accounts.json.tmp");
        let data = serde_json::to_string_pretty(&AccountsIndexFile {
            accounts: accounts.to_vec(),
        })
        .map_err(|e| e.to_string())?;
        fs::write(&tmp, data).map_err(|e| e.to_string())?;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(crate) fn resolve_account_env(
        &self,
        owner_user_id: &str,
        provider: &str,
        account_id: &str,
    ) -> Result<HashMap<String, Option<String>>, String> {
        let acc_id = account_id.trim();
        if acc_id.is_empty() {
            if crate::shared::owner().is_some() {
                return Err("Select your account in AI providers for shared mode.".into());
            }
            return Ok(HashMap::new());
        }
        let safe_owner = sanitize_owner_id(owner_user_id)?;
        let record = {
            let _g = self.index_lock.lock().expect("index lock mutex poisoned");
            self.load_index(&safe_owner)
                .into_iter()
                .find(|r| r.id == acc_id)
        };
        let Some(rec) = record else {
            return Err(format!(
                "Account not found for your user on relay: {}",
                acc_id
            ));
        };
        if rec.provider != provider {
            return Err(format!(
                "Account {} belongs to {}, not {}.",
                acc_id, rec.provider, provider
            ));
        }
        let cdir = match Self::account_dir(&safe_owner, &rec.provider, &rec.id) {
            Ok(d) if d.is_dir() => d,
            _ => {
                return Err(format!(
                    "Credentials directory missing for account {}. Sign in again.",
                    rec.id
                ));
            }
        };
        if crate::shared::owner().is_some() {
            if rec.owner_user_id != safe_owner {
                return Err("Sign in again with your selected AI provider account.".into());
            }
            if Self::inspect_account(&safe_owner, &rec)["loggedIn"] != true {
                let account = rec.label.trim();
                return Err(if account.is_empty() {
                    "Sign in again with your selected AI provider account.".into()
                } else {
                    format!("Sign in again to {account} in AI providers.")
                });
            }
        }
        let mut env = Self::build_provider_env(&rec.provider, &cdir);
        if rec.provider == "antigravity" {
            let app_data_dir = ensure_antigravity_app_data_dir(&cdir)?;
            env.insert(ANTIGRAVITY_APP_DATA_ENV.into(), Some(app_data_dir));
        }
        Ok(env)
    }

    pub(crate) fn build_provider_env(
        provider: &str,
        cdir: &Path,
    ) -> HashMap<String, Option<String>> {
        let mut envs = HashMap::new();
        envs.insert("PATH".into(), Some(augmented_path()));
        envs.insert("BROWSER".into(), Some("false".into()));
        envs.insert("DISPLAY".into(), None);
        let dir_str = cdir.to_string_lossy().into_owned();
        if provider == "claude" {
            envs.insert("CLAUDE_CONFIG_DIR".into(), Some(dir_str));
            envs.insert("ANTHROPIC_API_KEY".into(), None);
        } else if provider == "antigravity" {
            // agy writes its own credential file under this directory.
            // File storage keeps that login off the shared macOS keychain.
            envs.insert("JETSKI_APP_DATA_DIR".into(), Some(dir_str.clone()));
            envs.insert("ANTIGRAVITY_GEMINI_DIR".into(), Some(dir_str));
            envs.insert("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), Some("1".into()));
            envs.insert("GEMINI_API_KEY".into(), None);
            envs.insert("GOOGLE_API_KEY".into(), None);
            envs.insert("GOOGLE_GEMINI_BASE_URL".into(), None);
        } else {
            envs.insert("CODEX_HOME".into(), Some(dir_str));
            envs.insert("OPENAI_API_KEY".into(), None);
        }
        envs
    }

    fn inspect_cli(provider: &str) -> Value {
        let Some(bin) = which(cli_name(provider)) else {
            return json!({ "installed": false, "binary": Value::Null, "version": Value::Null });
        };
        let (rc, out, err) = run_cmd(&bin, &["--version"], 5, None);
        let combined = if !out.trim().is_empty() { out } else { err };
        let ver = if rc == 0 {
            combined.lines().next().map(|s| s.trim().to_string())
        } else {
            None
        };
        json!({ "installed": true, "binary": bin, "version": ver })
    }

    fn signed_in_status(
        email: Option<&str>,
        plan: Option<&str>,
        auth_method: Option<&str>,
    ) -> String {
        let mut parts = vec!["Signed in".to_owned()];
        if let Some(address) = email {
            parts.push(address.to_owned());
        }
        if let Some(method) = plan.or(auth_method) {
            parts.push(format!("({method})"));
        }
        parts.join(" ")
    }

    fn inspect_claude(bin_path: &str, env: &HashMap<String, Option<String>>) -> AccountStatus {
        let (_, out, err) = run_cmd(bin_path, &["auth", "status", "--json"], 8, Some(env));
        let raw = if !out.trim().is_empty() { out } else { err };
        let mut status = AccountStatus {
            status_text: "Not signed in".into(),
            ..AccountStatus::default()
        };
        let Some(pos) = raw.find('{') else {
            return status;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw[pos..]) else {
            status.status_text = raw.chars().take(140).collect();
            return status;
        };
        status.logged_in = parsed
            .get("loggedIn")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if status.logged_in {
            status.email = account_email(&parsed);
        }
        status.plan = parsed
            .get("subscriptionType")
            .or_else(|| parsed.get("orgName"))
            .and_then(|v| v.as_str())
            .map(String::from);
        status.auth_method = parsed
            .get("authMethod")
            .and_then(|v| v.as_str())
            .map(String::from);
        if status.logged_in {
            status.status_text = Self::signed_in_status(
                status.email.as_deref(),
                status.plan.as_deref(),
                status.auth_method.as_deref(),
            );
        }
        status
    }

    fn inspect_antigravity(
        bin_path: &str,
        cdir: &Path,
        env: &HashMap<String, Option<String>>,
    ) -> AccountStatus {
        let app_data_dir = match ensure_antigravity_app_data_dir(cdir) {
            Ok(rel) => rel,
            Err(err) => {
                return AccountStatus {
                    status_text: err,
                    ..AccountStatus::default()
                };
            }
        };
        let (rc, out, err) = run_cmd(
            bin_path,
            &["--app_data_dir", &app_data_dir, "login", "--status"],
            8,
            Some(env),
        );
        let combined = format!("{}\n{}", out, err);
        let summary = combined
            .lines()
            .map(str::trim)
            .rfind(|l| !l.is_empty())
            .unwrap_or(if rc == 0 {
                "Signed in"
            } else {
                "Not signed in"
            })
            .to_string();
        let low = summary.to_lowercase();
        let logged_in = rc == 0 && low.contains("signed in") && !low.contains("not signed in");
        AccountStatus {
            logged_in,
            email: if logged_in {
                antigravity_status_email(&combined)
            } else {
                None
            },
            auth_method: logged_in.then(|| "google".to_owned()),
            status_text: summary,
            ..AccountStatus::default()
        }
    }

    fn inspect_codex(bin_path: &str, env: &HashMap<String, Option<String>>) -> AccountStatus {
        let (status_res, probed_email) = thread::scope(|s| {
            let status_handle = s.spawn(|| run_cmd(bin_path, &["login", "status"], 8, Some(env)));
            let email_handle = s.spawn(|| codex_email(bin_path, env));
            (
                status_handle
                    .join()
                    .unwrap_or((1, String::new(), String::new())),
                email_handle.join().ok().flatten(),
            )
        });
        let (rc, out, err) = status_res;
        let combined = format!("{}\n{}", out, err);
        let summary = combined
            .lines()
            .map(str::trim)
            .rfind(|l| !l.is_empty() && !l.starts_with("WARNING:"))
            .unwrap_or(if rc == 0 {
                "Logged in"
            } else {
                "Not logged in"
            })
            .to_string();
        let low = summary.to_lowercase();
        let mut email = None;
        let logged_in = rc == 0 && low.contains("logged in") && !low.contains("not logged in");
        let auth_method = if low.contains("chatgpt") {
            if logged_in {
                email = probed_email;
            }
            Some("chatgpt".to_string())
        } else if low.contains("api") {
            Some("api_key".to_string())
        } else {
            None
        };
        AccountStatus {
            logged_in,
            email,
            auth_method,
            status_text: summary,
            plan: None,
        }
    }

    fn inspect_account(owner_user_id: &str, rec: &StoredAccount) -> Value {
        let cdir = match Self::account_dir(owner_user_id, &rec.provider, &rec.id) {
            Ok(d) => d,
            Err(_) => PathBuf::new(),
        };
        let AccountStatus {
            logged_in,
            email,
            plan,
            auth_method,
            status_text,
        } = match which(cli_name(&rec.provider)) {
            None => AccountStatus {
                status_text: "CLI not installed".into(),
                ..AccountStatus::default()
            },
            Some(_) if !cdir.is_dir() => AccountStatus {
                status_text: "Not signed in".into(),
                ..AccountStatus::default()
            },
            Some(bin) => {
                let env = Self::build_provider_env(&rec.provider, &cdir);
                match rec.provider.as_str() {
                    "claude" => Self::inspect_claude(&bin, &env),
                    "antigravity" => Self::inspect_antigravity(&bin, &cdir, &env),
                    _ => Self::inspect_codex(&bin, &env),
                }
            }
        };

        json!({
            "id": rec.id,
            "provider": rec.provider,
            "ownerUserId": owner_user_id,
            "label": email.as_ref().unwrap_or(&rec.label),
            "authMode": rec.auth_mode,
            "configDir": cdir.to_string_lossy(),
            "createdAt": rec.created_at,
            "loggedIn": logged_in,
            "email": email,
            "plan": plan,
            "authMethod": auth_method,
            "statusText": status_text,
        })
    }

    pub fn handle_list(self: &Arc<Self>, req_id: String, owner_user_id: String) {
        let mgr = Arc::clone(self);
        thread::spawn(move || {
            // `installed` and usage checks look for the CLI on the login PATH.
            crate::shell_env::wait();
            let safe_owner = match sanitize_owner_id(&owner_user_id) {
                Ok(id) => id,
                Err(e) => {
                    send(&json!({
                        "type": "rpc_result",
                        "reqId": req_id,
                        "ok": false,
                        "error": e,
                    }));
                    return;
                }
            };
            let records = {
                let _g = mgr.index_lock.lock().expect("index lock mutex poisoned");
                mgr.load_index(&safe_owner)
            };
            let (claude_cli, codex_cli, antigravity_cli, accounts) = thread::scope(|s| {
                let claude_h = s.spawn(|| Self::inspect_cli("claude"));
                let codex_h = s.spawn(|| Self::inspect_cli("codex"));
                let antigravity_h = s.spawn(|| Self::inspect_cli("antigravity"));
                let owner_ref = &safe_owner;
                let account_handles: Vec<_> = records
                    .iter()
                    .map(|rec| s.spawn(move || Self::inspect_account(owner_ref, rec)))
                    .collect();

                let missing =
                    || json!({ "installed": false, "binary": Value::Null, "version": Value::Null });
                let claude_cli = claude_h.join().unwrap_or_else(|_| missing());
                let codex_cli = codex_h.join().unwrap_or_else(|_| missing());
                let antigravity_cli = antigravity_h.join().unwrap_or_else(|_| missing());
                let accounts: Vec<Value> = account_handles
                    .into_iter()
                    .filter_map(|h| h.join().ok())
                    .collect();

                (claude_cli, codex_cli, antigravity_cli, accounts)
            });
            let providers = json!({
                "claude": claude_cli,
                "codex": codex_cli,
                "antigravity": antigravity_cli,
            });
            send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": {
                    "ownerUserId": safe_owner,
                    "providers": providers,
                    "accounts": accounts,
                },
            }));
        });
    }

    pub fn handle_usage(
        self: &Arc<Self>,
        req_id: String,
        owner_user_id: String,
        account_ids: Vec<String>,
    ) {
        let manager = Arc::clone(self);
        thread::spawn(move || {
            crate::shell_env::wait();
            let owner = match sanitize_owner_id(&owner_user_id) {
                Ok(owner) => owner,
                Err(error) => {
                    send(
                        &json!({"type": "rpc_result", "reqId": req_id, "ok": false, "error": error}),
                    );
                    return;
                }
            };
            let records = {
                let _guard = manager
                    .index_lock
                    .lock()
                    .expect("index lock mutex poisoned");
                manager.load_index(&owner)
            };
            let accounts = thread::scope(|scope| {
                let probes = records
                    .iter()
                    .filter(|record| account_ids.contains(&record.id))
                    .map(|record| {
                        let owner = &owner;
                        scope.spawn(move || match Self::read_usage(owner, record) {
                            Ok(usage) => json!({
                                "accountId": record.id, "plan": usage.plan, "error": Value::Null,
                                "windows": usage.windows, "updatedAt": unix_ts_secs() * 1000.0,
                            }),
                            Err(error) => json!({
                                "accountId": record.id, "plan": null,
                                "windows": [], "updatedAt": null, "error": error,
                            }),
                        })
                    })
                    .collect::<Vec<_>>();
                probes
                    .into_iter()
                    .filter_map(|probe| probe.join().ok())
                    .collect::<Vec<_>>()
            });
            send(&json!({
                "type": "rpc_result", "reqId": req_id, "ok": true, "result": { "accounts": accounts },
            }));
        });
    }

    fn read_usage(
        owner: &str,
        record: &StoredAccount,
    ) -> Result<crate::usage::Usage, &'static str> {
        let bin = which(cli_name(&record.provider))
            .ok_or("Provider CLI is unavailable on this server.")?;
        let directory = Self::account_dir(owner, &record.provider, &record.id)
            .map_err(|_| "Account directory is unavailable.")?;
        if !directory.is_dir() {
            return Err("Account directory is missing. Sign in again in Benri.");
        }
        let env = Self::build_provider_env(&record.provider, &directory);
        fetch_usage(&record.provider, &bin, &env, &directory)
    }

    pub fn handle_delete(
        self: &Arc<Self>,
        req_id: String,
        owner_user_id: String,
        account_id: String,
    ) {
        let mgr = Arc::clone(self);
        thread::spawn(move || {
            let safe_owner = match sanitize_owner_id(&owner_user_id) {
                Ok(id) => id,
                Err(e) => {
                    send(&json!({
                        "type": "rpc_result",
                        "reqId": req_id,
                        "ok": false,
                        "error": e,
                    }));
                    return;
                }
            };
            let removed = {
                let _g = mgr.index_lock.lock().expect("index lock mutex poisoned");
                let Ok(_lock) = Self::lock_index(&safe_owner) else {
                    send(
                        &json!({"type":"rpc_result","reqId":req_id,"ok":false,"error":"Cannot lock account directory."}),
                    );
                    return;
                };
                let records = mgr.load_index(&safe_owner);
                let mut found: Option<StoredAccount> = None;
                let mut remaining = Vec::new();
                for r in records {
                    if r.id == account_id {
                        found = Some(r);
                    } else {
                        remaining.push(r);
                    }
                }
                if let Err(e) = mgr.save_index(&safe_owner, &remaining) {
                    send(&json!({
                        "type": "rpc_result",
                        "reqId": req_id,
                        "ok": false,
                        "error": e,
                    }));
                    return;
                }
                found
            };

            if let Some(rec) = removed {
                if let Ok(cdir) = Self::account_dir(&safe_owner, &rec.provider, &rec.id) {
                    if rec.provider == "claude" && cdir.is_dir() {
                        if let Some(bin) = which("claude") {
                            let env = Self::build_provider_env("claude", &cdir);
                            let _ = run_cmd(&bin, &["auth", "logout"], 6, Some(&env));
                        }
                    }
                    if rec.provider == "antigravity" {
                        remove_antigravity_app_data_dir(&cdir);
                    }
                    // agy logout has no directory flag and can clear the
                    // machine keychain login. This directory is the only
                    // credential file for the Benri account.
                    let _ = fs::remove_dir_all(&cdir);
                }
            }

            send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": { "ok": true },
            }));
        });
    }
}

pub(crate) struct PromptTarget {
    pub(crate) account_id: String,
    pub(crate) provider: String,
    pub(crate) bin_path: String,
    pub(crate) account_dir: PathBuf,
}

pub(crate) const GOMIND_MCP_TOKEN_ENV: &str = "BENRI_GOMIND_MCP_TOKEN";

pub(crate) struct GomindMcpConfig {
    pub(crate) url: String,
    pub(crate) token: String,
}

pub(crate) struct PromptLaunch<'a> {
    pub(crate) bin_path: &'a str,
    pub(crate) provider: &'a str,
    pub(crate) work_dir: Option<&'a Path>,
    pub(crate) timeout_sec: u64,
    pub(crate) prompt: &'a str,
    pub(crate) rules: bool,
    pub(crate) account_dir: &'a Path,
    pub(crate) antigravity_app_data_dir: Option<&'a str>,
    pub(crate) gomind_mcp: Option<&'a GomindMcpConfig>,
}

fn valid_gomind_mcp_url(url: &str) -> bool {
    let valid_scheme = url.starts_with("https://")
        || url.starts_with("http://localhost:")
        || url.starts_with("http://localhost/")
        || url.starts_with("http://127.0.0.1:")
        || url.starts_with("http://127.0.0.1/");
    valid_scheme
        && url.len() <= 512
        && url
            .bytes()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b'"' | b'\'' | b'\\'))
}

pub(crate) fn parse_gomind_mcp_url(
    msg: &Value,
    rules: bool,
) -> Result<Option<String>, &'static str> {
    if rules {
        return Ok(None);
    }
    let Some(value) = msg.get("gomindMcpUrl").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let raw = value
        .as_str()
        .ok_or("Invalid GoMind MCP configuration.")?
        .trim();
    if raw.is_empty() {
        return Ok(None);
    }
    crate::gomind::normalize_mcp_url(raw)
        .map(Some)
        .ok_or("Invalid GoMind MCP configuration.")
}

pub(crate) fn parse_gomind_mcp(
    msg: &Value,
    rules: bool,
) -> Result<Option<GomindMcpConfig>, &'static str> {
    if rules {
        return Ok(None);
    }
    let Some(value) = msg.get("gomindMcp").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let obj = value
        .as_object()
        .ok_or("Invalid GoMind MCP configuration.")?;
    let url = obj
        .get("url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|u| valid_gomind_mcp_url(u))
        .ok_or("Invalid GoMind MCP configuration.")?;
    let token = obj
        .get("token")
        .and_then(|v| v.as_str())
        .filter(|t| !t.is_empty() && t.len() <= 8192 && t.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or("Invalid GoMind MCP configuration.")?;
    Ok(Some(GomindMcpConfig {
        url: url.to_owned(),
        token: token.to_owned(),
    }))
}

fn apply_claude_mcp(cmd: &mut Command, mcp: &GomindMcpConfig) {
    let config = json!({
        "mcpServers": {
            "gomind": {
                "type": "http",
                "url": mcp.url,
                "headers": {
                    "Authorization": format!("Bearer ${{{GOMIND_MCP_TOKEN_ENV}}}"),
                },
            },
        },
    })
    .to_string();
    cmd.args([
        "--disable-slash-commands",
        "--strict-mcp-config",
        "--mcp-config",
        &config,
        "--allowedTools",
        "Read,Glob,Grep,mcp__gomind__*",
    ]);
    cmd.env(GOMIND_MCP_TOKEN_ENV, &mcp.token);
}

pub(crate) fn prepare_antigravity_prompt_mcp(
    cmd: &mut Command,
    provider: &str,
    owner: &str,
    work_dir: Option<&Path>,
    gomind_mcp: Option<&GomindMcpConfig>,
) -> (
    Option<crate::cli::Endpoint>,
    Option<crate::gomind::McpOverlay>,
) {
    if !cfg!(target_os = "linux") || provider != "antigravity" {
        return (None, None);
    }
    let Some(mcp) = gomind_mcp else {
        return (None, None);
    };
    let ws = work_dir.unwrap_or_else(|| Path::new("/"));
    let ws_str = ws.to_string_lossy().into_owned();
    let Ok(endpoint) = crate::cli::bind_gomind_prompt(
        cmd,
        owner,
        &ws_str,
        mcp.url.clone(),
        Some(mcp.token.clone()),
    ) else {
        return (None, None);
    };
    let Ok(cli_path) = crate::cli::command_path() else {
        return (None, None);
    };
    let socket = endpoint.socket_path().to_string_lossy().into_owned();
    let Ok(overlay) =
        crate::gomind::prepare_antigravity_overlay(&crate::gomind::AntigravityOverlayParams {
            worktree: ws,
            repo_root: None,
            gomind_url: &mcp.url,
            project_chat: true,
            cli_path: &cli_path,
            socket: &socket,
            key: endpoint.key(),
            turn_id: None,
        })
    else {
        return (None, None);
    };
    cmd.env(crate::gomind::ANTIGRAVITY_MCP_CONFIG_ENV, overlay.path());
    (Some(endpoint), Some(overlay))
}

fn apply_codex_mcp(cmd: &mut Command, mcp: &GomindMcpConfig) {
    let url_arg = format!("mcp_servers.gomind.url=\"{}\"", mcp.url);
    let token_arg = format!("mcp_servers.gomind.bearer_token_env_var=\"{GOMIND_MCP_TOKEN_ENV}\"");
    cmd.args(["-c", &url_arg, "-c", &token_arg]);
    cmd.env(GOMIND_MCP_TOKEN_ENV, &mcp.token);
}

pub(crate) fn build_prompt_command(launch: &PromptLaunch<'_>) -> (Command, Option<PathBuf>) {
    let mut tmp_out_file: Option<PathBuf> = None;

    let mut cmd = Command::new(launch.bin_path);
    if let Some(wd) = launch.work_dir {
        cmd.current_dir(wd);
    }
    if launch.provider == "claude" {
        cmd.args([
            "-p",
            "--output-format",
            "text",
            "--no-session-persistence",
            "--tools",
            if launch.rules {
                "Read,Glob,Grep,WebSearch,WebFetch"
            } else {
                "Read,Glob,Grep"
            },
        ]);
        if launch.rules {
            cmd.args([
                "--disable-slash-commands",
                "--strict-mcp-config",
                "--allowedTools",
                "WebSearch,WebFetch",
            ]);
        } else if let Some(mcp) = launch.gomind_mcp {
            apply_claude_mcp(&mut cmd, mcp);
        }
    } else if launch.provider == "antigravity" {
        if let Some(app_data_dir) = launch.antigravity_app_data_dir {
            cmd.args(["--app_data_dir", app_data_dir]);
        }
        let print_timeout = format!("{}s", launch.timeout_sec.clamp(15, 240));
        cmd.args([
            "--sandbox",
            "--disable-slash-commands",
            "--output-format",
            "text",
            "--print-timeout",
            print_timeout.as_str(),
        ]);
        cmd.arg(format!("--print={}", launch.prompt));
    } else {
        // The sandbox has a private /tmp. The selected CLI home is the
        // writable directory shared with the relay for this response.
        let output_dir = if cfg!(target_os = "linux") {
            launch.account_dir.to_path_buf()
        } else {
            std::env::temp_dir()
        };
        let out_path = output_dir.join(format!("benri-codex-out-{}.txt", random_hex(8)));
        if launch.rules {
            cmd.arg("--search");
        } else if let Some(mcp) = launch.gomind_mcp {
            apply_codex_mcp(&mut cmd, mcp);
        }
        cmd.args([
            "exec",
            "--sandbox",
            "read-only",
            "--skip-git-repo-check",
            "-o",
        ]);
        cmd.arg(&out_path);
        if launch.rules {
            cmd.arg("--ephemeral");
        }
        if let Some(wd) = launch.work_dir {
            cmd.arg("-C");
            cmd.arg(wd);
        }
        cmd.arg("-");
        tmp_out_file = Some(out_path);
    }
    (cmd, tmp_out_file)
}

impl AccountManager {
    pub(crate) fn resolve_prompt_target(
        &self,
        safe_owner: &str,
        account_id: &str,
    ) -> Result<PromptTarget, String> {
        let record = {
            let _g = self.index_lock.lock().expect("index lock mutex poisoned");
            self.load_index(safe_owner)
                .into_iter()
                .find(|r| r.id == account_id)
        };
        let Some(rec) = record else {
            return Err(format!(
                "Account not found for your user on relay: {account_id}"
            ));
        };
        let bin_name = cli_name(&rec.provider);
        let Some(bin_path) = which(bin_name) else {
            return Err(format!("`{bin_name}` CLI is not installed on this server."));
        };
        let account_dir = Self::account_dir(safe_owner, &rec.provider, &rec.id)
            .ok()
            .filter(|d| d.is_dir())
            .ok_or_else(|| {
                format!(
                    "Credentials directory missing for account {}. Sign in again.",
                    rec.id
                )
            })?;
        Ok(PromptTarget {
            account_id: rec.id,
            provider: rec.provider,
            bin_path,
            account_dir,
        })
    }

    pub fn stop_rule_prompt(&self, msg: &Value) {
        let active = self.rule_prompt.lock().expect("rule prompt mutex poisoned");
        if let Some(turn) = active.upgrade() {
            if msg["rulePromptId"] == turn.id && msg["ownerUserId"] == turn.owner {
                turn.stopped.store(true, Ordering::SeqCst);
            }
        }
    }

    fn register_rule_prompt(&self, msg: &Value) -> Result<Option<Arc<RulePrompt>>, &'static str> {
        let Some(value) = msg.get("rulePromptId") else {
            return Ok(None);
        };
        let id = value.as_str().ok_or("Invalid request.")?;
        if id.is_empty()
            || id.len() > 64
            || msg["prompt"]
                .as_str()
                .is_none_or(|s| s.is_empty() || s.len() > 96 * 1024)
        {
            return Err("Invalid rule prompt.");
        }
        let mut active = self.rule_prompt.lock().expect("rule prompt mutex poisoned");
        if active.upgrade().is_some() {
            return Err("Rule assistant busy.");
        }
        let turn = Arc::new(RulePrompt {
            owner: crate::str_field(msg, "ownerUserId"),
            id: id.to_owned(),
            stopped: AtomicBool::new(false),
        });
        *active = Arc::downgrade(&turn);
        Ok(Some(turn))
    }

    pub fn handle_run_prompt(self: &Arc<Self>, msg: &Value) {
        let req_id = crate::str_field(msg, "reqId");
        let owner_user_id = crate::str_field(msg, "ownerUserId");
        let account_id = crate::str_field(msg, "accountId");
        let cwd = crate::str_field(msg, "cwd");
        let prompt = crate::str_field(msg, "prompt");
        let timeout_sec = msg["timeoutSec"].as_u64().unwrap_or(120);
        let turn = match self.register_rule_prompt(msg) {
            Ok(turn) => turn,
            Err(error) => {
                send(&json!({"type":"rpc_result","reqId":req_id,"ok":false,"error":error}));
                return;
            }
        };
        let rules = turn.is_some();
        let gomind_mcp = match parse_gomind_mcp(msg, rules) {
            Ok(mcp) => mcp,
            Err(error) => {
                send(&json!({"type":"rpc_result","reqId":req_id,"ok":false,"error":error}));
                return;
            }
        };
        let gomind_mcp_url = match parse_gomind_mcp_url(msg, rules) {
            Ok(url) => url.or_else(|| gomind_mcp.as_ref().map(|m| m.url.clone())),
            Err(error) => {
                send(&json!({"type":"rpc_result","reqId":req_id,"ok":false,"error":error}));
                return;
            }
        };
        let mgr = Arc::clone(self);
        let worker = thread::spawn(move || {
            let stopped = || {
                turn.as_ref().is_some_and(|t| {
                    t.stopped.load(Ordering::SeqCst)
                        || SHUTDOWN.load(Ordering::SeqCst)
                        || crate::shared::revoked()
                })
            };
            crate::shell_env::wait();
            let started = Instant::now();
            let safe_owner = match sanitize_owner_id(&owner_user_id) {
                Ok(id) => id,
                Err(e) => {
                    send(&json!({
                        "type": "rpc_result",
                        "reqId": req_id,
                        "ok": false,
                        "error": e,
                    }));
                    return;
                }
            };
            let record = {
                let _g = mgr.index_lock.lock().expect("index lock mutex poisoned");
                mgr.load_index(&safe_owner)
                    .into_iter()
                    .find(|r| r.id == account_id)
            };
            let Some(rec) = record else {
                send(&json!({
                    "type": "rpc_result",
                    "reqId": req_id,
                    "ok": false,
                    "error": format!("Account not found for your user on relay: {}", account_id),
                }));
                return;
            };

            let bin_name = cli_name(&rec.provider);
            let Some(bin_path) = which(bin_name) else {
                send(&json!({
                    "type": "rpc_result",
                    "reqId": req_id,
                    "ok": false,
                    "error": format!("`{}` CLI is not installed on this server.", bin_name),
                }));
                return;
            };

            let cdir = match Self::account_dir(&safe_owner, &rec.provider, &rec.id) {
                Ok(d) if d.is_dir() => d,
                _ => {
                    send(&json!({
                        "type": "rpc_result",
                        "reqId": req_id,
                        "ok": false,
                        "error": format!("Credentials directory missing for account {}. Sign in again.", rec.id),
                    }));
                    return;
                }
            };

            let mut env_overrides = Self::build_provider_env(&rec.provider, &cdir);
            let antigravity_app_data_dir = if rec.provider == "antigravity" {
                match ensure_antigravity_app_data_dir(&cdir) {
                    Ok(rel) => {
                        env_overrides.insert(ANTIGRAVITY_APP_DATA_ENV.into(), Some(rel.clone()));
                        Some(rel)
                    }
                    Err(error) => {
                        send(&json!({"type":"rpc_result","reqId":req_id,"ok":false,"error":error}));
                        return;
                    }
                }
            } else {
                None
            };
            if !cwd.trim().is_empty() {
                if let Err(error) = crate::shared::check_workspace(std::path::Path::new(cwd.trim()))
                {
                    send(&json!({"type":"rpc_result","reqId":req_id,"ok":false,"error":error}));
                    return;
                }
            }
            let work_dir = (!cwd.trim().is_empty())
                .then(|| PathBuf::from(cwd.trim()))
                .filter(|p| p.is_dir());
            if rules
                && (stopped()
                    || !matches!(rec.provider.as_str(), "claude" | "codex")
                    || work_dir
                        .as_ref()
                        .is_none_or(|p| !p.is_absolute() || !p.join(".git").exists()))
            {
                send(
                    &json!({"type":"rpc_result","reqId":req_id,"ok":false,"error":"Rule checkout unavailable."}),
                );
                return;
            }
            let resolved_gomind = gomind_mcp_url.as_deref().and_then(|url| {
                crate::gomind::resolve_fresh(
                    &safe_owner,
                    url,
                    gomind_mcp.as_ref().map(|m| m.token.as_str()),
                    false,
                )
                .ok()
            });
            let (mut cmd, tmp_out_file) = build_prompt_command(&PromptLaunch {
                bin_path: &bin_path,
                provider: &rec.provider,
                work_dir: work_dir.as_deref(),
                timeout_sec,
                prompt: &prompt,
                rules,
                account_dir: &cdir,
                antigravity_app_data_dir: antigravity_app_data_dir.as_deref(),
                gomind_mcp: resolved_gomind.as_ref(),
            });
            crate::sessions::apply_account_env(&mut cmd, &env_overrides);
            let (_prompt_endpoint, _prompt_overlay) = prepare_antigravity_prompt_mcp(
                &mut cmd,
                &rec.provider,
                &safe_owner,
                work_dir.as_deref(),
                resolved_gomind.as_ref(),
            );
            let mut cmd = match crate::sandbox::protect(cmd, None) {
                Ok(cmd) => cmd,
                Err(error) => {
                    send(&json!({"type":"rpc_result","reqId":req_id,"ok":false,"error":error}));
                    return;
                }
            };
            if rules {
                cmd.process_group(0);
            }

            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    send(&json!({
                        "type": "rpc_result",
                        "reqId": req_id,
                        "ok": false,
                        "error": format!("Failed to spawn {}: {}", rec.provider, e),
                    }));
                    return;
                }
            };

            if rec.provider == "antigravity" {
                drop(child.stdin.take());
            } else if let Some(mut stdin) = child.stdin.take() {
                let prompt_bytes = prompt.into_bytes();
                thread::spawn(move || {
                    let _ = stdin.write_all(&prompt_bytes);
                });
            }

            let limit_bytes = if rules { 256 * 1024 } else { u64::MAX };
            let stdout_handle = child.stdout.take().map(|s| {
                thread::spawn(move || {
                    let mut buf = String::new();
                    let _ = s.take(limit_bytes).read_to_string(&mut buf);
                    buf
                })
            });
            let stderr_handle = child.stderr.take().map(|s| {
                thread::spawn(move || {
                    let mut buf = String::new();
                    let _ = s.take(limit_bytes).read_to_string(&mut buf);
                    buf
                })
            });

            let limit = Duration::from_secs(timeout_sec.clamp(15, 240));
            let (exit_code, timed_out) = wait_for_prompt(&mut child, limit, rules, stopped);

            let stdout_text = stdout_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();
            let stderr_text = stderr_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();

            let file_text = tmp_out_file.as_ref().and_then(|p| {
                let txt = fs::metadata(p)
                    .ok()
                    .filter(|m| m.len() <= limit_bytes)
                    .and_then(|_| fs::read_to_string(p).ok());
                let _ = fs::remove_file(p);
                txt
            });

            let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

            if rules && (stopped() || exit_code != 0) {
                send(
                    &json!({"type":"rpc_result","reqId":req_id,"ok":false,"error":"Rule prompt interrupted."}),
                );
                return;
            }
            if timed_out {
                send(&json!({
                    "type": "rpc_result",
                    "reqId": req_id,
                    "ok": false,
                    "error": format!("{} timed out after {}s.", rec.provider, limit.as_secs()),
                }));
                return;
            }

            let final_output = file_text
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    if rules && tmp_out_file.is_some() {
                        String::new()
                    } else {
                        stdout_text
                    }
                });

            if exit_code != 0 && final_output.trim().is_empty() {
                let err_detail = strip_ansi(&stderr_text)
                    .trim()
                    .chars()
                    .take(400)
                    .collect::<String>();
                send(&json!({
                    "type": "rpc_result",
                    "reqId": req_id,
                    "ok": false,
                    "error": if err_detail.is_empty() {
                        format!("{} exited with code {}", rec.provider, exit_code)
                    } else {
                        err_detail
                    },
                }));
                return;
            }

            send(&json!({
                "type": "rpc_result",
                "reqId": req_id,
                "ok": true,
                "result": {
                    "output": final_output,
                    "rulePromptId": turn.as_ref().map(|t| &t.id),
                    "provider": rec.provider,
                    "accountId": rec.id,
                    "ownerUserId": safe_owner,
                    "durationMs": duration_ms,
                },
            }));
        });
        if rules {
            *self.rule_worker.lock().expect("rule worker mutex poisoned") = Some(worker);
        }
    }

    pub fn send_input(&self, owner_user_id: &str, login_id: &str, text: &str) {
        let sess = self
            .sessions
            .lock()
            .expect("sessions mutex poisoned")
            .get(login_id)
            .cloned();
        if let Some(s) = sess {
            if s.owner_user_id != owner_user_id.trim() {
                return;
            }
            if let Err(e) = s.write_line(text) {
                send(&json!({
                    "type": "account_login_event",
                    "loginId": login_id,
                    "ownerUserId": s.owner_user_id,
                    "event": "error",
                    "error": e,
                }));
            }
        }
    }

    pub fn cancel_login(&self, owner_user_id: &str, login_id: &str) {
        let mut sessions = self.sessions.lock().expect("sessions mutex poisoned");
        let matches = sessions
            .get(login_id)
            .map(|s| s.owner_user_id == owner_user_id.trim())
            .unwrap_or(false);
        if matches {
            if let Some(s) = sessions.remove(login_id) {
                drop(sessions);
                s.cancel();
            }
        }
    }

    pub fn cancel_all(&self) {
        // The dispatcher sets SHUTDOWN before calling here. Wait for the
        // foreground prompt to signal and reap its child before exiting.
        let worker = self
            .rule_worker
            .lock()
            .expect("rule worker mutex poisoned")
            .take();
        if let Some(worker) = worker {
            let _ = worker.join();
        }
        let all: Vec<Arc<LoginSession>> = self
            .sessions
            .lock()
            .expect("sessions mutex poisoned")
            .drain()
            .map(|(_, v)| v)
            .collect();
        for s in all {
            s.cancel();
        }
    }

    pub fn start_login(
        self: &Arc<Self>,
        login_id: String,
        owner_user_id: String,
        provider: String,
        account_id: String,
        auth_mode: String,
    ) {
        let safe_owner = match sanitize_owner_id(&owner_user_id) {
            Ok(id) => id,
            Err(e) => {
                send(&json!({
                    "type": "account_login_event",
                    "loginId": login_id,
                    "event": "error",
                    "error": e,
                }));
                return;
            }
        };

        self.cancel_login(&safe_owner, &login_id);

        if provider != "claude" && provider != "codex" && provider != "antigravity" {
            send(&json!({
                "type": "account_login_event",
                "loginId": login_id,
                "ownerUserId": safe_owner,
                "event": "error",
                "error": format!("Unsupported provider: {}", provider),
            }));
            return;
        }

        let bin_name = cli_name(&provider);
        let Some(bin_path) = which(bin_name) else {
            send(&json!({
                "type": "account_login_event",
                "loginId": login_id,
                "ownerUserId": safe_owner,
                "event": "error",
                "error": format!("`{}` CLI is not installed on this server.", bin_name),
            }));
            return;
        };

        let resolved_mode = if provider == "antigravity" {
            "google".to_string()
        } else if !auth_mode.trim().is_empty() {
            auth_mode.trim().to_string()
        } else if provider == "claude" {
            "claudeai".to_string()
        } else {
            "chatgpt".to_string()
        };

        let record = {
            let _g = self.index_lock.lock().expect("index lock mutex poisoned");
            let Ok(_lock) = Self::lock_index(&safe_owner) else {
                send(
                    &json!({"type":"account_login_event","loginId":login_id,"ownerUserId":safe_owner,"event":"error","error":"Cannot lock account directory."}),
                );
                return;
            };
            let mut records = self.load_index(&safe_owner);
            let found_idx = if !account_id.is_empty() {
                records.iter().position(|r| r.id == account_id)
            } else {
                None
            };
            let rec = if let Some(idx) = found_idx {
                records[idx].auth_mode = resolved_mode.clone();
                records[idx].owner_user_id = safe_owner.clone();
                records[idx].clone()
            } else {
                let id = format!("{}-{}", provider, random_hex(5));
                let new_rec = StoredAccount {
                    label: fallback_label(&provider, &id),
                    id,
                    provider: provider.clone(),
                    owner_user_id: safe_owner.clone(),
                    auth_mode: resolved_mode.clone(),
                    created_at: std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_secs()
                        .to_string(),
                };
                records.push(new_rec.clone());
                new_rec
            };
            if let Err(e) = self.save_index(&safe_owner, &records) {
                send(&json!({
                    "type": "account_login_event",
                    "loginId": login_id,
                    "ownerUserId": safe_owner,
                    "event": "error",
                    "error": e,
                }));
                return;
            }
            rec
        };

        let cdir = match Self::account_dir(&safe_owner, &provider, &record.id) {
            Ok(d) => d,
            Err(e) => {
                send(&json!({
                    "type": "account_login_event",
                    "loginId": login_id,
                    "ownerUserId": safe_owner,
                    "event": "error",
                    "error": e,
                }));
                return;
            }
        };
        if let Err(e) = fs::create_dir_all(&cdir) {
            send(&json!({
                "type": "account_login_event",
                "loginId": login_id,
                "ownerUserId": safe_owner,
                "event": "error",
                "error": e.to_string(),
            }));
            return;
        }
        let _ = fs::set_permissions(&cdir, fs::Permissions::from_mode(0o700));

        let argv = match build_login_argv(&provider, &bin_path, &resolved_mode, &cdir) {
            Ok(argv) => argv,
            Err(e) => {
                send(&json!({
                    "type": "account_login_event",
                    "loginId": login_id,
                    "ownerUserId": safe_owner,
                    "accountId": record.id,
                    "provider": provider,
                    "event": "error",
                    "error": e,
                }));
                return;
            }
        };

        let env_overrides = Self::build_provider_env(&provider, &cdir);
        let session = Arc::new(LoginSession {
            owner_user_id: safe_owner.clone(),
            stop: Arc::new(AtomicBool::new(false)),
            master_fd: Mutex::new(None),
            child_pid: Mutex::new(None),
        });
        self.sessions
            .lock()
            .expect("login sessions mutex poisoned")
            .insert(login_id.clone(), Arc::clone(&session));

        let mgr = Arc::clone(self);
        thread::spawn(move || {
            let acc_id = record.id.clone();
            let owner_id = safe_owner;
            let spawned = spawn_in_pty(&bin_path, &argv, &env_overrides);
            let (master_fd, child_pid) = match spawned {
                Ok(pair) => pair,
                Err(e) => {
                    mgr.sessions
                        .lock()
                        .expect("sessions mutex poisoned")
                        .remove(&login_id);
                    send(&json!({
                        "type": "account_login_event",
                        "loginId": login_id,
                        "ownerUserId": owner_id,
                        "accountId": acc_id,
                        "provider": provider,
                        "event": "error",
                        "error": e,
                    }));
                    return;
                }
            };

            *session.master_fd.lock().expect("master fd mutex poisoned") = Some(master_fd);
            *session.child_pid.lock().expect("child pid mutex poisoned") = Some(child_pid);

            send(&json!({
                "type": "account_login_event",
                "loginId": login_id,
                "ownerUserId": owner_id,
                "accountId": acc_id,
                "provider": provider,
                "event": "started",
            }));

            let (timed_out, exit_code) = login_output(
                &session,
                master_fd,
                child_pid,
                &provider,
                |clean, seen_url, seen_code, needs_paste| {
                    send(&json!({
                        "type": "account_login_event",
                        "loginId": login_id,
                        "ownerUserId": owner_id,
                        "accountId": acc_id,
                        "provider": provider,
                        "event": "output",
                        "chunk": clean,
                        "authUrl": seen_url,
                        "deviceCode": seen_code,
                        "needsCodeInput": needs_paste,
                    }));
                },
            );

            if let Some(fd) = session
                .master_fd
                .lock()
                .expect("master fd mutex poisoned")
                .take()
            {
                // SAFETY: Only the thread that takes the descriptor under the lock may close it.
                unsafe {
                    libc::close(fd);
                }
            }
            *session.child_pid.lock().expect("child pid mutex poisoned") = None;
            mgr.sessions
                .lock()
                .expect("sessions mutex poisoned")
                .remove(&login_id);

            if session.stop.load(Ordering::SeqCst) {
                send(&json!({
                    "type": "account_login_event",
                    "loginId": login_id,
                    "ownerUserId": owner_id,
                    "accountId": acc_id,
                    "provider": provider,
                    "event": "cancelled",
                }));
                return;
            }

            if timed_out {
                send(&json!({
                    "type": "account_login_event",
                    "loginId": login_id,
                    "ownerUserId": owner_id,
                    "accountId": acc_id,
                    "provider": provider,
                    "event": "error",
                    "error": "Login timed out after 5 minutes.",
                }));
                return;
            }

            let mut inspected = Self::inspect_account(&owner_id, &record);
            let logged_in = inspected
                .get("loggedIn")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if exit_code == 0 && logged_in {
                // A re-login can switch identities. Never retain the previous
                // email if the new account has no address.
                let label =
                    account_email(&inspected).unwrap_or_else(|| fallback_label(&provider, &acc_id));
                if label != record.label {
                    let _guard = mgr.index_lock.lock().expect("index lock mutex poisoned");
                    let Ok(_lock) = Self::lock_index(&owner_id) else {
                        send(
                            &json!({"type":"account_login_event","loginId":login_id,"ownerUserId":owner_id,"event":"error","error":"Cannot lock account directory."}),
                        );
                        return;
                    };
                    let mut records = mgr.load_index(&owner_id);
                    if let Some(saved) = records.iter_mut().find(|r| r.id == acc_id) {
                        saved.label = label.clone();
                        if let Err(err) = mgr.save_index(&owner_id, &records) {
                            eprintln!("Could not save provider account name: {err}");
                        }
                    }
                }
                inspected["label"] = Value::String(label);
                send(&json!({
                    "type": "account_login_event",
                    "loginId": login_id,
                    "ownerUserId": owner_id,
                    "accountId": acc_id,
                    "provider": provider,
                    "event": "completed",
                    "account": inspected,
                }));
            } else {
                let st_text = inspected
                    .get("statusText")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                send(&json!({
                    "type": "account_login_event",
                    "loginId": login_id,
                    "ownerUserId": owner_id,
                    "accountId": acc_id,
                    "provider": provider,
                    "event": "error",
                    "error": format!("{} login exited with code {} ({})", provider, exit_code, st_text),
                    "account": inspected,
                }));
            }
        });
    }
}

fn login_output(
    session: &LoginSession,
    master_fd: libc::c_int,
    child_pid: libc::pid_t,
    provider: &str,
    mut emit: impl FnMut(&str, &Option<String>, &Option<String>, bool),
) -> (bool, i32) {
    let mut seen_url: Option<String> = None;
    let mut seen_code: Option<String> = None;
    let mut needs_paste = false;
    let mut accumulated = String::new();
    let mut buf = [0u8; 4096];
    let deadline = Instant::now() + Duration::from_secs(300);
    let mut timed_out = false;
    let mut exit_code: i32 = -1;
    let mut child_exited = false;

    while !session.stop.load(Ordering::SeqCst) && !SHUTDOWN.load(Ordering::SeqCst) {
        if Instant::now() > deadline {
            timed_out = true;
            break;
        }

        if crate::pty::readable(master_fd, 200) {
            let Some(clean) = session.read_output(master_fd, &mut buf) else {
                break;
            };
            accumulated.push_str(&clean);

            if seen_url.is_none() {
                seen_url = extract_first_https_url(&accumulated);
            }
            if provider == "codex" && seen_code.is_none() {
                seen_code = extract_device_code(&accumulated);
            }
            if !needs_paste && login_needs_code_paste(provider, &accumulated) {
                needs_paste = true;
            }
            emit(&clean, &seen_url, &seen_code, needs_paste);
        }
        if !child_exited {
            let mut status: libc::c_int = 0;
            // SAFETY: child_pid names our child and status is writable for the duration of waitpid.
            let w = unsafe { libc::waitpid(child_pid, &raw mut status, libc::WNOHANG) };
            if w == child_pid {
                child_exited = true;
                exit_code = if libc::WIFEXITED(status) {
                    libc::WEXITSTATUS(status)
                } else {
                    1
                };
                // Drain one final read if any bytes remain
                while crate::pty::readable(master_fd, 50) {
                    let Some(clean) = session.read_output(master_fd, &mut buf) else {
                        break;
                    };
                    emit(&clean, &seen_url, &seen_code, needs_paste);
                }
                break;
            }
        }
    }
    if !child_exited {
        exit_code = terminate_login(child_pid);
    }
    (timed_out, exit_code)
}

fn terminate_login(child_pid: libc::pid_t) -> i32 {
    // SAFETY: Only the positive PID of the unreaped login child is targeted.
    unsafe {
        libc::kill(child_pid, libc::SIGTERM);
    }
    let mut status: libc::c_int = 0;
    for _ in 0..10 {
        // SAFETY: status is writable and the login worker is the only waiter for this child.
        let w = unsafe { libc::waitpid(child_pid, &raw mut status, libc::WNOHANG) };
        if w == child_pid {
            return if libc::WIFEXITED(status) {
                libc::WEXITSTATUS(status)
            } else {
                1
            };
        }
        thread::sleep(Duration::from_millis(50));
    }
    // SAFETY: The login child did not exit during the grace period and status is still writable.
    unsafe {
        libc::kill(child_pid, libc::SIGKILL);
        libc::waitpid(child_pid, &raw mut status, 0);
    }
    -1
}

/// Spawns a binary inside a real POSIX PTY using standard libc (`posix_openpt` + `fork` + `execve`),
/// requiring zero external crates or `libutil` on Linux musl or macOS.
fn spawn_in_pty(
    bin_path: &str,
    argv: &[String],
    env_overrides: &HashMap<String, Option<String>>,
) -> Result<(libc::c_int, libc::pid_t), String> {
    // Prepare CStrings BEFORE fork() so child only runs async-signal-safe syscalls
    let c_bin = CString::new(bin_path).map_err(|e| e.to_string())?;
    let c_argv: Vec<CString> = argv
        .iter()
        .map(|a| CString::new(a.as_str()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let mut argv_ptrs: Vec<*const libc::c_char> = c_argv.iter().map(|s| s.as_ptr()).collect();
    argv_ptrs.push(std::ptr::null());

    let mut env_map: HashMap<String, String> = std::env::vars().collect();
    for (k, v) in env_overrides {
        match v {
            Some(val) => {
                env_map.insert(k.clone(), val.clone());
            }
            None => {
                env_map.remove(k);
            }
        }
    }
    let c_envp: Vec<CString> = env_map
        .iter()
        .map(|(k, v)| CString::new(format!("{}={}", k, v)))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let mut envp_ptrs: Vec<*const libc::c_char> = c_envp.iter().map(|s| s.as_ptr()).collect();
    envp_ptrs.push(std::ptr::null());

    let (master_fd, slave_name) = crate::pty::open_master()?;
    // SAFETY: The prepared arguments outlive fork. The child sets up its descriptors then calls execve or _exit.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        // SAFETY: The unsuccessful fork leaves the caller as sole owner of master_fd.
        unsafe { libc::close(master_fd) };
        return Err("fork failed".to_string());
    }

    if pid == 0 {
        // Child process
        // SAFETY: The child owns a copy of the descriptor. All C strings and both null-terminated pointer arrays live through execve.
        unsafe {
            libc::close(master_fd);
            libc::setsid();
            let slave_fd = libc::open(slave_name.as_ptr(), libc::O_RDWR);
            if slave_fd < 0 {
                libc::_exit(126);
            }
            libc::ioctl(slave_fd, libc::TIOCSCTTY as _, 0);
            libc::dup2(slave_fd, 0);
            libc::dup2(slave_fd, 1);
            libc::dup2(slave_fd, 2);
            if slave_fd > 2 {
                libc::close(slave_fd);
            }
            libc::execve(c_bin.as_ptr(), argv_ptrs.as_ptr(), envp_ptrs.as_ptr());
            libc::_exit(127);
        }
    }

    Ok((master_fd, pid))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_owner_can_cancel_the_current_rule_request() {
        let manager = AccountManager::new();
        let request =
            json!({"rulePromptId":"request-1","ownerUserId":"user-a","prompt":"question"});
        let turn = manager.register_rule_prompt(&request).unwrap().unwrap();
        assert!(manager.register_rule_prompt(&request).is_err());
        manager.stop_rule_prompt(&json!({"rulePromptId":"request-1","ownerUserId":"user-b"}));
        manager.stop_rule_prompt(&json!({"rulePromptId":"request-2","ownerUserId":"user-a"}));
        assert!(!turn.stopped.load(Ordering::SeqCst));
        manager.stop_rule_prompt(&request);
        assert!(turn.stopped.load(Ordering::SeqCst));
        drop(turn);
        assert!(manager.register_rule_prompt(&request).is_ok());
    }

    #[test]
    fn rule_lookup_keeps_read_only_permissions_and_is_opt_in() {
        for provider in ["claude", "codex"] {
            for rules in [true, false] {
                let (cmd, _) = build_prompt_command(&PromptLaunch {
                    bin_path: provider,
                    provider,
                    work_dir: None,
                    timeout_sec: 30,
                    prompt: "private",
                    rules,
                    account_dir: Path::new("/profile"),
                    antigravity_app_data_dir: None,
                    gomind_mcp: None,
                });
                let args = cmd
                    .get_args()
                    .map(|s| s.to_string_lossy())
                    .collect::<Vec<_>>();
                let permission = match (provider, rules) {
                    ("claude", true) => "Read,Glob,Grep,WebSearch,WebFetch",
                    ("claude", false) => "Read,Glob,Grep",
                    _ => "read-only",
                };
                assert!(args.iter().any(|arg| arg == permission));
                assert_eq!(
                    args.iter()
                        .any(|arg| arg.contains("WebSearch") || arg == "--search"),
                    rules
                );
                assert!(!args.iter().any(|arg| arg.contains("private")));
            }
        }
    }

    #[test]
    fn reads_claude_email_and_ignores_blank_addresses() {
        let status = json!({"email":" ", "accountEmail":" work@example.com "});
        assert_eq!(account_email(&status).as_deref(), Some("work@example.com"));
        assert_eq!(account_email(&json!({"email":null})), None);
        assert_eq!(fallback_label("claude", "claude-01234"), "Claude 1234");
    }

    #[test]
    fn requests_codex_account_without_refresh_and_ignores_notifications() {
        let mut input = Vec::new();
        let replies = concat!(
            "{\"id\":1,\"result\":{}}\n",
            "{\"method\":\"account/updated\",\"params\":{}}\n",
            "{\"id\":2,\"result\":{\"account\":{\"type\":\"chatgpt\",\"email\":\"me@example.com\"}}}\n"
        );
        let result = read_codex_request(
            &mut input,
            replies.as_bytes(),
            "account/read",
            Some(json!({"refreshToken": false})),
        )
        .unwrap();
        let email = account_email(&result["account"]);
        assert_eq!(email.as_deref(), Some("me@example.com"));
        let requests: Vec<Value> = input
            .as_slice()
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect();
        assert_eq!(requests[0]["method"], "initialize");
        assert_eq!(requests[1]["method"], "initialized");
        assert_eq!(requests[2]["method"], "account/read");
        assert_eq!(requests[2]["params"]["refreshToken"], false);
    }

    #[test]
    fn missing_codex_email_keeps_the_account_usable() {
        for account in [json!(null), json!({"type":"apiKey"}), json!({"email":null})] {
            let replies = format!(
                "{}\n{}\n",
                json!({"id":1,"result":{}}),
                json!({"id":2,"result":{"account":account}})
            );
            let result = read_codex_request(
                Vec::new(),
                replies.as_bytes(),
                "account/read",
                Some(json!({"refreshToken": false})),
            )
            .unwrap();
            assert!(account_email(&result["account"]).is_none());
        }
        assert_eq!(fallback_label("codex", "codex-abcde"), "Codex bcde");
    }

    #[test]
    fn reads_antigravity_sign_in_without_treating_signed_out_as_signed_in() {
        let signed_in = "Signed in as work@example.com (Google OAuth).";
        assert_eq!(
            antigravity_status_email(signed_in).as_deref(),
            Some("work@example.com")
        );
        assert!(
            antigravity_status_email("Error: not signed in; run 'agy login' to sign in").is_none()
        );
        assert!(login_needs_code_paste(
            "antigravity",
            "Paste the authorization code (or full callback URL) and press Enter:"
        ));
        assert!(!login_needs_code_paste(
            "codex",
            "Paste the authorization code"
        ));
        assert_eq!(
            fallback_label("antigravity", "antigravity-abcde"),
            "Antigravity bcde"
        );
        assert_eq!(cli_name("antigravity"), "agy");
    }

    #[test]
    fn antigravity_app_data_rel_validates_account_paths_and_prompt_args() {
        let dir_a =
            AccountManager::account_dir("user_a", "antigravity", "antigravity-aaaa1").unwrap();
        let dir_b =
            AccountManager::account_dir("user_a", "antigravity", "antigravity-bbbb2").unwrap();
        assert_eq!(
            antigravity_app_data_rel(&dir_a).as_deref(),
            Some("benri/user_a/antigravity-aaaa1")
        );
        assert_eq!(
            antigravity_app_data_rel(&dir_b).as_deref(),
            Some("benri/user_a/antigravity-bbbb2")
        );
        for invalid in [
            "/tmp/not-an-account",
            "/users/u/accounts/claude/claude-1",
            "/users/../accounts/antigravity/a",
        ] {
            assert!(antigravity_app_data_rel(Path::new(invalid)).is_none());
        }

        let (cmd, _) = build_prompt_command(&PromptLaunch {
            bin_path: "agy",
            provider: "antigravity",
            work_dir: None,
            timeout_sec: 30,
            prompt: "hello",
            rules: false,
            account_dir: &dir_b,
            antigravity_app_data_dir: Some("benri/user_a/antigravity-bbbb2"),
            gomind_mcp: None,
        });
        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args.first().map(String::as_str), Some("--app_data_dir"));
        assert_eq!(
            args.get(1).map(String::as_str),
            Some("benri/user_a/antigravity-bbbb2")
        );
    }

    #[test]
    fn isolates_antigravity_accounts_via_relative_app_data_dir_symlinks() {
        let base = std::env::temp_dir().join(format!("benri-agy-link-{}", random_hex(6)));
        let gemini = base.join(".gemini");
        let acc_a = base.join("users/user_a/accounts/antigravity/antigravity-aaaa1");
        let acc_b = base.join("users/user_a/accounts/antigravity/antigravity-bbbb2");
        let blocked = base.join("users/user_a/accounts/antigravity/antigravity-block");
        fs::create_dir_all(&acc_a).unwrap();
        fs::create_dir_all(&acc_b).unwrap();
        fs::create_dir_all(&blocked).unwrap();

        let rel_a = ensure_antigravity_app_data_link_in(&gemini, &acc_a).unwrap();
        let rel_b = ensure_antigravity_app_data_link_in(&gemini, &acc_b).unwrap();
        assert_eq!(rel_a, "benri/user_a/antigravity-aaaa1");
        assert_eq!(rel_b, "benri/user_a/antigravity-bbbb2");
        assert_eq!(fs::read_link(gemini.join(&rel_a)).unwrap(), acc_a);
        assert_eq!(fs::read_link(gemini.join(&rel_b)).unwrap(), acc_b);
        assert_eq!(
            ensure_antigravity_app_data_link_in(&gemini, &acc_a).unwrap(),
            rel_a
        );

        fs::create_dir_all(gemini.join("benri/user_a/antigravity-block")).unwrap();
        assert!(ensure_antigravity_app_data_link_in(&gemini, &blocked).is_err());

        remove_antigravity_app_data_link_in(&gemini, &acc_a);
        assert!(fs::symlink_metadata(gemini.join(&rel_a)).is_err());
        assert!(acc_a.is_dir());
        assert_eq!(fs::read_link(gemini.join(&rel_b)).unwrap(), acc_b);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn sanitizes_owner_user_ids_and_rejects_traversal() {
        assert_eq!(
            sanitize_owner_id("  01JABCDEF1234567890_user-1  ").unwrap(),
            "01JABCDEF1234567890_user-1"
        );
        for bad in ["", "   ", "../etc", "a/b", "a\\b", "user name", "a.b"] {
            assert!(
                sanitize_owner_id(bad).is_err(),
                "expected error for {bad:?}"
            );
        }
    }

    #[test]
    fn isolates_account_directories_per_owner() {
        let dir_a = AccountManager::account_dir("user_a", "claude", "claude-12345").unwrap();
        let dir_b = AccountManager::account_dir("user_b", "claude", "claude-12345").unwrap();
        assert_ne!(dir_a, dir_b);
        assert!(dir_a
            .to_string_lossy()
            .ends_with("users/user_a/accounts/claude/claude-12345"));
        assert!(dir_b
            .to_string_lossy()
            .ends_with("users/user_b/accounts/claude/claude-12345"));
        let agy =
            AccountManager::account_dir("user_a", "antigravity", "antigravity-12345").unwrap();
        assert!(agy
            .to_string_lossy()
            .ends_with("users/user_a/accounts/antigravity/antigravity-12345"));
        assert!(AccountManager::account_dir("user_a", "agy", "antigravity-12345").is_err());
    }

    #[test]
    fn attaches_gomind_mcp_via_env_without_exposing_token_in_args() {
        let msg = json!({
            "gomindMcp": {
                "url": "https://api.gominddb.com/mcp",
                "token": "secret-token-value",
            }
        });
        assert!(parse_gomind_mcp(&msg, true).unwrap().is_none());
        let mcp = parse_gomind_mcp(&msg, false).unwrap().unwrap();
        assert_eq!(mcp.url, "https://api.gominddb.com/mcp");

        let bad_scheme = json!({"gomindMcp": {"url": "http://example.com/mcp", "token": "abc"}});
        assert!(parse_gomind_mcp(&bad_scheme, false).is_err());
        let bad_quote =
            json!({"gomindMcp": {"url": "https://api.gominddb.com/\"mcp", "token": "abc"}});
        assert!(parse_gomind_mcp(&bad_quote, false).is_err());
        let bad_token =
            json!({"gomindMcp": {"url": "https://api.gominddb.com/mcp", "token": "a b"}});
        assert!(parse_gomind_mcp(&bad_token, false).is_err());

        let (claude_cmd, _) = build_prompt_command(&PromptLaunch {
            bin_path: "claude",
            provider: "claude",
            work_dir: None,
            timeout_sec: 120,
            prompt: "hi",
            rules: false,
            account_dir: Path::new("/tmp"),
            antigravity_app_data_dir: None,
            gomind_mcp: Some(&mcp),
        });
        let claude_args: Vec<String> = claude_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(claude_args.iter().any(|a| a == "--strict-mcp-config"));
        assert!(claude_args
            .iter()
            .any(|a| a.contains("Read,Glob,Grep,mcp__gomind__*")));
        assert!(claude_args
            .iter()
            .any(|a| a.contains("${BENRI_GOMIND_MCP_TOKEN}")));
        assert!(!claude_args.iter().any(|a| a.contains("secret-token-value")));
        assert!(claude_cmd.get_envs().any(|(k, v)| k == GOMIND_MCP_TOKEN_ENV
            && v == Some(std::ffi::OsStr::new("secret-token-value"))));

        let (codex_cmd, _) = build_prompt_command(&PromptLaunch {
            bin_path: "codex",
            provider: "codex",
            work_dir: None,
            timeout_sec: 120,
            prompt: "hi",
            rules: false,
            account_dir: Path::new("/tmp"),
            antigravity_app_data_dir: None,
            gomind_mcp: Some(&mcp),
        });
        let codex_args: Vec<String> = codex_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(codex_args
            .iter()
            .any(|a| a == "mcp_servers.gomind.url=\"https://api.gominddb.com/mcp\""));
        assert!(codex_args
            .iter()
            .any(|a| a == "mcp_servers.gomind.bearer_token_env_var=\"BENRI_GOMIND_MCP_TOKEN\""));
        assert!(!codex_args.iter().any(|a| a.contains("secret-token-value")));
        assert!(codex_cmd.get_envs().any(|(k, v)| k == GOMIND_MCP_TOKEN_ENV
            && v == Some(std::ffi::OsStr::new("secret-token-value"))));
    }
}
