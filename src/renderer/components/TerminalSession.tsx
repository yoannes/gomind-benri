import { Archive, Copy, ExternalLink, GitBranch, Pause, Play, Square, Trash2 } from 'lucide-react';
import { lazy, useEffect, useMemo, useRef, useState } from 'react';
import type { BenriJob } from '../../shared/jobs';
import type { OrcaTerminalInfo, TerminalStatus } from '../../shared/types';
import type { TerminalRow } from '../workspace-sessions';
import { JobList } from './JobList';
import { AgentStateBadge, TerminalStatusBadge } from './StatusBadge';
import { TerminalInputBar } from './TerminalInputBar';
import { useInspectorStream, useOutputLines } from './use-inspector-stream';
import type { XtermViewHandle } from './XtermView';

const XtermView = lazy(() =>
  import('./XtermView').then((module) => ({ default: module.XtermView }))
);

type Mode = 'pty' | 'screen' | 'stream';

interface Props {
  row: TerminalRow;
  projectId: string;
  active: boolean;
  onWorkspace?: () => void;
  onRemove: (terminal: OrcaTerminalInfo) => void;
  onDeleted: () => void;
}

function inputUnavailable(
  live: boolean,
  error: string | null,
  terminalStatus: TerminalStatus,
  terminalSubId: string | null
) {
  if (!live) return 'Resume live updates to send input.';
  if (error) return 'Waiting for the terminal to reconnect…';
  if (terminalStatus === 'exited') return 'This terminal has exited.';
  if (!terminalSubId) return 'Connecting to the terminal…';
  return terminalStatus !== 'running' ? 'Waiting for the terminal to start…' : null;
}

function streamLabel(live: boolean, error: string | null, loading: boolean) {
  if (!live) return 'Paused';
  if (error) return 'Offline';
  return loading ? 'Connecting' : 'Live';
}

function TerminalActions({
  projectId,
  terminal,
  benri,
  onRemove,
  onDeleted,
  onError,
}: Pick<Props, 'projectId' | 'onRemove' | 'onDeleted'> & {
  terminal: OrcaTerminalInfo;
  benri: boolean;
  onError: (message: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copied, setCopied] = useState(false);
  const { handle, archived, status } = terminal;
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timeout);
  }, [copied]);

  async function run(action: 'open' | 'stop' | 'delete') {
    setBusy(true);
    onError(null);
    try {
      const result =
        action === 'open'
          ? await window.benri.openTerminalInOrca(projectId, handle)
          : action === 'stop'
            ? await window.benri.killBenriTerminal(projectId, handle)
            : await window.benri.deleteBenriSession(projectId, handle);
      if (!result.ok) onError(result.error ?? 'Could not update this terminal.');
      else if (action === 'delete') onDeleted();
    } catch {
      onError('Terminal action unconfirmed. Check the session before trying again.');
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  }

  return (
    <div className="terminal-actions">
      <button
        type="button"
        title={`Copy terminal handle · ${handle}`}
        aria-label="Copy terminal handle"
        onClick={() =>
          void navigator.clipboard
            .writeText(handle)
            .then(() => setCopied(true))
            .catch(() => onError('Could not copy the terminal handle.'))
        }
      >
        <Copy size={13} /> {copied && 'Copied'}
      </button>
      {!benri && (
        <button
          type="button"
          onClick={() => void run('open')}
          disabled={busy}
          title="Focus this terminal in your local Orca app"
        >
          <ExternalLink size={13} />
          Open in Orca
        </button>
      )}
      {benri && !archived && status === 'running' && (
        <button
          type="button"
          onClick={() => void run('stop')}
          disabled={busy}
          title="Stop this process and keep the terminal on the workspace card"
        >
          <Square size={11} />
          Stop
        </button>
      )}
      {benri && archived ? (
        <button
          type="button"
          disabled={busy}
          title="Permanently delete this session and its log from the server"
          onBlur={() => setConfirmDelete(false)}
          onClick={() => (confirmDelete ? void run('delete') : setConfirmDelete(true))}
        >
          <Trash2 size={13} />
          {confirmDelete ? 'Confirm Delete' : 'Delete Log'}
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => onRemove(terminal)}
          title={
            benri
              ? 'Stop and remove from workspace, keeping the log in History'
              : 'Close this terminal in Orca'
          }
        >
          {benri ? <Archive size={13} /> : <Trash2 size={13} />}
          {benri ? 'Remove' : 'Close in Orca'}
        </button>
      )}
    </div>
  );
}

export function TerminalSession({
  row,
  projectId,
  active,
  onWorkspace,
  onRemove,
  onDeleted,
}: Props) {
  const { terminal, workspaceName } = row;
  const { handle } = terminal;
  const benri = terminal.source === 'benri' || handle.startsWith('benri-term-');
  const primary = benri ? 'pty' : 'screen';
  const [mode, setMode] = useState<Mode>(primary);
  const [jobs, setJobs] = useState<BenriJob[] | null>();
  const [live, setLive] = useState(true);
  const [liveStatus, setLiveStatus] = useState<TerminalStatus | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const xtermRef = useRef<XtermViewHandle>(null);
  const output = useOutputLines();

  // Snapshot refreshes change titles and metadata without changing the live subscription.
  const request = useMemo(
    () => ({
      kind: 'terminal' as const,
      projectId,
      handle,
      mode,
    }),
    [projectId, handle, mode]
  );
  const { subId, loading, error, source, updatedAt } = useInspectorStream(
    request,
    live && active,
    (ev) => {
      if (ev.jobs !== undefined) {
        setJobs(ev.jobs);
        return;
      }
      if (ev.terminalStatus) setLiveStatus(ev.terminalStatus);
      if (mode === 'pty') {
        xtermRef.current?.write(ev.raw ?? ev.lines?.join('\r\n') ?? '', Boolean(ev.reset));
      } else {
        output.receiveLines(ev);
      }
    }
  );
  const status = terminal.status === 'exited' ? 'exited' : (liveStatus ?? terminal.status);
  const unavailable = inputUnavailable(live, error, status, subId);
  const problem = error || inputError || actionError;

  function switchMode(next: Mode) {
    if (mode === next) return;
    setInputError(null);
    output.clear();
    setMode(next);
  }

  function renderLiveToggle() {
    return (
      <button
        type="button"
        className={`badge-btn ${live && !error ? 'badge-green' : 'badge-gray'}`}
        onClick={() => setLive((prev) => !prev)}
        title={[
          live ? 'Pause live stream' : 'Resume live stream',
          source,
          updatedAt && `Updated ${updatedAt}`,
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        {live ? <Pause size={11} /> : <Play size={11} />}
        {streamLabel(live, error, loading)}
      </button>
    );
  }

  function renderToolbar() {
    return (
      <div className="terminal-toolbar">
        <button
          className="terminal-location"
          type="button"
          onClick={onWorkspace}
          disabled={!onWorkspace}
          title={onWorkspace ? `Show ${workspaceName} on dashboard` : workspaceName}
        >
          <GitBranch size={13} />
          <span>{workspaceName}</span>
        </button>
        <TerminalStatusBadge status={status} />
        {terminal.agentState && <AgentStateBadge state={terminal.agentState} />}
        {terminal.agentIdentity && (
          <span className="badge badge-purple">{terminal.agentIdentity}</span>
        )}
        {renderLiveToggle()}
        <div className="tabs">
          <button
            type="button"
            className={`tab-btn ${mode === primary ? 'active' : ''}`}
            disabled={!live}
            aria-pressed={mode === primary}
            onClick={() => switchMode(primary)}
          >
            {benri ? 'Terminal' : 'Screen'}
          </button>
          <button
            type="button"
            className={`tab-btn ${mode === 'stream' ? 'active' : ''}`}
            disabled={!live}
            aria-pressed={mode === 'stream'}
            onClick={() => switchMode('stream')}
          >
            {benri ? 'Log' : 'Stream'}
          </button>
        </div>
        <TerminalActions
          projectId={projectId}
          terminal={{ ...terminal, status }}
          benri={benri}
          onRemove={onRemove}
          onDeleted={onDeleted}
          onError={setActionError}
        />
      </div>
    );
  }

  function renderFooter() {
    return (
      <div className="xterm-footer">
        <div className="xterm-footer-hint">
          {status === 'exited'
            ? 'Session exited — viewing recorded terminal log'
            : (unavailable ?? 'Interactive PTY · ⌘C copy · ⌘V paste · ⌘K clear')}
        </div>
        <div className="xterm-footer-actions">
          {!unavailable && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => xtermRef.current?.sendInterrupt()}
            >
              Ctrl+C
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              xtermRef.current?.clear();
              xtermRef.current?.focus();
            }}
          >
            Clear
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      {renderToolbar()}
      <JobList
        key={handle}
        compact
        jobs={jobs?.filter((job) => job.sessionId === handle) ?? jobs}
        projectId={projectId}
        readOnly={!live || !!error}
      />
      {problem && (
        <div className="terminal-input-error" role="alert">
          {problem}
        </div>
      )}
      {mode === 'pty' ? (
        <>
          <XtermView
            ref={xtermRef}
            subId={subId}
            interactive={!unavailable}
            sendInput={(subId, input) =>
              window.benri.sendTerminalInput({ projectId, handle, subId, input })
            }
            onError={setInputError}
          />
          {renderFooter()}
        </>
      ) : (
        <>
          <pre
            className="drawer-terminal"
            ref={output.scrollRef}
            onScroll={output.onScroll}
            onPointerUp={() => {
              if (window.getSelection()?.isCollapsed) inputRef.current?.focus();
            }}
          >
            {output.lines.length
              ? output.lines.join('\n')
              : loading
                ? 'Connecting to live terminal…'
                : '(Waiting for output…)'}
          </pre>
          <TerminalInputBar
            field={inputRef}
            projectId={projectId}
            handle={handle}
            subId={subId}
            unavailable={unavailable}
            onInput={output.followOutput}
          />
        </>
      )}
    </>
  );
}
