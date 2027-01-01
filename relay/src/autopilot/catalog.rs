use super::model::{valid_effort, valid_model};
use super::send_rpc;
use crate::accounts::{codex_request, AccountManager, ANTIGRAVITY_APP_DATA_ENV};
use crate::protocol::{cli_json_request, run_cmd_limited, which};
use crate::sessions::provider_cli_name;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

type AccountEnv = HashMap<String, Option<String>>;

pub(crate) fn list_models(
    accounts: Arc<AccountManager>,
    req_id: String,
    owner: String,
    account_id: String,
    provider: String,
    model: Option<Value>,
) {
    std::thread::spawn(move || {
        crate::shell_env::wait();
        let list = || -> Option<Value> {
            let bin = which(provider_cli_name(&provider).ok()?)?;
            let model = match &model {
                None => None,
                Some(id) if provider == "antigravity" => {
                    Some(id.as_str().filter(|id| valid_model(id))?)
                }
                _ => return None,
            };
            let env = accounts
                .resolve_account_env(&owner, &provider, &account_id)
                .ok()?;
            match provider.as_str() {
                "codex" => codex_models(&bin, &env),
                "claude" => claude_models(&bin, &env),
                "antigravity" => antigravity_efforts(&bin, &env, model),
                _ => None,
            }
        };
        send_rpc(
            &req_id,
            list().ok_or_else(|| "Could not load provider models.".to_owned()),
        );
    });
}

fn codex_models(bin: &str, env: &AccountEnv) -> Option<Value> {
    let response = codex_request(
        bin,
        env,
        "model/list",
        Some(json!({"limit": 100, "includeHidden": false})),
        Duration::from_secs(5),
    )?;
    let choices: Vec<_> = response["data"]
        .as_array()?
        .iter()
        .take(100)
        .filter_map(codex_choice)
        .collect();
    Some(json!(choices))
}

fn codex_choice(raw: &Value) -> Option<Value> {
    let model = raw["model"].as_str()?;
    if !valid_model(model) || raw["hidden"] == true {
        return None;
    }
    let efforts: Vec<_> = raw["supportedReasoningEfforts"]
        .as_array()?
        .iter()
        .filter_map(|item| item["reasoningEffort"].as_str())
        .filter(|level| valid_effort("codex", level))
        .take(16)
        .collect();
    let mut choice = json!({ "model": model, "efforts": efforts });
    if raw["isDefault"] == true {
        choice["isDefault"] = json!(true);
    }
    if let Some(level) = raw["defaultReasoningEffort"]
        .as_str()
        .filter(|e| efforts.contains(e))
    {
        choice["defaultEffort"] = json!(level);
    }
    Some(choice)
}

fn claude_models(bin: &str, env: &AccountEnv) -> Option<Value> {
    let mut cmd = Command::new(bin);
    cmd.args([
        "--safe-mode",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--print",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
    ]);
    cli_json_request(&mut cmd, env, Duration::from_secs(7), claude_initialize)
}

fn claude_initialize(input: &mut dyn Write, output: &mut dyn BufRead) -> Option<Value> {
    // Request the SDK's model catalog without submitting a user message.
    let init =
        json!({"type":"control_request","request_id":"benri","request":{"subtype":"initialize"}});
    writeln!(input, "{init}").ok()?;
    for line in output.lines().map_while(Result::ok) {
        let msg: Value = serde_json::from_str(&line).ok()?;
        let reply = &msg["response"];
        if msg["type"] != "control_response" || reply["request_id"] != "benri" {
            continue;
        }
        if reply["subtype"] != "success" {
            return None;
        }
        let choices: Vec<_> = reply["response"]["models"]
            .as_array()?
            .iter()
            .take(100)
            .filter_map(claude_choice)
            .collect();
        return Some(json!(choices));
    }
    None
}

fn reported_levels<'a>(provider: &str, raw: &'a Value) -> Option<Vec<&'a str>> {
    let levels = raw.as_array()?;
    if levels.len() > 16 {
        return None;
    }
    Some(
        levels
            .iter()
            .filter_map(Value::as_str)
            .filter(|level| valid_effort(provider, level))
            .collect(),
    )
}

fn claude_choice(raw: &Value) -> Option<Value> {
    let model = raw["value"].as_str().filter(|id| valid_model(id))?;
    let efforts = if raw["supportsEffort"] == false {
        Vec::new()
    } else {
        reported_levels("claude", &raw["supportedEffortLevels"])?
    };
    let mut choice = json!({"model":model, "efforts":efforts, "isDefault":model == "default"});
    if let Some(id) = raw["resolvedModel"].as_str().filter(|id| valid_model(id)) {
        choice["resolvedModel"] = json!(id);
    }
    Some(choice)
}

fn agy_version(version: &str) -> Option<[u32; 3]> {
    let mut parts = version.trim().trim_start_matches('v').split('.');
    let parsed = [
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ];
    // Earlier versions may interpret /effort as a prompt instead of a read-only command.
    (parts.next().is_none() && parsed >= [1, 1, 11]).then_some(parsed)
}

fn antigravity_efforts(bin: &str, env: &AccountEnv, model: Option<&str>) -> Option<Value> {
    let (0, version, _) = run_cmd_limited(bin, &["--version"], 2, Some(env), 256) else {
        return None;
    };
    let version = agy_version(&version)?;
    let mut args = Vec::new();
    if let Some(Some(dir)) = env.get(ANTIGRAVITY_APP_DATA_ENV) {
        args.extend(["--app_data_dir", dir.as_str()]);
    }
    if version >= [1, 6, 0] {
        args.push("--no-server");
    }
    if let Some(id) = model {
        args.extend(["--model", id]);
    }
    args.extend(["--output-format", "json", "--print=/effort"]);
    let (0, output, _) = run_cmd_limited(bin, &args, 7, Some(env), 64 * 1024) else {
        return None;
    };
    agy_choice(&serde_json::from_str(&output).ok()?, model)
}

fn agy_choice(raw: &Value, model: Option<&str>) -> Option<Value> {
    if raw["status"] != "SUCCESS" || raw["num_turns"] != 0 || raw["command"]["name"] != "effort" {
        return None;
    }
    let data = &raw["command"]["data"];
    let levels = if data["adjustable"] == false {
        Vec::new()
    } else {
        reported_levels("antigravity", &data["available"])?
    };
    Some(
        json!([{"model":model.unwrap_or("default"), "isDefault":model.is_none(), "efforts":levels}]),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_reads_only_the_matching_catalog_and_sends_no_user_message() {
        let reply = json!({"type":"control_response","response":{
            "request_id":"benri", "subtype":"success",
            "response":{"extra":"private","models":[
                {"value":"default","resolvedModel":"example-a","supportedEffortLevels":["medium","high","unknown"]},
                {"value":"tiny","supportsEffort":false},
                {"value":"--bad","supportedEffortLevels":["high"]},
                {"value":"missing"}
            ]}
        }});
        let frames = format!("{{\"type\":\"control_response\",\"response\":{{\"request_id\":\"other\"}}}}\n{reply}\n");
        let mut input = Vec::new();
        let result = claude_initialize(&mut input, &mut frames.as_bytes());
        assert_eq!(
            serde_json::from_slice::<Value>(&input).unwrap(),
            json!({"type":"control_request","request_id":"benri","request":{"subtype":"initialize"}})
        );
        assert_eq!(
            result,
            Some(json!([
                {"model":"default","resolvedModel":"example-a","isDefault":true,"efforts":["medium","high"]},
                {"model":"tiny","isDefault":false,"efforts":[]}
            ]))
        );
    }

    #[test]
    fn agy_requires_read_only_support_and_uses_the_requested_models_levels() {
        assert!(agy_version("1.1.10").is_none());
        assert!(agy_version("1.2").is_none());
        assert_eq!(agy_version("1.5.30\n"), Some([1, 5, 30]));
        let mut reply = json!({"status":"SUCCESS","num_turns":0,
            "command":{"name":"effort","data":{"adjustable":true,"current":"medium",
                "available":["low","medium","high","xhigh","invalid"]}}});
        assert_eq!(
            agy_choice(&reply, Some("example-b")),
            Some(json!([
                {"model":"example-b","isDefault":false,"efforts":["low","medium","high","xhigh"]}
            ]))
        );
        reply["command"]["data"]["available"] = Value::Null;
        assert!(agy_choice(&reply, None).is_none());
        reply["command"]["data"]["adjustable"] = json!(false);
        assert_eq!(
            agy_choice(&reply, None),
            Some(json!([
                {"model":"default","isDefault":true,"efforts":[]}
            ]))
        );
        reply["num_turns"] = json!(1);
        assert!(agy_choice(&reply, None).is_none());
    }

    #[test]
    fn limits_catalog_entries_to_visible_model_ids_and_known_levels() {
        let mut raw = json!({
            "model":"test-a", "other":"private", "isDefault":true, "defaultReasoningEffort":"high",
            "supportedReasoningEfforts":[{"reasoningEffort":"high"},{"reasoningEffort":"other"}],
        });
        assert_eq!(
            codex_choice(&raw),
            Some(
                json!({"model":"test-a","efforts":["high"],"isDefault":true,"defaultEffort":"high"})
            )
        );
        raw["hidden"] = json!(true);
        assert!(codex_choice(&raw).is_none());
    }
}
