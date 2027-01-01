use super::{preflight::workspace_identity, AutopilotRunMeta, AutopilotStepMeta};
use crate::sessions::{read_meta, session_dir_for, with_completed_agent, SessionMeta};
use serde::{Deserialize, Serialize};
use std::path::Path;

const STALE_VERDICT: &str = "The step's verdict changed. Refresh the run and try again.";
const STALE_CHAT: &str = "The agent chat changed. Review the latest reply and recheck the step.";
const CHANGED_WORKSPACE: &str = "The workspace changed before Autopilot could recheck the step.";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Recheck {
    session_id: String,
    // Preserve the exact revision read from the agent metadata.
    chat_updated_at_bits: u64,
    workspace: String,
}

fn failed_step(run: &AutopilotRunMeta) -> Option<&AutopilotStepMeta> {
    if run.archived || run.status != "failed" {
        return None;
    }
    let index = run.current_step_index?;
    let step = run.steps.get(index)?;
    (step.index == index && step.step_type == "skill" && step.state == "failed").then_some(step)
}

fn matches_step_identity(
    session: &SessionMeta,
    run: &AutopilotRunMeta,
    step: &AutopilotStepMeta,
) -> bool {
    session.kind == "agent"
        && !session.archived
        && Some(session.id.as_str()) == step.step_session_id.as_deref()
        && session.worktree_path == run.worktree_path
        && session.owner_user_id == run.owner_user_id
        && session.provider.as_deref() == Some(step.harness.as_str())
        && session.autopilot.as_ref().is_some_and(|tag| {
            tag.run_id == run.run_id
                && tag.flow_id == run.flow_id
                && tag.step_index == step.index
                && tag.role == "step"
        })
}

fn matches_step(session: &SessionMeta, run: &AutopilotRunMeta, step: &AutopilotStepMeta) -> bool {
    session.completed_agent() && matches_step_identity(session, run, step)
}

pub(super) fn schedulable_step(
    run: &AutopilotRunMeta,
    session: &SessionMeta,
) -> Option<(usize, usize)> {
    if crate::shared::revoked() {
        return None;
    }
    let step = failed_step(run)?;
    matches_step_identity(session, run, step).then_some((step.index, step.attempts.len() + 1))
}

pub(super) fn available_step(run: &AutopilotRunMeta) -> Option<(&AutopilotStepMeta, SessionMeta)> {
    if crate::shared::revoked() {
        return None;
    }
    let step = failed_step(run)?;
    let dir = session_dir_for(step.step_session_id.as_deref()?).ok()?;
    let session = read_meta(&dir)?;
    matches_step(&session, run, step).then_some((step, session))
}

pub(super) fn with_failed_step<T>(
    run: &AutopilotRunMeta,
    index: usize,
    expected_attempt: usize,
    inspect: impl FnOnce(&AutopilotStepMeta, &SessionMeta) -> Result<T, String>,
) -> Result<T, String> {
    let step = failed_step(run)
        .filter(|s| s.index == index && s.attempts.len() + 1 == expected_attempt)
        .ok_or(STALE_VERDICT)?;
    let id = step.step_session_id.as_deref().ok_or(STALE_CHAT)?;
    with_completed_agent(id, |_, session| {
        if crate::shared::revoked() || !matches_step(session, run, step) {
            return Err(STALE_CHAT.into());
        }
        inspect(step, session)
    })
}

impl Recheck {
    pub(super) fn prepare(
        run: &AutopilotRunMeta,
        index: usize,
        expected_attempt: usize,
    ) -> Result<Self, String> {
        let workspace = workspace_identity(&run.worktree_path).ok_or(CHANGED_WORKSPACE)?;
        with_failed_step(run, index, expected_attempt, |_, session| {
            Ok(Self {
                session_id: session.id.clone(),
                chat_updated_at_bits: session.updated_at.to_bits(),
                workspace,
            })
        })
    }

    pub(super) fn verify_workspace(&self, worktree_path: &str) -> Result<(), String> {
        if crate::shared::revoked()
            || workspace_identity(worktree_path).as_deref() != Some(self.workspace.as_str())
        {
            return Err(CHANGED_WORKSPACE.into());
        }
        Ok(())
    }

    pub(super) fn with_chat<T>(
        &self,
        inspect: impl FnOnce(&Path, &SessionMeta) -> Result<T, String>,
    ) -> Result<T, String> {
        with_completed_agent(&self.session_id, |dir, session| {
            if session.updated_at.to_bits() != self.chat_updated_at_bits {
                return Err(STALE_CHAT.into());
            }
            inspect(dir, session)
        })
    }
}
