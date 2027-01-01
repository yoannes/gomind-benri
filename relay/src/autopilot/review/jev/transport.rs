use super::{valid_key, FAILED, KEY_ERROR};
use std::io::{Read, Write};
use std::process::{Command, Stdio};

const LIMIT: u64 = 256 * 1024;

pub(super) fn request(api_key: &str, body: &str) -> Result<(u16, String), &'static str> {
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
