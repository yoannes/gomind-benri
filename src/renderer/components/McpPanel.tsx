// MCP status rows adapted from Bruno Delorence's Chat Panel (MIT, see THIRD_PARTY_NOTICES.md).
import {
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CircleMinus,
  Clock,
  ExternalLink,
  KeyRound,
  LoaderCircle,
  Plug,
  RefreshCw,
  X,
} from 'lucide-react';
import { type Ref, useId, useImperativeHandle, useRef, useState } from 'react';
import type { McpServerStatus } from '../../shared/types';
import type { McpStatusEvents } from './chat-mcp';
import { McpLoginTerminal } from './McpLoginTerminal';
import { useMcpLogin } from './use-mcp-login';
import { useMcpStatus } from './use-mcp-status';
import './mcp-panel.css';

// Problems first, in the order a user can act on them.
const MCP_STATUS = {
  'needs-auth': { rank: 0, label: 'Needs sign-in', icon: KeyRound, className: 'chat-warn' },
  failed: { rank: 1, label: 'Failed', icon: CircleAlert, className: 'chat-failed' },
  pending: { rank: 2, label: 'Pending', icon: Clock, className: 'chat-running' },
  connected: { rank: 4, label: 'Connected', icon: CircleCheck, className: '' },
  disabled: { rank: 5, label: 'Disabled', icon: CircleMinus, className: 'chat-muted' },
} as const;

function mcpStatus(status: string) {
  return Object.hasOwn(MCP_STATUS, status)
    ? MCP_STATUS[status as keyof typeof MCP_STATUS]
    : { rank: 3, label: status, icon: CircleHelp, className: '' };
}

type McpLogin = ReturnType<typeof useMcpLogin>;

function McpFeedback({ login, available }: { login: McpLogin; available: boolean }) {
  const { action } = login;
  if (!action || action.kind === 'terminal') return null;
  if (action.kind === 'login') {
    return <p role="status">Finish signing in to {action.name} in your browser.</p>;
  }
  if (action.kind === 'update') {
    return <p role="status">Reconnecting with the bundled relay…</p>;
  }
  if (action.kind === 'notice') return <p role="status">{action.message}</p>;
  return (
    <>
      <p className="chat-failed" role="alert">
        {action.message}
      </p>
      {action.kind === 'relay-update' && (
        <button type="button" disabled={!available} onClick={() => void login.updateRelay()}>
          Update relay
        </button>
      )}
      {action.kind === 'open-terminal' && (
        <button
          type="button"
          disabled={!available}
          onClick={() => void login.signIn(action.name, 'terminal')}
        >
          Open Claude
        </button>
      )}
    </>
  );
}

function McpServers({
  servers,
  login,
  editable,
  available,
}: {
  servers: McpServerStatus[];
  login: McpLogin;
  editable: boolean;
  available: boolean;
}) {
  const sorted = [...servers].sort(
    (a, b) => mcpStatus(a.status).rank - mcpStatus(b.status).rank || a.name.localeCompare(b.name)
  );
  const connected = servers.filter(({ status }) => status === 'connected').length;
  const needsSignIn = servers.filter(({ status }) => status === 'needs-auth').length;
  const failed = servers.filter(({ status }) => status === 'failed').length;
  return (
    <>
      <p className="mcp-panel-summary" aria-live="polite">
        <span>{connected} connected</span>
        {needsSignIn > 0 && (
          <span className="chat-warn">
            {needsSignIn} {needsSignIn === 1 ? 'needs' : 'need'} sign-in
          </span>
        )}
        {failed > 0 && <span className="chat-failed">{failed} failed</span>}
      </p>
      <ul className="mcp-server-list" aria-label="Server connections">
        {sorted.map(({ name, status, source }) => {
          const { label, icon: Status, className } = mcpStatus(status);
          return (
            <li key={JSON.stringify([source, name])} className={className}>
              <Status size={14} />
              <div className="mcp-server-name">
                <code>{name}</code>
                {source && <small>{source}</small>}
              </div>
              {editable && status === 'needs-auth' ? (
                <McpSignIn name={name} login={login} available={available} />
              ) : (
                <span>{label}</span>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function McpSignIn({
  name,
  login,
  available,
}: {
  name: string;
  login: McpLogin;
  available: boolean;
}) {
  if (login.action?.kind === 'login' && login.action.name === name) {
    return (
      <button type="button" onClick={login.cancel} aria-label={`Cancel sign-in to ${name}`}>
        <LoaderCircle size={12} className="spin" /> Cancel
      </button>
    );
  }
  return (
    <button
      type="button"
      disabled={!available || login.busy}
      aria-label={`Sign in to ${name}`}
      onClick={() => void login.signIn(name)}
    >
      Sign in <ExternalLink size={12} />
    </button>
  );
}

interface Props {
  ref: Ref<McpPanelHandle>;
  projectId: string;
  sessionId: string | null;
  status: McpStatusEvents;
  available: boolean;
  connected: boolean;
  working: boolean;
}

export interface McpPanelHandle {
  open: () => void;
}

function McpPanelContent({
  id,
  projectId,
  sessionId,
  status,
  available,
  check,
}: Pick<Props, 'projectId' | 'sessionId' | 'status' | 'available'> & {
  id: string;
  check: ReturnType<typeof useMcpStatus>;
}) {
  const login = useMcpLogin(projectId, sessionId);
  const servers = status.latest?.servers;
  const stale = (status.command?.index ?? -1) > (status.latest?.index ?? -1);
  const canRefresh = available && !login.busy && !check.checking;
  const canSignIn = canRefresh && !check.error && !stale;
  return (
    <>
      <header className="mcp-panel-header">
        <Plug size={16} />
        <h2>MCP servers</h2>
        {sessionId && (
          <button
            type="button"
            className="mcp-refresh"
            aria-label="Refresh status"
            disabled={!canRefresh}
            onClick={() => {
              login.clearFeedback();
              void check.refresh();
            }}
          >
            <RefreshCw size={13} className={check.checking ? 'spin' : undefined} /> Refresh
          </button>
        )}
        <button
          type="button"
          className="mcp-close"
          aria-label="Close MCP servers"
          popoverTarget={id}
          popoverTargetAction="hide"
        >
          <X size={16} />
        </button>
      </header>
      {servers?.length ? (
        <McpServers servers={servers} login={login} available={canSignIn} editable={!!sessionId} />
      ) : (
        servers && <p className="mcp-panel-empty">No MCP servers configured.</p>
      )}
      <div className="mcp-panel-feedback">
        {check.error && (
          <p className="chat-failed" role="alert">
            {check.error}
          </p>
        )}
        {check.checking && <p role="status">Checking MCP connections…</p>}
        {!check.checking && !check.error && (!servers || stale) && (
          <p role="status">
            {available
              ? 'Refresh to check the current connections.'
              : 'Status is unavailable while the chat is busy or offline.'}
          </p>
        )}
        <McpFeedback login={login} available={canSignIn} />
      </div>
      {login.action?.kind === 'terminal' && (
        <McpLoginTerminal
          projectId={projectId}
          attemptId={login.action.attemptId}
          server={login.action.name}
          ready={login.action.ready}
          terminalRef={login.attachTerminal}
          onClose={login.cancel}
        />
      )}
    </>
  );
}

export function McpPanel({ ref, ...target }: Props) {
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  const refreshOnOpen = useRef(false);
  const [open, setOpen] = useState(false);
  const check = useMcpStatus(target);
  const { projectId, sessionId, status, available } = target;

  useImperativeHandle(ref, () => ({
    open() {
      const element = panel.current;
      if (!element || element.matches(':popover-open')) return;
      refreshOnOpen.current = true;
      element.showPopover();
    },
  }));

  return (
    <>
      <button
        type="button"
        className="mcp-trigger"
        popoverTarget={id}
        aria-label="MCP servers"
        aria-haspopup="dialog"
        title="MCP servers (/mcp)"
      >
        <Plug size={14} /> MCP
      </button>
      <section
        ref={panel}
        id={id}
        popover="auto"
        role="dialog"
        tabIndex={-1}
        aria-label="MCP servers"
        className="mcp-panel"
        onToggle={(event) => {
          const showing = event.newState === 'open';
          const refresh = refreshOnOpen.current;
          refreshOnOpen.current = false;
          setOpen(showing);
          if (!showing) return;
          event.currentTarget.focus({ preventScroll: true });
          if (refresh || !status.latest) void check.refresh();
        }}
      >
        {open && (
          <McpPanelContent
            id={id}
            projectId={projectId}
            sessionId={sessionId}
            status={status}
            available={available}
            check={check}
          />
        )}
      </section>
    </>
  );
}
