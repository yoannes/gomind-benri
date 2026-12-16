import {
  Archive,
  Box,
  Copy,
  ExternalLink,
  Pause,
  Play,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type {
  AgentState,
  AgentTranscriptEntry,
  ContainerInfo,
  InspectorStreamEvent,
  InspectorSubscribeRequest,
  OrcaAgentInfo,
  OrcaTerminalInfo,
  TerminalStatus,
} from '../../shared/types';
import type { ChatDraft } from './AgentChat';
import { ConfirmCloseTerminalModal } from './ConfirmCloseTerminalModal';
import { AgentStateBadge, ContainerHealthBadge, TerminalStatusBadge } from './StatusBadge';
import { TerminalInputBar } from './TerminalInputBar';
import type { XtermViewHandle } from './XtermView';

const AgentChat = lazy(() =>
  import('./AgentChat').then((module) => ({ default: module.AgentChat }))
);
const XtermView = lazy(() =>
  import('./XtermView').then((module) => ({ default: module.XtermView }))
);

export type InspectorTarget =
  | { kind: 'terminal'; projectId: string; terminal: OrcaTerminalInfo; workspaceName: string }
  | { kind: 'agent'; projectId: string; agent: OrcaAgentInfo; workspaceName: string }
  | { kind: 'container'; projectId: string; container: ContainerInfo };

interface Props {
  target: InspectorTarget | null;
  onClose: () => void;
}

const MAX_BUFFERED_LINES = 2000;

export function InspectorDrawer({ target, onClose }: Props) {
  // Keep unsent drafts in this window, scoped to the project and chat.
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  if (!target) return null;
  const id =
    target.kind === 'agent'
      ? target.agent.sessionId
      : target.kind === 'terminal'
        ? target.terminal.handle
        : target.container.id;
  const key = JSON.stringify([target.projectId, target.kind, id]);
  // Mount the stream subscription only once its view can receive the first event.
  return (
    <Suspense
      key={key}
      fallback={
        <div className="drawer-backdrop">
          <button
            type="button"
            className="drawer-dismiss"
            aria-label="Close inspector"
            onClick={onClose}
          />
          <div className="drawer">
            <output className="empty-state">Loading session…</output>
          </div>
        </div>
      }
    >
      <InspectorSession
        target={target}
        onClose={onClose}
        draft={drafts[key]}
        setDraft={(draft) => setDrafts((prev) => ({ ...prev, [key]: draft }))}
      />
    </Suspense>
  );
}

function inspectorRequest(
  target: InspectorTarget,
  subId: string,
  terminalMode: 'pty' | 'screen' | 'stream'
): InspectorSubscribeRequest | null {
  const projectId = target.projectId;
  switch (target.kind) {
    case 'container':
      return { kind: 'container', subId, projectId, containerId: target.container.id, tail: 200 };
    case 'terminal':
      return {
        kind: 'terminal',
        subId,
        projectId,
        handle: target.terminal.handle,
        mode: terminalMode,
      };
    case 'agent':
      return target.agent.sessionId
        ? { kind: 'agent', subId, projectId, sessionId: target.agent.sessionId }
        : null;
  }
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

function InspectorSession({
  target,
  onClose,
  draft,
  setDraft,
}: {
  target: InspectorTarget;
  onClose: () => void;
  draft?: ChatDraft;
  setDraft: (draft: ChatDraft) => void;
}) {
  const isBenriTerminal =
    target.kind === 'terminal' &&
    (target.terminal.source === 'benri' || target.terminal.handle.startsWith('benri-term-'));

  const [live, setLive] = useState(true);
  const [terminalMode, setTerminalMode] = useState<'pty' | 'screen' | 'stream'>(
    isBenriTerminal ? 'pty' : 'screen'
  );
  const [terminalSubId, setTerminalSubId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [entries, setEntries] = useState<AgentTranscriptEntry[]>([]);
  const [terminalLiveStatus, setTerminalLiveStatus] = useState<TerminalStatus | null>(null);
  const [agentLiveState, setAgentLiveState] = useState<AgentState | null>(null);
  const [providerSessionId, setProviderSessionId] = useState<string | null>(null);
  const [agentReadOnly, setAgentReadOnly] = useState<boolean | undefined>(undefined);
  const [limited, setLimited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [xtermError, setXtermError] = useState<string | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [lastUpdateAt, setLastUpdateAt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [openingOrca, setOpeningOrca] = useState(false);
  const [killingTerminal, setKillingTerminal] = useState(false);
  const [closingTerminal, setClosingTerminal] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [confirmDeleteLog, setConfirmDeleteLog] = useState(false);
  const [openError, setOpenError] = useState('');

  const scrollRef = useRef<HTMLPreElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const xtermRef = useRef<XtermViewHandle | null>(null);
  const stickToBottomRef = useRef(true);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 48;
  };

  useEffect(() => {
    if (!lines.length || !stickToBottomRef.current) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines]);

  // Manage live subscription over the relay / local diff-streamer
  useEffect(() => {
    setTerminalSubId(null);
    if (!live) return;
    let cancelled = false;
    const subId = `sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setLoading(true);
    setError(null);

    function receiveLines(ev: InspectorStreamEvent) {
      const incoming = ev.lines ?? [];
      if (ev.reset) {
        setLines(incoming.slice(-MAX_BUFFERED_LINES));
      } else if (incoming.length > 0) {
        setLines((prev) => [...prev, ...incoming].slice(-MAX_BUFFERED_LINES));
      }
    }

    function receiveAgent(ev: InspectorStreamEvent) {
      if (ev.entries) setEntries(ev.entries);
      if (ev.agentState) setAgentLiveState(ev.agentState);
      if (ev.providerSessionId !== undefined) setProviderSessionId(ev.providerSessionId);
      if (typeof ev.readOnly === 'boolean') setAgentReadOnly(ev.readOnly);
      if (typeof ev.limited === 'boolean') setLimited(ev.limited);
    }

    function receiveTerminal(ev: InspectorStreamEvent) {
      setTerminalSubId(subId);
      if (ev.terminalStatus) setTerminalLiveStatus(ev.terminalStatus);
      if (typeof ev.raw === 'string') {
        xtermRef.current?.write(ev.raw, Boolean(ev.reset));
      } else if (terminalMode === 'pty') {
        const incoming = ev.lines ?? [];
        xtermRef.current?.write(incoming.join('\r\n'), Boolean(ev.reset));
      } else {
        receiveLines(ev);
      }
    }

    const unsubEvent = window.benri.onInspectorStream((ev) => {
      if (cancelled || ev.subId !== subId) return;
      setLoading(false);
      setLastUpdateAt(
        new Date().toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      );

      if (ev.error) {
        setTerminalSubId(null);
        setError(ev.error);
        return;
      }
      setError(null);
      if (ev.source) setSource(ev.source);

      switch (ev.kind) {
        case 'agent':
          receiveAgent(ev);
          break;
        case 'terminal':
          receiveTerminal(ev);
          break;
        case 'container':
          receiveLines(ev);
          break;
      }
    });

    const startSub = async () => {
      try {
        const request = inspectorRequest(target, subId, terminalMode);
        if (!request) {
          setError('This agent has no Orca session ID yet.');
          setLoading(false);
          return;
        }
        await window.benri.subscribeInspector(request);
      } catch (err) {
        if (!cancelled) {
          setLoading(false);
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    void startSub();

    return () => {
      cancelled = true;
      unsubEvent();
      void window.benri.unsubscribeInspector(subId);
    };
  }, [target, live, terminalMode]);

  const copyId = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  const handleOpenInOrca = async () => {
    if (target.kind !== 'terminal') return;
    setOpeningOrca(true);
    setOpenError('');
    try {
      const res = await window.benri.openTerminalInOrca(target.projectId, target.terminal.handle);
      if (!res.ok && res.error) {
        setOpenError(res.error);
      }
    } catch {
      setOpenError('Could not open this terminal in Orca.');
    } finally {
      setOpeningOrca(false);
    }
  };

  if (target.kind === 'agent') {
    return (
      <AgentChat
        target={target}
        state={agentLiveState ?? target.agent.state}
        providerSessionId={providerSessionId ?? target.agent.providerSessionId}
        readOnly={agentReadOnly ?? target.agent.readOnly}
        entries={entries}
        loading={loading}
        limited={limited}
        live={live}
        onToggleLive={() => setLive((prev) => !prev)}
        error={error}
        updatedAt={lastUpdateAt}
        source={source}
        draft={draft}
        setDraft={setDraft}
        onClose={onClose}
      />
    );
  }

  const view = target;
  const terminal = view.kind === 'terminal';
  const useXterm = isBenriTerminal && terminalMode === 'pty';
  const terminalStatus = terminal ? (terminalLiveStatus ?? view.terminal.status) : 'unknown';
  const unavailable = inputUnavailable(live, error, terminalStatus, terminalSubId);

  function renderBody() {
    return (
      <>
        {terminal && (openError || error || xtermError) && (
          <div className="terminal-input-error" role="alert">
            {error || xtermError || openError}
          </div>
        )}
        {error && !terminal ? (
          <div style={{ padding: 18 }}>
            <div className="banner banner-error">
              <div className="banner-detail">{error}</div>
            </div>
          </div>
        ) : useXterm && view.kind === 'terminal' ? (
          <>
            <XtermView
              ref={xtermRef}
              projectId={target.projectId}
              handle={view.terminal.handle}
              subId={terminalSubId}
              interactive={live && terminalStatus === 'running' && Boolean(terminalSubId) && !error}
              onError={setXtermError}
            />
            {renderTerminalFooter()}
          </>
        ) : (
          renderOutput()
        )}
        {terminal && !useXterm && (
          <TerminalInputBar
            field={inputRef}
            projectId={target.projectId}
            handle={view.terminal.handle}
            subId={terminalSubId}
            unavailable={unavailable}
            onInput={() => {
              stickToBottomRef.current = true;
              const el = scrollRef.current;
              if (el) el.scrollTop = el.scrollHeight;
            }}
          />
        )}
      </>
    );
  }

  function renderConfirmClose() {
    return (
      <>
        {view.kind === 'terminal' && confirmCloseOpen && (
          <ConfirmCloseTerminalModal
            terminal={{ ...view.terminal, status: terminalStatus }}
            workspaceName={view.workspaceName}
            onCancel={() => setConfirmCloseOpen(false)}
            onConfirm={async () => {
              setClosingTerminal(true);
              try {
                const res = await window.benri.closeTerminal(view.projectId, view.terminal.handle);
                if (res.ok) {
                  setConfirmCloseOpen(false);
                  onClose();
                }
                return res;
              } finally {
                setClosingTerminal(false);
              }
            }}
          />
        )}
      </>
    );
  }

  function renderLiveToggle() {
    return (
      <button
        type="button"
        className={`badge-btn ${live ? 'badge-green' : 'badge-gray'}`}
        onClick={() => setLive((prev) => !prev)}
        title={live ? 'Pause live stream' : 'Resume live stream'}
      >
        {live ? <Pause size={11} /> : <Play size={11} />}
        {live ? 'Live' : 'Paused'}
      </button>
    );
  }

  function renderHeader() {
    const titleText = terminal ? view.terminal.title : view.container.name;
    const subtitleText = terminal
      ? `${view.workspaceName} • ${view.terminal.handle}`
      : `${view.container.image} • ${view.container.shortId}`;
    const copyValue = terminal ? view.terminal.handle : view.container.id;
    const copyLabel = terminal ? 'Copy Handle' : 'Copy ID';
    return (
      <div className="drawer-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          {view.kind === 'terminal' ? <Terminal size={16} /> : <Box size={16} />}
          <div className="drawer-heading" style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 14 }} title={titleText}>
              {titleText}
            </div>
            <div className="cell-sub" title={subtitleText}>
              {terminal ? view.workspaceName : subtitleText}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {renderLiveToggle()}

          {renderTerminalActions()}

          {renderLogActions()}

          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void copyId(copyValue)}
            disabled={!copyValue}
            title={copyValue}
          >
            <Copy size={12} />
            {copied ? 'Copied' : copyLabel}
          </button>

          <button
            type="button"
            className="btn btn-icon btn-sm"
            aria-label="Close inspector"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>
      </div>
    );
  }

  function renderDeleteLog() {
    return (
      <>
        {view.kind === 'terminal' && isBenriTerminal && view.terminal.archived && (
          <button
            type="button"
            className={`btn btn-sm ${confirmDeleteLog ? 'btn-danger' : ''}`}
            disabled={closingTerminal}
            title="Permanently delete this session and its log from the server"
            onClick={async () => {
              if (!confirmDeleteLog) {
                setConfirmDeleteLog(true);
                return;
              }
              setClosingTerminal(true);
              setOpenError('');
              try {
                const res = await window.benri.deleteBenriSession(
                  target.projectId,
                  view.terminal.handle
                );
                if (!res.ok) {
                  setOpenError(res.error ?? 'Could not delete terminal log.');
                  setConfirmDeleteLog(false);
                  return;
                }
                onClose();
              } catch {
                setOpenError('Could not delete terminal log.');
                setConfirmDeleteLog(false);
              } finally {
                setClosingTerminal(false);
              }
            }}
          >
            <Trash2 size={12} />
            {closingTerminal ? 'Deleting…' : confirmDeleteLog ? 'Confirm Delete' : 'Delete Log'}
          </button>
        )}
      </>
    );
  }

  function renderLogActions() {
    return (
      <>
        {view.kind === 'terminal' && (!isBenriTerminal || !view.terminal.archived) && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={closingTerminal || killingTerminal}
            title={
              isBenriTerminal
                ? 'Stop if running and remove from workspace card (log stays in History)'
                : 'Close this terminal in Orca'
            }
            onClick={() => {
              setOpenError('');
              setConfirmCloseOpen(true);
            }}
          >
            {isBenriTerminal ? <Archive size={12} /> : <Trash2 size={12} />}
            {isBenriTerminal ? 'Remove' : 'Close'}
          </button>
        )}

        {renderDeleteLog()}
      </>
    );
  }

  function renderMetadata() {
    return (
      <div className="drawer-meta">
        {view.kind === 'terminal' ? (
          <>
            <TerminalStatusBadge status={terminalStatus} />
            {view.terminal.agentState && <AgentStateBadge state={view.terminal.agentState} />}
            {view.terminal.agentIdentity && (
              <span className="badge badge-purple">{view.terminal.agentIdentity}</span>
            )}
            {renderModeTabs()}
            {lastUpdateAt && (
              <span className="terminal-update" title={source ?? ''}>
                Updated {lastUpdateAt}
              </span>
            )}
          </>
        ) : (
          <>
            <ContainerHealthBadge health={view.container.health} />
            <span>State: {view.container.statusText}</span>
            <span>CPU: {view.container.cpuText}</span>
            <span>Mem: {view.container.memUsageText}</span>
            <span>Restarts: {view.container.restartCount}</span>
            {view.container.oomKilled && <span className="badge badge-red">OOMKilled</span>}
            {source && <span className="badge badge-green">{source}</span>}
          </>
        )}
      </div>
    );
  }

  function renderModeTabs() {
    return (
      <div className="tabs" style={{ padding: 2 }}>
        {isBenriTerminal ? (
          <>
            <button
              type="button"
              className={`tab-btn ${terminalMode === 'pty' ? 'active' : ''}`}
              disabled={!live}
              aria-pressed={terminalMode === 'pty'}
              style={{ padding: '2px 8px', fontSize: 11 }}
              onClick={() => {
                if (terminalMode === 'pty') return;
                setXtermError(null);
                setTerminalMode('pty');
              }}
            >
              Terminal (PTY)
            </button>
            <button
              type="button"
              className={`tab-btn ${terminalMode === 'stream' ? 'active' : ''}`}
              disabled={!live}
              aria-pressed={terminalMode === 'stream'}
              style={{ padding: '2px 8px', fontSize: 11 }}
              onClick={() => {
                if (terminalMode === 'stream') return;
                setLines([]);
                setTerminalMode('stream');
              }}
            >
              Log (plain)
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={`tab-btn ${terminalMode === 'screen' ? 'active' : ''}`}
              disabled={!live}
              aria-pressed={terminalMode === 'screen'}
              style={{ padding: '2px 8px', fontSize: 11 }}
              onClick={() => {
                if (terminalMode === 'screen') return;
                setLines([]);
                setTerminalMode('screen');
              }}
            >
              Screen (TUI)
            </button>
            <button
              type="button"
              className={`tab-btn ${terminalMode === 'stream' ? 'active' : ''}`}
              disabled={!live}
              aria-pressed={terminalMode === 'stream'}
              style={{ padding: '2px 8px', fontSize: 11 }}
              onClick={() => {
                if (terminalMode === 'stream') return;
                setLines([]);
                setTerminalMode('stream');
              }}
            >
              Stream (delta)
            </button>
          </>
        )}
      </div>
    );
  }

  function renderOutput() {
    return (
      <pre
        className="drawer-terminal"
        ref={scrollRef}
        onScroll={handleScroll}
        onPointerUp={() => {
          if (terminal && window.getSelection()?.isCollapsed) inputRef.current?.focus();
        }}
      >
        {loading && lines.length === 0
          ? view.kind === 'container'
            ? 'Streaming live logs via server relay…'
            : 'Connecting to live terminal…'
          : lines.length === 0
            ? '(Waiting for output…)'
            : lines.join('\n')}
      </pre>
    );
  }

  function renderTerminalActions() {
    return (
      <>
        {view.kind === 'terminal' && !isBenriTerminal && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleOpenInOrca()}
            disabled={openingOrca}
            title="Focus this terminal in your local Orca app"
          >
            <ExternalLink size={12} />
            Open in Orca
          </button>
        )}

        {view.kind === 'terminal' && isBenriTerminal && terminalStatus === 'running' && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={killingTerminal || closingTerminal}
            title="Stop this Benri terminal process (keeps it on the workspace card)"
            onClick={async () => {
              setKillingTerminal(true);
              setOpenError('');
              try {
                const res = await window.benri.killBenriTerminal(
                  view.projectId,
                  view.terminal.handle
                );
                if (!res.ok && res.error) setOpenError(res.error);
              } catch {
                setOpenError('Could not stop this terminal.');
              } finally {
                setKillingTerminal(false);
              }
            }}
          >
            <Square size={11} />
            Stop
          </button>
        )}
      </>
    );
  }

  function renderTerminalFooter() {
    return (
      <div className="xterm-footer">
        <div className="xterm-footer-hint">
          {terminalStatus === 'exited'
            ? 'Session exited — viewing recorded terminal log'
            : !live
              ? 'Live stream paused — click Live to resume'
              : !terminalSubId
                ? 'Connecting to interactive PTY…'
                : 'Interactive PTY — type directly in terminal • ⌘C copy • ⌘V paste • ⌘K clear'}
        </div>
        <div className="xterm-footer-actions">
          {live && terminalStatus === 'running' && terminalSubId && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                xtermRef.current?.sendInterrupt();
              }}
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
    <div className="drawer-backdrop">
      <button
        type="button"
        className="drawer-dismiss"
        aria-label="Close inspector"
        onClick={onClose}
      />
      <div className={terminal ? 'drawer terminal-drawer' : 'drawer'}>
        {renderHeader()}

        {renderMetadata()}

        {renderBody()}
      </div>
      {renderConfirmClose()}
    </div>
  );
}
