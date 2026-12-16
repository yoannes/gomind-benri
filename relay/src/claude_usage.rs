use crate::protocol::{random_hex, run_cmd, which};
use crate::usage::UsageWindow;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

struct UsageTerminal {
    tmux: String,
    socket_directory: PathBuf,
}

impl UsageTerminal {
    fn new() -> Result<Self, &'static str> {
        let tmux = which("tmux").ok_or("Claude usage needs tmux on the relay server.")?;
        let socket_directory = std::env::temp_dir().join(format!("benri-usage-{}", random_hex(6)));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&socket_directory)
            .map_err(|_| "Could not create a private terminal for Claude usage.")?;
        Ok(Self {
            tmux,
            socket_directory,
        })
    }

    fn run(
        &self,
        args: &[&str],
        env: Option<&HashMap<String, Option<String>>>,
    ) -> (i32, String, String) {
        let socket = self.socket_directory.join("socket");
        let socket = socket.to_string_lossy();
        let mut command = vec!["-u", "-S", socket.as_ref(), "-f", "/dev/null"];
        command.extend_from_slice(args);
        run_cmd(&self.tmux, &command, 2, env)
    }
}

impl Drop for UsageTerminal {
    fn drop(&mut self) {
        let _ = self.run(&["kill-server"], None);
        let _ = fs::remove_dir_all(&self.socket_directory);
    }
}

pub(crate) fn read_claude_usage(
    bin: &str,
    env: &HashMap<String, Option<String>>,
    account_directory: &Path,
) -> Result<Vec<UsageWindow>, &'static str> {
    // Keep the native /usage command in an empty folder belonging to this
    // account. It never loads the project's settings, tools or MCP servers.
    let workdir = account_directory.join(".benri-usage");
    match fs::DirBuilder::new().mode(0o700).create(&workdir) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err("Could not create the Claude usage folder."),
    }
    if !fs::symlink_metadata(&workdir).is_ok_and(|metadata| metadata.is_dir())
        || !fs::read_dir(&workdir).is_ok_and(|mut entries| entries.next().is_none())
    {
        return Err("Claude’s usage folder is unavailable or is no longer empty.");
    }
    let workdir = workdir
        .canonicalize()
        .map_err(|_| "Could not open the Claude usage folder.")?;
    let workdir = workdir
        .to_str()
        .ok_or("Could not open the Claude usage folder.")?;

    let mut env = env.clone();
    env.insert("IS_DEMO".into(), Some("1".into()));
    env.insert("NO_COLOR".into(), Some("1".into()));
    for key in [
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDECODE",
    ] {
        env.insert(key.into(), None);
    }

    let terminal = UsageTerminal::new()?;
    let (status, _, _) = terminal.run(
        &[
            "new-session",
            "-d",
            "-x",
            "220",
            "-y",
            "40",
            "-c",
            workdir,
            "--",
            bin,
            "--tools",
            "",
            "--strict-mcp-config",
            "--setting-sources",
            "",
            "--no-chrome",
            "--permission-mode",
            "plan",
        ],
        Some(&env),
    );
    if status != 0 {
        return Err("Could not open Claude Code’s usage panel.");
    }

    let started = Instant::now();
    let mut last_trust_key: Option<Instant> = None;
    let mut typed_usage = false;
    let mut opened_usage = false;
    let mut reading = None;
    while started.elapsed() < Duration::from_secs(17) {
        let (status, screen, _) = terminal.run(&["capture-pane", "-p"], None);
        if status != 0 {
            break;
        }
        if !typed_usage
            && screen.lines().any(|line| line.trim() == workdir)
            && screen.contains("Yes, I trust this folder")
        {
            // Confirm only the dedicated empty directory above, with Yes
            // visibly selected. Do not advance any other setup prompts.
            let selection = screen
                .lines()
                .find(|line| line.trim_start().starts_with('❯'));
            let selection = selection.map(|line| line.split_whitespace().collect::<String>());
            let key = match selection.as_deref() {
                Some("❯Yes,Itrustthisfolder") => Some("Enter"),
                Some("❯No,exit") => Some("Down"),
                _ => None,
            };
            if let Some(key) = key.filter(|_| {
                last_trust_key.is_none_or(|time| time.elapsed() >= Duration::from_millis(350))
            }) {
                terminal.run(&["send-keys", key], None);
                last_trust_key = Some(Instant::now());
            }
        } else if opened_usage {
            let windows = parse_claude_usage(&screen);
            if !windows.is_empty() {
                let first_seen = reading.get_or_insert_with(Instant::now);
                if first_seen.elapsed() >= Duration::from_millis(450) {
                    return Ok(windows);
                }
            }
            if screen
                .to_ascii_lowercase()
                .contains("failed to load usage data")
            {
                return Err("Claude Code could not load this account’s usage.");
            }
        } else if typed_usage {
            let usage_is_selected = screen.lines().any(|line| {
                let line: String = line.split_whitespace().collect();
                line.starts_with("❯/usageShowsessioncost,planusage")
                    || line.starts_with("❯/usageShowplanusage")
                    || line.starts_with("❯/usageShowusagelimits")
            });
            if usage_is_selected {
                terminal.run(&["send-keys", "Enter"], None);
                opened_usage = true;
            }
        } else if screen.contains("Claude Code") && screen.contains('❯') {
            terminal.run(&["send-keys", "-l", "/usage"], None);
            typed_usage = true;
        }
        thread::sleep(Duration::from_millis(140));
    }
    Err("Claude Code did not report limits for this account.")
}

fn parse_claude_usage(screen: &str) -> Vec<UsageWindow> {
    let mut windows: Vec<UsageWindow> = Vec::new();
    let mut section = None;
    let mut reading = None;
    for line in screen.lines().map(str::trim) {
        if line == "Current session" {
            section = Some((None, 300));
            reading = None;
        } else if let Some(suffix) = line.strip_prefix("Current week") {
            let name = suffix.trim().trim_start_matches('(').trim_end_matches(')');
            let label = (!name.is_empty() && name != "all models").then(|| name.to_string());
            section = Some((label, 10_080));
            reading = None;
        } else if let (Some((label, window_minutes)), Some(used_percent)) =
            (&section, claude_percentage(line))
        {
            windows.push(UsageWindow {
                label: label.clone(),
                window_minutes: Some(*window_minutes),
                used_percent,
                resets_at: Value::Null,
                reset_description: None,
            });
            section = None;
            reading = Some(windows.len() - 1);
        } else if let (Some(index), Some(reset)) = (reading, line.strip_prefix("Resets ")) {
            windows[index].reset_description =
                reset.split('·').next().map(str::trim).map(String::from);
            reading = None;
        }
    }
    windows
}

fn claude_percentage(line: &str) -> Option<f64> {
    let (before, unit) = line.split_once('%')?;
    let number = before
        .trim_end()
        .rsplit(|c: char| !c.is_ascii_digit() && c != '.')
        .next()?;
    let percentage: f64 = number.parse().ok()?;
    match unit.trim() {
        "used" => Some(percentage),
        "left" | "remaining" => Some(100.0 - percentage),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_claude_usage_without_treating_unrelated_text_as_a_limit() {
        let windows = parse_claude_usage(concat!(
            "Fable supports shorter tasks\n",
            "Current session\n███▌ ┃ 7% used\nResets 1pm (Asia/Tokyo) · 4h 59m of 5h\n",
            "Current week (all models)\n██ ┃ 96% used\nResets Dec 16, 11pm (Asia/Tokyo)\n",
            "Current week (Fable)\n┃ 0% used\n",
            "Extra usage is 100% used\n",
        ));
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[0].used_percent, 7.0);
        assert_eq!(
            windows[0].reset_description.as_deref(),
            Some("1pm (Asia/Tokyo)")
        );
        assert_eq!(windows[1].used_percent, 96.0);
        assert_eq!(windows[2].label.as_deref(), Some("Fable"));
        assert_eq!(windows[2].used_percent, 0.0);
    }
}
