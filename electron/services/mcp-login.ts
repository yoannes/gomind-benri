import { randomBytes } from 'node:crypto';
import { hasControlCharacters } from '../../src/shared/control-characters';
import type {
  McpLoginRequest,
  McpLoginResult,
  TerminalInput,
  TerminalInputResult,
} from '../../src/shared/types';
import { LoopbackCallback } from './loopback-auth';

export interface McpLoginTarget extends McpLoginRequest {
  worktreePath: string;
  current: () => boolean;
  confirm: (origin: string) => Promise<boolean>;
  open: (url: string) => Promise<void>;
  output: (data: string) => void;
}

interface Connection {
  callRpc: (message: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  sendCommand: (message: Record<string, unknown>) => boolean;
}

const errors = new Map([
  ['busy', 'Finish the other MCP sign-in for this project first.'],
  ['stale', 'Run /mcp again to check which servers need sign-in.'],
  ['account', 'Check this chat’s account in AI providers, then try again.'],
  [
    'bridge',
    'Could not start sign-in through the shared relay. Check the project connection and Python 3 on the host.',
  ],
  ['cli', 'Claude could not start browser sign-in. Continue in Claude’s /mcp menu.'],
  ['unavailable', 'Check access to the original Claude chat and workspace.'],
  ['timeout', 'MCP sign-in timed out. Run /mcp to check the connection.'],
  ['link', 'Claude did not provide a supported browser link. Continue in Claude’s /mcp menu.'],
  ['port', 'The local sign-in port is busy. Start sign-in again to request another port.'],
  ['browser', 'Could not open your browser for sign-in.'],
  ['canceled', 'Sign-in canceled.'],
  ['unknown', 'Could not confirm sign-in. Run /mcp to check the connection.'],
]);

function failure(code: unknown, mode?: McpLoginRequest['mode']): McpLoginResult {
  const error = typeof code === 'string' && errors.get(code);
  if (code === 'cli' || code === 'link') {
    return mode === 'terminal'
      ? {
          ok: false,
          code: 'failed',
          error: 'Could not open Claude’s terminal on the project server.',
        }
      : { ok: false, code: 'open-terminal', error: error || 'Open Claude to continue sign-in.' };
  }
  return {
    ok: false,
    code: code === 'canceled' || code === 'unavailable' ? code : 'failed',
    error: error || 'Claude could not complete sign-in. Check the server with /mcp.',
  };
}

function httpsLink(raw: unknown) {
  if (
    typeof raw !== 'string' ||
    raw.length > 16384 ||
    hasControlCharacters(raw) ||
    !/^https:\/\/[^\s/?#\\][^\s\\]*$/i.test(raw) ||
    !URL.canParse(raw)
  )
    return null;
  const url = new URL(raw);
  return url.username || url.password ? null : url;
}

export function mcpAuthorization(raw: unknown) {
  const url = httpsLink(raw);
  if (!url || url.hash) return null;
  const query = url.searchParams;
  // Claude.ai connectors may finish entirely in Claude's browser UI.
  if (url.origin === 'https://claude.ai' && !query.has('redirect_uri')) {
    return { url, callback: null };
  }
  const redirect = query.get('redirect_uri') ?? '';
  const match = /^http:\/\/(localhost|127\.0\.0\.1):([1-9]\d{3,4})\/callback$/.exec(redirect);
  const state = query.get('state') ?? '';
  const unique = [
    'redirect_uri',
    'state',
    'code_challenge',
    'code_challenge_method',
    'response_type',
  ];
  if (
    !match ||
    !unique.every((key) => query.getAll(key).length === 1) ||
    !/^[a-zA-Z0-9_-]{16,256}$/.test(state) ||
    query.get('response_type') !== 'code' ||
    !/^[a-zA-Z0-9_-]{43}$/.test(query.get('code_challenge') ?? '') ||
    query.get('code_challenge_method') !== 'S256'
  )
    return null;
  const port = Number(match[2]);
  if (port < 1024 || port > 65535) return null;
  const hostname = match[1] === 'localhost' ? ('localhost' as const) : ('127.0.0.1' as const);
  return { url, callback: { hostname, port, state, redirect } };
}

// One login per live relay connection. The long-running RPC settles only when
// the CLI exits. Its private URL event never enters the inspector or renderer.
export class McpLogin {
  private readonly loginId = randomBytes(16).toString('hex');
  private listener?: LoopbackCallback;
  private receivedLink = false;
  private openingTerminalLink = false;
  private stopped?: string;

  private readonly relay: Connection;
  readonly target: McpLoginTarget;
  private readonly ownerUserId: string;

  constructor(relay: Connection, target: McpLoginTarget, ownerUserId: string) {
    this.relay = relay;
    this.target = target;
    this.ownerUserId = ownerUserId;
  }

  private control(type: 'mcp_login_cancel' | 'mcp_login_input', redirect?: string) {
    return this.relay.sendCommand({
      type,
      loginId: this.loginId,
      ownerUserId: this.ownerUserId,
      redirect,
    });
  }

  cancel(reason = 'canceled') {
    if (this.stopped) return;
    this.stopped = reason;
    this.listener?.close();
    this.control('mcp_login_cancel');
  }

  private current() {
    if (!this.target.current()) this.cancel('unavailable');
    return !this.stopped;
  }

  async run(): Promise<McpLoginResult> {
    const { sessionId, worktreePath, server, mode } = this.target;
    try {
      if (!this.current()) return failure('unavailable');
      const result = await this.relay.callRpc(
        {
          type: 'mcp_login_start',
          loginId: this.loginId,
          ownerUserId: this.ownerUserId,
          sessionId,
          worktreePath,
          server,
          mode,
        },
        310_000
      );
      if (!this.current()) return failure(this.stopped, mode);
      const code = result && typeof result === 'object' && 'code' in result ? result.code : null;
      return code === 'completed' ? { ok: true } : failure(code, mode);
    } catch {
      this.cancel('unknown');
      return failure(this.stopped);
    } finally {
      this.stopped ??= 'finished';
      this.listener?.close();
    }
  }

  receive(event: Record<string, unknown>) {
    if (event.loginId !== this.loginId || !this.current()) return;
    if (this.target.mode === 'terminal') {
      if (
        event.type === 'mcp_login_output' &&
        typeof event.data === 'string' &&
        event.data.length <= 16_384
      )
        this.target.output(event.data);
      return;
    }
    if (event.type === 'mcp_login_url') void this.authorize(event.url);
  }

  input(input: TerminalInput): TerminalInputResult {
    if (
      this.target.mode === 'terminal' &&
      this.current() &&
      this.relay.sendCommand({
        type: 'mcp_login_input',
        loginId: this.loginId,
        ownerUserId: this.ownerUserId,
        input,
      })
    )
      return { ok: true };
    return { ok: false, error: 'Claude’s terminal is no longer connected.' };
  }

  async openTerminalLink(raw: unknown): Promise<TerminalInputResult> {
    if (this.target.mode !== 'terminal' || !this.current()) {
      return { ok: false, error: 'Claude’s terminal is no longer connected.' };
    }
    const link = httpsLink(raw);
    if (!link) return { ok: false, error: 'Choose an HTTPS sign-in link from Claude.' };
    if (this.openingTerminalLink)
      return { ok: false, error: 'The browser prompt is already open.' };
    this.openingTerminalLink = true;
    try {
      if ((await this.target.confirm(link.origin)) && this.current()) {
        await this.target.open(link.href);
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'Could not open your browser for sign-in.' };
    } finally {
      this.openingTerminalLink = false;
    }
  }

  private async authorize(raw: unknown) {
    if (this.receivedLink || !this.current()) return;
    this.receivedLink = true;
    const link = mcpAuthorization(raw);
    if (!link) return this.cancel('link');
    try {
      if (!(await this.target.confirm(link.url.origin))) return this.cancel();
      if (!this.current()) return;
      const { callback } = link;
      if (!callback) {
        await this.target.open(link.url.href);
        return;
      }
      const listener = new LoopbackCallback(callback.hostname, [callback.port], '/callback');
      this.listener = listener;
      if ((await listener.listen()) !== callback.redirect) return this.cancel('port');
      if (!this.current()) return;
      const waiting = listener.wait(callback.state);
      await this.target.open(link.url.href);
      const response = await waiting;
      if (!this.current()) return;
      if (!response) return this.cancel('failed');
      const query = new URLSearchParams({ code: response.code, state: response.state });
      const redirect = `${callback.redirect}?${query.toString()}`;
      if (redirect.length > 2048 || !this.control('mcp_login_input', redirect))
        this.cancel('unknown');
    } catch {
      this.cancel('browser');
    }
  }
}
