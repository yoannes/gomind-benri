//! Stdio JSON-RPC 2.0 MCP server (`benri mcp`) exposing Benri workspace tools
//! to project-chat agents over the session's authenticated CLI endpoint.
use crate::protocol::RELAY_VERSION;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::process::ExitCode;

const PROTOCOL_VERSION: &str = "2024-11-05";

fn tool_definitions() -> Value {
    json!([
        {
            "name": "list_workspaces",
            "description": "List all Git/Orca workspaces in this Benri project (with id, name, branch, path, isMainWorktree, linked GoMind task, PR URL, and active session counts), plus GoMind tasks that do not have a workspace yet.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "includeTasksWithoutWorkspace": {
                        "type": "boolean",
                        "description": "Include GoMind tasks that do not have a workspace yet (default true)."
                    }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "create_workspace",
            "description": "Create a new workspace (Git or Orca worktree) in this Benri project. Supply either taskId (for an existing GoMind task, using benri.yaml branch/path rules) or branch (for a standalone custom branch).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": {
                        "type": "string",
                        "description": "Existing GoMind task ID (for example GO-148) to create a workspace for."
                    },
                    "branch": {
                        "type": "string",
                        "description": "Custom Git branch name when creating a standalone workspace without a taskId."
                    },
                    "name": {
                        "type": "string",
                        "description": "Optional directory name for a custom branch workspace."
                    },
                    "baseBranch": {
                        "type": "string",
                        "description": "Optional base branch or Git ref to branch from when creating a custom branch workspace."
                    }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "remove_workspace",
            "description": "Delete a non-root workspace in this Benri project using Benri's safety checks (protects the root worktree, checks uncommitted changes unless force=true, stops Benri sessions/jobs, optionally deletes the local branch).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspaceId": {
                        "type": "string",
                        "description": "Workspace ID from list_workspaces."
                    },
                    "branch": {
                        "type": "string",
                        "description": "Exact Git branch name of the workspace to remove (alternative to workspaceId)."
                    },
                    "name": {
                        "type": "string",
                        "description": "Exact workspace name (alternative to workspaceId)."
                    },
                    "deleteBranch": {
                        "type": "boolean",
                        "description": "Also delete the local Git branch after removing the worktree (default false)."
                    },
                    "force": {
                        "type": "boolean",
                        "description": "Force removal even if the worktree has uncommitted changes (default false)."
                    }
                },
                "additionalProperties": false
            }
        }
    ])
}

fn tool_result(ok: bool, text: String) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": !ok,
    })
}

fn call_tool(params: &Value) -> Value {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return tool_result(false, "Missing tool name.".to_owned());
    };
    if !matches!(
        name,
        "list_workspaces" | "create_workspace" | "remove_workspace"
    ) {
        return tool_result(false, format!("Unknown Benri tool: {name}"));
    }
    let args = params
        .get("arguments")
        .cloned()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    match crate::cli::call_host_tool(name, &args) {
        Ok(value) => {
            let text = serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
            tool_result(true, text)
        }
        Err(error) => tool_result(false, error),
    }
}

fn handle_request(msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let params = msg.get("params").unwrap_or(&Value::Null);

    // JSON-RPC notifications have no id and must not receive a response.
    let id = id?;

    let result = match method {
        "initialize" => {
            let version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .unwrap_or(PROTOCOL_VERSION);
            Ok(json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "benri", "version": RELAY_VERSION },
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_definitions() })),
        "tools/call" => Ok(call_tool(params)),
        _ => Err((-32601, format!("Method not found: {method}"))),
    };

    Some(match result {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
        Err((code, message)) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message },
        }),
    })
}

pub(crate) fn run() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in stdin.lock().lines() {
        let Ok(raw) = line else {
            break;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(reply) = handle_request(&msg) {
            if serde_json::to_writer(&mut out, &reply).is_err()
                || writeln!(out).is_err()
                || out.flush().is_err()
            {
                break;
            }
        }
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn responds_to_initialize_and_lists_workspace_tools() {
        let init = handle_request(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-03-26" }
        }))
        .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init["result"]["serverInfo"]["name"], "benri");

        let list = handle_request(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list"
        }))
        .unwrap();
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(
            names,
            vec!["list_workspaces", "create_workspace", "remove_workspace"]
        );

        let notif = handle_request(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }));
        assert!(notif.is_none());
    }
}
