import { Bot, GitBranch, Loader2, Play, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { skillPrompt, validSkillArguments } from '../../shared/skills';
import {
  type BenriApi,
  type GomindTaskInfo,
  type OrcaWorkspaceInfo,
  PROVIDER_KINDS,
  type ProjectConfig,
  providerLabel,
  type SkillSelection,
  type WorkflowConfig,
} from '../../shared/types';
import { expandPattern, taskWorkspaceNames } from '../../shared/workflow';
import { ProviderIcon } from './ProviderIcon';
import './skill-run.css';

export interface SkillTarget {
  projectId: string;
  task: GomindTaskInfo;
  workspace?: OrcaWorkspaceInfo;
  repoId?: string;
  previous?: SkillSelection;
}

interface Props {
  target: SkillTarget;
  project: ProjectConfig;
  config: WorkflowConfig;
  onClose: () => void;
  onStart: (selection: SkillSelection) => void;
}

type Catalog = Awaited<ReturnType<BenriApi['listProjectSkills']>>;

function agentLabel(id: string) {
  const provider = PROVIDER_KINDS.find((kind) => kind === id);
  return provider ? providerLabel(provider) : id;
}

function catalogProblem(catalog: Catalog | null) {
  if (!catalog) return null;
  if (catalog.error) return catalog.error;
  if (!catalog.skills.length) return 'No skills found in .agents/skills in the root checkout.';
  if (!catalog.agents?.length) return 'No supported agents found on this host.';
  return null;
}

export function SkillRun({ target, project, config, onClose, onStart }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const { task, workspace, previous } = target;
  const repoId = workspace?.repoId ?? target.repoId;
  const defaults = config.workspaceCreate.skill;
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const retry = useRef<() => void>(() => {});
  const [name, setName] = useState(previous?.name ?? defaults.default ?? '');
  const [agent, setAgent] = useState(previous?.agent ?? defaults.agent);
  const [accountId, setAccountId] = useState(previous?.accountId ?? '');
  const [runtime, setRuntime] = useState<'benri' | 'orca'>(previous?.runtime ?? 'benri');
  const [args, setArgs] = useState(
    previous?.arguments ?? expandPattern(defaults.arguments, task.id)
  );

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      setCatalog(null);
      void window.benri
        .listProjectSkills(project.id, repoId)
        .then((result) => {
          if (!cancelled) setCatalog(result);
        })
        .catch((err: unknown) => {
          if (!cancelled) setCatalog({ ok: false, root: null, skills: [], error: String(err) });
        });
    };
    retry.current = load;
    load();
    return () => {
      cancelled = true;
    };
  }, [project.id, repoId]);

  const { skill, agents, provider, privateId, privateLabel, orca, useOrca, ready, selection } =
    resolveSkill();
  const missing = catalogProblem(catalog);

  function renderAgentFields() {
    return (
      <div className="form-grid">
        <div className="field">
          <label htmlFor={`${id}-agent`}>
            {provider ? <ProviderIcon provider={provider} /> : <Bot size={15} />} Agent
          </label>
          <select
            id={`${id}-agent`}
            value={agent}
            onChange={(event) => {
              setAgent(event.target.value);
              setAccountId('');
            }}
          >
            {!agents.includes(agent) && (
              <option value={agent} disabled>
                {agentLabel(agent)} · unavailable
              </option>
            )}
            {agents.map((item) => (
              <option key={item} value={item}>
                {agentLabel(item)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-account`}>Account</label>
          <select
            id={`${id}-account`}
            value={accountId}
            onChange={(event) => {
              setAccountId(event.target.value);
              if (event.target.value) setRuntime('benri');
            }}
          >
            <option value="">{useOrca ? 'Orca default' : 'Server default'}</option>
            {privateId && <option value={privateId}>{privateLabel || 'Benri account'}</option>}
            {accountId && accountId !== privateId && (
              <option value={accountId} disabled>
                Account unavailable
              </option>
            )}
          </select>
        </div>
      </div>
    );
  }

  function renderPreview() {
    const release =
      name === 'review' || (name.endsWith('-review') && !name.endsWith('code-review'));
    return (
      <>
        {skill && (
          <div className="skill-preview">
            <strong>
              Prompt preview · {useOrca ? 'Orca session' : 'Benri session (logged & resumable)'}
            </strong>
            <pre>{skillPrompt(selection)}</pre>
          </div>
        )}
        {release && (
          <p className="skill-warn">
            This skill may commit, rebase, push, merge or deploy changes for {task.id}.
          </p>
        )}
        {!workspace && config.workspaceCreate.statusAfterCreate && (
          <p className="skill-warn">
            Benri will move this task to {config.workspaceCreate.statusAfterCreate} before launch.
          </p>
        )}
      </>
    );
  }

  function renderSkillFields() {
    return (
      <>
        {catalog && !missing && (
          <>
            <div className="field">
              <label htmlFor={`${id}-skill`}>Skill</label>
              <select
                id={`${id}-skill`}
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
              >
                <option value="" disabled>
                  Choose a skill…
                </option>
                {name && !skill && (
                  <option value={name} disabled>
                    {name} · unavailable
                  </option>
                )}
                {catalog.skills.map((item) => (
                  <option key={item.name} value={item.name}>
                    {item.name}
                  </option>
                ))}
              </select>
              {skill?.summary && <p className="skill-summary">{skill.summary}</p>}
            </div>
            {renderAgentFields()}
            {orca && !accountId && (
              <div className="field">
                <label htmlFor={`${id}-runtime`}>Runtime</label>
                <select
                  id={`${id}-runtime`}
                  value={runtime}
                  onChange={(event) => setRuntime(event.target.value === 'orca' ? 'orca' : 'benri')}
                >
                  <option value="benri">Benri (detached, logged &amp; resumable)</option>
                  <option value="orca">Orca session</option>
                </select>
              </div>
            )}
            <div className="field">
              <label htmlFor={`${id}-args`}>Arguments</label>
              <input
                id={`${id}-args`}
                type="text"
                className="mono"
                maxLength={4096}
                value={args}
                onChange={(event) => setArgs(event.target.value)}
                placeholder="Optional"
              />
            </div>
            {renderPreview()}
          </>
        )}
      </>
    );
  }

  function renderTarget() {
    const branch = workspace ? workspace.branch : taskWorkspaceNames(task.id, config).branch;
    return (
      <>
        <header className="skill-picker-head">
          <div>
            <h2 id={id}>{workspace ? 'Run skill' : 'Create workspace & run skill'}</h2>
            <p>
              <span className="mono skill-key">{task.id}</span>
              {task.title}
            </p>
          </div>
          <button type="button" className="btn btn-icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <div className="skill-target">
          <GitBranch size={14} />
          <span className="mono">{branch || 'Detached'}</span>
          {catalog?.provider && <span className="badge badge-gray">{orca ? 'Orca' : 'Git'}</span>}
          <span className="mono" title={workspace?.path || catalog?.root || ''}>
            {workspace?.path || catalog?.root}
          </span>
        </div>
        {!catalog && (
          <div className="skill-loading" role="status">
            <Loader2 size={15} className="spin" /> Reading skills and agents…
          </div>
        )}
        {missing && (
          <div className="skill-warn" role="alert">
            {missing}
            <button type="button" className="btn btn-sm" onClick={() => retry.current()}>
              Retry
            </button>
          </div>
        )}
      </>
    );
  }

  function resolveSkill() {
    const skill = catalog?.skills.find((item) => item.name === name);
    const agents = catalog?.agents ?? [];
    const provider = PROVIDER_KINDS.find((kind) => kind === agent);
    const privateId = provider && project[`${provider}AccountId`];
    const privateLabel = provider && project[`${provider}AccountLabel`];
    const orca = catalog?.provider === 'orca';
    const useOrca = orca && runtime === 'orca' && !accountId;
    const agentSupported = useOrca
      ? agents.includes(agent)
      : Boolean(provider) && agents.includes(agent);
    const ready =
      catalog?.ok &&
      skill &&
      agentSupported &&
      (!accountId || accountId === privateId) &&
      validSkillArguments(args);
    const selection: SkillSelection = {
      name,
      agent,
      arguments: args,
      accountId: accountId || undefined,
      runtime: useOrca ? 'orca' : 'benri',
    };
    return { skill, agents, provider, privateId, privateLabel, orca, useOrca, ready, selection };
  }

  return (
    <dialog
      ref={dialog}
      className="skill-picker"
      aria-labelledby={id}
      onCancel={onClose}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) onStart(selection);
        }}
      >
        {renderTarget()}
        {renderSkillFields()}
        <footer className="skill-picker-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!ready}>
            <Play size={13} /> {workspace ? 'Run skill' : 'Create & run'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
