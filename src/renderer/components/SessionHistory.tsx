import {
  Bot,
  FolderGit2,
  History,
  Loader2,
  Lock,
  MessagesSquare,
  Monitor,
  RefreshCw,
  Search,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  type OrcaAgentInfo,
  type OrcaTerminalInfo,
  type OrcaWorkspaceInfo,
  PROVIDER_KINDS,
  type ProviderKind,
} from '../../shared/types';
import { ProviderIcon } from './ProviderIcon';
import { AgentStateBadge, TerminalStatusBadge } from './StatusBadge';
import './session-history.css';

interface Props {
  projectId: string;
  projectName: string;
  workspaces: OrcaWorkspaceInfo[];
  onOpenSession: (
    session: OrcaAgentInfo | OrcaTerminalInfo,
    name: string,
    workspaceId: string | null
  ) => void;
  onSessionDeleted: (kind: HistoryItem['kind'], id: string) => void;
  onClose: () => void;
}

type HistoryItem =
  | { kind: 'agent'; id: string; updatedAt: number; agent: OrcaAgentInfo }
  | { kind: 'terminal'; id: string; updatedAt: number; terminal: OrcaTerminalInfo };

function normPath(p: string | null | undefined): string {
  return (p ?? '').trim().replace(/\/+$/, '');
}

function basename(p: string | null | undefined): string {
  const cleaned = normPath(p);
  if (!cleaned) return 'Workspace';
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || cleaned;
}

function formatUpdatedAt(tsSecs: number | null | undefined): string {
  if (!tsSecs || !Number.isFinite(tsSecs)) return '';
  const ms = tsSecs * 1000;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ms).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function isProvider(raw: string | null | undefined): raw is ProviderKind {
  return Boolean(raw && PROVIDER_KINDS.some((k) => k === raw));
}

export function SessionHistory({
  projectId,
  projectName,
  workspaces,
  onOpenSession,
  onSessionDeleted,
  onClose,
}: Props) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [agents, setAgents] = useState<OrcaAgentInfo[]>([]);
  const [terminals, setTerminals] = useState<OrcaTerminalInfo[]>([]);
  const [filter, setFilter] = useState<'all' | 'agent' | 'terminal'>('all');
  const [query, setQuery] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const handleDelete = async ({ kind, id }: HistoryItem) => {
    if (confirmDeleteId !== id) {
      setConfirmDeleteId(id);
      return;
    }
    setDeletingId(id);
    setError(null);
    try {
      const res = await window.benri.deleteBenriSession(projectId, id);
      if (!res.ok) {
        setError(res.error ?? 'Could not delete session from the server.');
      } else {
        if (kind === 'agent') setAgents((prev) => prev.filter((a) => a.sessionId !== id));
        else setTerminals((prev) => prev.filter((t) => t.handle !== id));
        onSessionDeleted(kind, id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingId(null);
      setConfirmDeleteId(null);
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await window.benri.listBenriSessions(projectId);
      if (!res.ok) {
        setError(res.error ?? 'Could not load session history from the server relay.');
        setAgents([]);
        setTerminals([]);
      } else {
        setAgents(res.agents);
        setTerminals(res.terminals);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const workspaceByPath = useMemo(() => {
    const map = new Map<string, OrcaWorkspaceInfo>();
    for (const ws of workspaces) {
      if (ws.path) map.set(normPath(ws.path), ws);
    }
    return map;
  }, [workspaces]);

  const items = useMemo<HistoryItem[]>(() => {
    const list: HistoryItem[] = [];
    for (const agent of agents) {
      if (!agent.sessionId) continue;
      list.push({
        kind: 'agent',
        id: agent.sessionId,
        updatedAt: agent.updatedAt ?? agent.createdAt ?? 0,
        agent,
      });
    }
    for (const terminal of terminals) {
      list.push({
        kind: 'terminal',
        id: terminal.handle,
        updatedAt: terminal.updatedAt ?? terminal.createdAt ?? 0,
        terminal,
      });
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    return list;
  }, [agents, terminals]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (filter !== 'all' && item.kind !== filter) return false;
      if (!q) return true;
      if (item.kind === 'agent') {
        const a = item.agent;
        return [
          a.title,
          a.agentType,
          a.worktreePath,
          a.lastPrompt,
          a.lastReply,
          a.sessionId,
          a.providerSessionId,
        ].some((field) => field?.toLowerCase().includes(q));
      }
      const t = item.terminal;
      return [t.title, t.worktreePath, t.command, t.preview, t.handle].some((field) =>
        field?.toLowerCase().includes(q)
      );
    });
  }, [items, filter, query]);

  function renderAgent(item: Extract<HistoryItem, { kind: 'agent' }>) {
    const { agent } = item;
    const ws = workspaceByPath.get(normPath(agent.worktreePath));
    const wsName = ws?.name ?? basename(agent.worktreePath);
    const provider = agent.agentType?.toLowerCase();
    const snippet = agent.lastReply || agent.lastPrompt || '';
    return (
      <li key={item.id} className="history-item">
        <button
          type="button"
          className="history-row"
          onClick={() => onOpenSession(agent, wsName, ws?.id ?? null)}
        >
          <div className="history-row-icon">
            {isProvider(provider) ? <ProviderIcon provider={provider} /> : <Bot size={16} />}
          </div>
          <div className="history-row-main">
            <div className="history-row-top">
              <span className="history-row-title">{agent.title || agent.agentType || 'Agent'}</span>
              <AgentStateBadge state={agent.state} />
              {agent.archived && <span className="badge badge-gray">Archived</span>}
              {agent.readOnly && (
                <span
                  className="badge badge-gray"
                  title="Started with another user's private AI account"
                >
                  <Lock size={10} /> Read only
                </span>
              )}
              <span className="history-row-time">{formatUpdatedAt(item.updatedAt)}</span>
            </div>
            <div className="history-row-meta">
              <span title={agent.worktreePath ?? undefined}>
                <FolderGit2 size={12} /> {wsName}
              </span>
              {!ws && <span className="badge badge-gray">Archived worktree</span>}
              {agent.providerSessionId && (
                <span
                  className="mono history-row-sid"
                  title={`Resumable session ID: ${agent.providerSessionId}`}
                >
                  {agent.providerSessionId.slice(0, 12)}
                </span>
              )}
            </div>
            {snippet && <div className="history-row-snippet">{snippet}</div>}
          </div>
          <span className="btn btn-sm history-row-open">
            <MessagesSquare size={12} /> Chat
          </span>
        </button>
        {!agent.readOnly && renderDelete(item, agent.title || 'agent session', 'session and logs')}
      </li>
    );
  }

  function renderTerminal(item: Extract<HistoryItem, { kind: 'terminal' }>) {
    const { terminal } = item;
    const ws = workspaceByPath.get(normPath(terminal.worktreePath));
    const wsName = ws?.name ?? basename(terminal.worktreePath);
    const snippet = terminal.preview || terminal.command || '';
    return (
      <li key={item.id} className="history-item">
        <button
          type="button"
          className="history-row"
          onClick={() => onOpenSession(terminal, wsName, ws?.id ?? null)}
        >
          <div className="history-row-icon">
            <TerminalIcon size={16} />
          </div>
          <div className="history-row-main">
            <div className="history-row-top">
              <span className="history-row-title">{terminal.title}</span>
              <TerminalStatusBadge status={terminal.status} />
              {terminal.archived && <span className="badge badge-gray">Archived</span>}
              <span className="history-row-time">{formatUpdatedAt(item.updatedAt)}</span>
            </div>
            <div className="history-row-meta">
              <span title={terminal.worktreePath ?? undefined}>
                <FolderGit2 size={12} /> {wsName}
              </span>
              {!ws && <span className="badge badge-gray">Archived worktree</span>}
              <span className="mono history-row-sid">{terminal.handle}</span>
            </div>
            {snippet && <div className="history-row-snippet mono">{snippet}</div>}
          </div>
          <span className="btn btn-sm history-row-open">
            <Monitor size={12} /> Log
          </span>
        </button>
        {renderDelete(item, terminal.title, 'terminal and log')}
      </li>
    );
  }

  function renderDelete(item: HistoryItem, label: string, what: string) {
    const { id } = item;
    return (
      <button
        type="button"
        className={`btn btn-sm history-row-delete ${confirmDeleteId === id ? 'btn-danger' : 'btn-icon'}`}
        disabled={deletingId === id}
        title={
          confirmDeleteId === id
            ? `Click again to permanently delete ${what} from server`
            : `Permanently delete ${what} from server`
        }
        aria-label={`Delete ${label}`}
        onClick={() => void handleDelete(item)}
        onBlur={() => {
          if (confirmDeleteId === id && deletingId !== id) {
            setConfirmDeleteId(null);
          }
        }}
      >
        {deletingId === id ? (
          <Loader2 size={12} className="spin" />
        ) : confirmDeleteId === id ? (
          'Delete?'
        ) : (
          <Trash2 size={13} />
        )}
      </button>
    );
  }

  function renderHistory() {
    return (
      <div className="history-body">
        {error && (
          <div className="banner banner-error" style={{ marginBottom: 12 }}>
            <div className="banner-detail">{error}</div>
          </div>
        )}

        {loading && items.length === 0 ? (
          <div className="history-empty">
            <Loader2 size={18} className="spin" />
            <span>Loading session history…</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="history-empty">
            <History size={22} />
            <strong>
              {items.length === 0 ? 'No recorded Benri sessions yet' : 'No matching sessions'}
            </strong>
            <span>
              {items.length === 0
                ? 'Agents started with Run skill and Benri terminals are automatically logged here.'
                : 'Try clearing the filter or search query.'}
            </span>
          </div>
        ) : (
          <ul className="history-list">
            {filtered.map((item) =>
              item.kind === 'agent' ? renderAgent(item) : renderTerminal(item)
            )}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div className="drawer-backdrop">
      <button
        type="button"
        className="drawer-dismiss"
        aria-label="Close session history"
        onClick={onClose}
      />
      <div
        className="drawer history-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Session history"
      >
        <div className="drawer-header">
          <div className="history-heading">
            <History size={16} />
            <div>
              <div className="history-title">Session History</div>
              <div className="cell-sub">
                {projectName} · {items.length} recorded{' '}
                {items.length === 1 ? 'session' : 'sessions'}
              </div>
            </div>
          </div>
          <div className="history-head-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void load()}
              disabled={loading}
              title="Refresh session history"
            >
              <RefreshCw size={12} className={loading ? 'spin' : undefined} />
              Refresh
            </button>
            <button
              type="button"
              className="btn btn-icon btn-sm"
              aria-label="Close session history"
              onClick={onClose}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="history-toolbar">
          <div className="tabs history-tabs">
            <button
              type="button"
              className={`tab-btn ${filter === 'all' ? 'active' : ''}`}
              onClick={() => setFilter('all')}
            >
              All <span className="tab-count">{items.length}</span>
            </button>
            <button
              type="button"
              className={`tab-btn ${filter === 'agent' ? 'active' : ''}`}
              onClick={() => setFilter('agent')}
            >
              Agents <span className="tab-count">{agents.length}</span>
            </button>
            <button
              type="button"
              className={`tab-btn ${filter === 'terminal' ? 'active' : ''}`}
              onClick={() => setFilter('terminal')}
            >
              Terminals <span className="tab-count">{terminals.length}</span>
            </button>
          </div>
          <div className="history-search">
            <Search size={13} />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter history…"
              aria-label="Filter session history"
            />
          </div>
        </div>

        {renderHistory()}
      </div>
    </div>
  );
}
