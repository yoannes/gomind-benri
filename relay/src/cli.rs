//! The desktop and CLI call the same operations. Only the process which
//! authenticated the connection supplies its scope. Client arguments never
//! carry a member, session, account, attempt or writable run ID.
mod args;
mod context;
mod endpoint;
pub(crate) mod jobs;
mod playwright;
pub(crate) mod progress;
mod supervisor;
mod transport;

use crate::protocol::RELAY_VERSION;
use args::{Action, Request};
use context::Scope;
pub(crate) use endpoint::{
    apply_agent_endpoint, bind_gomind_prompt, bind_terminal, cleanup_turn, command_path,
    open_agent_endpoint, serve_shell, Endpoint,
};
use serde_json::{json, Value};
use std::io::{self, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::process::ExitCode;

pub const FEATURES: [&str; 4] = ["context", "jobs", "autopilotProgress", "playwrightQueue"];
pub(crate) const DISPATCH: &str = "--cli-dispatch";
type Result<T> = std::result::Result<T, Error>;

pub(crate) fn current_agent_step(meta: &crate::sessions::SessionMeta) -> bool {
    meta.autopilot
        .as_ref()
        .is_none_or(|tag| Scope::managed(meta).current_run(tag).is_ok())
}

#[derive(Debug, Clone, Copy)]
enum Error {
    Invalid,
    Sandbox,
    Unavailable,
    Select,
    Denied,
    Stale,
    NoRun,
    NotFound,
    Conflict,
    Duplicate,
    Busy,
    InvalidLimit,
    NestedResource,
    Storage,
    Unknown,
}

impl Error {
    fn description(self) -> (&'static str, &'static str) {
        match self {
            Self::Invalid => ("invalid", "Invalid command. See benri --help."),
            Self::Sandbox => (
                "sandbox",
                "Cannot protect code-rules. Check Bubblewrap and the workspace.",
            ),
            Self::Unavailable => (
                "unavailable",
                "Open a new Benri session or update the host and join the project.",
            ),
            Self::Select => (
                "select_project",
                "Choose a joined project with --project /absolute/path.",
            ),
            Self::Denied => (
                "access_denied",
                "The project, workspace or member is unavailable.",
            ),
            Self::Stale => (
                "stale_context",
                "This session, job or Autopilot attempt is no longer active.",
            ),
            Self::NoRun => (
                "no_autopilot",
                "This command requires an active Autopilot step or a run ID for status.",
            ),
            Self::NotFound => ("not_found", "Job or run not found in this workspace."),
            Self::Conflict => (
                "request_conflict",
                "This request ID was already used for a different job.",
            ),
            Self::Duplicate => (
                "already_started",
                "This request was already registered. Check benri job list before continuing.",
            ),
            Self::Busy => ("busy", "The active job or stage limit has been reached."),
            Self::InvalidLimit => (
                "invalid_playwright_limit",
                "The host Playwright limit must be a whole number from 1 to 16.",
            ),
            Self::NestedResource => (
                "nested_resource",
                "An ancestor job already holds a Playwright slot. Run the suite through Benri only once.",
            ),
            Self::Storage => ("storage", "Could not verify or update Benri state."),
            Self::Unknown => (
                "unconfirmed",
                "Connection lost. Check job status before launching again.",
            ),
        }
    }
    fn wire(self) -> Value {
        let (code, message) = self.description();
        json!({"version":1,"ok":false,"code":code,"error":message})
    }
}

impl From<io::Error> for Error {
    fn from(_: io::Error) -> Self {
        Self::Storage
    }
}
impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self {
        Self::Storage
    }
}

fn query(scope: &Scope, action: Action) -> Result<Value> {
    if matches!(action, Action::Progress(_)) {
        scope.check()?;
    } else {
        scope.check_job()?;
    }
    match action {
        Action::Context => scope.context(),
        Action::Runs => progress::runs(scope),
        Action::Lookup(key) => jobs::lookup(scope, &key),
        Action::Status(id) => progress::status(scope, id.as_deref()),
        Action::Progress(update) => progress::record(scope, update),
        Action::List(run) => jobs::list(scope, run.as_deref()),
        Action::Show(id) => jobs::single(scope, &id, false),
        Action::Stop(id) => jobs::single(scope, &id, true),
        Action::Run(_) | Action::HostTool { .. } | Action::GomindMcp(_) => Err(Error::Invalid),
    }
}

fn handle_host_tool(
    socket: &mut UnixStream,
    scope: &Scope,
    action: &str,
    params: Value,
) -> Result<()> {
    scope.check()?;
    let Some(session_id) = scope.session.as_deref() else {
        return Err(Error::Denied);
    };
    if !scope.project_chat {
        return Err(Error::Denied);
    }
    match crate::host_tools::call_host_tool(session_id, &scope.owner, action, params) {
        Ok(result) => transport::reply(socket, &json!({"version":1,"ok":true,"result":result})),
        Err(error) => transport::reply(
            socket,
            &json!({"version":1,"ok":false,"code":"tool_error","error":error}),
        ),
    }
}

fn handle_gomind_mcp(socket: &mut UnixStream, scope: &Scope, payload: Value) -> Result<()> {
    scope.check_gomind_mcp()?;
    let Some(url) = scope.gomind_mcp_url.as_deref() else {
        return Err(Error::Denied);
    };
    match crate::gomind::proxy::forward(&scope.owner, url, &payload) {
        Ok(result) => transport::reply(socket, &json!({"version":1,"ok":true,"result":result})),
        Err(error) => transport::reply(
            socket,
            &json!({"version":1,"ok":false,"code":"gomind_mcp_error","error":error}),
        ),
    }
}

fn handle(socket: &mut UnixStream, scope: Scope, request: Request) -> Result<()> {
    if scope.prompt_job {
        return match request.action {
            Action::GomindMcp(payload) => handle_gomind_mcp(socket, &scope, payload),
            _ => Err(Error::Denied),
        };
    }
    if request
        .project
        .as_ref()
        .is_some_and(|p| p != &scope.project)
        || request
            .workspace
            .as_ref()
            .is_some_and(|w| w != &scope.workspace)
    {
        return Err(Error::Denied);
    }
    if let Action::Run(job) = request.action {
        let status = supervisor::run(socket, scope, job)?;
        return transport::exit(socket, status);
    }
    if let Action::HostTool { action, params } = request.action {
        return handle_host_tool(socket, &scope, &action, params);
    }
    if let Action::GomindMcp(payload) = request.action {
        return handle_gomind_mcp(socket, &scope, payload);
    }
    let result = query(&scope, request.action)?;
    transport::reply(socket, &json!({"version":1,"ok":true,"result":result}))
}

pub(crate) fn call_gomind_mcp(
    request: &Value,
    session_id: Option<&str>,
    init_request: Option<&Value>,
) -> std::result::Result<Value, String> {
    let mut payload = json!({
        "request": request,
        "sessionId": session_id,
    });
    if let Some(init) = init_request {
        payload["initRequest"] = init.clone();
    }
    let serialized = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    let raw = vec!["mcp-gomind".to_owned(), serialized];
    let parsed = args::parse(&raw).map_err(|e| e.description().1.to_owned())?;
    let reply = transport::call_json(&parsed, &raw).map_err(|e| e.description().1.to_owned())?;
    if reply.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(reply.get("result").cloned().unwrap_or(Value::Null))
    } else {
        Err(reply
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("GoMind MCP request failed.")
            .to_owned())
    }
}

pub(crate) fn call_host_tool(action: &str, params: &Value) -> std::result::Result<Value, String> {
    let serialized = serde_json::to_string(params).map_err(|e| e.to_string())?;
    let raw = vec!["mcp-call".to_owned(), action.to_owned(), serialized];
    let request = args::parse(&raw).map_err(|e| e.description().1.to_owned())?;
    let reply = transport::call_json(&request, &raw).map_err(|e| e.description().1.to_owned())?;
    if reply.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(reply.get("result").cloned().unwrap_or(Value::Null))
    } else {
        Err(reply
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Workspace tool call failed.")
            .to_owned())
    }
}

fn render(value: &Value, machine: bool) -> io::Result<ExitCode> {
    let ok = value["ok"] == true;
    if machine {
        writeln!(io::stdout().lock(), "{value}")?;
    } else if ok {
        writeln!(
            io::stdout().lock(),
            "{}",
            serde_json::to_string_pretty(&value["result"])?
        )?;
    } else {
        eprintln!(
            "benri: {}",
            value["error"].as_str().unwrap_or("Command failed.")
        );
    }
    Ok(if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(125)
    })
}

pub fn entry(argv: &[String]) -> Option<ExitCode> {
    let invoked = Path::new(argv.first()?).file_name()? == "benri";
    let raw = if invoked {
        &argv[1..]
    } else if argv.get(1)?.as_str() == "--cli" {
        &argv[2..]
    } else {
        return None;
    };
    let json = raw
        .iter()
        .take_while(|s| s.as_str() != "--")
        .any(|s| s == "--json");
    let outcome = match raw {
        [] => writeln!(io::stdout().lock(), "{}", args::HELP).map(|()| ExitCode::SUCCESS),
        [arg] if arg == "--help" || arg == "-h" => {
            writeln!(io::stdout().lock(), "{}", args::HELP).map(|()| ExitCode::SUCCESS)
        }
        [arg] if arg == "--version" => {
            writeln!(io::stdout().lock(), "benri {RELAY_VERSION}").map(|()| ExitCode::SUCCESS)
        }
        [arg] if arg == "mcp" => return Some(crate::mcp_server::run()),
        [a, b] if a == "mcp" && b == "gomind" => return Some(crate::gomind::proxy::run()),
        _ => match args::parse(raw).and_then(|request| transport::call(&request, raw)) {
            Ok(exit) => Ok(exit),
            Err(error) => render(&error.wire(), json),
        },
    };
    Some(outcome.unwrap_or(ExitCode::FAILURE))
}

pub fn dispatch() -> ExitCode {
    if transport::dispatch().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
