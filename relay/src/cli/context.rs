use super::{Error, Result};
use crate::autopilot::{self, AutopilotRunMeta};
use crate::protocol::run_cmd_limited;
use crate::sessions::{self, AgentAutopilotTag, SessionMeta};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Scope {
    pub project: String,
    pub workspace: String,
    pub owner: String,
    pub session: Option<String>,
    pub tag: Option<AgentAutopilotTag>,
    pub parent_job: Option<String>,
    pub provider: Option<String>,
    pub account: Option<String>,
    pub(super) turn: Option<String>,
    worker: Option<i32>,
    #[serde(default)]
    pub project_chat: bool,
}

impl Scope {
    pub fn managed(meta: &SessionMeta) -> Self {
        let project = crate::shared::repository()
            .map(str::to_owned)
            .or_else(|| {
                meta.autopilot.as_ref().and_then(|t| {
                    let dir = autopilot::run_dir_for(&t.run_id).ok()?;
                    Some(autopilot::read_plan(&dir)?.repo_root)
                })
            })
            .unwrap_or_else(|| meta.worktree_path.clone());
        Self {
            project,
            workspace: meta.worktree_path.clone(),
            owner: meta.owner_user_id.clone().unwrap_or_default(),
            session: Some(meta.id.clone()),
            tag: meta.autopilot.clone(),
            provider: meta.provider.clone(),
            account: meta.account_id.clone(),
            turn: meta.turn_id.clone(),
            worker: i32::try_from(std::process::id()).ok(),
            parent_job: None,
            project_chat: meta.project_chat,
        }
    }

    pub fn shell(project: &str, workspace: &str, owner: String) -> Self {
        Self {
            project: project.into(),
            workspace: workspace.into(),
            owner,
            session: None,
            tag: None,
            turn: None,
            worker: None,
            provider: None,
            account: None,
            parent_job: None,
            project_chat: false,
        }
    }

    fn check_session(&self, id: &str) -> Result<()> {
        let dir = sessions::session_dir_for(id).map_err(|_| Error::Denied)?;
        let meta = sessions::read_meta(&dir).ok_or(Error::Stale)?;
        let current = !meta.archived
            && meta.id == id
            && meta.pid == self.worker
            && meta.pid.is_some_and(sessions::is_pid_alive)
            && matches!(meta.state.as_str(), "running" | "working")
            && meta.worktree_path == self.workspace
            && meta.turn_id == self.turn
            && meta.account_id == self.account
            && meta.provider == self.provider
            && meta.autopilot == self.tag
            && meta.project_chat == self.project_chat
            && meta.owner_user_id.as_deref().unwrap_or("") == self.owner;
        if !current {
            return Err(Error::Stale);
        }
        Ok(())
    }

    pub fn active(&self) -> Result<()> {
        if crate::shared::revoked() || crate::shared::owner().is_some_and(|o| o != self.owner) {
            return Err(Error::Denied);
        }
        if let Some(id) = &self.session {
            self.check_session(id)?;
        }
        if let Some(t) = &self.tag {
            self.current_run(t)?;
        }
        Ok(())
    }

    pub fn lock_run(&self) -> Result<Option<autopilot::DirLock>> {
        let Some(tag) = &self.tag else {
            return Ok(None);
        };
        let dir = autopilot::run_dir_for(&tag.run_id).map_err(|_| Error::Stale)?;
        autopilot::DirLock::lock(&dir)
            .map(Some)
            .map_err(|_| Error::Storage)
    }

    pub fn check(&self) -> Result<()> {
        let path = Path::new(&self.workspace);
        if !path.is_absolute() || !path.is_dir() {
            return Err(Error::Denied);
        }
        crate::shared::check_workspace(path).map_err(|_| Error::Denied)?;
        if crate::shared::owner().is_none() && self.project != self.workspace {
            autopilot::preflight::verify_worktree_belongs_to_repo(Path::new(&self.project), path)
                .map_err(|_| Error::Denied)?;
        }
        // The worker spawns the step before publishing its session ID under
        // the run lock. Even a CLI call at startup must see the new attempt.
        let _run = self.lock_run()?;
        self.active()?;
        if let Some(parent) = &self.parent_job {
            super::jobs::check_parent(self, parent)?;
        }
        Ok(())
    }

    pub fn current_run(&self, tag: &AgentAutopilotTag) -> Result<AutopilotRunMeta> {
        let dir = autopilot::run_dir_for(&tag.run_id).map_err(|_| Error::Stale)?;
        let control = autopilot::read_control(&dir).ok_or(Error::Stale)?;
        let meta = autopilot::read_run_meta(&dir).ok_or(Error::Stale)?;
        if control.cancelled
            || meta.archived
            || meta.status != "running"
            || !meta.pid.is_some_and(sessions::is_pid_alive)
            || !self.matches_attempt(tag, &meta)
        {
            return Err(Error::Stale);
        }
        Ok(meta)
    }

    fn matches_attempt(&self, tag: &AgentAutopilotTag, meta: &AutopilotRunMeta) -> bool {
        tag.role == "step"
            && meta.run_id == tag.run_id
            && meta.flow_id == tag.flow_id
            && meta.worktree_path == self.workspace
            && meta.owner_user_id.as_deref().unwrap_or("") == self.owner
            && meta.current_step_index == Some(tag.step_index)
            && self.session.is_some()
            && meta.steps.get(tag.step_index).is_some_and(|s| {
                s.state == "running"
                    && s.index == tag.step_index
                    && (s.step_session_id == self.session
                        || (s.step_type == "code_review"
                            && self
                                .session
                                .as_ref()
                                .is_some_and(|id| s.review_active.contains(id))))
                    && u32::try_from(s.attempts.len() + 1) == Ok(tag.attempt)
            })
    }

    pub fn context(&self) -> Result<Value> {
        let (code, branch, _) = run_cmd_limited(
            "git",
            &["-C", &self.workspace, "symbolic-ref", "--short", "HEAD"],
            3,
            None,
            4096,
        );
        let mut autopilot = json!(null);
        if let Some(tag) = &self.tag {
            let meta = self.current_run(tag)?;
            autopilot = json!(tag);
            autopilot["flowName"] = json!(meta.flow_name);
            autopilot["skill"] = json!(meta.steps[tag.step_index].skill);
        }
        Ok(json!({"project":self.project,"worktreePath":self.workspace,
            "branch":(code==0).then(||branch.trim()),"sessionId":self.session,
            "member":crate::shared::owner(),"provider":self.provider,"jobId":self.parent_job,
            "autopilot":autopilot,"features":super::FEATURES}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_requires_the_current_members_live_step_attempt() {
        let mut scope = Scope::shell("/repo", "/worktree", "ssh-test".into());
        scope.session = Some("benri-agent-one".into());
        let tag = AgentAutopilotTag {
            run_id: "benri-auto-first".into(),
            flow_id: "review".into(),
            role: "step".into(),
            attempt: 1,
            step_index: 0,
        };
        let mut meta: AutopilotRunMeta = serde_json::from_value(json!({
            "runId":tag.run_id,"flowId":tag.flow_id,"flowName":"Review",
            "ownerUserId":scope.owner,"worktreePath":scope.workspace,
            "status":"running","currentStepIndex":0,"createdAt":1,"updatedAt":1,
            "steps":[{"index":0,"state":"running","stepSessionId":scope.session}]
        }))
        .unwrap();
        assert!(scope.matches_attempt(&tag, &meta));
        for other in [
            AgentAutopilotTag {
                role: "evaluator".into(),
                ..tag.clone()
            },
            AgentAutopilotTag {
                run_id: "benri-auto-other".into(),
                ..tag.clone()
            },
            AgentAutopilotTag {
                step_index: 1,
                ..tag.clone()
            },
            AgentAutopilotTag {
                attempt: 2,
                ..tag.clone()
            },
        ] {
            assert!(!scope.matches_attempt(&other, &meta));
        }
        meta.owner_user_id = Some("ssh-other".into());
        assert!(!scope.matches_attempt(&tag, &meta));
        meta.owner_user_id = Some(scope.owner.clone());
        meta.steps[0].step_session_id = Some("benri-agent-replacement".into());
        assert!(!scope.matches_attempt(&tag, &meta));
    }
}
