import {
  Bot,
  GitBranch,
  Loader2,
  Play,
  Terminal as TerminalIcon,
  WandSparkles,
  Workflow,
  X,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { AutopilotConfigSnapshot, AutopilotRunInfo } from '../../shared/autopilot';
import {
  type GomindTaskInfo,
  type OrcaAgentInfo,
  type OrcaTerminalInfo,
  type OrcaWorkspaceInfo,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProjectTasksSnapshot,
  providerLabel,
  type SessionRuntime,
  type SkillSelection,
  type WorkspaceAgentCatalogResult,
} from '../../shared/types';
import { AutopilotLaunchForm } from './AutopilotLaunchForm';
import { ProviderIcon } from './ProviderIcon';
import { SkillForm, type SkillLaunch } from './SkillRun';
import './workspace-launcher.css';

export interface WorkspaceLaunchTarget {
  projectId: string;
  kind: 'terminal' | 'agent' | 'autopilot';
  workspace: OrcaWorkspaceInfo;
  task?: GomindTaskInfo | null;
}

interface Props {
  target: WorkspaceLaunchTarget;
  skill: SkillLaunch | null;
  autopilotConfig: AutopilotConfigSnapshot | null;
  workspaces: OrcaWorkspaceInfo[];
  tasksSnap: ProjectTasksSnapshot | null;
  project: ProjectConfig;
  relayConnected: boolean;
  orcaAvailable: boolean;
  onClose: () => void;
  onOpened: (session: OrcaTerminalInfo | OrcaAgentInfo) => void;
  onOpenedAutopilot: (run: AutopilotRunInfo) => void;
  onManageAutopilot: () => void;
}

const RUNTIME_STORAGE_KEY = 'benri:launchRuntime:v1';
const launchKinds = [
  { kind: 'terminal', label: 'Terminal', icon: TerminalIcon },
  { kind: 'agent', label: 'Agent', icon: Bot },
  { kind: 'skill', label: 'Run skill', icon: WandSparkles },
  { kind: 'autopilot', label: 'Autopilot', icon: Workflow },
] as const;
type LaunchKind = (typeof launchKinds)[number]['kind'];
const headings = {
  terminal: 'New terminal',
  agent: 'New agent',
  skill: 'Run skill',
  autopilot: 'Run Autopilot',
};

function readSavedRuntime(): SessionRuntime {
  try {
    return window.localStorage.getItem(RUNTIME_STORAGE_KEY) === 'orca' ? 'orca' : 'benri';
  } catch {
    return 'benri';
  }
}

function writeSavedRuntime(runtime: SessionRuntime): void {
  try {
    window.localStorage.setItem(RUNTIME_STORAGE_KEY, runtime);
  } catch {
    // ignore storage errors
  }
}

function agentLabel(id: string): string {
  const provider = PROVIDER_KINDS.find((kind) => kind === id);
  return provider ? providerLabel(provider) : id;
}

function agentAccount(project: ProjectConfig, agent: string, selectedAccount: string) {
  const provider = PROVIDER_KINDS.find((p) => p === agent);
  const privateId = provider && project[`${provider}AccountId`];
  const accountId = project.sharedRelay ? privateId || '' : selectedAccount;
  const privateLabel = provider && project[`${provider}AccountLabel`];

  return { provider, privateId, accountId, privateLabel };
}

export function WorkspaceLauncher({
  target,
  skill,
  autopilotConfig,
  workspaces,
  tasksSnap,
  project,
  relayConnected,
  orcaAvailable,
  onClose,
  onOpened,
  onOpenedAutopilot,
  onManageAutopilot,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const { workspace } = target;
  const task = skill?.target.task ?? target.task;

  const initialRuntime = (): SessionRuntime => {
    if (project.sharedRelay) return 'benri';
    const saved = readSavedRuntime();
    if (saved === 'orca' && orcaAvailable) return 'orca';
    if (saved === 'benri' && relayConnected) return 'benri';
    if (relayConnected) return 'benri';
    return orcaAvailable ? 'orca' : 'benri';
  };

  const [kind, setKind] = useState<LaunchKind>(target.kind);
  const [skillVisited, setSkillVisited] = useState(false);
  const [runtime, setRuntime] = useState<SessionRuntime>(initialRuntime);
  const [shellTitle, setShellTitle] = useState(`${workspace.name} shell`);
  const [agentTitle, setAgentTitle] = useState('');
  const [command, setCommand] = useState('');
  const [agent, setAgent] = useState<string>('claude');
  const [selectedAccount, setAccountId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [catalog, setCatalog] = useState<WorkspaceAgentCatalogResult | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    if (kind !== 'agent') return;
    let cancelled = false;
    setCatalogLoading(true);
    void window.benri
      .listWorkspaceAgents(project.id, workspace.id)
      .then((res) => {
        if (cancelled) return;
        setCatalog(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setCatalog({
          ok: false,
          benriAgents: [],
          orcaAgents: [],
          orcaAvailable,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (!cancelled) setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [kind, project.id, workspace.id, orcaAvailable]);

  function agentOptions() {
    return runtime === 'orca'
      ? catalog?.orcaAgents.length
        ? catalog.orcaAgents
        : ['claude', 'codex', 'antigravity']
      : catalog?.benriAgents.length
        ? catalog.benriAgents
        : [...PROVIDER_KINDS];
  }

  const effectiveOrcaAvailable =
    !project.sharedRelay && (catalog ? catalog.orcaAvailable : orcaAvailable);
  const availableAgents: string[] = agentOptions();

  useEffect(() => {
    if (kind !== 'agent') return;
    if (availableAgents.length > 0 && !availableAgents.includes(agent)) {
      setAgent(availableAgents[0]);
      setAccountId('');
    }
  }, [kind, agent, availableAgents]);

  const chooseRuntime = (next: SessionRuntime) => {
    setRuntime(next);
    writeSavedRuntime(next);
    if (next === 'orca') setAccountId('');
    setError(null);
  };

  const { provider, privateId, accountId, privateLabel } = agentAccount(
    project,
    agent,
    selectedAccount
  );
  const runtimeReady = runtime === 'benri' ? relayConnected : effectiveOrcaAvailable;
  const canSubmit =
    !submitting &&
    runtimeReady &&
    (kind === 'terminal' ||
      (!catalogLoading &&
        availableAgents.includes(agent) &&
        (!project.sharedRelay || Boolean(accountId)) &&
        (runtime === 'orca' || prompt.trim().length > 0)));

  async function startSkill(selection: SkillSelection) {
    if (kind !== 'skill' || !skill || skill.pending || submitting) return;
    setSubmitting(true);
    const result = await skill.start(selection);
    if (!dialog.current?.open) return;
    const run = result?.ok ? result.skill : undefined;
    if (run?.ok && run.session) onOpened(run.session);
    else onClose(); // Workspace notices keep failures and unconfirmed launches visible.
  }

  function renderSkill() {
    if (!skill) {
      return (
        <p className="skill-warn" role="alert">
          Skills are no longer available for this workspace.
        </p>
      );
    }
    return (
      <SkillForm
        key={JSON.stringify([skill.choiceKey, skill.target.task.id])}
        launch={skill}
        onClose={onClose}
        onStart={(selection) => void startSkill(selection)}
      />
    );
  }

  async function createAgent() {
    const res = await window.benri.createWorkspaceAgent({
      projectId: project.id,
      workspaceId: workspace.id,
      runtime,
      agent,
      prompt: prompt.trim() || undefined,
      title: agentTitle.trim() || undefined,
      accountId: runtime === 'benri' && accountId ? accountId : undefined,
    });
    if (!dialog.current?.open) return;
    if (!res.ok) {
      setError(res.error);
      return;
    }
    onOpened(res.surface === 'chat' ? res.agent : res.terminal);
  }

  async function createTerminal() {
    const res = await window.benri.createWorkspaceTerminal({
      projectId: project.id,
      workspaceId: workspace.id,
      runtime,
      title: shellTitle.trim() || undefined,
      command: command.trim() || undefined,
    });
    if (!dialog.current?.open) return;
    if (!res.ok) {
      setError(res.error);
      return;
    }
    onOpened(res.terminal);
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      if (kind === 'terminal') await createTerminal();
      else await createAgent();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  function renderAgentFields() {
    return (
      <>
        {catalogLoading && (
          <div className="skill-loading" role="status">
            <Loader2 size={14} className="spin" /> Checking installed agents…
          </div>
        )}
        <div className="form-grid">
          <div className="field">
            <label htmlFor={`${id}-agent`}>
              {provider ? <ProviderIcon provider={provider} /> : <Bot size={15} />} Agent
            </label>
            <select
              id={`${id}-agent`}
              value={agent}
              onChange={(e) => {
                setAgent(e.target.value);
                setAccountId('');
              }}
            >
              {availableAgents.map((item) => (
                <option key={item} value={item}>
                  {agentLabel(item)}
                </option>
              ))}
            </select>
          </div>
          {runtime === 'benri' && (
            <div className="field">
              <label htmlFor={`${id}-account`}>Account</label>
              <select
                id={`${id}-account`}
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
              >
                {project.sharedRelay ? (
                  !privateId && <option value="">Select an account in AI providers</option>
                ) : (
                  <option value="">Server default</option>
                )}
                {privateId && <option value={privateId}>{privateLabel || 'Benri account'}</option>}
              </select>
            </div>
          )}
        </div>
        <div className="field">
          <label htmlFor={`${id}-prompt`}>
            {runtime === 'benri' ? 'Initial prompt' : 'Initial prompt (optional)'}
          </label>
          <textarea
            id={`${id}-prompt`}
            className="launcher-prompt"
            rows={4}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={
              runtime === 'benri'
                ? 'What should the agent work on?'
                : 'Optional prompt to send immediately on launch…'
            }
            required={runtime === 'benri'}
          />
        </div>
        {runtime === 'benri' && (
          <div className="field">
            <label htmlFor={`${id}-agent-title`}>Title (optional)</label>
            <input
              id={`${id}-agent-title`}
              type="text"
              value={agentTitle}
              onChange={(e) => setAgentTitle(e.target.value)}
              placeholder="Defaults to first line of prompt"
            />
          </div>
        )}
      </>
    );
  }

  function renderFooter() {
    return (
      <footer className="skill-picker-foot">
        <button type="button" className="btn" onClick={onClose} disabled={submitting}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
          {submitting ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
          {kind === 'terminal'
            ? `Open in ${runtime === 'orca' ? 'Orca' : 'Benri'}`
            : `Start in ${runtime === 'orca' ? 'Orca' : 'Benri'}`}
        </button>
      </footer>
    );
  }

  function renderHeading() {
    return (
      <header className="skill-picker-head">
        <div>
          <h2 id={id}>{headings[kind]}</h2>
          <p>
            {task && <span className="mono skill-key">{task.id}</span>}
            {task?.title || workspace.name}
          </p>
        </div>
        <button type="button" className="btn btn-icon" aria-label="Close" onClick={onClose}>
          <X size={16} />
        </button>
      </header>
    );
  }

  function renderKindTabs() {
    return (
      <div className="tabs launcher-kind-tabs" role="tablist" aria-label="Session type">
        {launchKinds.map(({ kind: next, label, icon: Icon }) => {
          if (next === 'skill' && !skill) return null;
          return (
            <button
              key={next}
              type="button"
              role="tab"
              disabled={submitting}
              aria-selected={kind === next}
              className={`tab-btn ${kind === next ? 'active' : ''}`}
              onClick={() => {
                setKind(next);
                if (next === 'skill') setSkillVisited(true);
                setError(null);
              }}
            >
              <Icon size={13} /> {label}
            </button>
          );
        })}
      </div>
    );
  }

  function renderRuntime() {
    return (
      <div className="field">
        <span className="field-label">Open using</span>
        <fieldset className="launcher-runtime-grid" aria-label="Execution runtime">
          <button
            type="button"
            aria-pressed={runtime === 'benri'}
            className={`launcher-runtime-card ${runtime === 'benri' ? 'active' : ''}`}
            disabled={!relayConnected}
            onClick={() => chooseRuntime('benri')}
          >
            <strong>Benri</strong>
            <span>
              {!relayConnected
                ? 'Server relay offline'
                : kind === 'terminal'
                  ? 'Persistent detached PTY + full log'
                  : 'Chat mode (detached, logged & resumable)'}
            </span>
          </button>
          <button
            type="button"
            aria-pressed={runtime === 'orca'}
            className={`launcher-runtime-card ${runtime === 'orca' ? 'active' : ''}`}
            disabled={!effectiveOrcaAvailable}
            onClick={() => chooseRuntime('orca')}
          >
            <strong>Orca</strong>
            <span>
              {!effectiveOrcaAvailable
                ? 'Orca unavailable on this project'
                : kind === 'terminal'
                  ? 'Create terminal via Orca CLI'
                  : 'Launch agent via Orca CLI'}
            </span>
          </button>
        </fieldset>
      </div>
    );
  }

  return (
    <dialog
      ref={dialog}
      className="skill-picker launcher-dialog"
      aria-labelledby={id}
      onCancel={onClose}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="launcher-head">
        {renderHeading()}

        <div className="skill-target">
          <GitBranch size={14} />
          <span className="mono">{workspace.branch || 'Detached'}</span>
          <span className="mono" title={workspace.path}>
            {workspace.path}
          </span>
        </div>

        {renderKindTabs()}
      </div>
      {kind !== 'skill' && kind !== 'autopilot' && (
        <form onSubmit={(event) => void handleSubmit(event)}>
          {renderRuntime()}

          {kind === 'terminal' ? (
            <>
              <div className="field">
                <label htmlFor={`${id}-title`}>Title</label>
                <input
                  id={`${id}-title`}
                  type="text"
                  value={shellTitle}
                  onChange={(e) => setShellTitle(e.target.value)}
                  placeholder={`${workspace.name} shell`}
                />
              </div>
              <div className="field">
                <label htmlFor={`${id}-command`}>Startup command (optional)</label>
                <input
                  id={`${id}-command`}
                  type="text"
                  className="mono"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="Leave blank for login shell (e.g. pnpm dev)"
                />
              </div>
            </>
          ) : (
            renderAgentFields()
          )}

          {error && (
            <div className="skill-warn" role="alert">
              {error}
            </div>
          )}

          {renderFooter()}
        </form>
      )}
      {/* Load on first use and preserve edited arguments when switching modes. */}
      {skillVisited && <div hidden={kind !== 'skill'}>{renderSkill()}</div>}
      {kind === 'autopilot' && (
        <AutopilotLaunchForm
          project={project}
          workspace={workspace}
          workspaces={workspaces}
          task={task}
          tasksSnap={tasksSnap}
          configSnap={autopilotConfig}
          relayConnected={relayConnected}
          onClose={onClose}
          onStarted={onOpenedAutopilot}
          onOpenExistingRun={onOpenedAutopilot}
          onManageFlows={onManageAutopilot}
        />
      )}
    </dialog>
  );
}
