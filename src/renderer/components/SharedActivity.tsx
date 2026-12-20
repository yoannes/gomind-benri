import { History, Users, X } from 'lucide-react';
import { createContext, type ReactNode, useContext, useEffect, useId, useState } from 'react';
import type { SharedActivity, SharedEvent, WorkspacePresence } from '../../shared/shared-relay';
import { GitHubWorkspace } from './GitHubWorkspace';
import './shared-activity.css';

type State = SharedActivity | 'loading' | 'unavailable';
const Activity = createContext<State | null>(null);

export function SharedActivityProvider({
  projectId,
  revision,
  workspaceId,
  children,
}: {
  projectId: string | null;
  revision: string;
  workspaceId: string | null;
  children: ReactNode;
}) {
  const [data, setData] = useState<{ id: string; value: State } | null>(null);
  const scope = JSON.stringify([projectId, revision]);
  useEffect(() => {
    if (!projectId) return;
    let closed = false;
    let timer: number;
    async function refresh(id: string) {
      const value = await window.benri.sharedActivity(id, workspaceId).catch(() => null);
      if (closed) return;
      setData({ id: scope, value: value ?? 'unavailable' });
      timer = window.setTimeout(() => void refresh(id), 5000);
    }
    void refresh(projectId);
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [projectId, workspaceId, scope]);
  const value = projectId ? (data?.id === scope ? data.value : 'loading') : null;
  return <Activity.Provider value={value}>{children}</Activity.Provider>;
}

const actions: Record<SharedEvent['action'], string> = {
  pushApproved: 'approved a push for one agent turn',
  pushCanceled: 'withdrew push approval',
  pushed: 'published the branch',
  pushSkipped: 'did not publish. Check the branch, agent result and connection.',
  pushFailed: 'could not confirm publication. Check GitHub before retrying.',
  pullRequest: 'opened a pull request',
  agent: 'started an agent',
  terminal: 'opened a terminal',
  created: 'created the workspace',
  opened: 'opened the workspace',
  head: 'changed HEAD',
  archiving: 'started archiving',
  archived: 'archived the workspace',
  archiveFailed: 'could not confirm archival',
};

function describe(state: WorkspacePresence, path?: string) {
  const entries = [];
  if (path ? state.jobs?.includes(path) : state.jobs?.length) entries.push('job running');
  if (path && state.viewing.includes(path)) entries.push('viewing');
  if (path ? state.agents.includes(path) : state.agents.length) entries.push('agent running');
  if (path ? state.terminals.includes(path) : state.terminals.length) entries.push('terminal open');
  if (!path && state.online) entries.unshift('online');
  if (!state.online && entries.length) entries.unshift('offline');
  return entries.join(' · ');
}

function Timeline({ events, project }: { events: SharedEvent[]; project: boolean }) {
  if (!events.length) return <p>No activity recorded yet.</p>;
  return (
    <ol className="shared-timeline">
      {events
        .slice()
        .reverse()
        .map((event) => {
          const time = new Date(event.time * 1000);
          return (
            <li key={event.id}>
              <div>
                {event.member ? (
                  <>
                    <strong>{event.member}</strong> {actions[event.action]}
                    {event.commit && <code> · {event.commit.slice(0, 8)}</code>}
                  </>
                ) : (
                  <>
                    Git HEAD moved to <code>{event.commit?.slice(0, 8)}</code>
                  </>
                )}
                {project && <span> · {event.workspace.split('/').at(-1)}</span>}
              </div>
              <time dateTime={time.toISOString()}>
                {time.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}
              </time>
            </li>
          );
        })}
    </ol>
  );
}

function buttonLabel(others: { member: string; state: string }[], path?: string) {
  const first = others[0];
  const label = first
    ? `${first.member} · ${first.state}${others.length > 1 ? ` +${others.length - 1}` : ''}`
    : path
      ? 'Activity'
      : 'Team activity';
  return { first, label, hint: path ? 'Workspace activity and GitHub' : 'Team activity' };
}

interface Target {
  projectId: string;
  workspaceId: string;
}

function StagedDiff({ target }: { target: Target }) {
  const [diff, setDiff] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function review() {
    setPending(true);
    const text = await window.benri
      .sharedStagedDiff(target.projectId, target.workspaceId)
      .catch(() => null);
    setDiff(
      text === null
        ? 'Could not display the full diff. Run git diff --cached in this workspace.'
        : text || 'Nothing staged.'
    );
    setPending(false);
  }
  return (
    <div className="shared-review">
      <p>Everyone here shares one staging area. Check what will be committed before a handoff.</p>
      <button type="button" className="btn btn-sm" disabled={pending} onClick={() => void review()}>
        {pending ? 'Loading…' : diff === null ? 'Review staged changes' : 'Refresh staged changes'}
      </button>
      {diff !== null && <pre>{diff}</pre>}
    </div>
  );
}

function warningLabel(archiving: string | null, locked: boolean, label: string) {
  if (archiving) return `${archiving} is archiving`;
  if (locked) return 'Git lock present';
  return label;
}

export function SharedActivityButton({
  path,
  name,
  target,
}: {
  path?: string;
  name: string;
  target?: Target;
}) {
  const [visible, setVisible] = useState(false);
  const data = useContext(Activity);
  const id = useId();
  if (!data) return null;
  if (typeof data === 'string')
    return path ? null : (
      <span className="shared-status" role="status">
        {data === 'loading' ? 'Checking presence…' : 'Activity unavailable'}
      </span>
    );
  const people = Object.entries(data.people)
    .map(([member, state]) => ({ member, state: describe(state, path) }))
    .filter((item) => item.state);
  const others = people.filter((p) => p.member !== data.member);
  const recent = data.events.filter((e) => !path || e.workspace === path);
  const lastArchive = recent
    .slice()
    .reverse()
    .find((event) => ['archiving', 'archived', 'archiveFailed'].includes(event.action));
  const archiving =
    path &&
    lastArchive?.action === 'archiving' &&
    lastArchive.member !== data.member &&
    Date.now() - lastArchive.time * 1000 < 90000;
  const { label, first, hint } = buttonLabel(others, path);
  const locked = !!path && data.locked.includes(path);
  const title = warningLabel(archiving ? lastArchive.member : null, locked, label);
  return (
    <>
      <button
        type="button"
        className="shared-activity-btn"
        title={hint}
        data-warning={Boolean(archiving || locked)}
        popoverTarget={id}
        aria-label={`Activity for ${name} · ${title}`}
      >
        {first ? <Users size={14} /> : <History size={14} />}
        <span>{title}</span>
      </button>
      <section
        popover="auto"
        onToggle={(event) => setVisible(event.newState === 'open')}
        id={id}
        aria-label={`Shared activity for ${name}`}
        className="shared-activity-panel"
      >
        <header>
          <strong>{name}</strong>
          <button
            className="btn btn-icon"
            type="button"
            aria-label="Close activity"
            popoverTarget={id}
            popoverTargetAction="hide"
          >
            <X size={15} />
          </button>
        </header>
        <h3>Now</h3>
        {people.length === 0 && <p>No active sessions here.</p>}
        {people.map((person) => (
          <p key={person.member}>
            <strong>
              {person.member}
              {person.member === data.member ? ' (you)' : ''}
            </strong>{' '}
            · {person.state}
          </p>
        ))}
        {locked && (
          <p role="status">
            Git has a lock in this worktree. Check with teammates before staging or switching
            branches.
          </p>
        )}
        {visible && target && (
          <div key={JSON.stringify([target.projectId, target.workspaceId, data.member])}>
            <StagedDiff target={target} />
            <GitHubWorkspace {...target} />
          </div>
        )}
        <h3>Recent activity</h3>
        <Timeline events={recent} project={!path} />
      </section>
    </>
  );
}
