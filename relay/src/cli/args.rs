//! The arguments after the command separator belong to the child, including
//! options like --json and --project. Never interpret those as Benri options.
use super::{Error, Result};
use crate::autopilot::is_autopilot_run_id;
use crate::protocol::random_hex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const HELP: &str = "benri [--project ROOT] [--workspace PATH] COMMAND [--json]

  context
  autopilot list
  autopilot status [RUN_ID]
  autopilot progress --stage NAME --completed N --total N [--message TEXT]
  job run --title TITLE [--request-id ID] [--resource playwright] [--check | --probe] -- COMMAND [ARGS...]
  job list [--run-id RUN_ID]
  job status JOB_ID | job status --request-id ID
  job stop JOB_ID
  workspace list
  workspace create [--task TASK_ID | --branch BRANCH [--name DIR] [--base REF]]
  workspace remove (--id ID | --branch BRANCH | --name NAME) [--delete-branch] [--force]

In an agent or terminal the relay selects the workspace and Autopilot attempt.
In SSH use a joined project. job run streams the command's output and exit code.
Browser E2E jobs queue automatically. Use --resource playwright for custom launchers.";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Update {
    pub stage: String,
    pub completed: u32,
    pub total: u32,
    pub message: String,
}

pub struct Launch {
    pub title: String,
    pub request_id: String,
    pub playwright: bool,
    pub check: Option<bool>,
    pub argv: Vec<String>,
}

pub enum Action {
    Context,
    Runs,
    Status(Option<String>),
    Progress(Update),
    Run(Launch),
    List(Option<String>),
    Show(String),
    Lookup(String),
    Stop(String),
    HostTool { action: String, params: Value },
    GomindMcp(Value),
}

pub struct Request {
    pub project: Option<String>,
    pub workspace: Option<String>,
    pub(super) json: bool,
    pub action: Action,
}

fn take(args: &mut Vec<String>, flag: &str) -> Result<Option<String>> {
    let Some(index) = args.iter().position(|s| s == flag) else {
        return Ok(None);
    };
    args.remove(index);
    if args
        .get(index)
        .is_none_or(|v| v.trim().is_empty() || v.starts_with("--"))
    {
        return Err(Error::Invalid);
    }
    Ok(Some(args.remove(index)))
}

fn required(args: &mut Vec<String>, flag: &str) -> Result<String> {
    take(args, flag)?.ok_or(Error::Invalid)
}

fn label(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.len() <= max && !text.chars().any(char::is_control)
}

impl Update {
    pub fn valid(&self) -> bool {
        label(&self.stage, 64)
            && self.total > 0
            && self.completed <= self.total
            && (self.message.is_empty() || label(&self.message, 320))
    }

    fn parse(args: &mut Vec<String>) -> Result<Self> {
        let update = Self {
            stage: required(args, "--stage")?,
            completed: required(args, "--completed")?
                .parse()
                .map_err(|_| Error::Invalid)?,
            total: required(args, "--total")?
                .parse()
                .map_err(|_| Error::Invalid)?,
            message: take(args, "--message")?.unwrap_or_default(),
        };
        if !update.valid() || !args.is_empty() {
            return Err(Error::Invalid);
        }
        Ok(update)
    }
}

pub fn valid_job_id(id: &str) -> bool {
    id.strip_prefix("benri-job-")
        .is_some_and(|key| key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn valid_request_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn launch(args: &mut Vec<String>, argv: Vec<String>) -> Result<Launch> {
    let title = required(args, "--title")?;
    let explicit = match take(args, "--resource")?.as_deref() {
        None => false,
        Some("playwright") => true,
        Some(_) => return Err(Error::Invalid),
    };
    let check = match (take_flag(args, "--check"), take_flag(args, "--probe")) {
        (true, true) => return Err(Error::Invalid),
        (true, false) => Some(true),
        (false, true) => Some(false),
        _ => None,
    };
    let request_id = take(args, "--request-id")?.unwrap_or_else(|| random_hex(16));
    if !args.is_empty()
        || !label(&title, 120)
        || !valid_request_id(&request_id)
        || argv.first().is_none_or(|s| s.trim().is_empty())
        || argv.len() > 1024
        || argv.iter().any(|s| s.contains('\0'))
    {
        return Err(Error::Invalid);
    }
    Ok(Launch {
        title,
        check,
        request_id,
        playwright: explicit || super::playwright::browser_suite(&argv),
        argv,
    })
}

fn run_id(id: Option<&String>) -> Result<Option<String>> {
    if id.is_some_and(|s| !is_autopilot_run_id(s)) {
        return Err(Error::Invalid);
    }
    Ok(id.cloned())
}

fn take_flag(args: &mut Vec<String>, flag: &str) -> bool {
    if let Some(index) = args.iter().position(|s| s == flag) {
        args.remove(index);
        true
    } else {
        false
    }
}

fn parse_workspace_create(rest: &[String]) -> Result<Action> {
    let mut args = rest.to_vec();
    let task_id = take(&mut args, "--task")?;
    let branch = take(&mut args, "--branch")?;
    let name = take(&mut args, "--name")?;
    let base_branch = take(&mut args, "--base")?;
    if !args.is_empty() || (task_id.is_none() && branch.is_none()) {
        return Err(Error::Invalid);
    }
    let mut obj = serde_json::Map::new();
    if let Some(v) = task_id {
        obj.insert("taskId".into(), json!(v));
    }
    if let Some(v) = branch {
        obj.insert("branch".into(), json!(v));
    }
    if let Some(v) = name {
        obj.insert("name".into(), json!(v));
    }
    if let Some(v) = base_branch {
        obj.insert("baseBranch".into(), json!(v));
    }
    Ok(Action::HostTool {
        action: "create_workspace".into(),
        params: Value::Object(obj),
    })
}

fn parse_workspace_remove(rest: &[String]) -> Result<Action> {
    let mut args = rest.to_vec();
    let workspace_id = take(&mut args, "--id")?;
    let branch = take(&mut args, "--branch")?;
    let name = take(&mut args, "--name")?;
    let delete_branch = take_flag(&mut args, "--delete-branch");
    let force = take_flag(&mut args, "--force");
    if !args.is_empty() || (workspace_id.is_none() && branch.is_none() && name.is_none()) {
        return Err(Error::Invalid);
    }
    let mut obj = serde_json::Map::new();
    if let Some(v) = workspace_id {
        obj.insert("workspaceId".into(), json!(v));
    }
    if let Some(v) = branch {
        obj.insert("branch".into(), json!(v));
    }
    if let Some(v) = name {
        obj.insert("name".into(), json!(v));
    }
    obj.insert("deleteBranch".into(), json!(delete_branch));
    obj.insert("force".into(), json!(force));
    Ok(Action::HostTool {
        action: "remove_workspace".into(),
        params: Value::Object(obj),
    })
}

fn parse_mcp_call(action: &str, raw_params: &str) -> Result<Action> {
    if !matches!(
        action,
        "list_workspaces" | "create_workspace" | "remove_workspace"
    ) {
        return Err(Error::Invalid);
    }
    let params: Value = serde_json::from_str(raw_params).map_err(|_| Error::Invalid)?;
    if !params.is_object() {
        return Err(Error::Invalid);
    }
    Ok(Action::HostTool {
        action: action.to_owned(),
        params,
    })
}

fn parse_gomind_mcp_call(raw_payload: &str) -> Result<Action> {
    let payload: Value = serde_json::from_str(raw_payload).map_err(|_| Error::Invalid)?;
    if !payload.is_object() || !payload.get("request").is_some_and(Value::is_object) {
        return Err(Error::Invalid);
    }
    Ok(Action::GomindMcp(payload))
}

fn query_mcp_or_workspace(args: &[String]) -> Option<Result<Action>> {
    match args {
        [a, b] if a == "workspace" && b == "list" => Some(Ok(Action::HostTool {
            action: "list_workspaces".into(),
            params: json!({}),
        })),
        [a, b, rest @ ..] if a == "workspace" && b == "create" => {
            Some(parse_workspace_create(rest))
        }
        [a, b, rest @ ..] if a == "workspace" && b == "remove" => {
            Some(parse_workspace_remove(rest))
        }
        [a, action, raw_params] if a == "mcp-call" => Some(parse_mcp_call(action, raw_params)),
        [a, raw_payload] if a == "mcp-gomind" => Some(parse_gomind_mcp_call(raw_payload)),
        _ => None,
    }
}

fn query(args: &[String]) -> Result<Action> {
    if let Some(action) = query_mcp_or_workspace(args) {
        return action;
    }
    match args {
        [a] if a == "context" => Ok(Action::Context),
        [a, b] if a == "autopilot" && b == "list" => Ok(Action::Runs),
        [a, b, c, id]
            if a == "job" && b == "status" && c == "--request-id" && valid_request_id(id) =>
        {
            Ok(Action::Lookup(id.clone()))
        }
        [a, b, rest @ ..] if a == "autopilot" && b == "status" && rest.len() <= 1 => {
            Ok(Action::Status(run_id(rest.first())?))
        }
        [a, b, rest @ ..] if a == "autopilot" && b == "progress" => {
            Ok(Action::Progress(Update::parse(&mut rest.to_vec())?))
        }
        [a, b] if a == "job" && b == "list" => Ok(Action::List(None)),
        [a, b, c, d] if a == "job" && b == "list" && c == "--run-id" => {
            Ok(Action::List(run_id(Some(d))?))
        }
        [a, b, id] if a == "job" && b == "status" && valid_job_id(id) => {
            Ok(Action::Show(id.clone()))
        }
        [a, b, id] if a == "job" && b == "stop" && valid_job_id(id) => Ok(Action::Stop(id.clone())),
        _ => Err(Error::Invalid),
    }
}

pub fn parse(raw: &[String]) -> Result<Request> {
    let end = raw.iter().position(|v| v == "--").unwrap_or(raw.len());
    let mut args = raw[..end].to_vec();
    let json = if let Some(i) = args.iter().position(|v| v == "--json") {
        args.remove(i);
        true
    } else {
        false
    };
    let project = take(&mut args, "--project")?;
    let workspace = take(&mut args, "--workspace")?;
    if [project.as_ref(), workspace.as_ref()]
        .into_iter()
        .flatten()
        .any(|s| !s.starts_with('/') || !label(s, 4096))
    {
        return Err(Error::Invalid);
    }
    let action = if end == raw.len() {
        query(&args)?
    } else if matches!(args.as_slice(),[a,b,..] if a=="job" && b=="run") && !json {
        Action::Run(launch(&mut args[2..].to_vec(), raw[end + 1..].to_vec())?)
    } else {
        return Err(Error::Invalid);
    };
    Ok(Request {
        project,
        workspace,
        json,
        action,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request(s: &str) -> Result<Request> {
        parse(&s.split_whitespace().map(str::to_owned).collect::<Vec<_>>())
    }

    #[test]
    fn browser_jobs_queue_by_default_and_custom_launchers_can_opt_in() {
        let auto =
            request("job run --title suite -- bunx playwright test --project chromium").unwrap();
        assert!(matches!(auto.action, Action::Run(job) if job.playwright
            && job.argv == ["bunx", "playwright", "test", "--project", "chromium"]));
        let tagged = request("job run --title suite --resource playwright -- script").unwrap();
        assert!(matches!(tagged.action, Action::Run(job) if job.playwright));
        let normal = request("job run --title playwright -- cmd --resource playwright").unwrap();
        assert!(
            matches!(normal.action, Action::Run(job) if !job.playwright && job.argv.len() == 3)
        );
        for bad in ["", "other", "playwright --resource playwright"] {
            assert!(request(&format!("job run --title x --resource {bad} -- cmd")).is_err());
        }
    }

    #[test]
    fn explicit_checks_and_probes_are_mutually_exclusive_and_keep_browser_limits() {
        let probe = request("job run --probe --title diag -- playwright test").unwrap();
        assert!(
            matches!(probe.action,Action::Run(job) if job.playwright && job.check==Some(false))
        );
        let check = request("job run --check --title required -- custom --probe").unwrap();
        assert!(
            matches!(check.action,Action::Run(job) if job.check==Some(true) && job.argv[1]=="--probe")
        );
        assert!(request("job run --check --probe --title ambiguous -- custom").is_err());
    }

    #[test]
    fn child_arguments_are_opaque_and_cannot_select_an_attempt() {
        let q = request("job run --title demo -- editor --json -- --project /other").unwrap();
        let Action::Run(job) = q.action else {
            unreachable!()
        };
        assert_eq!(job.argv, ["editor", "--json", "--", "--project", "/other"]);
        assert!(!q.json && q.project.is_none());
        for bad in [
            "job run --title demo --",
            "job status ../outside",
            "job run --title x --run-id benri-auto-a -- cmd",
            "autopilot progress --stage tests --total 1 --completed 1 --attempt 2",
            "autopilot progress --stage tests --total 0 --completed 0",
            "autopilot progress --stage tests --total 2 --completed 3",
            "context --project ../other",
            "job list --run-id ../other",
        ] {
            assert!(request(bad).is_err(), "{bad}");
        }
    }
}
