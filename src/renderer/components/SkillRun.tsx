import { Bot, GitBranch, Loader2, Play, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { skillPrompt, validSkillArguments } from '../../shared/skills';
import {
  type BenriApi,
  type GomindTaskInfo,
  type OrcaWorkspaceInfo,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProviderKind,
  providerLabel,
  type SkillSelection,
  type TaskWorkspaceResult,
  type WorkflowConfig,
} from '../../shared/types';
import { taskWorkspaceNames } from '../../shared/workflow';
import { readSkillChoice } from '../workspace-preferences';
import { ProviderIcon } from './ProviderIcon';
import {
  defaultProviderAccountId,
  isLaunchAccountValid,
  type LaunchAccountOption,
  type LaunchAccountsState,
  providerAccountOptions,
  useLaunchAccounts,
} from './use-launch-accounts';
import './skill-run.css';

export interface SkillTarget {
  projectId: string;
  task: GomindTaskInfo;
  workspace?: OrcaWorkspaceInfo;
  repoId?: string;
  previous?: SkillSelection;
}

export interface SkillLaunch {
  target: SkillTarget;
  choiceKey: string;
  project: ProjectConfig;
  config: WorkflowConfig;
  start: (selection: SkillSelection) => Promise<TaskWorkspaceResult | undefined>;
  pending: boolean;
  relayConnected: boolean;
}

interface SkillFormProps {
  launch: SkillLaunch;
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

export function SkillRun({ launch, onClose }: Omit<SkillFormProps, 'onStart'>) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);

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
      <SkillForm
        launch={launch}
        headingId={id}
        onClose={onClose}
        onStart={(selection) => {
          void launch.start(selection);
          onClose();
        }}
      />
    </dialog>
  );
}

function selectedSkillAccount(
  project: ProjectConfig,
  provider: ProviderKind | undefined,
  choice: Pick<SkillSelection, 'accountId'>,
  accountOptions: readonly LaunchAccountOption[]
) {
  if (choice.accountId !== undefined) return choice.accountId;
  if (project.sharedRelay) return defaultProviderAccountId(project, provider, accountOptions);
  return '';
}

function loadSkillCatalog(
  project: ProjectConfig,
  repoId: string | undefined,
  previous: SkillSelection | undefined,
  choiceKey: string,
  callbacks: {
    isCancelled: () => boolean;
    onAccounts: (state: LaunchAccountsState) => void;
    onChoice: (choice: Omit<SkillSelection, 'arguments'>) => void;
    onCatalog: (catalog: Catalog) => void;
  }
) {
  void Promise.all([
    window.benri.listProjectSkills(project.id, repoId),
    window.benri.listRelayAccounts(project.id).catch(() => null),
  ])
    .then(([result, accountsRes]) => {
      if (callbacks.isCancelled()) return;
      const loadedAccounts = accountsRes?.ok ? accountsRes.accounts : undefined;
      if (loadedAccounts) callbacks.onAccounts({ loaded: true, accounts: loadedAccounts });
      if (!previous && result.ok) {
        const saved = readSkillChoice(choiceKey, project, result, loadedAccounts);
        if (saved) callbacks.onChoice(saved);
      }
      callbacks.onCatalog(result);
    })
    .catch((err: unknown) => {
      if (!callbacks.isCancelled()) {
        callbacks.onCatalog({ ok: false, root: null, skills: [], error: String(err) });
      }
    });
}

function resolveSkillState(params: {
  catalog: Catalog | null;
  project: ProjectConfig;
  name: string;
  agent: string;
  provider: ProviderKind | undefined;
  runtime: 'benri' | 'orca';
  accountId: string;
  accountOptions: readonly LaunchAccountOption[];
  args: string;
  pending: boolean;
}) {
  const {
    catalog,
    project,
    name,
    agent,
    provider,
    runtime,
    accountId,
    accountOptions,
    args,
    pending,
  } = params;
  const skill = catalog?.skills.find((item) => item.name === name);
  const agents = catalog?.agents ?? [];
  const orca = catalog?.provider === 'orca';
  const useOrca = !project.sharedRelay && orca && runtime === 'orca' && !accountId;
  const agentSupported = useOrca
    ? agents.includes(agent)
    : Boolean(provider) && agents.includes(agent);
  const accountValid = isLaunchAccountValid(accountId, accountOptions);
  const ready =
    !pending &&
    catalog?.ok &&
    skill &&
    agentSupported &&
    (!project.sharedRelay || Boolean(accountId)) &&
    accountValid &&
    validSkillArguments(args);
  const selection: SkillSelection = {
    name,
    agent,
    arguments: args,
    accountId: accountId || undefined,
    runtime: useOrca ? 'orca' : 'benri',
  };
  return { skill, agents, orca, useOrca, accountValid, ready, selection };
}

export function SkillForm({
  launch,
  onClose,
  onStart,
  headingId,
}: SkillFormProps & { headingId?: string }) {
  const id = useId();
  const { target, choiceKey, project, config, pending, relayConnected } = launch;
  const { task, workspace, previous } = target;
  const repoId = workspace?.repoId ?? target.repoId;
  const defaults = config.workspaceCreate.skill;
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [initialAccounts, setInitialAccounts] = useState<LaunchAccountsState>({
    loaded: false,
    accounts: [],
  });
  const liveAccounts = useLaunchAccounts(project.id, relayConnected);
  const accountsState = liveAccounts.loaded ? liveAccounts : initialAccounts;
  const retry = useRef<() => void>(() => {});
  const [choice, setChoice] = useState<Omit<SkillSelection, 'arguments'>>(
    previous ?? { name: defaults.default ?? '', agent: defaults.agent }
  );
  const { name, agent, runtime = 'benri' } = choice;
  const provider = PROVIDER_KINDS.find((kind) => kind === agent);
  const accountOptions = providerAccountOptions(project, provider, accountsState);
  const accountId = selectedSkillAccount(project, provider, choice, accountOptions);
  const [args, setArgs] = useState(previous?.arguments ?? '');

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      setCatalog(null);
      setInitialAccounts({ loaded: false, accounts: [] });
      loadSkillCatalog(project, repoId, previous, choiceKey, {
        isCancelled: () => cancelled,
        onAccounts: setInitialAccounts,
        onChoice: setChoice,
        onCatalog: setCatalog,
      });
    };
    retry.current = load;
    load();
    return () => {
      cancelled = true;
    };
  }, [project, repoId, previous, choiceKey]);

  const { skill, agents, orca, useOrca, accountValid, ready, selection } = resolveSkillState({
    catalog,
    project,
    name,
    agent,
    provider,
    runtime,
    accountId,
    accountOptions,
    args,
    pending,
  });
  const missing = catalogProblem(catalog);
  const offline = workspace && !useOrca && !relayConnected;

  function renderAgentFields() {
    return (
      <div className="form-grid">
        <div className="field">
          <label htmlFor={`${id}-agent`}>
            {provider ? <ProviderIcon provider={provider} /> : <Bot size={15} />} Agent
          </label>
          <select
            id={`${id}-agent`}
            disabled={pending}
            value={agent}
            onChange={(event) => setChoice({ name, agent: event.target.value, runtime })}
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
            disabled={pending}
            value={accountId}
            onChange={(event) => {
              const accountId = event.target.value;
              setChoice({ name, agent, accountId, runtime: accountId ? 'benri' : runtime });
            }}
          >
            {project.sharedRelay ? (
              accountOptions.length === 0 && (
                <option value="">Select an account in AI providers</option>
              )
            ) : (
              <option value="">{useOrca ? 'Orca default' : 'Server default'}</option>
            )}
            {accountOptions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
            {accountId && !accountValid && (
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
                disabled={pending}
                value={name}
                onChange={(event) => setChoice({ ...choice, name: event.target.value })}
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
            {!project.sharedRelay && orca && !accountId && (
              <div className="field">
                <label htmlFor={`${id}-runtime`}>Runtime</label>
                <select
                  id={`${id}-runtime`}
                  disabled={pending}
                  value={runtime}
                  onChange={(event) =>
                    setChoice({
                      ...choice,
                      runtime: event.target.value === 'orca' ? 'orca' : 'benri',
                    })
                  }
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
                disabled={pending}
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
            <h2 id={headingId}>{workspace ? 'Run skill' : 'Create workspace & run skill'}</h2>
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
      </>
    );
  }

  function renderFooter() {
    return (
      <footer className="skill-picker-foot">
        <button type="button" className="btn" onClick={onClose}>
          {pending ? 'Hide' : 'Cancel'}
        </button>
        <button type="submit" className="btn btn-primary" disabled={!ready || offline}>
          {pending ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
          {pending ? 'Starting…' : workspace ? 'Run skill' : 'Create & run'}
        </button>
      </footer>
    );
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !offline) onStart(selection);
      }}
    >
      {headingId && renderTarget()}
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
      {renderSkillFields()}
      {catalog?.ok && !missing && offline && (
        <p className="skill-warn" role="status">
          The server relay must be connected to start a Benri session.
        </p>
      )}
      {renderFooter()}
    </form>
  );
}
