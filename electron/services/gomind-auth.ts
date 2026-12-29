import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { decode as decodeToon } from '@toon-format/toon';
import type { GomindAuthStatus, GomindUserInfo } from '../../src/shared/types';

const DEFAULT_GOMIND_MCP_URL = 'https://mcp.gominddb.com';
const CLIENT_DOCUMENT_TIMEOUT_MS = 5_000;

interface OAuthProtectedResourceMeta {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

interface OAuthAuthorizationServerMeta {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  userinfo_endpoint?: string;
  scopes_supported?: string[];
  client_id_metadata_document_supported?: boolean;
}

interface OAuthClient {
  clientId: string;
  clientSecret: string | null;
}

interface StoredSecretTokens {
  accessToken: string;
  refreshToken: string | null;
  clientSecret: string | null;
}

interface ProjectAuthMetadata {
  mcpUrl: string;
  collection: string | null;
  clientId: string;
  resource: string;
  tokenEndpoint: string;
  revocationEndpoint: string | null;
  userinfoEndpoint?: string | null;
  user?: GomindUserInfo | null;
  expiresAt: string | null;
  scopes: string[];
  hasRefreshToken: boolean;
  serverName: string | null;
  serverVersion: string | null;
  tools: string[];
  lastVerifiedAt: string | null;
  tokenUpdatedAt?: string | null;
}

type ProjectAuthRecord = ProjectAuthMetadata & {
  credentials: { encryptedTokens: string } | { sessionTokens: StoredSecretTokens };
};

export interface SecretCipher {
  encrypt: (plain: string) => Promise<string | null>;
  decrypt: (data: string) => Promise<string>;
}

export interface RelayGomindCredentials {
  mcpUrl: string;
  resource: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string | null;
  accessToken: string;
  refreshToken: string | null;
  expiresAtSecs: number | null;
  updatedAt: number;
}

export interface RelaySyncedAuth {
  mcpUrl: string;
  clientId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAtSecs: number | null;
  updatedAt: number;
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function normalizeMcpUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  const base = trimmed || DEFAULT_GOMIND_MCP_URL;
  return base.replace(/\/+$/, '');
}

function canonicalMcpUrl(raw: string): string {
  const normalized = normalizeMcpUrl(raw);
  try {
    const parsed = new URL(normalized);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return normalized.toLowerCase();
  }
}

function sameMcpUrl(a: string, b: string): boolean {
  return canonicalMcpUrl(a) === canonicalMcpUrl(b);
}

/**
 * Parses either plain `application/json` or MCP Streamable HTTP `text/event-stream` SSE payloads.
 */
export function parseMcpResponseBody(rawText: string, contentType: string | null): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const isSse = (contentType ?? '').toLowerCase().includes('text/event-stream');
  if (!isSse && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    return JSON.parse(trimmed);
  }

  return parseEventStream(trimmed);
}

function parseEventStream(trimmed: string) {
  // Extract the last valid JSON-RPC `data:` payload from SSE stream
  let lastJson: unknown = null;
  const events = trimmed.split(/\r?\n\r?\n/);
  for (const ev of events) {
    const dataLines = ev
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') continue;
    try {
      const parsed = JSON.parse(joined) as Record<string, unknown>;
      lastJson = parsed;
      if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
        return parsed;
      }
    } catch {
      // skip non-JSON SSE event
    }
  }

  if (lastJson !== null) return lastJson;
  return JSON.parse(trimmed);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const errJson = JSON.parse(text) as Record<string, unknown>;
      detail =
        (typeof errJson.error_description === 'string' && errJson.error_description) ||
        (typeof errJson.message === 'string' && errJson.message) ||
        (typeof errJson.error === 'string' && errJson.error) ||
        detail;
    } catch {
      // keep raw text
    }
    throw new Error(`HTTP ${res.status} from ${url}: ${detail}`);
  }
  return JSON.parse(text) as T;
}

async function discoverProtectedResource(parsedUrl: URL) {
  const { origin } = parsedUrl;
  const prCandidates = [
    `${origin}/.well-known/oauth-protected-resource${parsedUrl.pathname === '/' ? '' : parsedUrl.pathname}`,
    `${origin}/.well-known/oauth-protected-resource`,
  ];

  for (const candidate of Array.from(new Set(prCandidates))) {
    try {
      const protectedMeta = await fetchJson<OAuthProtectedResourceMeta>(candidate, {
        headers: { Accept: 'application/json' },
      });
      if (protectedMeta) return protectedMeta;
    } catch {
      // try next
    }
  }
  return null;
}

async function requestToken(
  endpoint: string,
  body: URLSearchParams,
  clientSecret: string | null | undefined
) {
  if (clientSecret) {
    body.set('client_secret', clientSecret);
  }

  const tokenRes = await fetchJson<Record<string, unknown>>(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });
  const expiresIn =
    typeof tokenRes.expires_in === 'number' && Number.isFinite(tokenRes.expires_in)
      ? tokenRes.expires_in
      : null;
  return {
    accessToken: typeof tokenRes.access_token === 'string' ? tokenRes.access_token : null,
    refreshToken: typeof tokenRes.refresh_token === 'string' ? tokenRes.refresh_token : null,
    expiresIn,
    scope: tokenRes.scope,
  };
}

async function parseToolResponse<T>(toolName: string, res: Response) {
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`MCP ${toolName} failed (HTTP ${res.status}): ${text.slice(0, 240)}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }

  const body = parseMcpResponseBody(text, res.headers.get('content-type')) as Record<
    string,
    unknown
  > | null;
  if (body?.error) {
    const errObj = body.error as Record<string, unknown>;
    throw new Error(
      `MCP ${toolName} error: ${typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj)}`
    );
  }

  const result = (body?.result as Record<string, unknown> | undefined) ?? {};
  const content = Array.isArray(result.content) ? result.content : [];
  const textPart = content.find(
    (c) => c && typeof c === 'object' && (c as Record<string, unknown>).type === 'text'
  ) as Record<string, unknown> | undefined;
  const rawText = typeof textPart?.text === 'string' ? textPart.text : '';
  if (result.isError) {
    throw new Error(rawText || `MCP tool ${toolName} returned an error`);
  }
  return { rawText, parsed: parseToolPayload(rawText) as T };
}

async function resolveUserInfoEndpoint(existing: ProjectAuthRecord) {
  if (existing.userinfoEndpoint) return existing.userinfoEndpoint;
  try {
    const meta = await discoverOAuthMetadata(existing.mcpUrl);
    return deriveUserInfoEndpoint(
      meta.authServer.token_endpoint,
      meta.authServer.userinfo_endpoint
    );
  } catch {
    return deriveUserInfoEndpoint(existing.tokenEndpoint);
  }
}

async function discoverOAuthMetadata(mcpUrl: string): Promise<{
  resource: string;
  authServer: OAuthAuthorizationServerMeta;
  scopes: string[];
}> {
  const normalized = normalizeMcpUrl(mcpUrl);
  const parsedUrl = new URL(normalized);
  const origin = parsedUrl.origin;

  const protectedMeta = await discoverProtectedResource(parsedUrl);

  const resource = protectedMeta?.resource ?? normalized;
  const authIssuer = (protectedMeta?.authorization_servers?.[0] ?? origin).replace(/\/+$/, '');

  let authServer: OAuthAuthorizationServerMeta | null = null;
  const asCandidates = [
    `${authIssuer}/.well-known/oauth-authorization-server`,
    `${origin}/.well-known/oauth-authorization-server`,
  ];

  let lastErr: unknown = null;
  for (const candidate of Array.from(new Set(asCandidates))) {
    try {
      const meta = await fetchJson<OAuthAuthorizationServerMeta>(candidate, {
        headers: { Accept: 'application/json' },
      });
      if (meta?.authorization_endpoint && meta?.token_endpoint) {
        authServer = meta;
        break;
      }
    } catch (err) {
      lastErr = err;
    }
  }

  if (!authServer) {
    throw new Error(
      `Could not discover OAuth metadata for ${normalized}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
    );
  }

  const scopes = protectedMeta?.scopes_supported?.length
    ? protectedMeta.scopes_supported
    : (authServer.scopes_supported ?? []);

  return { resource, authServer, scopes };
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\/\S+$/i.test(value) && URL.canParse(value);
}

/** Reads the client ID from the untrusted text of a client metadata document. */
export function parseClientDocumentId(body: string): string | null {
  try {
    const clientId: unknown = (JSON.parse(body) as { client_id?: unknown } | null)?.client_id;
    return isHttpUrl(clientId) ? clientId : null;
  } catch {
    return null;
  }
}

/**
 * Asks the authorization server for the client ID it reserves for Benri. Null
 * means the server has none, so Benri registers instead. An unreachable server
 * fails the sign-in: registering then would leave the connection without the
 * Benri price until the next sign-in.
 */
async function fetchFixedClientId(
  authServer: OAuthAuthorizationServerMeta,
  signal: AbortSignal
): Promise<string | null> {
  if (authServer.client_id_metadata_document_supported !== true) return null;
  const issuer = isHttpUrl(authServer.issuer)
    ? authServer.issuer.replace(/\/+$/, '')
    : new URL(authServer.token_endpoint).origin;
  let status: number;
  let body: string;
  try {
    const res = await fetch(`${issuer}/oauth/clients/benri.json`, {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(CLIENT_DOCUMENT_TIMEOUT_MS)]),
    });
    status = res.status;
    body = await res.text();
  } catch (err) {
    signal.throwIfAborted();
    throw new Error('Could not reach GoMind to sign in. Try again.', { cause: err });
  }
  if (status >= 500) throw new Error(`GoMind sign-in is unavailable (HTTP ${status}). Try again.`);
  return status === 200 ? parseClientDocumentId(body) : null;
}

async function resolveOAuthClient(
  authServer: OAuthAuthorizationServerMeta,
  request: { mcpUrl: string; redirectUri: string; projectName?: string; signal: AbortSignal }
): Promise<OAuthClient> {
  const fixedClientId = await fetchFixedClientId(authServer, request.signal);
  if (fixedClientId) return { clientId: fixedClientId, clientSecret: null };
  if (!authServer.registration_endpoint) {
    throw new Error(
      `OAuth server for ${request.mcpUrl} does not advertise a registration_endpoint`
    );
  }
  return registerOAuthClient(
    authServer.registration_endpoint,
    request.redirectUri,
    request.signal,
    request.projectName
  );
}

async function registerOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  signal: AbortSignal,
  projectName?: string
): Promise<OAuthClient> {
  const res = await fetchJson<Record<string, unknown>>(registrationEndpoint, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_name: projectName ? `Benri (${projectName})` : 'Benri',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });

  const clientId = typeof res.client_id === 'string' ? res.client_id : null;
  if (!clientId) {
    throw new Error('OAuth dynamic client registration did not return a client_id');
  }
  const clientSecret = typeof res.client_secret === 'string' ? res.client_secret : null;
  return { clientId, clientSecret };
}

function renderCallbackHtml(ok: boolean, title: string, detail: string): string {
  const accent = ok ? '#34d399' : '#f87171';
  const safeTitle = title.replace(/[<>&"]/g, '');
  const safeDetail = detail.replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Benri — Gomind Auth</title>
  <style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
           background: #0b0e14; color: #e8edf7; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
    .card { max-width: 440px; padding: 28px 32px; border-radius: 12px; background: #131926;
            border: 1px solid #232d42; text-align: center; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
    .dot { width: 14px; height: 14px; border-radius: 50%; background: ${accent}; margin: 0 auto 14px; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0; font-size: 13px; color: #98a6bf; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <div class="dot"></div>
    <h1>${safeTitle}</h1>
    <p>${safeDetail}</p>
  </div>
</body>
</html>`;
}

export function deriveUserInfoEndpoint(
  tokenEndpoint: string,
  explicit?: string | null
): string | null {
  const trimmed = (explicit ?? '').trim();
  if (trimmed) return trimmed;
  try {
    return new URL('/oauth/userinfo', tokenEndpoint).toString();
  } catch {
    return null;
  }
}

async function fetchGomindUserInfo(
  userinfoEndpoint: string,
  accessToken: string
): Promise<GomindUserInfo> {
  const res = await fetch(userinfoEndpoint, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 240);
    try {
      const errJson = JSON.parse(text) as Record<string, unknown>;
      detail =
        (typeof errJson.error_description === 'string' && errJson.error_description) ||
        (typeof errJson.message === 'string' && errJson.message) ||
        (typeof errJson.error === 'string' && errJson.error) ||
        detail;
    } catch {
      // keep raw text
    }
    const err = new Error(`Gomind userinfo failed (HTTP ${res.status}): ${detail}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }

  const parsed = JSON.parse(text) as Record<string, unknown>;
  const sub = typeof parsed.sub === 'string' ? parsed.sub.trim() : '';
  if (!sub) {
    throw new Error('Gomind userinfo response did not include a user subject (`sub`).');
  }
  return {
    id: sub,
    email: typeof parsed.email === 'string' ? parsed.email.trim() : '',
    name: typeof parsed.name === 'string' ? parsed.name.trim() : '',
    orgId: typeof parsed.org_id === 'string' && parsed.org_id.trim() ? parsed.org_id.trim() : null,
    orgName:
      typeof parsed.org_name === 'string' && parsed.org_name.trim() ? parsed.org_name.trim() : null,
  };
}

async function probeMcpServer(
  mcpUrl: string,
  accessToken: string
): Promise<{
  serverName: string | null;
  serverVersion: string | null;
  tools: string[];
}> {
  const normalized = normalizeMcpUrl(mcpUrl);
  const baseHeaders: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };

  // 1. MCP initialize
  const initRes = await fetch(normalized, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'benri', version: '0.1.0' },
      },
    }),
  });

  const initText = await initRes.text();
  if (!initRes.ok) {
    throw new Error(`MCP initialize failed (HTTP ${initRes.status}): ${initText.slice(0, 200)}`);
  }

  const sessionId = initRes.headers.get('mcp-session-id');
  const initParsed = parseMcpResponseBody(initText, initRes.headers.get('content-type')) as Record<
    string,
    unknown
  > | null;

  if (initParsed && typeof initParsed === 'object' && 'error' in initParsed && initParsed.error) {
    const errObj = initParsed.error as Record<string, unknown>;
    throw new Error(
      `MCP initialize error: ${typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj)}`
    );
  }

  const initResult = (initParsed?.result as Record<string, unknown> | undefined) ?? {};
  const serverInfo = (initResult.serverInfo as Record<string, unknown> | undefined) ?? {};
  const serverName = typeof serverInfo.name === 'string' ? serverInfo.name : null;
  const serverVersion = typeof serverInfo.version === 'string' ? serverInfo.version : null;

  const sessionHeaders: Record<string, string> = sessionId
    ? { ...baseHeaders, 'Mcp-Session-Id': sessionId }
    : baseHeaders;

  // 2. notifications/initialized (best-effort per MCP spec)
  try {
    await fetch(normalized, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    });
  } catch {
    // ignore
  }

  // 3. tools/list
  const toolsRes = await fetch(normalized, {
    method: 'POST',
    headers: sessionHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }),
  });

  const toolsText = await toolsRes.text();
  if (!toolsRes.ok) {
    throw new Error(`MCP tools/list failed (HTTP ${toolsRes.status}): ${toolsText.slice(0, 200)}`);
  }

  const toolsParsed = parseMcpResponseBody(
    toolsText,
    toolsRes.headers.get('content-type')
  ) as Record<string, unknown> | null;
  const toolsResult = (toolsParsed?.result as Record<string, unknown> | undefined) ?? {};
  const rawTools = Array.isArray(toolsResult.tools) ? toolsResult.tools : [];
  const tools = rawTools
    .map((t) => (t && typeof t === 'object' ? (t as Record<string, unknown>).name : null))
    .filter((n): n is string => typeof n === 'string');

  return { serverName, serverVersion, tools };
}

interface PendingFlow {
  cancel: () => void;
}

export function parseToolPayload(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // fall through to TOON decode
    }
  }
  try {
    return decodeToon(trimmed);
  } catch {
    try {
      return decodeToon(trimmed, { strict: false });
    } catch {
      return trimmed;
    }
  }
}

export class GomindAuthService {
  readonly ready: Promise<void>;
  private readonly filePath: string;
  private readonly records: Record<string, ProjectAuthRecord> = Object.create(null);
  private readonly pendingFlows = new Map<string, PendingFlow>();
  private readonly mcpSessions = new Map<string, { mcpUrl: string; sessionId: string | null }>();
  private readonly userInfoInflight = new Map<string, Promise<GomindUserInfo | null>>();
  private readonly refreshInflight = new Map<
    string,
    Promise<{ record: ProjectAuthRecord; accessToken: string }>
  >();
  private readonly tokenUpdatedAt = new Map<string, number>();
  private rpcSeq = 10;

  private readonly openBrowser: (url: string) => Promise<void>;
  private readonly cipher?: SecretCipher;
  private readonly onStatusChange?: (projectId: string, status: GomindAuthStatus) => void;
  private readonly onTokensUpdated?: (projectId: string) => void;
  private pullRelayAuth?: (
    projectId: string,
    mcpUrl: string,
    clientId: string
  ) => Promise<RelaySyncedAuth | null>;

  constructor(
    storageDir: string,
    openBrowser: (url: string) => Promise<void>,
    cipher?: SecretCipher,
    onStatusChange?: GomindAuthService['onStatusChange'],
    onTokensUpdated?: GomindAuthService['onTokensUpdated']
  ) {
    this.openBrowser = openBrowser;
    this.cipher = cipher;
    this.onStatusChange = onStatusChange;
    this.onTokensUpdated = onTokensUpdated;
    this.filePath = path.join(storageDir, 'gomind-auth.json');
    this.ready = this.load();
  }

  setRelayAuthPuller(puller: GomindAuthService['pullRelayAuth']): void {
    this.pullRelayAuth = puller;
  }

  private emitStatus(projectId: string, status: GomindAuthStatus): void {
    this.onStatusChange?.(projectId, status);
  }

  private async load(): Promise<void> {
    // A previous version may have left an interrupted plaintext write behind.
    fs.rmSync(`${this.filePath}.tmp`, { force: true });
    if (!fs.existsSync(this.filePath)) return;

    type LegacyRecord = ProjectAuthMetadata & {
      encryptedTokens?: string;
      plainTokens?: StoredSecretTokens;
    };
    const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Record<
      string,
      LegacyRecord
    >;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

    let migrate = false;
    for (const [id, stored] of Object.entries(parsed)) {
      if (!stored || typeof stored !== 'object') continue;
      const { encryptedTokens, plainTokens, ...metadata } = stored;
      if ('plainTokens' in stored) migrate = true;
      if (typeof encryptedTokens === 'string' && encryptedTokens) {
        this.records[id] = { ...metadata, credentials: { encryptedTokens } };
      } else if (plainTokens?.accessToken) {
        this.records[id] = { ...metadata, credentials: await this.encodeSecrets(plainTokens) };
      }
    }
    if (migrate) this.save();
  }

  private save(): void {
    // Exclude the entire session-only record so a restart never restores a
    // signed-in account without credentials. Keep the existing encrypted format.
    const persisted: Record<string, ProjectAuthMetadata & { encryptedTokens: string }> =
      Object.create(null);
    for (const [id, { credentials, ...metadata }] of Object.entries(this.records)) {
      if ('encryptedTokens' in credentials) {
        persisted[id] = { ...metadata, encryptedTokens: credentials.encryptedTokens };
      }
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  private async encodeSecrets(
    tokens: StoredSecretTokens
  ): Promise<ProjectAuthRecord['credentials']> {
    try {
      const encryptedTokens = await this.cipher?.encrypt(JSON.stringify(tokens));
      if (encryptedTokens) return { encryptedTokens };
    } catch {
      // The OS keychain can lock between the availability check and encryption.
    }
    return { sessionTokens: tokens };
  }

  private async decodeSecrets(rec: ProjectAuthRecord): Promise<StoredSecretTokens | null> {
    if ('sessionTokens' in rec.credentials) return rec.credentials.sessionTokens;
    if (!this.cipher) return null;
    try {
      const plain = await this.cipher.decrypt(rec.credentials.encryptedTokens);
      return JSON.parse(plain) as StoredSecretTokens;
    } catch {
      return null;
    }
  }

  private toStatus(
    rec: ProjectAuthRecord | undefined,
    fallbackMcpUrl = DEFAULT_GOMIND_MCP_URL,
    error: string | null = null
  ): GomindAuthStatus {
    if (!rec) {
      return {
        connected: false,
        sessionOnly: false,
        mcpUrl: fallbackMcpUrl,
        collection: null,
        clientId: null,
        user: null,
        expiresAt: null,
        hasRefreshToken: false,
        scopes: [],
        serverName: null,
        serverVersion: null,
        toolCount: null,
        tools: [],
        lastVerifiedAt: null,
        error,
      };
    }

    return {
      connected: true,
      sessionOnly: 'sessionTokens' in rec.credentials,
      mcpUrl: rec.mcpUrl,
      collection: rec.collection,
      clientId: rec.clientId,
      user: rec.user ?? null,
      expiresAt: rec.expiresAt,
      hasRefreshToken: rec.hasRefreshToken,
      scopes: rec.scopes,
      serverName: rec.serverName,
      serverVersion: rec.serverVersion,
      toolCount: rec.tools.length,
      tools: rec.tools,
      lastVerifiedAt: rec.lastVerifiedAt,
      error,
    };
  }

  getStatus(projectId: string, fallbackMcpUrl?: string): GomindAuthStatus {
    return this.toStatus(this.records[projectId], normalizeMcpUrl(fallbackMcpUrl));
  }

  getOwnerUser(projectId: string): GomindUserInfo | null {
    return this.records[projectId]?.user ?? null;
  }

  getAllStatuses(): Record<string, GomindAuthStatus> {
    const out: Record<string, GomindAuthStatus> = {};
    for (const [projectId, rec] of Object.entries(this.records)) {
      out[projectId] = this.toStatus(rec);
    }
    return out;
  }

  cancelConnect(projectId: string): void {
    const pending = this.pendingFlows.get(projectId);
    if (pending) {
      this.pendingFlows.delete(projectId);
      pending.cancel();
    }
  }

  async connect(params: {
    projectId: string;
    projectName?: string;
    mcpUrl: string;
    collection?: string;
  }): Promise<GomindAuthStatus> {
    const mcpUrl = normalizeMcpUrl(params.mcpUrl);
    const collection = params.collection?.trim() || null;

    // Cancel any previous in-flight flow for this project
    this.cancelConnect(params.projectId);

    const { resource, authServer, scopes } = await discoverOAuthMetadata(mcpUrl);

    const { codeVerifier, codeChallenge } = generatePkcePair();
    const state = crypto.randomBytes(24).toString('base64url');
    const clientLookup = new AbortController();

    // Start ephemeral localhost callback server on 127.0.0.1:0
    let server: http.Server | null = null;
    const { port, codePromise, cancel } = await new Promise<{
      port: number;
      codePromise: Promise<string>;
      cancel: () => void;
    }>((resolveStart, rejectStart) => {
      let resolveCode!: (code: string) => void;
      let rejectCode!: (err: Error) => void;
      let settled = false;

      const codePromiseInner = new Promise<string>((res, rej) => {
        resolveCode = res;
        rejectCode = rej;
      });

      const finish = (result: string | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        server?.close();
        if (result instanceof Error) {
          clientLookup.abort(result);
          rejectCode(result);
        } else resolveCode(result);
      };

      const timeout = setTimeout(
        () => {
          finish(new Error('Gomind sign-in timed out after 3 minutes.'));
        },
        3 * 60 * 1000
      );

      server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }

        const errParam = reqUrl.searchParams.get('error');
        const errDesc = reqUrl.searchParams.get('error_description');
        const returnedState = reqUrl.searchParams.get('state');
        const code = reqUrl.searchParams.get('code');

        if (errParam) {
          const msg = errDesc || errParam;
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderCallbackHtml(false, 'Gomind Authorization Failed', msg));
          finish(new Error(`OAuth authorization error: ${msg}`));
          return;
        }

        if (!code || returnedState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml(
              false,
              'Invalid OAuth Callback',
              'Missing authorization code or state mismatch.'
            )
          );
          finish(new Error('Invalid OAuth callback (state mismatch or missing code).'));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderCallbackHtml(
            true,
            'Connected to Gomind',
            'Authorization succeeded. You can close this browser tab and return to Benri.'
          )
        );
        finish(code);
      });

      server.on('error', (err) => {
        if (!settled) {
          rejectStart(err);
          finish(err);
        }
      });

      server.listen(0, '127.0.0.1', () => {
        const addr = server?.address();
        if (!addr || typeof addr === 'string') {
          rejectStart(new Error('Failed to bind local OAuth callback port'));
          return;
        }
        resolveStart({
          port: addr.port,
          codePromise: codePromiseInner,
          cancel: () => finish(new Error('Gomind sign-in was cancelled.')),
        });
      });
    });

    this.pendingFlows.set(params.projectId, { cancel });
    // The flow can end during the client lookup, before anything awaits the code.
    codePromise.catch(() => undefined);

    try {
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const { clientId, clientSecret } = await resolveOAuthClient(authServer, {
        mcpUrl,
        redirectUri,
        projectName: params.projectName,
        signal: clientLookup.signal,
      });

      const authUrl = new URL(authServer.authorization_endpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('resource', resource);
      if (scopes.length > 0) {
        authUrl.searchParams.set('scope', scopes.join(' '));
      }

      await this.openBrowser(authUrl.toString());
      const code = await codePromise;

      // Exchange authorization code for access + refresh tokens
      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource,
      });
      const { accessToken, refreshToken, expiresIn, scope } = await requestToken(
        authServer.token_endpoint,
        tokenBody,
        clientSecret
      );
      if (!accessToken) {
        throw new Error('OAuth token endpoint did not return an access_token');
      }
      const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;
      const grantedScopes =
        typeof scope === 'string' && scope.trim() ? scope.trim().split(/\s+/) : scopes;

      const userinfoEndpoint = deriveUserInfoEndpoint(
        authServer.token_endpoint,
        authServer.userinfo_endpoint
      );

      // Verify the fresh token against MCP and resolve user identity in parallel
      const [probe, user] = await Promise.all([
        probeMcpServer(mcpUrl, accessToken),
        userinfoEndpoint
          ? fetchGomindUserInfo(userinfoEndpoint, accessToken).catch(() => null)
          : Promise.resolve(null),
      ]);

      const nowIso = new Date().toISOString();
      const record: ProjectAuthRecord = {
        mcpUrl,
        collection,
        clientId,
        resource,
        tokenEndpoint: authServer.token_endpoint,
        revocationEndpoint: authServer.revocation_endpoint ?? null,
        userinfoEndpoint,
        user,
        expiresAt,
        scopes: grantedScopes,
        hasRefreshToken: Boolean(refreshToken),
        serverName: probe.serverName,
        serverVersion: probe.serverVersion,
        tools: probe.tools,
        lastVerifiedAt: nowIso,
        tokenUpdatedAt: nowIso,
        credentials: await this.encodeSecrets({ accessToken, refreshToken, clientSecret }),
      };

      if (this.pendingFlows.get(params.projectId)?.cancel !== cancel) {
        throw new Error('Gomind sign-in was cancelled.');
      }
      this.mcpSessions.delete(params.projectId);
      this.userInfoInflight.delete(params.projectId);
      this.refreshInflight.delete(params.projectId);
      this.tokenUpdatedAt.set(params.projectId, Date.parse(nowIso) / 1000);
      this.records[params.projectId] = record;
      this.save();

      const status = this.toStatus(record);
      this.emitStatus(params.projectId, status);
      return status;
    } finally {
      if (this.pendingFlows.get(params.projectId)?.cancel === cancel) {
        this.pendingFlows.delete(params.projectId);
      }
      // Close the callback server if the flow failed before the browser returned.
      cancel();
    }
  }

  private recordUpdatedAtSecs(projectId: string, rec: ProjectAuthRecord): number {
    const inMemory = this.tokenUpdatedAt.get(projectId);
    if (inMemory !== undefined && Number.isFinite(inMemory)) return inMemory;
    const parsedTokenUpdated = rec.tokenUpdatedAt
      ? Date.parse(rec.tokenUpdatedAt) / 1000
      : Number.NaN;
    if (Number.isFinite(parsedTokenUpdated)) return parsedTokenUpdated;
    const parsedVerified = rec.lastVerifiedAt ? Date.parse(rec.lastVerifiedAt) / 1000 : Number.NaN;
    return Number.isFinite(parsedVerified) ? parsedVerified : Date.now() / 1000;
  }

  async adoptRelayTokens(projectId: string, relayAuth: RelaySyncedAuth): Promise<boolean> {
    const rec = this.records[projectId];
    if (!rec || 'sessionTokens' in rec.credentials) return false;
    if (!sameMcpUrl(rec.mcpUrl, relayAuth.mcpUrl) || rec.clientId !== relayAuth.clientId) {
      return false;
    }
    const nextAccess = relayAuth.accessToken.trim();
    if (!nextAccess) return false;
    const existing = await this.decodeSecrets(rec);
    if (this.records[projectId] !== rec || !existing) return false;

    const nextRefresh = relayAuth.refreshToken?.trim() || existing.refreshToken;
    const nextExpiresAt =
      relayAuth.expiresAtSecs !== null && Number.isFinite(relayAuth.expiresAtSecs)
        ? new Date(relayAuth.expiresAtSecs * 1000).toISOString()
        : rec.expiresAt;
    if (
      existing.accessToken === nextAccess &&
      existing.refreshToken === nextRefresh &&
      rec.expiresAt === nextExpiresAt
    ) {
      return false;
    }
    const credentials = await this.encodeSecrets({
      accessToken: nextAccess,
      refreshToken: nextRefresh,
      clientSecret: existing.clientSecret,
    });
    if (this.records[projectId] !== rec || !('encryptedTokens' in credentials)) return false;
    const updatedSecs = Number.isFinite(relayAuth.updatedAt)
      ? relayAuth.updatedAt
      : Date.now() / 1000;
    rec.credentials = credentials;
    rec.expiresAt = nextExpiresAt;
    rec.hasRefreshToken = Boolean(nextRefresh);
    rec.tokenUpdatedAt = new Date(updatedSecs * 1000).toISOString();
    this.tokenUpdatedAt.set(projectId, updatedSecs);
    this.save();
    return true;
  }

  private async tryRelayRefreshedTokens(
    projectId: string,
    rec: ProjectAuthRecord,
    secrets: StoredSecretTokens,
    forceRefresh: boolean
  ): Promise<
    { kind: 'ready'; accessToken: string } | { kind: 'refresh'; refreshToken: string } | null
  > {
    if (!this.pullRelayAuth || 'sessionTokens' in rec.credentials) return null;
    const relayAuth = await this.pullRelayAuth(projectId, rec.mcpUrl, rec.clientId).catch(
      () => null
    );
    if (!relayAuth || this.records[projectId] !== rec) return null;
    const currentUpdated = this.recordUpdatedAtSecs(projectId, rec);
    const relayFresh =
      relayAuth.expiresAtSecs === null || relayAuth.expiresAtSecs * 1000 - Date.now() >= 60_000;
    if (
      relayAuth.accessToken !== secrets.accessToken &&
      relayFresh &&
      (!forceRefresh || relayAuth.updatedAt > currentUpdated)
    ) {
      await this.adoptRelayTokens(projectId, relayAuth);
      if (this.records[projectId] !== rec) return null;
      return { kind: 'ready', accessToken: relayAuth.accessToken };
    }
    if (
      relayAuth.refreshToken &&
      relayAuth.refreshToken !== secrets.refreshToken &&
      relayAuth.updatedAt >= currentUpdated
    ) {
      await this.adoptRelayTokens(projectId, relayAuth);
      return { kind: 'refresh', refreshToken: relayAuth.refreshToken };
    }
    return null;
  }

  private async performTokenRefresh(
    projectId: string,
    rec: ProjectAuthRecord,
    secrets: StoredSecretTokens,
    forceRefresh: boolean
  ): Promise<{ record: ProjectAuthRecord; accessToken: string }> {
    const relayResult = await this.tryRelayRefreshedTokens(projectId, rec, secrets, forceRefresh);
    if (relayResult?.kind === 'ready') {
      return { record: rec, accessToken: relayResult.accessToken };
    }
    const refreshTokenToUse =
      relayResult?.kind === 'refresh' ? relayResult.refreshToken : secrets.refreshToken;
    if (!refreshTokenToUse) {
      throw new Error(
        'Gomind access token expired and no refresh token is available. Please reconnect.'
      );
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshTokenToUse,
      client_id: rec.clientId,
      resource: rec.resource,
    });
    const {
      accessToken: newAccess,
      refreshToken,
      expiresIn,
    } = await requestToken(rec.tokenEndpoint, body, secrets.clientSecret);
    if (!newAccess) {
      throw new Error('Token refresh succeeded without access_token');
    }
    const newRefresh = refreshToken ?? refreshTokenToUse;

    const credentials = await this.encodeSecrets({
      accessToken: newAccess,
      refreshToken: newRefresh,
      clientSecret: secrets.clientSecret,
    });
    // A disconnect or new login during refresh must win over a late keychain result.
    if (this.records[projectId] !== rec) throw new Error('Gomind connection changed.');
    const storageChanged = 'sessionTokens' in rec.credentials !== 'sessionTokens' in credentials;
    const nowMs = Date.now();
    rec.credentials = credentials;
    rec.expiresAt = expiresIn ? new Date(nowMs + expiresIn * 1000).toISOString() : null;
    rec.hasRefreshToken = Boolean(newRefresh);
    rec.tokenUpdatedAt = new Date(nowMs).toISOString();
    this.tokenUpdatedAt.set(projectId, nowMs / 1000);
    this.save();
    if (storageChanged) this.emitStatus(projectId, this.toStatus(rec));
    this.onTokensUpdated?.(projectId);

    return { record: rec, accessToken: newAccess };
  }

  private async ensureFreshAccessToken(
    projectId: string,
    forceRefresh = false
  ): Promise<{ record: ProjectAuthRecord; accessToken: string }> {
    const rec = this.records[projectId];
    if (!rec) {
      throw new Error('Gomind is not connected for this project.');
    }
    const secrets = await this.decodeSecrets(rec);
    if (this.records[projectId] !== rec) throw new Error('Gomind connection changed.');
    if (!secrets?.accessToken) {
      throw new Error('Stored Gomind tokens could not be decrypted. Please reconnect.');
    }

    const expiresSoon = rec.expiresAt !== null && Date.parse(rec.expiresAt) - Date.now() < 60_000;
    if (!forceRefresh && !expiresSoon) {
      return { record: rec, accessToken: secrets.accessToken };
    }
    if (!secrets.refreshToken && !expiresSoon) {
      return { record: rec, accessToken: secrets.accessToken };
    }

    const inflight = this.refreshInflight.get(projectId);
    if (inflight && !forceRefresh) return inflight;

    const task = this.performTokenRefresh(projectId, rec, secrets, forceRefresh).finally(() => {
      if (this.refreshInflight.get(projectId) === task) {
        this.refreshInflight.delete(projectId);
      }
    });
    this.refreshInflight.set(projectId, task);
    return task;
  }

  private async openMcpSession(
    projectId: string,
    mcpUrl: string,
    accessToken: string
  ): Promise<string | null> {
    const baseHeaders: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    const initRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++this.rpcSeq,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'benri', version: '0.1.0' },
        },
      }),
    });
    const initText = await initRes.text();
    if (!initRes.ok) {
      throw new Error(`MCP initialize failed (HTTP ${initRes.status}): ${initText.slice(0, 200)}`);
    }
    const sessionId = initRes.headers.get('mcp-session-id');
    const sessionHeaders: Record<string, string> = sessionId
      ? { ...baseHeaders, 'Mcp-Session-Id': sessionId }
      : baseHeaders;
    try {
      await fetch(mcpUrl, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      });
    } catch {
      // best-effort notification
    }
    this.mcpSessions.set(projectId, { mcpUrl, sessionId });
    return sessionId;
  }

  async callTool<T = unknown>(
    projectId: string,
    toolName: string,
    args: Record<string, unknown>,
    overrideMcpUrl?: string
  ): Promise<{ rawText: string; parsed: T }> {
    const execute = async (forceRefresh: boolean, resetSession: boolean) => {
      const { record, accessToken } = await this.ensureFreshAccessToken(projectId, forceRefresh);
      const targetUrl = overrideMcpUrl ? normalizeMcpUrl(overrideMcpUrl) : record.mcpUrl;
      const existing = this.mcpSessions.get(projectId);
      const sessionId =
        !resetSession && existing && existing.mcpUrl === targetUrl
          ? existing.sessionId
          : await this.openMcpSession(projectId, targetUrl, accessToken);

      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      if (sessionId) {
        headers['Mcp-Session-Id'] = sessionId;
      }

      const res = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++this.rpcSeq,
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: args,
          },
        }),
      });
      return parseToolResponse<T>(toolName, res);
    };

    try {
      return await execute(false, false);
    } catch (err) {
      const status = (err as Error & { status?: number }).status;
      if (status === 401) {
        this.mcpSessions.delete(projectId);
        return execute(true, true);
      }
      if (status === 400 || status === 404) {
        this.mcpSessions.delete(projectId);
        return execute(false, true);
      }
      throw err;
    }
  }

  async ensureUserInfo(projectId: string): Promise<GomindUserInfo | null> {
    const existing = this.records[projectId];
    if (!existing) return null;
    if (existing.user?.id) return existing.user;

    const inflight = this.userInfoInflight.get(projectId);
    if (inflight) return inflight;

    const runPromise: Promise<GomindUserInfo | null> = (async () => {
      const endpoint = await resolveUserInfoEndpoint(existing);
      if (!endpoint) return null;

      try {
        let { record, accessToken } = await this.ensureFreshAccessToken(projectId, false);
        let user: GomindUserInfo;
        try {
          user = await fetchGomindUserInfo(endpoint, accessToken);
        } catch (err) {
          const status = (err as Error & { status?: number }).status;
          if (status === 401 && record.hasRefreshToken) {
            const refreshed = await this.ensureFreshAccessToken(projectId, true);
            record = refreshed.record;
            accessToken = refreshed.accessToken;
            user = await fetchGomindUserInfo(endpoint, accessToken);
          } else {
            throw err;
          }
        }

        if (this.records[projectId] !== record) return null;
        record.userinfoEndpoint = endpoint;
        record.user = user;
        this.save();
        this.emitStatus(projectId, this.toStatus(record));
        return user;
      } catch {
        return null;
      }
    })().finally(() => {
      if (this.userInfoInflight.get(projectId) === runPromise) {
        this.userInfoInflight.delete(projectId);
      }
    });

    this.userInfoInflight.set(projectId, runPromise);
    return runPromise;
  }

  async hydrateMissingUsers(): Promise<void> {
    const ids = Object.entries(this.records)
      .filter(([, rec]) => !rec.user?.id)
      .map(([projectId]) => projectId);
    if (ids.length === 0) return;
    await Promise.allSettled(ids.map((id) => this.ensureUserInfo(id)));
  }

  async verify(
    projectId: string,
    overrideMcpUrl?: string,
    overrideCollection?: string
  ): Promise<GomindAuthStatus> {
    const existing = this.records[projectId];
    if (!existing) {
      return this.toStatus(undefined, normalizeMcpUrl(overrideMcpUrl), 'Not connected');
    }

    const targetUrl = overrideMcpUrl ? normalizeMcpUrl(overrideMcpUrl) : existing.mcpUrl;
    const targetCollection =
      overrideCollection !== undefined ? overrideCollection.trim() || null : existing.collection;

    try {
      let { record, accessToken } = await this.ensureFreshAccessToken(projectId, false);
      const userinfoEndpoint = deriveUserInfoEndpoint(
        record.tokenEndpoint,
        record.userinfoEndpoint
      );
      const probeConnection = () =>
        Promise.all([
          probeMcpServer(targetUrl, accessToken),
          userinfoEndpoint
            ? fetchGomindUserInfo(userinfoEndpoint, accessToken).catch(() => record.user ?? null)
            : Promise.resolve(record.user ?? null),
        ]);
      let result: Awaited<ReturnType<typeof probeConnection>>;
      try {
        result = await probeConnection();
      } catch (err) {
        // Retry once with forced refresh if server rejected token (e.g. 401)
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('HTTP 401') || !record.hasRefreshToken) throw err;
        ({ record, accessToken } = await this.ensureFreshAccessToken(projectId, true));
        result = await probeConnection();
      }
      const [probe, user] = result;

      if (this.records[projectId] !== record) return this.getStatus(projectId);
      Object.assign(record, {
        mcpUrl: targetUrl,
        collection: targetCollection,
        userinfoEndpoint,
        user,
        serverName: probe.serverName,
        serverVersion: probe.serverVersion,
        tools: probe.tools,
        lastVerifiedAt: new Date().toISOString(),
      });
      this.save();

      const status = this.toStatus(record);
      this.emitStatus(projectId, status);
      return status;
    } catch (err) {
      return this.toStatus(
        this.records[projectId],
        targetUrl,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  async getRelayCredentials(
    projectId: string,
    overrideMcpUrl?: string
  ): Promise<RelayGomindCredentials | null> {
    const rec = this.records[projectId];
    if (!rec || 'sessionTokens' in rec.credentials) return null;
    const expectedUrl = overrideMcpUrl?.trim() ? normalizeMcpUrl(overrideMcpUrl) : rec.mcpUrl;
    if (!sameMcpUrl(rec.mcpUrl, expectedUrl)) return null;
    try {
      const { record, accessToken } = await this.ensureFreshAccessToken(projectId);
      if (
        this.records[projectId] !== record ||
        !sameMcpUrl(record.mcpUrl, expectedUrl) ||
        'sessionTokens' in record.credentials
      ) {
        return null;
      }
      const secrets = await this.decodeSecrets(record);
      if (this.records[projectId] !== record || !secrets?.accessToken) return null;
      const parsedExp = record.expiresAt ? Date.parse(record.expiresAt) / 1000 : Number.NaN;
      return {
        mcpUrl: expectedUrl,
        resource: record.resource,
        tokenEndpoint: record.tokenEndpoint,
        clientId: record.clientId,
        clientSecret: secrets.clientSecret,
        accessToken,
        refreshToken: secrets.refreshToken,
        expiresAtSecs: Number.isFinite(parsedExp) ? parsedExp : null,
        updatedAt: this.recordUpdatedAtSecs(projectId, record),
      };
    } catch {
      return null;
    }
  }

  async getMcpConnection(
    projectId: string,
    overrideMcpUrl?: string
  ): Promise<{ url: string; token: string } | null> {
    const rec = this.records[projectId];
    if (!rec) return null;
    const expectedUrl = overrideMcpUrl?.trim() ? normalizeMcpUrl(overrideMcpUrl) : rec.mcpUrl;
    if (!sameMcpUrl(rec.mcpUrl, expectedUrl)) return null;
    try {
      const { record, accessToken } = await this.ensureFreshAccessToken(projectId);
      if (!sameMcpUrl(record.mcpUrl, expectedUrl)) return null;
      return { url: expectedUrl, token: accessToken };
    } catch {
      return null;
    }
  }

  async disconnect(projectId: string): Promise<GomindAuthStatus> {
    const rec = this.records[projectId];
    const mcpUrl = rec?.mcpUrl ?? DEFAULT_GOMIND_MCP_URL;
    this.deleteProject(projectId);
    const status = this.toStatus(undefined, mcpUrl);
    this.emitStatus(projectId, status);

    if (rec?.revocationEndpoint) {
      const secrets = await this.decodeSecrets(rec);
      const tokensToRevoke = [secrets?.refreshToken, secrets?.accessToken].filter(
        (t): t is string => Boolean(t)
      );
      for (const token of tokensToRevoke) {
        try {
          const body = new URLSearchParams({ token, client_id: rec.clientId });
          await fetch(rec.revocationEndpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
          });
        } catch {
          // best-effort revoke
        }
      }
    }

    return status;
  }

  deleteProject(projectId: string): void {
    this.cancelConnect(projectId);
    this.mcpSessions.delete(projectId);
    this.userInfoInflight.delete(projectId);
    this.refreshInflight.delete(projectId);
    this.tokenUpdatedAt.delete(projectId);
    if (this.records[projectId]) {
      delete this.records[projectId];
      this.save();
    }
  }

  stopAll(): void {
    for (const projectId of Array.from(this.pendingFlows.keys())) {
      this.cancelConnect(projectId);
    }
  }
}
