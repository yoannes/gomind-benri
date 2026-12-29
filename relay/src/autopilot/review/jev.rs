//! Only the review worker talks to System One. Keep credentials, source,
// provider errors and responses out of command arguments and run metadata.
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

const KEY_NAME: &str = "TYPESAFE_API_KEY";
const KEY_ERROR: &str =
    "Set TYPESAFE_API_KEY in Autopilot environment variables (or in the project server’s relay environment and restart the relay).";
const KEY_REJECTED: &str =
    "TypeSafe rejected the server API key. Check its access before retrying.";
const FAILED: &str =
    "Could not score files with TypeSafe Jev. Check server connectivity and /usr/bin/curl.";
const LIMIT: u64 = 256 * 1024;
static KEY: OnceLock<String> = OnceLock::new();

// Called by main before any threads start. Do not let an inherited credential
// reach shells, Git hooks, terminals, coding agents or their child jobs.
pub(crate) fn capture_key() {
    if let Ok(value) = std::env::var(KEY_NAME) {
        let _ = KEY.set(value);
    }
    std::env::remove_var(KEY_NAME);
}

pub(crate) fn pass_key(cmd: &mut Command) {
    if let Some(key) = KEY.get() {
        cmd.env(KEY_NAME, key);
    }
}

pub(crate) fn valid_key(v: &str) -> bool {
    (1..=1024).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.~+/=".contains(&b))
}

pub(super) fn key_for(repo_root: &str) -> Result<String, &'static str> {
    if let Some(stored) = crate::autopilot::env::typesafe_api_key(repo_root) {
        return Ok(stored);
    }
    KEY.get()
        .map(String::as_str)
        .filter(|v| valid_key(v))
        .map(str::to_owned)
        .ok_or(KEY_ERROR)
}

fn request(api_key: &str, body: &str) -> Result<(u16, String), &'static str> {
    if !valid_key(api_key) {
        return Err(KEY_ERROR);
    }
    // curl's quoted config accepts backslash escapes. JSON has already
    // escaped control characters, including newlines, in string values.
    let data = body.replace('\\', "\\\\").replace('"', "\\\"");
    let input = format!("header = \"Authorization: Bearer {api_key}\"\ndata-binary = \"{data}\"\n");
    let mut child = Command::new("/usr/bin/curl")
        .env_clear()
        .current_dir("/")
        .args([
            "--disable",
            "--silent",
            "--proto",
            "=https",
            "--connect-timeout",
            "10",
            "--max-time",
            "180",
            "--max-filesize",
            "262144",
            "--header",
            "Content-Type: application/json",
            "--url",
            "https://api.typesafe.ai/v1/systemone",
            "--write-out",
            r"\n%{http_code}",
            "--config",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| FAILED)?;
    let sent = child
        .stdin
        .take()
        .is_some_and(|mut pipe| pipe.write_all(input.as_bytes()).is_ok());
    let mut out = String::new();
    let received = child
        .stdout
        .take()
        .is_some_and(|pipe| pipe.take(LIMIT + 1).read_to_string(&mut out).is_ok());
    let status = child.wait().map_err(|_| FAILED)?;
    if !status.success() || !sent || !received || out.len() > 256 * 1024 {
        return Err(FAILED);
    }
    let (reply, status) = out.rsplit_once('\n').ok_or(FAILED)?;
    Ok((status.parse().map_err(|_| FAILED)?, reply.to_owned()))
}

pub(super) enum Error {
    TooLarge,
    Failed(&'static str),
}

impl From<Error> for String {
    fn from(error: Error) -> String {
        match error {
            Error::TooLarge => "TypeSafe could not fit a rule and source line in one request. Split the rule or line.".into(),
            Error::Failed(message) => message.into(),
        }
    }
}

// All scoring threads in a run share the same backoff window.
pub(super) struct Client {
    api_key: String,
    pause: Mutex<Option<(Instant, u64)>>,
}

impl Client {
    pub fn for_repo(repo_root: &str) -> Result<Self, &'static str> {
        Ok(Self {
            api_key: key_for(repo_root)?,
            pause: Mutex::default(),
        })
    }
    fn wait(&self) -> Result<(), Error> {
        loop {
            let until = *self.pause.lock().map_err(|_| Error::Failed(FAILED))?;
            let Some((deadline, _)) = until else {
                return Ok(());
            };
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(());
            }
            thread::sleep(left);
        }
    }

    fn rate_limited(&self) -> Result<(), Error> {
        let mut lock = self.pause.lock().map_err(|_| Error::Failed(FAILED))?;
        let now = Instant::now();
        if lock.is_some_and(|(until, _)| until > now) {
            return Ok(());
        }
        let seconds = lock.map_or(2, |(_, previous)| (previous * 2).min(32));
        *lock = Some((now + Duration::from_secs(seconds), seconds));
        Ok(())
    }

    pub fn ask(&self, body: &str) -> Result<String, Error> {
        let mut limited = 0;
        let mut retried = false;
        loop {
            self.wait()?;
            match request(&self.api_key, body) {
                Ok((200, reply)) => {
                    let mut lock = self.pause.lock().map_err(|_| Error::Failed(FAILED))?;
                    if lock.is_some_and(|(until, _)| until <= Instant::now()) {
                        *lock = None;
                    }
                    return Ok(reply);
                }
                Ok((401 | 403, _)) => return Err(Error::Failed(KEY_REJECTED)),
                Ok((429, _)) => {
                    self.rate_limited()?;
                    limited += 1;
                    if limited >= 5 {
                        return Err(Error::Failed(
                            "TypeSafe rate limit persisted for five attempts. Retry later.",
                        ));
                    }
                }
                Ok((500..=599, _)) | Err(_) if !retried => {
                    retried = true;
                    thread::sleep(Duration::from_secs(2));
                }
                Ok((_, reply)) if reply.contains("max_tokens_exceeded") => {
                    return Err(Error::TooLarge)
                }
                Ok((code, _)) if (400..500).contains(&code) => {
                    return Err(Error::Failed("TypeSafe rejected the scoring request."))
                }
                _ => return Err(Error::Failed(FAILED)),
            }
        }
    }
}
