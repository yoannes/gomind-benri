use crate::accounts::codex_request;
use crate::claude_usage::read_claude_usage;
use crate::protocol::run_cmd;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageWindow {
    pub label: Option<String>,
    pub window_minutes: Option<u64>,
    pub used_percent: f64,
    pub resets_at: Value,
    pub reset_description: Option<String>,
}

pub(crate) struct Usage {
    pub plan: Option<String>,
    pub windows: Vec<UsageWindow>,
}

fn codex_windows(snapshot: &Value, label: Option<&str>) -> Vec<UsageWindow> {
    ["primary", "secondary"]
        .into_iter()
        .filter_map(|key| {
            let window = &snapshot[key];
            Some(UsageWindow {
                label: label.map(String::from),
                window_minutes: window["windowDurationMins"].as_u64(),
                used_percent: window["usedPercent"].as_f64()?,
                resets_at: json!(window["resetsAt"]
                    .as_u64()
                    .and_then(|ts| ts.checked_mul(1000))),
                reset_description: None,
            })
        })
        .collect()
}

fn parse_codex_usage(result: &Value) -> Usage {
    let main_limit = &result["rateLimits"];
    let mut windows = codex_windows(main_limit, None);
    if let Some(limits) = result["rateLimitsByLimitId"].as_object() {
        let main_id = main_limit["limitId"].as_str().unwrap_or("codex");
        for (id, snapshot) in limits {
            if id == main_id && !windows.is_empty() {
                continue;
            }
            let label = (id != main_id).then(|| snapshot["limitName"].as_str().unwrap_or(id));
            windows.extend(codex_windows(snapshot, label));
        }
    }
    Usage {
        plan: main_limit["planType"].as_str().map(String::from),
        windows,
    }
}

fn parse_antigravity_usage(result: &Value) -> Usage {
    let mut windows = Vec::new();
    if let Some(groups) = result["command"]["data"]["groups"].as_array() {
        for group in groups {
            let Some(buckets) = group["buckets"].as_array() else {
                continue;
            };
            for bucket in buckets {
                let Some(remaining) = bucket["remaining_fraction"].as_f64() else {
                    continue;
                };
                let window_minutes = match bucket["window"].as_str() {
                    Some("5h") => Some(300),
                    Some("weekly") => Some(10_080),
                    _ => None,
                };
                let label = if window_minutes.is_some() {
                    &group["name"]
                } else {
                    &bucket["name"]
                };
                windows.push(UsageWindow {
                    label: label.as_str().map(String::from),
                    window_minutes,
                    used_percent: (1.0 - remaining.clamp(0.0, 1.0)) * 100.0,
                    resets_at: json!(bucket["reset_time"].as_str()),
                    reset_description: None,
                });
            }
        }
    }
    Usage {
        plan: None,
        windows,
    }
}

pub(crate) fn fetch_usage(
    provider: &str,
    bin: &str,
    env: &HashMap<String, Option<String>>,
    account_directory: &Path,
) -> Result<Usage, &'static str> {
    let usage = match provider {
        "codex" => {
            let result = codex_request(
                bin,
                env,
                "account/rateLimits/read",
                None,
                Duration::from_secs(12),
            )
            .ok_or("Codex did not report limits for this account.")?;
            parse_codex_usage(&result)
        }
        "antigravity" => {
            let app_data_dir = crate::accounts::ensure_antigravity_app_data_dir(account_directory)
                .map_err(|_| "Antigravity account directory is unavailable.")?;
            let (status, stdout, _) = run_cmd(
                bin,
                &["--app_data_dir", &app_data_dir, "usage", "--json"],
                12,
                Some(env),
            );
            if status != 0 {
                return Err("Antigravity could not read this account’s quota.");
            }
            let result = serde_json::from_str(&stdout)
                .map_err(|_| "Antigravity returned an unreadable quota response.")?;
            parse_antigravity_usage(&result)
        }
        "claude" => Usage {
            plan: None,
            windows: read_claude_usage(bin, env, account_directory)?,
        },
        _ => return Err("This provider does not report usage limits in Benri."),
    };
    if usage.windows.is_empty() {
        return Err("No subscription limits reported for this account.");
    }
    Ok(usage)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_reports_remaining_fraction_and_independent_model_groups() {
        let limits = json!({"command":{"data":{"groups":[
            {"name":"Gemini Models", "buckets":[
                {"window":"5h", "remaining_fraction":0, "reset_time":"2026-12-15T04:11:39Z"},
            ]},
            {"name":"Claude and GPT models", "buckets":[{"window":"weekly","remaining_fraction":1}]},
        ]}}});
        let usage = parse_antigravity_usage(&limits);
        assert_eq!(usage.windows.len(), 2);
        assert_eq!(usage.windows[0].used_percent, 100.0);
        assert_eq!(usage.windows[1].used_percent, 0.0);
        assert_eq!(usage.windows[0].resets_at, "2026-12-15T04:11:39Z");
    }

    #[test]
    fn codex_keeps_weekly_only_plans_and_skips_the_duplicate_main_bucket() {
        let base = json!({
            "limitId":"codex", "planType":"prolite",
            "primary":{"usedPercent":5,"windowDurationMins":10080,"resetsAt":1797894058u64},
        });
        let usage =
            parse_codex_usage(&json!({"rateLimits":base,"rateLimitsByLimitId":{"codex":base}}));
        assert_eq!(usage.windows.len(), 1);
        assert_eq!(usage.windows[0].window_minutes, Some(10_080));
        assert_eq!(usage.windows[0].resets_at, 1_797_894_058_000u64);
    }
}
