use super::preflight::verify_worktree_belongs_to_repo;
use super::{
    autopilot_root, is_run_read_only_for, norm_path, read_plan, read_reconciled_run_meta,
    AutopilotDependencyTarget, AutopilotPlanStep, AutopilotRunMeta,
};
use crate::protocol::{detect_orca_binary, run_cmd};
use crate::sessions::{
    is_session_read_only_for, list_agent_metas_for_worktree, validate_worktree_path, SessionMeta,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::Path;

const MAX_DEPS_PER_STEP: usize = 20;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OrcaAgentSample {
    pub worktree_path: String,
    pub agent_type: String,
    pub state: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TargetOutcome {
    Ready,
    Busy(String),
    Blocked(String),
    Failed(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DependencyEval {
    AllReady(String),
    Waiting { needs_input: bool, summary: String },
    Failed(String),
}

pub fn validate_dependency_targets(
    repo_root: &Path,
    self_worktree: &Path,
    targets: &[AutopilotDependencyTarget],
) -> Result<Vec<AutopilotDependencyTarget>, String> {
    if targets.len() > MAX_DEPS_PER_STEP {
        return Err(format!(
            "A depend_on step supports at most {MAX_DEPS_PER_STEP} workspaces."
        ));
    }
    let self_norm = norm_path(&self_worktree.to_string_lossy());
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(targets.len());
    for target in targets {
        let wt = validate_worktree_path(&target.worktree_path)?;
        verify_worktree_belongs_to_repo(repo_root, &wt)?;
        let norm = norm_path(&wt.to_string_lossy());
        if norm == self_norm {
            return Err("A workspace cannot depend on itself.".to_string());
        }
        if !seen.insert(norm.clone()) {
            continue;
        }
        let name = target.workspace_name.trim();
        let fallback_name = wt
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&norm)
            .to_string();
        out.push(AutopilotDependencyTarget {
            worktree_path: norm,
            workspace_name: if name.is_empty() {
                fallback_name
            } else {
                name.to_string()
            },
            branch: target
                .branch
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
            task_id: target
                .task_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
        });
    }
    Ok(out)
}

fn collect_step_deps(steps: &[AutopilotPlanStep]) -> Vec<String> {
    let mut deps = Vec::new();
    for step in steps {
        if step.step_type != "depend_on" {
            continue;
        }
        for target in &step.depends_on {
            deps.push(norm_path(&target.worktree_path));
        }
    }
    deps
}

pub fn detect_cycle_from(graph: &HashMap<String, Vec<String>>, start: &str) -> Option<Vec<String>> {
    let mut queue = VecDeque::new();
    let mut visited = HashSet::new();
    let mut parent: HashMap<String, String> = HashMap::new();
    if let Some(neighbors) = graph.get(start) {
        for next in neighbors {
            if next == start {
                return Some(vec![start.to_string(), next.clone()]);
            }
            if visited.insert(next.clone()) {
                parent.insert(next.clone(), start.to_string());
                queue.push_back(next.clone());
            }
        }
    }
    while let Some(node) = queue.pop_front() {
        let Some(neighbors) = graph.get(&node) else {
            continue;
        };
        for next in neighbors {
            if next == start {
                let mut chain = vec![start.to_string(), node.clone()];
                let mut cur = node;
                while let Some(prev) = parent.get(&cur) {
                    chain.push(prev.clone());
                    if prev == start {
                        break;
                    }
                    cur = prev.clone();
                }
                chain.reverse();
                return Some(chain);
            }
            if visited.insert(next.clone()) {
                parent.insert(next.clone(), node.clone());
                queue.push_back(next.clone());
            }
        }
    }
    None
}

pub fn check_dependency_cycles(
    self_worktree: &str,
    plan_steps: &[AutopilotPlanStep],
    ignore_run_id: Option<&str>,
) -> Result<(), String> {
    let start = norm_path(self_worktree);
    let mut graph: HashMap<String, Vec<String>> = HashMap::new();
    let own_deps = collect_step_deps(plan_steps);
    if own_deps.is_empty() {
        return Ok(());
    }
    graph.insert(start.clone(), own_deps);

    if let Ok(entries) = fs::read_dir(autopilot_root()) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(meta) = read_reconciled_run_meta(&path) else {
                continue;
            };
            if meta.archived || meta.status != "running" {
                continue;
            }
            if ignore_run_id == Some(meta.run_id.as_str()) {
                continue;
            }
            let Some(plan) = read_plan(&path) else {
                continue;
            };
            let deps = collect_step_deps(&plan.steps);
            if !deps.is_empty() {
                graph
                    .entry(norm_path(&meta.worktree_path))
                    .or_default()
                    .extend(deps);
            }
        }
    }

    if let Some(cycle) = detect_cycle_from(&graph, &start) {
        let names: Vec<&str> = cycle
            .iter()
            .map(|p| p.rsplit('/').next().unwrap_or(p.as_str()))
            .collect();
        return Err(format!(
            "Circular workspace dependency detected: {}.",
            names.join(" → ")
        ));
    }
    Ok(())
}

fn normalize_orca_state(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "working" | "running" | "active" | "busy" | "in_progress" => "working",
        "waiting" | "needs_input" | "awaiting_input" | "prompt" => "waiting",
        "blocked" | "error" | "failed" => "blocked",
        "done" | "completed" | "finished" | "idle" | "exited" => "done",
        _ => "unknown",
    }
}

pub fn parse_orca_agent_list(raw: &str) -> Vec<OrcaAgentSample> {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let result = val.get("result").unwrap_or(&val);
    let arr = result
        .as_array()
        .or_else(|| result.get("agents").and_then(Value::as_array))
        .or_else(|| result.get("items").and_then(Value::as_array));
    let Some(items) = arr else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let path = obj
            .get("worktreePath")
            .or_else(|| obj.get("path"))
            .or_else(|| obj.get("cwd"))
            .and_then(Value::as_str)
            .map(norm_path)
            .unwrap_or_default();
        if path.is_empty() {
            continue;
        }
        let state_raw = obj
            .get("agentWait")
            .and_then(|w| w.get("state"))
            .or_else(|| obj.get("state"))
            .or_else(|| obj.get("status"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let agent_type = obj
            .get("agentType")
            .or_else(|| obj.get("agent"))
            .or_else(|| obj.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("Orca agent")
            .to_string();
        out.push(OrcaAgentSample {
            worktree_path: path,
            agent_type,
            state: normalize_orca_state(state_raw).to_string(),
        });
    }
    out
}

pub fn probe_orca_agents() -> Vec<OrcaAgentSample> {
    let Some(bin) = detect_orca_binary("") else {
        return Vec::new();
    };
    let (code, stdout, _) = run_cmd(&bin, &["agent", "list", "--json"], 6, None);
    if code != 0 || stdout.trim().is_empty() {
        return Vec::new();
    }
    parse_orca_agent_list(&stdout)
}

fn list_autopilot_runs_for_worktree(
    worktree_path: &str,
    self_run_id: &str,
) -> Vec<AutopilotRunMeta> {
    let target = norm_path(worktree_path);
    let mut runs = Vec::new();
    let Ok(entries) = fs::read_dir(autopilot_root()) else {
        return runs;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(meta) = read_reconciled_run_meta(&path) else {
            continue;
        };
        if meta.archived || meta.run_id == self_run_id {
            continue;
        }
        if norm_path(&meta.worktree_path) == target {
            runs.push(meta);
        }
    }
    runs.sort_by(|a, b| {
        b.updated_at
            .partial_cmp(&a.updated_at)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    runs
}

fn describe_running_autopilot(
    ws_name: &str,
    run: &AutopilotRunMeta,
    read_only: bool,
) -> TargetOutcome {
    let step_idx = run.current_step_index.unwrap_or(0);
    let total = run.steps.len();
    if let Some(step) = run.steps.get(step_idx) {
        if step.state == "waiting" && step.needs_input {
            let msg = if read_only {
                format!("{ws_name}: Autopilot needs input")
            } else {
                format!(
                    "{ws_name}: {}",
                    step.wait_summary
                        .as_deref()
                        .unwrap_or("Autopilot waiting for input")
                )
            };
            return TargetOutcome::Blocked(msg);
        }
    }
    let flow = if read_only {
        "Autopilot".to_string()
    } else {
        format!("Autopilot \"{}\"", run.flow_name)
    };
    TargetOutcome::Busy(format!(
        "{ws_name}: {flow} running (step {}/{total})",
        step_idx + 1
    ))
}

fn evaluate_active_work(
    ws_name: &str,
    runs: &[AutopilotRunMeta],
    agents: &[SessionMeta],
    orca_agents: &[OrcaAgentSample],
    caller_owner_user_id: &str,
) -> Option<TargetOutcome> {
    if let Some(run) = runs.iter().find(|r| r.status == "running") {
        let read_only = is_run_read_only_for(run, caller_owner_user_id);
        return Some(describe_running_autopilot(ws_name, run, read_only));
    }
    if let Some(agent) = agents
        .iter()
        .find(|a| matches!(a.state.as_str(), "waiting" | "blocked"))
    {
        return Some(TargetOutcome::Blocked(format!(
            "{ws_name}: {} agent needs input",
            agent.provider.as_deref().unwrap_or("agent")
        )));
    }
    if let Some(agent) = agents.iter().find(|a| a.state == "working") {
        return Some(TargetOutcome::Busy(format!(
            "{ws_name}: {} agent working",
            agent.provider.as_deref().unwrap_or("agent")
        )));
    }
    if let Some(orca) = orca_agents
        .iter()
        .find(|a| matches!(a.state.as_str(), "waiting" | "blocked"))
    {
        return Some(TargetOutcome::Blocked(format!(
            "{ws_name}: {} needs input",
            orca.agent_type
        )));
    }
    if let Some(orca) = orca_agents.iter().find(|a| a.state == "working") {
        return Some(TargetOutcome::Busy(format!(
            "{ws_name}: {} working",
            orca.agent_type
        )));
    }
    None
}

pub fn evaluate_target_snapshot(
    ws_name: &str,
    runs: &[AutopilotRunMeta],
    agents: &[SessionMeta],
    orca_agents: &[OrcaAgentSample],
    wait_started_at: f64,
    caller_owner_user_id: &str,
) -> TargetOutcome {
    if let Some(active) =
        evaluate_active_work(ws_name, runs, agents, orca_agents, caller_owner_user_id)
    {
        return active;
    }

    let latest_run = runs.first();
    let latest_standalone = agents.iter().find(|a| a.autopilot.is_none());
    let run_ts = latest_run.map_or(0.0, |r| r.updated_at);
    let agent_ts = latest_standalone.map_or(0.0, |a| a.updated_at);

    if let Some(run) = latest_run {
        let is_latest = run_ts >= agent_ts;
        if is_latest && matches!(run.status.as_str(), "failed" | "cancelled") {
            let read_only = is_run_read_only_for(run, caller_owner_user_id);
            let detail = if read_only {
                format!("Upstream workspace {ws_name} Autopilot {}.", run.status)
            } else {
                match run.error.as_deref().filter(|s| !s.trim().is_empty()) {
                    Some(err) => format!(
                        "Upstream workspace {ws_name} Autopilot \"{}\" {}: {err}",
                        run.flow_name, run.status
                    ),
                    None => format!(
                        "Upstream workspace {ws_name} Autopilot \"{}\" {}.",
                        run.flow_name, run.status
                    ),
                }
            };
            return TargetOutcome::Failed(detail);
        }
    }

    if let Some(agent) = latest_standalone {
        let finished_during_wait = agent.updated_at + 2.0 >= wait_started_at;
        let non_zero = agent.exit_code.is_some_and(|c| c != 0);
        if finished_during_wait && agent.state == "exited" && non_zero {
            let read_only = is_session_read_only_for(agent, caller_owner_user_id);
            let code = agent.exit_code.unwrap_or(1);
            let detail = if read_only {
                format!("Upstream workspace {ws_name} agent exited with code {code}.")
            } else {
                format!(
                    "Upstream workspace {ws_name} ({}) exited with code {code}.",
                    agent.provider.as_deref().unwrap_or("agent")
                )
            };
            return TargetOutcome::Failed(detail);
        }
    }

    TargetOutcome::Ready
}

pub fn evaluate_dependencies(
    targets: &[AutopilotDependencyTarget],
    self_run_id: &str,
    wait_started_at: f64,
    caller_owner_user_id: &str,
    orca_agents: &[OrcaAgentSample],
) -> DependencyEval {
    if targets.is_empty() {
        return DependencyEval::AllReady("No upstream workspace dependency selected.".to_string());
    }
    let mut blocked = Vec::new();
    let mut busy = Vec::new();
    let mut ready_names = Vec::new();

    for target in targets {
        if !Path::new(&target.worktree_path).is_dir() {
            return DependencyEval::Failed(format!(
                "Upstream workspace {} directory no longer exists.",
                target.workspace_name
            ));
        }
        let target_norm = norm_path(&target.worktree_path);
        let runs = list_autopilot_runs_for_worktree(&target_norm, self_run_id);
        let agents = list_agent_metas_for_worktree(&target_norm);
        let matching_orca: Vec<OrcaAgentSample> = orca_agents
            .iter()
            .filter(|a| a.worktree_path == target_norm)
            .cloned()
            .collect();

        match evaluate_target_snapshot(
            &target.workspace_name,
            &runs,
            &agents,
            &matching_orca,
            wait_started_at,
            caller_owner_user_id,
        ) {
            TargetOutcome::Failed(err) => return DependencyEval::Failed(err),
            TargetOutcome::Blocked(msg) => blocked.push(msg),
            TargetOutcome::Busy(msg) => busy.push(msg),
            TargetOutcome::Ready => ready_names.push(target.workspace_name.as_str()),
        }
    }

    if !blocked.is_empty() {
        let mut parts = blocked;
        parts.extend(busy);
        return DependencyEval::Waiting {
            needs_input: true,
            summary: format!("Waiting: {}", parts.join(" · ")),
        };
    }
    if !busy.is_empty() {
        return DependencyEval::Waiting {
            needs_input: false,
            summary: format!("Waiting: {}", busy.join(" · ")),
        };
    }
    DependencyEval::AllReady(format!(
        "Upstream workspace{} finished: {}.",
        if ready_names.len() == 1 { "" } else { "s" },
        ready_names.join(", ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_agent(
        provider: &str,
        state: &str,
        exit_code: Option<i32>,
        updated: f64,
    ) -> SessionMeta {
        SessionMeta {
            id: "benri-agent-1".to_string(),
            kind: "agent".to_string(),
            provider: Some(provider.to_string()),
            worktree_path: "/tmp/wt-a".to_string(),
            title: "Agent".to_string(),
            command: None,
            owner_user_id: Some("alice".to_string()),
            account_id: None,
            provider_session_id: None,
            state: state.to_string(),
            pid: None,
            turn_id: None,
            exit_code,
            archived: false,
            last_prompt: None,
            last_reply: None,
            rate_limit: None,
            autopilot: None,
            project_chat: false,
            system_prompt: None,
            created_at: updated - 10.0,
            updated_at: updated,
        }
    }

    #[test]
    fn detects_direct_and_indirect_dependency_cycles_but_allows_dags() {
        let mut cycle2 = HashMap::new();
        cycle2.insert("/wt/a".to_string(), vec!["/wt/b".to_string()]);
        cycle2.insert("/wt/b".to_string(), vec!["/wt/a".to_string()]);
        assert!(detect_cycle_from(&cycle2, "/wt/a").is_some());

        let mut cycle3 = HashMap::new();
        cycle3.insert("/wt/a".to_string(), vec!["/wt/b".to_string()]);
        cycle3.insert("/wt/b".to_string(), vec!["/wt/c".to_string()]);
        cycle3.insert("/wt/c".to_string(), vec!["/wt/a".to_string()]);
        let found = detect_cycle_from(&cycle3, "/wt/a").unwrap();
        assert_eq!(found, vec!["/wt/a", "/wt/b", "/wt/c", "/wt/a"]);

        let mut dag = HashMap::new();
        dag.insert(
            "/wt/a".to_string(),
            vec!["/wt/b".to_string(), "/wt/c".to_string()],
        );
        dag.insert("/wt/b".to_string(), vec!["/wt/d".to_string()]);
        dag.insert("/wt/c".to_string(), vec!["/wt/d".to_string()]);
        assert!(detect_cycle_from(&dag, "/wt/a").is_none());
    }

    #[test]
    fn evaluates_upstream_agent_states_and_orca_json() {
        let working = vec![make_agent("claude", "working", None, 100.0)];
        assert!(matches!(
            evaluate_target_snapshot("go-86", &[], &working, &[], 95.0, "alice"),
            TargetOutcome::Busy(_)
        ));

        let waiting = vec![make_agent("codex", "waiting", None, 100.0)];
        assert!(matches!(
            evaluate_target_snapshot("go-86", &[], &waiting, &[], 95.0, "alice"),
            TargetOutcome::Blocked(_)
        ));

        let failed = vec![make_agent("claude", "exited", Some(1), 100.0)];
        assert!(matches!(
            evaluate_target_snapshot("go-86", &[], &failed, &[], 95.0, "alice"),
            TargetOutcome::Failed(_)
        ));

        let done = vec![make_agent("claude", "done", Some(0), 100.0)];
        assert_eq!(
            evaluate_target_snapshot("go-86", &[], &done, &[], 95.0, "alice"),
            TargetOutcome::Ready
        );

        let parsed = parse_orca_agent_list(
            r#"{"ok":true,"result":{"agents":[{"worktreePath":"/repo/go-86/","agentType":"claude","agentWait":{"state":"working"}}]}}"#,
        );
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].worktree_path, "/repo/go-86");
        assert_eq!(parsed[0].state, "working");
    }
}
