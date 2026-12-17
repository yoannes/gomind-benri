import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockFact {
  subject: string;
  predicate: string;
  object: string;
  ref: string;
  collection: string;
}

export interface MockGomindUser {
  sub: string;
  name: string;
  email: string;
}

export interface MockGomindServer {
  readonly baseUrl: string;
  readonly mcpUrl: string;
  readonly user: MockGomindUser;
  facts(): readonly MockFact[];
  requests(): readonly string[];
  close(): Promise<void>;
}

interface PendingAuth {
  readonly codeChallenge: string;
  readonly clientId: string;
  readonly redirectUri: string;
}

interface MockState {
  readonly collection: string;
  readonly user: MockGomindUser;
  readonly store: MockFact[];
  readonly authCodes: Map<string, PendingAuth>;
  readonly accessTokens: Set<string>;
  readonly sessionId: string;
  baseUrl: string;
  nextRef(): string;
}

function sha256Base64Url(input: string): string {
  return crypto.createHash('sha256').update(input, 'ascii').digest('base64url');
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>
): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function extractPredicates(args: Record<string, unknown>): string[] {
  if (Array.isArray(args.predicates)) {
    return args.predicates.filter((p): p is string => typeof p === 'string');
  }
  return typeof args.predicate === 'string' ? [args.predicate] : [];
}

function matchFact(fact: MockFact, args: Record<string, unknown>): boolean {
  const collection = typeof args.collection === 'string' ? args.collection : '';
  if (collection && fact.collection !== collection) return false;
  const query = typeof args.query === 'string' ? args.query : '';
  if (query && fact.subject !== query) return false;
  const entityType = typeof args.entity_type === 'string' ? args.entity_type : '';
  if (entityType && !fact.subject.startsWith(`${entityType}:`)) return false;
  const predicates = extractPredicates(args);
  return predicates.length === 0 || predicates.includes(fact.predicate);
}

function updateFact(state: MockState, args: Record<string, unknown>): { ok: true; ref: string } {
  const subject = String(args.subject ?? '');
  const predicate = String(args.predicate ?? '');
  const ifObject = typeof args.if_object === 'string' ? args.if_object : null;
  const found = state.store.find((f) => f.subject === subject && f.predicate === predicate);
  if (!found) throw new Error('Fact not found');
  if (ifObject !== null && found.object !== ifObject) throw new Error('Optimistic lock failed');
  found.object = String(args.new_object ?? '');
  found.ref = state.nextRef();
  return { ok: true, ref: found.ref };
}

function rememberFact(state: MockState, args: Record<string, unknown>): { ok: true; ref: string } {
  const fact: MockFact = {
    subject: String(args.subject ?? ''),
    predicate: String(args.predicate ?? ''),
    object: String(args.object ?? ''),
    collection: String(args.collection ?? state.collection),
    ref: state.nextRef(),
  };
  state.store.push(fact);
  return { ok: true, ref: fact.ref };
}

function handleMcpTool(state: MockState, name: string, args: Record<string, unknown>): unknown {
  if (name === 'list_collections') {
    return {
      collections: [
        {
          code: state.collection,
          name: 'E2E Tasks',
          description: 'Synthetic board',
          mode: 'flexible',
          current: true,
        },
      ],
    };
  }
  if (name === 'recall') {
    const offset = typeof args.offset === 'number' ? args.offset : 0;
    const limit = typeof args.limit === 'number' ? args.limit : 100;
    return { facts: state.store.filter((f) => matchFact(f, args)).slice(offset, offset + limit) };
  }
  if (name === 'update') return updateFact(state, args);
  if (name === 'remember') return rememberFact(state, args);
  throw new Error(`Unsupported mock MCP tool: ${name}`);
}

async function handleOauthRoute(
  state: MockState,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  if (method === 'GET' && url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
    sendJson(res, 200, {
      resource: `${state.baseUrl}/mcp`,
      authorization_servers: [state.baseUrl],
      scopes_supported: ['mcp:tools'],
    });
    return true;
  }
  if (method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
    sendJson(res, 200, {
      issuer: state.baseUrl,
      authorization_endpoint: `${state.baseUrl}/oauth/authorize`,
      token_endpoint: `${state.baseUrl}/oauth/token`,
      registration_endpoint: `${state.baseUrl}/oauth/register`,
      revocation_endpoint: `${state.baseUrl}/oauth/revoke`,
      userinfo_endpoint: `${state.baseUrl}/oauth/userinfo`,
      scopes_supported: ['mcp:tools'],
    });
    return true;
  }
  if (method === 'POST' && url.pathname === '/oauth/register') {
    sendJson(res, 201, { client_id: 'benri-e2e-client' });
    return true;
  }
  if (method === 'GET' && url.pathname === '/oauth/authorize') {
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    const stateParam = url.searchParams.get('state') ?? '';
    const code = `code-${crypto.randomUUID()}`;
    state.authCodes.set(code, {
      codeChallenge: url.searchParams.get('code_challenge') ?? '',
      clientId: url.searchParams.get('client_id') ?? '',
      redirectUri,
    });
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', stateParam);
    res.writeHead(302, { location: target.toString() });
    res.end();
    return true;
  }
  return handleOauthTokenRoutes(state, method, url.pathname, req, res);
}

async function handleTokenExchange(
  state: MockState,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const params = new URLSearchParams(await readBody(req));
  const code = params.get('code') ?? '';
  const verifier = params.get('code_verifier') ?? '';
  const pending = state.authCodes.get(code);
  if (!pending || sha256Base64Url(verifier) !== pending.codeChallenge) {
    sendJson(res, 400, { error: 'invalid_grant' });
    return;
  }
  state.authCodes.delete(code);
  const token = `tok-${crypto.randomUUID()}`;
  state.accessTokens.add(token);
  sendJson(res, 200, {
    access_token: token,
    token_type: 'Bearer',
    expires_in: 3600,
    scope: 'mcp:tools',
  });
}

async function handleOauthTokenRoutes(
  state: MockState,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  if (method === 'POST' && pathname === '/oauth/token') {
    await handleTokenExchange(state, req, res);
    return true;
  }
  if (method === 'POST' && pathname === '/oauth/revoke') {
    const params = new URLSearchParams(await readBody(req));
    state.accessTokens.delete(params.get('token') ?? '');
    sendJson(res, 200, { revoked: true });
    return true;
  }
  if (method === 'GET' && pathname === '/oauth/userinfo') {
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!state.accessTokens.has(token)) sendJson(res, 401, { error: 'unauthorized' });
    else sendJson(res, 200, state.user);
    return true;
  }
  return false;
}

async function handleMcpRoute(
  state: MockState,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!state.accessTokens.has(token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  const rpc = JSON.parse(await readBody(req)) as {
    id?: number | string;
    method?: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  };
  if (rpc.method === 'initialize') {
    sendJson(
      res,
      200,
      {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          protocolVersion: '2025-03-26',
          serverInfo: { name: 'gomind-e2e-mock', version: '1.0.0' },
          capabilities: { tools: {} },
        },
      },
      { 'mcp-session-id': state.sessionId }
    );
    return;
  }
  if (rpc.method === 'notifications/initialized') {
    res.writeHead(202);
    res.end();
    return;
  }
  if (rpc.method === 'tools/list') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        tools: ['list_collections', 'recall', 'update', 'remember'].map((name) => ({ name })),
      },
    });
    return;
  }
  if (rpc.method === 'tools/call') {
    handleMcpToolCall(state, rpc.id, rpc.params?.name ?? '', rpc.params?.arguments ?? {}, res);
    return;
  }
  sendJson(res, 404, { error: 'not_found' });
}

function handleMcpToolCall(
  state: MockState,
  id: number | string | undefined,
  name: string,
  args: Record<string, unknown>,
  res: ServerResponse
): void {
  try {
    const payload = handleMcpTool(state, name, args);
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
    });
  } catch (err) {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

export async function startMockGomindServer(options?: {
  collection?: string;
  initialFacts?: Omit<MockFact, 'ref' | 'collection'>[];
  user?: MockGomindUser;
}): Promise<MockGomindServer> {
  const collection = options?.collection ?? 'e2e-tasks';
  const user: MockGomindUser = options?.user ?? {
    sub: 'e2e-user-1',
    name: 'E2E Maintainer',
    email: 'e2e@example.test',
  };
  let refCounter = 1;
  const nextRef = () => `ref-${refCounter++}`;
  const state: MockState = {
    collection,
    user,
    store: (options?.initialFacts ?? []).map((f) => ({ ...f, collection, ref: nextRef() })),
    authCodes: new Map(),
    accessTokens: new Set(),
    sessionId: `mcp-session-${crypto.randomUUID()}`,
    baseUrl: '',
    nextRef,
  };
  const requestLog: string[] = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', state.baseUrl || 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    requestLog.push(`${method} ${url.pathname}`);
    if (await handleOauthRoute(state, method, url, req, res)) return;
    if (method === 'POST' && (url.pathname === '/mcp' || url.pathname === '/')) {
      await handleMcpRoute(state, req, res);
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  state.baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl: state.baseUrl,
    mcpUrl: `${state.baseUrl}/mcp`,
    user,
    facts: () => [...state.store],
    requests: () => [...requestLog],
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
