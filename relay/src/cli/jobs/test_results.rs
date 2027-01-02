//! Compare test invocations without storing commands or trusting job titles.
use super::{sha256_hex, Launch, Result, Scope, Snapshot};
use crate::autopilot::{AutopilotRunMeta, MAX_RECOVERY_ATTEMPTS};
use std::collections::HashSet;

pub(super) fn key(scope: &Scope, launch: &Launch) -> Result<Option<String>> {
    let Some(tag) = scope.tag.as_ref().filter(|t| t.role == "step") else {
        return Ok(None);
    };
    if !launch
        .check
        .unwrap_or_else(|| launch.playwright || crate::cli::playwright::test_suite(&launch.argv))
    {
        return Ok(None);
    }
    let argv = suite_args(&launch.argv, launch.playwright);
    let signature = serde_json::to_vec(&(&tag.run_id, tag.step_index, argv))?;
    Ok(Some(sha256_hex(&signature)))
}

// Serial retries cover the same suite. Retain every test selector and project.
fn suite_args(argv: &[String], playwright: bool) -> Vec<&str> {
    let mut words = argv.iter().map(String::as_str).peekable();
    let mut args = Vec::new();
    while let Some(word) = words.next() {
        if playwright
            && (word
                .strip_prefix("--workers=")
                .is_some_and(|n| n.parse::<usize>().is_ok())
                || (word == "--workers" && words.next_if(|n| n.parse::<usize>().is_ok()).is_some()))
        {
            continue;
        }
        args.push(word);
    }
    args
}

// A result can be reused only on the same clean commit. A missing snapshot
// still leaves a visible job, but cannot provide evidence for that commit.
pub(super) fn clean_head(worktree: &str) -> Option<String> {
    let git = |args: &[&str]| {
        let mut command = vec!["-C", worktree];
        command.extend(args);
        let (code, text, _) = crate::protocol::run_cmd_limited("git", &command, 10, None, 256);
        (code == 0).then_some(text)
    };
    if !git(&["status", "--porcelain=v1", "--untracked-files=all"])?.is_empty() {
        return None;
    }
    Some(git(&["rev-parse", "--verify", "HEAD"])?.trim().to_owned())
}

impl Snapshot {
    pub(crate) fn test_failures(
        &self,
        run: &AutopilotRunMeta,
        step: usize,
        attempt: u32,
        session: &str,
    ) -> std::result::Result<Vec<String>, String> {
        let mut records = self
            .attempt_records(run, step, attempt, session)
            .ok_or("Could not verify managed tests. Check job storage before rechecking.")?;
        // A fresh session must not erase a still-failed test. Only follow the
        // preceding recovery chain, never a passed step or a different run.
        if let Some(current) = run.steps.get(step) {
            let prior = current
                .attempts
                .iter()
                .rev()
                .filter(|a| a.attempt < attempt)
                .take_while(|a| a.outcome == "failed" && a.recovery_session_id.is_some())
                .take(usize::from(MAX_RECOVERY_ATTEMPTS));
            for entry in prior {
                if let Some(id) = entry.step_session_id.as_deref() {
                    records.extend(
                        self.attempt_records(run, step, entry.attempt, id)
                            .unwrap_or_default(),
                    );
                }
            }
        }
        check_records(records)
    }
}

fn check_records(records: Vec<&super::Record>) -> std::result::Result<Vec<String>, String> {
    let mut seen = HashSet::new();
    let mut failed = Vec::new();
    for record in records {
        let Some(key) = &record.test_key else {
            continue;
        };
        let job = &record.job;
        if job.active() {
            return Err(
                "A managed test is still active. Wait for its result before rechecking.".into(),
            );
        }
        if !seen.insert(key) {
            continue;
        }
        let exit = match (job.status.as_str(), job.exit_code) {
            ("succeeded", Some(0)) => continue,
            ("failed", Some(code)) if code != 0 => code,
            _ => return Err("A managed test is unfinished, interrupted or cancelled. Check its result before continuing.".into()),
        };
        let ordinal = failed.len() + 1;
        let title = &job.title[..job.title.floor_char_boundary(120)];
        failed.push(format!(
            "Managed test #{ordinal} {title:?} failed (exit {exit}). Rerun the same suite after fixing it."
        ));
    }
    Ok(failed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rerun_identity_preserves_suite_and_selector_boundaries() {
        let args = |raw: &str, browser| {
            let argv: Vec<_> = raw.split_whitespace().map(str::to_owned).collect();
            suite_args(&argv, browser).join(" ")
        };
        let a = args("playwright test --workers 2 --project ui", true);
        assert_eq!(a, args("playwright test --project ui --workers=1", true));
        assert_ne!(a, args("playwright test --project api", true));
        assert_ne!(a, args("playwright test --project ui --last-failed", true));
        assert_ne!(a, args("playwright test --workers 2 --project ui", false));
    }
}
