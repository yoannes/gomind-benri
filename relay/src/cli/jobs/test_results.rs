//! Compare test invocations without storing commands or trusting job titles.
use super::{sha256_hex, Job, Launch, Record, Result, Scope, Snapshot};
use crate::autopilot::{AutopilotRunMeta, MAX_RECOVERY_ATTEMPTS};
use std::collections::{HashMap, HashSet};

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

#[derive(Default)]
pub(crate) struct TestResults {
    pub passed: Vec<String>,
    pub failed: Vec<(String, String)>,
    pub stale: Vec<String>,
    pub failed_probes: HashSet<String>,
    pub latest: HashSet<String>,
}

// The outermost managed command owns its count, rerun and exit. Keep
// descendants tied to that particular invocation, even across retries.
struct Suite<'a> {
    key: &'a str,
    root: &'a Record,
    children: Vec<&'a Record>,
}

#[derive(Clone, Copy)]
enum Group {
    Unmanaged,
    Probe,
    Suite(usize),
}

impl TestResults {
    fn group<'a>(
        &mut self,
        records: Vec<&'a Record>,
    ) -> std::result::Result<Vec<Suite<'a>>, String> {
        let mut suites: Vec<Suite<'a>> = Vec::new();
        let mut groups = HashMap::new();
        // attempt_records is newest first. Resolve parents first and only
        // within this owner, workspace, session and attempt.
        for record in records.into_iter().rev() {
            let job = &record.job;
            if job.active() {
                return Err("A job is still active. Wait for it before rechecking.".into());
            }
            let parent = match job.parent_job_id.as_deref() {
                None => Group::Unmanaged,
                Some(id) => *groups
                    .get(id)
                    .ok_or("Missing parent job evidence. Rerun the suite.")?,
            };
            let group = match parent {
                _ if record.probe => {
                    if job.status == "failed" && job.exit_code.is_some_and(|code| code != 0) {
                        self.failed_probes.insert(job.job_id.clone());
                    }
                    Group::Probe
                }
                Group::Probe => Group::Probe,
                Group::Suite(index) => {
                    suites[index].children.push(record);
                    parent
                }
                Group::Unmanaged => match record.test_key.as_deref() {
                    None => Group::Unmanaged,
                    Some(key) => {
                        suites.push(Suite {
                            key,
                            root: record,
                            children: Vec::new(),
                        });
                        Group::Suite(suites.len() - 1)
                    }
                },
            };
            groups.insert(job.job_id.as_str(), group);
        }
        Ok(suites)
    }

    fn include(&mut self, suite: Suite<'_>, head: &str) -> std::result::Result<(), String> {
        let job = &suite.root.job;
        let title = &job.title[..job.title.floor_char_boundary(120)];
        self.latest.insert(job.job_id.clone());
        let mut failure = check_exit(job)?;
        let mut stale = suite.root.tested_head.as_deref() != Some(head);
        let mut seen = HashSet::new();
        let mut details = Vec::new();
        for child in suite.children.into_iter().rev() {
            // Untagged helper jobs (e.g. a linter) have no test key. Their
            // request digest still identifies repeats of the same command.
            let key = child.test_key.as_ref().unwrap_or(&child.digest);
            if !seen.insert(key) {
                continue;
            }
            if child.test_key.is_none() {
                // Ordinary helpers supply context only. A wrapper may
                // intentionally handle their nonzero exit.
                if let ("failed", Some(code)) = (child.job.status.as_str(), child.job.exit_code) {
                    details.push(exit_detail(&child.job, code));
                }
                continue;
            }
            stale |= child.tested_head.as_deref() != Some(head);
            if let Some(reason) = check_exit(&child.job)? {
                failure.get_or_insert_with(|| format!("{title:?} contains failed checks"));
                details.push(reason);
            }
        }
        if stale {
            self.stale.push(title.to_owned());
        } else if let Some(mut reason) = failure {
            for detail in details.into_iter().rev() {
                reason.push_str(&format!("\n  {detail}"));
            }
            self.failed.push((job.job_id.clone(), reason));
        } else {
            self.passed.push(title.to_owned());
        }
        Ok(())
    }
}

fn exit_detail(job: &Job, code: i32) -> String {
    let title = &job.title[..job.title.floor_char_boundary(120)];
    format!("{title:?} failed (exit {code})")
}

fn check_exit(job: &Job) -> std::result::Result<Option<String>, String> {
    match (job.status.as_str(), job.exit_code) {
        ("succeeded", Some(0)) => Ok(None),
        ("failed", Some(code)) if code != 0 => Ok(Some(exit_detail(job, code))),
        _ => Err("A required check was cancelled or did not finish. Inspect Jobs.".into()),
    }
}

impl Snapshot {
    pub(crate) fn checks(
        &self,
        run: &AutopilotRunMeta,
        step: usize,
        attempt: u32,
        session: &str,
        head: &str,
    ) -> std::result::Result<TestResults, String> {
        let records = self
            .attempt_records(run, step, attempt, session)
            .ok_or("Cannot read managed test results.")?;
        let mut results = TestResults::default();
        let mut seen = HashSet::new();
        for suite in results.group(records)?.into_iter().rev() {
            if seen.insert(suite.key) {
                results.include(suite, head)?;
            }
        }
        Ok(results)
    }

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

fn check_records(records: Vec<&Record>) -> std::result::Result<Vec<String>, String> {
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
    use serde_json::json;

    fn record(id: &str, parent: Option<&str>, key: Option<&str>, exit: i32) -> Record {
        serde_json::from_value(json!({
            "owner":"owner", "request":id, "digest":id, "test_key":key, "tested_head":"head",
            "job":{
                "jobId":id, "parentJobId":parent, "title":id, "sessionId":"session",
                "worktreePath":"worktree", "startedAt":1, "exitCode":exit,
                "status":if exit == 0 { "succeeded" } else { "failed" },
                "autopilot":{"runId":"run","flowId":"review","stepIndex":3,"attempt":1,"role":"step"}
            }
        })).unwrap()
    }

    fn checks(records: Vec<Record>) -> std::result::Result<TestResults, String> {
        let run: AutopilotRunMeta = serde_json::from_value(json!({
            "runId":"run","flowId":"review","flowName":"Review","worktreePath":"worktree",
            "ownerUserId":"owner","status":"running","createdAt":0,"updatedAt":1,"steps":[]
        }))
        .unwrap();
        Snapshot(Some(records)).checks(&run, 3, 1, "session", "head")
    }

    #[test]
    fn only_the_scoped_wrapper_can_replace_its_failed_result() {
        let suite = || {
            vec![
                record("suite", None, Some("wrapper"), 1),
                record("biome", Some("suite"), None, 1),
                record("api", Some("suite"), Some("api"), 0),
                record("browser", Some("suite"), Some("dashboard"), 1),
                record("retry", Some("suite"), Some("dashboard"), 0),
            ]
        };
        let result = checks(suite()).unwrap();
        assert_eq!(result.latest, HashSet::from(["suite".to_string()]));
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.failed[0].0, "suite");
        assert!(result.failed[0].1.contains("biome"));
        assert!(!result.failed[0].1.contains("browser"));

        let mut records = suite();
        records.push(record("standalone", None, Some("api"), 0));
        let result = checks(records).unwrap();
        assert_eq!(result.latest.len(), 2);
        assert_eq!(result.failed[0].0, "suite");

        let mut records = suite();
        records.push(record("repaired", None, Some("wrapper"), 0));
        let result = checks(records).unwrap();
        assert_eq!(result.passed, ["repaired"]);
        assert!(result.failed.is_empty());
    }

    #[test]
    fn nested_checks_require_same_attempt_ancestry_and_current_evidence() {
        let root = || record("suite", None, Some("wrapper"), 0);
        let child = || record("child", Some("suite"), Some("api"), 1);
        let mut other = root();
        other.owner = "another-owner".into();
        assert!(checks(vec![other, child()]).is_err());
        let mut old = root();
        old.job.autopilot.as_mut().unwrap().attempt = 2;
        assert!(checks(vec![old, child()]).is_err());
        let mut cancelled = child();
        cancelled.job.status = "cancelled".into();
        cancelled.tested_head = None;
        assert!(checks(vec![root(), cancelled]).is_err());
        let mut stale = child();
        stale.tested_head = Some("previous".into());
        assert_eq!(checks(vec![root(), stale]).unwrap().stale, ["suite"]);
        let mut probe = record("probe", Some("suite"), None, 1);
        probe.probe = true;
        let nested = record("diagnostic", Some("probe"), Some("api"), 0);
        let result = checks(vec![root(), child(), probe, nested]).unwrap();
        assert!(result.failed_probes.contains("probe"));
        assert_eq!(result.latest.len(), 1);
        assert!(result.failed[0].1.contains("child"));
        assert!(!result.failed[0].1.contains("diagnostic"));
    }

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
