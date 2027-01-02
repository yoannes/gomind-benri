import type {
  AssistantHistoryResult,
  AssistantManualContent,
  AssistantManualDoc,
  AssistantSendRequest,
  AssistantSendResult,
  AssistantSetupEvent,
  AssistantSetupResult,
  AssistantStatusResult,
  AssistantStreamEvent,
} from './assistant';
import type {
  AgentAutopilotTag,
  AutopilotActionResult,
  AutopilotCatalogResult,
  AutopilotConfig,
  AutopilotConfigSnapshot,
  AutopilotDependencyLookupResult,
  AutopilotEnvSaveRequest,
  AutopilotEnvSnapshot,
  AutopilotResumeRequest,
  AutopilotRunInfo,
  AutopilotSaveRequest,
  AutopilotSaveResult,
  AutopilotStartRequest,
  AutopilotStartResult,
} from './autopilot';
import type { ProviderModelChoice, ReasoningEffort } from './autopilot-model';
import type { CodeRule, RuleLibrary, RuleMatches, RuleQuestion, RuleResult } from './code-rules';
import type { GitHubPublish, GitHubResult, GitHubStatus } from './github';
import type { BenriJob, StopJobRequest, StopJobResult } from './jobs';
import type { BranchPullRequestsResult, PullRequestStatus } from './pull-request';
import type {
  PersonalCleanupResult,
  SharedActivity,
  SharedConnection,
  SharedDiscovery,
  SharedHost,
  SharedProfile,
  SharedProjectRequest,
  SharedSetupResult,
} from './shared-relay';
import type { RepoSkill } from './skills';
import type {
  TaskChatHistoryResult,
  TaskChatRequest,
  TaskChatResult,
  TaskChatUpdateEvent,
  TaskChatView,
} from './task-chat';
import type { Theme } from './themes';
import type { UsageSnapshot } from './usage';
import type {
  VoiceActionResult,
  VoiceMicAccessResult,
  VoiceStatus,
  VoiceTranscribeResult,
} from './voice';
import type {
  WorkspaceFileEdit,
  WorkspaceFileIndex,
  WorkspaceFilePreview,
  WorkspaceFileSave,
  WorkspaceFileTarget,
  WorkspaceTreeEdit,
  WorkspaceTreeResult,
} from './workspace-files';

export type ConnectionType = 'ssh' | 'tailscale';

export type ProviderKind = 'claude' | 'codex' | 'antigravity';

export interface SkillSelection {
  name: string;
  arguments: string;
  agent: string;
  reasoningEffort?: ReasoningEffort;
  /** Omitted for the default account on the execution host. */
  accountId?: string;
  /** Explicit relay launches require a connected relay. */
  runtime?: 'benri';
}

export interface WorkspaceSkillRequest {
  projectId: string;
  taskId: string;
  workspaceId: string;
  skill: SkillSelection;
}

export type SkillRunResult =
  | { ok: true; sessionId?: string; session?: AgentInfo | TerminalInfo }
  | { ok: false; error: string; unconfirmed?: boolean };

type SessionRuntime = 'benri';

export interface BenriTerminalCreateRequest {
  projectId: string;
  workspaceId: string;
  title?: string;
  command?: string;
}

type BenriTerminalCreateResult =
  { ok: true; terminal: TerminalInfo } | { ok: false; error: string };

export interface WorkspaceTerminalCreateRequest {
  projectId: string;
  workspaceId: string;
  runtime: SessionRuntime;
  title?: string;
  command?: string;
}

type WorkspaceTerminalCreateResult =
  { ok: true; terminal: TerminalInfo } | { ok: false; error: string };

export interface ProjectChatStartRequest {
  projectId: string;
  agent: ProviderKind;
  reasoningEffort?: ReasoningEffort;
  prompt: string;
  title?: string;
  accountId?: string;
}

export interface WorkspaceAgentCreateRequest {
  projectId: string;
  workspaceId: string;
  runtime: SessionRuntime;
  agent: string;
  reasoningEffort?: ReasoningEffort;
  prompt?: string;
  title?: string;
  accountId?: string;
}

export type WorkspaceAgentCreateResult =
  | { ok: true; surface: 'chat'; agent: AgentInfo }
  | { ok: true; surface: 'terminal'; terminal: TerminalInfo }
  | { ok: false; error: string; unconfirmed?: boolean };

export interface WorkspaceAgentCatalogResult {
  ok: boolean;
  benriAgents: ProviderKind[];
  error: string | null;
}

/** Refresh interval for new projects and invalid saved values, in seconds. */
export const DEFAULT_POLL_INTERVAL_SEC = 10;

export const PROVIDER_KINDS = [
  'claude',
  'codex',
  'antigravity',
] as const satisfies readonly ProviderKind[];

export function providerLabel(provider: ProviderKind): string {
  switch (provider) {
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'antigravity':
      return 'Antigravity';
  }
}

export type ClaudeAuthMode = 'claudeai' | 'console';

export interface ProviderCliInfo {
  installed: boolean;
  binary: string | null;
  version: string | null;
}

export interface RelayAccountInfo {
  id: string;
  provider: ProviderKind;
  ownerUserId: string;
  label: string;
  authMode: string;
  configDir: string;
  createdAt: string | null;
  loggedIn: boolean;
  email: string | null;
  plan: string | null;
  authMethod: string | null;
  statusText: string;
}

export interface RelayAccountsListResult {
  ok: boolean;
  providers: Record<ProviderKind, ProviderCliInfo>;
  accounts: RelayAccountInfo[];
  ownerUserId?: string | null;
  requiresAuth?: boolean;
  error: string | null;
  cached?: boolean;
}

export interface AccountLoginStartRequest {
  loginId?: string;
  projectId: string;
  provider: ProviderKind;
  accountId?: string;
  authMode?: ClaudeAuthMode;
}

export interface AccountLoginEvent {
  loginId: string;
  projectId: string;
  ownerUserId?: string;
  accountId?: string;
  provider?: ProviderKind;
  event: 'started' | 'output' | 'completed' | 'cancelled' | 'error';
  chunk?: string;
  authUrl?: string | null;
  deviceCode?: string | null;
  needsCodeInput?: boolean;
  account?: RelayAccountInfo;
  error?: string;
}

export type TaskLifecycleBucket = 'queued' | 'active' | 'review' | 'done' | 'unknown';

export type WorkspaceAttentionKind =
  'needs_input' | 'in_review' | 'idle_forgotten' | 'stale_stack' | 'working' | 'quiet';

export type WorkspaceGroupBy = 'attention' | 'assignee' | 'status' | 'none';

export interface WorkflowFieldMapping {
  predicate: string;
  /** Optional dot-separated path inside a JSON object fact (e.g., "title" or "title.en"). */
  jsonPath?: string;
  locale?: string;
  label?: string;
}

export interface WorkflowDependsOnMapping {
  predicates: string[];
  label?: string;
}

export interface WorkflowCommentsConfig {
  label?: string;
  linkPredicate: string;
  backlinkPredicate: string | null;
  /** A null pattern allows reading existing links without inventing new subjects. */
  subjectPattern: string | null;
  bodyPredicate: string;
  bodyJsonPath?: string;
  bodyLocale?: string;
  bilingualLocales?: string[];
  authorPredicate: string | null;
  authorJsonPath?: string;
  createdAtPredicate: string | null;
  createdAtJsonPath?: string;
}

interface WorkflowWritesConfig {
  changeStatusPredicate?: string;
  defaultAuthor?: string;
}

export interface WorkspaceScriptsConfig {
  setup: string | null;
  archive: string | null;
}

export type WorkspaceSetupResult =
  { ok: true; terminal?: TerminalInfo; warning?: string } | { ok: false; error: string };

export interface WorkflowConfig {
  version: 1;
  gomind: {
    collection: string;
    indexSubject: string;
    entityType: string;
    taskIdPattern: string;
    fields: {
      title: WorkflowFieldMapping;
      description: WorkflowFieldMapping | null;
      status: WorkflowFieldMapping;
      assignee: WorkflowFieldMapping | null;
      priority: WorkflowFieldMapping | null;
      labels: WorkflowFieldMapping | null;
      prUrl: WorkflowFieldMapping | null;
      updatedAt: WorkflowFieldMapping | null;
      parent: WorkflowFieldMapping | null;
      dependsOn: WorkflowDependsOnMapping | null;
      comments: WorkflowCommentsConfig | null;
    };
    statuses: {
      queued: string[];
      active: string[];
      review: string[];
      done: string[];
    };
    /** Display text indexed by case-insensitive status name. */
    statusLabels: Record<string, string>;
    writes: WorkflowWritesConfig;
    assignees: string[];
  };
  workspaceLink: {
    branchPattern: string;
    namePattern: string;
  };
  workspaceCreate: {
    enabled: boolean;
    worktreeRoot: string;
    allowedStatuses: string[];
    baseBranch: string | null;
    runSetup: boolean;
    setup: string | null;
    archive: string | null;
    statusAfterCreate: string | null;
    skill: {
      enabled: boolean;
      default: string | null;
      arguments: string;
      agent: string;
      autoRun: boolean;
    };
  };
  attention: {
    idleAfterMinutes: number;
    staleStackStatuses: string[];
    hideUnlinkedStatuses: string[];
    defaultGroupBy: WorkspaceGroupBy;
  };
  autopilot?: AutopilotConfig | null;
}

export interface GomindCollectionInfo {
  code: string;
  name: string;
  description: string;
  mode: string;
  current: boolean;
}

export interface GomindTaskComment {
  subject: string;
  index: number;
  body: string;
  author: string | null;
  createdAt: string | null;
}

export interface GomindTaskInfo {
  id: string;
  subject: string;
  title: string;
  description?: string;
  status: string | null;
  lifecycle: TaskLifecycleBucket;
  assignee: string | null;
  priority: string | null;
  labels: string[];
  prUrl: string | null;
  updatedAt: string | null;
  parentId?: string;
  dependsOn: string[];
  commentSubjects: string[];
  latestComment: GomindTaskComment | null;
}

export interface ProjectTasksSnapshot {
  projectId: string;
  collection: string | null;
  configured: boolean;
  config: WorkflowConfig | null;
  tasks: GomindTaskInfo[];
  /** Additional display data for parents outside the synced task list. */
  parentReferences?: GomindTaskInfo[];
  fetchedAt: string | null;
  syncing: boolean;
  /** True when showing cached tasks while waiting for a live sync. */
  stale?: boolean;
  error: string | null;
}

export interface WorkflowDraftResult {
  ok: boolean;
  yaml: string | null;
  summary: string | null;
  provider: ProviderKind | null;
  durationMs: number;
  error: string | null;
}

export interface TaskStatusUpdateRequest {
  projectId: string;
  taskId: string;
  newStatus: string;
  comment?: string;
  author?: string;
}

export interface TaskWorkspaceRequest {
  projectId: string;
  taskId: string;
  /** A create-only action never authorizes starting an agent. */
  skill?: SkillSelection;
}

export type TaskWorkspaceResult =
  | {
      ok: true;
      warning?: string;
      workspaceId?: string;
      skill?: SkillRunResult;
      setup?: WorkspaceSetupResult;
    }
  | { ok: false; error: string };

export interface WorkspaceRemoveRequest {
  projectId: string;
  workspaceId: string;
  force?: boolean;
  deleteBranch?: boolean;
  runArchiveScript?: boolean;
}

export type WorkspaceRemoveErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'root_protected'
  | 'uncommitted_changes'
  | 'archive_failed'
  | 'busy'
  | 'settings_changed'
  | 'provider_unavailable'
  | 'unconfirmed'
  | 'failed';

export type WorkspaceRemoveResult =
  | {
      ok: true;
      branchDeleted?: boolean;
      branchDeleteOutcome?: string | null;
      warning?: string;
    }
  | {
      ok: false;
      code: WorkspaceRemoveErrorCode;
      error: string;
    };

export interface TaskCommentAddRequest {
  projectId: string;
  taskId: string;
  text: string;
  author?: string;
}

interface GomindProjectConfig {
  /** MCP server URL (default: https://mcp.gominddb.com) */
  mcpUrl: string;
  /** Optional default collection for this project */
  collection?: string;
}

export interface GomindUserInfo {
  /** Stable Gomind user ID (`sub` from GET /oauth/userinfo) */
  id: string;
  email: string;
  name: string;
  orgId: string | null;
  orgName: string | null;
}

export interface GomindAuthStatus {
  connected: boolean;
  sessionOnly: boolean;
  mcpUrl: string;
  collection: string | null;
  clientId: string | null;
  user: GomindUserInfo | null;
  expiresAt: string | null;
  hasRefreshToken: boolean;
  scopes: string[];
  serverName: string | null;
  serverVersion: string | null;
  toolCount: number | null;
  tools: string[];
  lastVerifiedAt: string | null;
  error: string | null;
}

export interface ProjectConfig {
  sharedRelay?: SharedProfile;
  id: string;
  name: string;
  connectionType: ConnectionType;
  /** Hostname, IP, SSH config alias, or Tailscale MagicDNS / 100.x IP */
  serverAddress: string;
  /** Optional SSH username (leave empty to use ~/.ssh/config or current user) */
  sshUser?: string;
  /** Optional SSH port (default 22) */
  sshPort?: number;
  /** Optional path to SSH private key */
  sshIdentityFile?: string;
  /** If true and connectionType === 'tailscale', uses `tailscale ssh` instead of standard `ssh` */
  useTailscaleSsh?: boolean;
  /** Git checkout on the project host. When set, discover worktrees directly over SSH. */
  repositoryPath?: string;
  /** Optional Gomind MCP integration config */
  gomind?: GomindProjectConfig;
  /**
   * Task workflow YAML saved in Benri for this project.
   * When this is empty, Benri reads benri.yaml from the repository root.
   */
  workflowYaml?: string;
  /** Optional Benri-exclusive Claude account ID stored on the relay server */
  claudeAccountId?: string;
  claudeAccountLabel?: string;
  /** Optional Benri-exclusive Codex account ID stored on the relay server */
  codexAccountId?: string;
  codexAccountLabel?: string;
  /** Optional Benri-exclusive Antigravity account ID stored on the relay server */
  antigravityAccountId?: string;
  antigravityAccountLabel?: string;
  /** Enabled by default for interactive Codex and Claude chats. */
  promptSuggestions?: boolean;
  /** Polling interval in seconds (default DEFAULT_POLL_INTERVAL_SEC) */
  pollIntervalSec: number;
  createdAt: string;
  updatedAt: string;
}

export type ProjectInput = Omit<ProjectConfig, 'id' | 'createdAt' | 'updatedAt'>;

export interface TailscalePeer {
  id: string;
  hostName: string;
  dnsName: string;
  ips: string[];
  os: string;
  online: boolean;
  active: boolean;
  isSelf: boolean;
}

export interface TailscaleStatusResult {
  available: boolean;
  backendState: string | null;
  healthWarnings: string[];
  peers: TailscalePeer[];
  error: string | null;
}

export interface SshConfigHost {
  alias: string;
  hostName: string;
  user: string | null;
  port: number | null;
  identityFile: string | null;
}

export interface HostMetrics {
  hostname: string;
  os: string;
  uptimeText: string;
  loadAvg: string;
  memUsedMb: number | null;
  memTotalMb: number | null;
  memPercent: number | null;
  diskPath: string | null;
  diskDevice: string | null;
  diskMount: string | null;
  diskUsedPercent: number | null;
  diskSummary: string;
}

export type ContainerHealth =
  | 'healthy'
  | 'unhealthy'
  | 'starting'
  | 'running'
  | 'restarting'
  | 'paused'
  | 'exited'
  | 'dead'
  | 'unknown';

export interface ContainerInfo {
  id: string;
  shortId: string;
  name: string;
  image: string;
  state: string;
  statusText: string;
  health: ContainerHealth;
  runningFor: string;
  ports: string;
  cpuPercent: number | null;
  cpuText: string;
  memUsageText: string;
  memPercent: number | null;
  netIo: string;
  blockIo: string;
  pids: number | null;
  restartCount: number;
  oomKilled: boolean;
  mounts: string[];
  labels: Record<string, string>;
  runtime: 'docker' | 'podman';
}

export type TerminalStatus = 'running' | 'exited' | 'unknown';

export type TerminalInput =
  | { kind: 'line' | 'keys'; text: string }
  | { kind: 'interrupt' }
  | { kind: 'resize'; cols: number; rows: number };

export interface TerminalInputRequest {
  projectId: string;
  handle: string;
  subId: string;
  input: TerminalInput;
}

export type TerminalInputResult = { ok: true } | { ok: false; error: string };

export type AgentState = 'working' | 'waiting' | 'blocked' | 'idle' | 'done' | 'exited' | 'unknown';

export interface TerminalInfo {
  handle: string;
  source?: 'benri';
  archived?: boolean;
  worktreeId: string | null;
  worktreePath: string | null;
  title: string;
  paneTitle: string | null;
  tabTitle: string | null;
  status: TerminalStatus;
  agentIdentity: string | null;
  agentState: AgentState | null;
  agentSessionId: string | null;
  lastPrompt: string | null;
  lastReply: string | null;
  preview: string | null;
  cwd: string | null;
  command: string | null;
  tabId: string | null;
  leafId: string | null;
  createdAt?: number | null;
  updatedAt?: number | null;
}

export interface AgentInfo {
  sessionId: string | null;
  providerSessionId?: string | null;
  /** Owned Benri chats only: relay account ID bound to this session. */
  accountId?: string | null;
  source?: 'benri';
  readOnly?: boolean;
  /** Benri chats only: the signed-in user started this chat. */
  owned?: boolean;
  archived?: boolean;
  kind: 'chat' | 'terminal' | 'cli' | 'unknown';
  agentType: string | null;
  state: AgentState;
  title: string | null;
  worktreeId: string | null;
  worktreePath: string | null;
  terminalHandle: string | null;
  paneKey: string | null;
  lastPrompt: string | null;
  lastReply: string | null;
  autopilot?: AgentAutopilotTag | null;
  /** True while a Benri follow-up turn is armed to automatically recheck its failed Autopilot step. */
  autoRecheck?: boolean;
  projectChat?: boolean;
  createdAt?: number | null;
  updatedAt?: number | null;
}

interface BenriSessionsListResult {
  ok: boolean;
  agents: AgentInfo[];
  terminals: TerminalInfo[];
  error?: string | null;
}

interface PortInfo {
  port: number;
  protocol: string;
  processName: string;
  pid: number | null;
  connectHost: string;
  kind: 'workspace' | 'container' | 'external' | string;
  advertisedUrl: string | null;
  worktreePath: string | null;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  kind: 'git-worktree';
  repoId: string | null;
  repoName: string | null;
  branch: string | null;
  path: string;
  host: string | null;
  workspaceStatus: string | null;
  comment: string | null;
  unread: boolean;
  prNumber: number | null;
  issueRef: string | null;
  isActive: boolean;
  /** True for the repository's primary/root checkout (main worktree). */
  isMainWorktree?: boolean;
  /** ISO timestamp of when any agent/terminal in this workspace was last observed active or changing */
  lastActivityAt?: string | null;
  terminals: TerminalInfo[];
  agents: AgentInfo[];
  autopilot?: AutopilotRunInfo | null;
  ports: PortInfo[];
  linkedContainerIds: string[];
}

export interface WorkspaceCommitPage {
  index: number;
  /** Identifies the displayed snapshot. The host resolves the revisions independently. */
  range: string;
}

export interface WorkspaceGitSummary {
  branch: string | null;
  githubRepo?: string | null;
  upstream: string | null;
  tracking: { ahead: number; behind: number } | null;
  changedFiles: number;
  /** A bounded preview, including untracked files. */
  files: {
    path: string;
    status: 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | '?';
    stage: 'staged' | 'partial' | null;
  }[];
  commitScope: 'recent' | 'since-branch-start' | 'estimated-start' | 'missing-start';
  commitPage: WorkspaceCommitPage | null;
  hasMoreCommits: boolean;
  commits: { hash: string; subject: string; committedAt: string }[];
}

export interface ContainerRuntimeStatus {
  available: boolean;
  runtime: 'docker' | 'podman' | null;
  error: string | null;
}

export type ProjectOverallHealth = 'healthy' | 'degraded' | 'unhealthy' | 'offline' | 'loading';

type RelayConnectionState =
  | 'connecting'
  | 'installing'
  | 'updating'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export interface RelayStatus {
  jobs?: boolean;
  githubApp?: boolean;
  projectChat?: boolean;
  sharedOwner?: string;
  sharedFailure?: 'access' | 'relay' | 'ssh';
  state: RelayConnectionState;
  version: string | null;
  bundledVersion?: string;
  os?: string | null;
  arch?: string | null;
  agentSandbox?: 'bubblewrap' | 'darwin' | null;
  mcpLogin?: boolean;
  mcpLoginTerminal?: boolean;
  sha256Short: string | null;
  bundledSha256Short?: string | null;
  updateAvailable?: boolean;
  installAction: 'installed' | 'updated' | 'up-to-date' | null;
  error: string | null;
  connectedAt: string | null;
}

export interface ProjectSnapshot {
  projectId: string;
  fetchedAt: string;
  durationMs: number;
  connected: boolean;
  /** True when showing preserved previous data while disconnected or reconnecting. */
  stale?: boolean;
  connectionError: string | null;
  overallHealth: ProjectOverallHealth;
  relay?: RelayStatus | null;
  host: HostMetrics | null;
  containerRuntime: ContainerRuntimeStatus;
  containers: ContainerInfo[];
  /** Container IDs matched to this repository. Null means all containers on the host. */
  projectContainerIds: string[] | null;
  gitWorktrees?: { error: string | null };
  workspaces: WorkspaceInfo[];
  autopilotRuns?: AutopilotRunInfo[];
  projectChats?: AgentInfo[];
  orphanTerminals: TerminalInfo[];
  allPorts: PortInfo[];
  warnings: string[];
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  hostname: string | null;
  os: string | null;
  containerRuntime: 'docker' | 'podman' | null;
  error: string | null;
  details: string[];
}

export interface AgentTranscriptEntry {
  kind: 'message' | 'tool' | string;
  /** Benri echoes the queue ID when a follow-up becomes the next prompt. */
  queueId?: string;
  role?: string | null;
  text?: string | null;
  name?: string | null;
  state?: string | null;
  /** Only an explicitly pending question or approval needs a response. */
  pending?: boolean;
  questions?: AgentQuestion[];
  /** Per-server status reported by Claude for a `/mcp` turn (`kind: 'mcp'`). */
  servers?: McpServerStatus[];
}

export interface McpServerStatus {
  name: string;
  /** Claude's status string, such as `connected`, `failed` or `needs-auth`. */
  status: string;
  /** Configuration scope reported by Claude, such as `project` or `user`. */
  source: string | null;
}

export interface McpLoginRequest {
  projectId: string;
  sessionId: string;
  server: string;
  attemptId: string;
  mode?: 'terminal';
}

export type McpLoginResult =
  | { ok: true }
  | {
      ok: false;
      code: 'canceled' | 'unavailable' | 'failed' | 'relay-update' | 'open-terminal';
      error: string;
    };

export interface McpTerminalOutput {
  attemptId: string;
  data: string;
}

export type McpRelayUpdateResult =
  { ok: true; state: 'reconnecting' | 'ready' } | { ok: false; error: string };

export interface AgentQuestion {
  question: string;
  options: { label: string; description?: string }[];
}

export interface AgentChatStats {
  promptSuggestion?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  effortFromDefault?: boolean;
  usedTokens?: number;
  windowTokens?: number;
  estimated?: boolean;
  /** Aggregate input across calls, distinct from the current context. */
  turnInputTokens?: number;
}

export interface AgentMessageRequest {
  /** Omit to follow the flow or provider default for this message. */
  reasoningEffort?: ReasoningEffort;
  /** True when the applied level follows the current project preference. */
  effortFromDefault?: boolean;
  /** Normalized PNG/JPEG data URLs in the order of the inline image references. */
  images?: string[];
  projectId: string;
  sessionId: string;
  text: string;
  autoRecheck?: boolean;
}

export type AgentMessageResult =
  | { ok: true; queued: boolean; queueId?: string; autoRecheck?: boolean }
  | { ok: false; error: string };

export interface AgentSteerRequest {
  projectId: string;
  sessionId: string;
  turnId: string;
  queueId: string;
}

export type AgentSteerResult = { ok: true } | { ok: false; error: string };

export interface ClaudeUsageLimit {
  id: string;
  resetAtMs: number | null;
  retryAtMs: number | null;
  error: string | null;
}

export type AgentRetryRequest = {
  projectId: string;
  sessionId: string;
  limitId: string;
} & ({ action: 'retry' | 'cancel' } | { action: 'schedule'; resetAtMs: number });

export type AgentRetryResult = { ok: true } | { ok: false; error: string };

export type InspectorSubscribeRequest =
  | {
      subId?: string;
      kind: 'container';
      projectId: string;
      containerId: string;
      tail?: number;
    }
  | {
      subId?: string;
      kind: 'terminal';
      projectId: string;
      handle: string;
      mode?: 'pty' | 'screen' | 'stream';
    }
  | {
      subId?: string;
      kind: 'agent';
      projectId: string;
      sessionId: string;
    }
  | {
      subId?: string;
      kind: 'autopilot';
      projectId: string;
      runId: string;
    };

export interface InspectorStreamEvent {
  subId: string;
  kind: 'container' | 'terminal' | 'agent' | 'autopilot';
  mode?: 'pty' | 'screen' | 'stream';
  reset?: boolean;
  lines?: string[];
  /** Raw UTF-8 PTY byte stream preserving ANSI colors & VT100 control sequences (Benri PTY mode). */
  raw?: string;
  entries?: AgentTranscriptEntry[];
  terminalStatus?: TerminalStatus;
  agentState?: AgentState;
  chat?: AgentChatStats | null;
  claudeUsageLimit?: ClaudeUsageLimit | null;
  /** Present only for a running, writable Benri turn that can be resumed. */
  turnId?: string;
  providerSessionId?: string | null;
  autoRecheck?: boolean;
  autopilotRun?: AutopilotRunInfo;
  jobs?: BenriJob[] | null;
  readOnly?: boolean;
  limited?: boolean;
  source?: string | null;
  error: string | null;
}

export interface RepoWorkflowFile {
  ok: boolean;
  root: string | null;
  path: string | null;
  yaml: string | null;
  hash: string | null;
  error: string | null;
}

export interface WriteRepoWorkflowRequest {
  projectId: string;
  yaml: string;
  expectedHash: string | null;
}

export type WriteRepoWorkflowResult =
  | { ok: true; root: string; path: string; hash: string }
  | { ok: false; code: 'conflict' | 'invalid' | 'failed'; error: string };

export type SetupTerminalState = {
  target: string;
  attempt: number;
  stage:
    | 'connecting'
    | 'password'
    | 'verifying'
    | 'lock'
    | 'account'
    | 'binary'
    | 'systemd'
    | 'access';
};

export interface SetupTerminalApi {
  themeId: string | undefined;
  onStatus: (callback: (state: SetupTerminalState) => void) => () => void;
  submit: (attempt: number, password: string) => void;
  cancel: () => void;
}

export type BenriWindowApi = BenriApi | { setupTerminal: SetupTerminalApi };

export interface SharedRelayUpdateEvent {
  runId: string;
  stream: 'stdout' | 'stderr' | 'status';
  text: string;
}

export type SharedRelayUpdateResult =
  { ok: true; exitCode: number } | { ok: false; error: string; exitCode: number | null };

export interface BenriApi {
  setWindowTheme: (id: Theme['id']) => void;
  githubStatus: (id: string, workspaceId?: string) => Promise<GitHubResult<GitHubStatus>>;
  githubConnect: (
    id: string,
    repository: string,
    level: number,
    prior: string
  ) => Promise<GitHubResult>;
  githubCancel: (id: string) => Promise<void>;
  githubDisconnect: (id: string, attempt: string) => Promise<GitHubResult>;
  githubFetch: (id: string, attempt: string) => Promise<GitHubResult>;
  githubPublish: (id: string, workspaceId: string, request: GitHubPublish) => Promise<GitHubResult>;
  localGitIdentity: () => Promise<Pick<SharedProfile, 'gitName' | 'gitEmail'> | null>;
  discoverSharedProjects: (
    connection: SharedConnection,
    scope: 'shared' | 'all',
    requestId: string
  ) => Promise<SharedDiscovery>;
  cancelSharedDiscovery: (requestId: string) => void;
  // Only the host can read the list. An empty list means host-only, null means unavailable.
  readSharedTeammates: (
    requestId: string,
    connection: SharedConnection,
    host: SharedHost,
    repository: string
  ) => Promise<string[] | null>;
  cancelSharedTeammates: (requestId: string) => void;
  prepareSharedProject: (request: SharedProjectRequest) => Promise<SharedSetupResult>;
  repairSharedCheckout: (projectId: string) => Promise<SharedSetupResult>;
  inspectSharedRelay: (projectId: string) => Promise<SharedSetupResult>;
  configureSharedRelay: (projectId: string, members: string[]) => Promise<SharedSetupResult>;
  updateSharedRelay: (projectId: string, runId: string) => Promise<SharedRelayUpdateResult>;
  cancelUpdateSharedRelay: (runId: string) => Promise<void>;
  onSharedRelayUpdateOutput: (cb: (event: SharedRelayUpdateEvent) => void) => () => void;
  cleanupPersonalRelay: (projectId: string) => Promise<PersonalCleanupResult>;
  sharedStagedDiff: (projectId: string, workspaceId: string) => Promise<string | null>;
  sharedActivity: (projectId: string, workspaceId: string | null) => Promise<SharedActivity | null>;
  listProjects: () => Promise<ProjectConfig[]>;
  addProject: (input: ProjectInput, presetId?: string) => Promise<ProjectConfig>;
  updateProject: (id: string, input: ProjectInput) => Promise<ProjectConfig>;
  deleteProject: (id: string) => Promise<{ ok: boolean }>;
  testConnection: (input: ProjectInput) => Promise<ConnectionTestResult>;
  listTailscalePeers: () => Promise<TailscaleStatusResult>;
  listSshConfigHosts: () => Promise<{ hosts: SshConfigHost[]; error: string | null }>;
  getProjectUsage: (projectId: string, includeUnselected: boolean) => Promise<UsageSnapshot>;
  getAllSnapshots: () => Promise<Record<string, ProjectSnapshot>>;
  getAutoRefresh: () => Promise<boolean>;
  setAutoRefresh: (enabled: boolean) => Promise<{ enabled: boolean }>;
  subscribeInspector: (req: InspectorSubscribeRequest) => Promise<{ subId: string }>;
  unsubscribeInspector: (subId: string) => Promise<{ ok: boolean }>;
  sendAgentMessage: (request: AgentMessageRequest) => Promise<AgentMessageResult>;
  startMcpLogin: (request: McpLoginRequest) => Promise<McpLoginResult>;
  cancelMcpLogin: (projectId: string, attemptId: string) => Promise<void>;
  updateMcpRelay: (projectId: string) => Promise<McpRelayUpdateResult>;
  sendMcpTerminalInput: (
    projectId: string,
    attemptId: string,
    input: TerminalInput
  ) => Promise<TerminalInputResult>;
  openMcpTerminalLink: (
    projectId: string,
    attemptId: string,
    url: string
  ) => Promise<TerminalInputResult>;
  onMcpTerminalOutput: (callback: (event: McpTerminalOutput) => void) => () => void;
  steerBenriAgent: (request: AgentSteerRequest) => Promise<AgentSteerResult>;
  retryBenriAgent: (request: AgentRetryRequest) => Promise<AgentRetryResult>;
  stopBenriAgent: (
    projectId: string,
    sessionId: string
  ) => Promise<{ ok: boolean; error?: string }>;
  listBenriSessions: (projectId: string) => Promise<BenriSessionsListResult>;
  sendTerminalInput: (request: TerminalInputRequest) => Promise<TerminalInputResult>;
  createBenriTerminal: (request: BenriTerminalCreateRequest) => Promise<BenriTerminalCreateResult>;
  listWorkspaceAgents: (
    projectId: string,
    workspaceId: string
  ) => Promise<WorkspaceAgentCatalogResult>;
  createWorkspaceTerminal: (
    request: WorkspaceTerminalCreateRequest
  ) => Promise<WorkspaceTerminalCreateResult>;
  createWorkspaceAgent: (
    request: WorkspaceAgentCreateRequest
  ) => Promise<WorkspaceAgentCreateResult>;
  startProjectChat: (request: ProjectChatStartRequest) => Promise<WorkspaceAgentCreateResult>;
  killBenriTerminal: (
    projectId: string,
    handle: string
  ) => Promise<{ ok: boolean; error?: string }>;
  closeTerminal: (projectId: string, handle: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * Stops one of the user's Benri chats and moves it to History. Without
   * `confirmed`, a chat that is running a turn stays untouched and `busy` is set.
   */
  closeAgent: (
    projectId: string,
    sessionId: string,
    confirmed: boolean
  ) => Promise<{ ok: boolean; busy?: boolean; error?: string }>;
  deleteBenriSession: (
    projectId: string,
    sessionId: string
  ) => Promise<{ ok: boolean; error?: string }>;
  getGomindStatus: (projectId: string) => Promise<GomindAuthStatus>;
  getAllGomindStatuses: () => Promise<Record<string, GomindAuthStatus>>;
  connectGomind: (params: {
    projectId: string;
    projectName?: string;
    mcpUrl: string;
    collection?: string;
  }) => Promise<GomindAuthStatus>;
  cancelGomindConnect: (projectId: string) => Promise<{ ok: boolean }>;
  verifyGomind: (
    projectId: string,
    mcpUrl?: string,
    collection?: string
  ) => Promise<GomindAuthStatus>;
  disconnectGomind: (projectId: string) => Promise<GomindAuthStatus>;
  listGomindCollections: (projectId: string) => Promise<{
    ok: boolean;
    collections: GomindCollectionInfo[];
    error: string | null;
  }>;
  getProjectTasks: (projectId: string) => Promise<ProjectTasksSnapshot>;
  syncProjectTasks: (projectId: string) => Promise<ProjectTasksSnapshot>;
  createTaskWorkspace: (request: TaskWorkspaceRequest) => Promise<TaskWorkspaceResult>;
  getWorkspaceGit: (
    projectId: string,
    workspaceId: string,
    page?: WorkspaceCommitPage
  ) => Promise<WorkspaceGitSummary | null>;
  cancelWorkspaceGit: (projectId: string, workspaceId: string) => Promise<void>;
  listWorkspaceFiles: (target: WorkspaceFileTarget) => Promise<WorkspaceFileIndex | null>;
  readWorkspaceFile: (
    target: WorkspaceFileTarget,
    path: string
  ) => Promise<WorkspaceFilePreview | null>;
  saveWorkspaceFile: (
    target: WorkspaceFileTarget,
    edit: WorkspaceFileEdit
  ) => Promise<WorkspaceFileSave>;
  editWorkspaceTree: (
    target: WorkspaceFileTarget,
    edit: WorkspaceTreeEdit
  ) => Promise<WorkspaceTreeResult>;
  cancelWorkspaceFiles: (target: WorkspaceFileTarget, kind: 'tree' | 'preview') => Promise<void>;
  openTaskChat: (view: TaskChatView) => Promise<TaskChatHistoryResult>;
  deleteTaskChat: (view: TaskChatView, conversationId: string) => Promise<TaskChatHistoryResult>;
  sendTaskChat: (request: TaskChatRequest) => Promise<TaskChatResult>;
  endTaskChat: (viewId: string) => Promise<void>;
  onTaskChatUpdate: (cb: (event: TaskChatUpdateEvent) => void) => () => void;
  removeWorkspace: (request: WorkspaceRemoveRequest) => Promise<WorkspaceRemoveResult>;
  runWorkspaceSetup: (projectId: string, workspaceId: string) => Promise<WorkspaceSetupResult>;
  getTaskComments: (
    projectId: string,
    taskId: string,
    mode?: 'recent'
  ) => Promise<{ ok: boolean; comments: GomindTaskComment[]; error: string | null }>;
  updateTaskStatus: (
    req: TaskStatusUpdateRequest
  ) => Promise<{ ok: boolean; task: GomindTaskInfo | null; error: string | null }>;
  addTaskComment: (
    req: TaskCommentAddRequest
  ) => Promise<{ ok: boolean; comment: GomindTaskComment | null; error: string | null }>;
  draftWorkflowYaml: (params: {
    projectId: string;
    collection?: string;
    provider?: ProviderKind;
  }) => Promise<WorkflowDraftResult>;
  getDefaultWorkflowYaml: (collection?: string) => Promise<string>;
  readRepoWorkflow: (projectId: string) => Promise<RepoWorkflowFile>;
  writeRepoWorkflow: (request: WriteRepoWorkflowRequest) => Promise<WriteRepoWorkflowResult>;
  openCodeRules: (
    projectId: string,
    revision: string,
    viewId: string
  ) => Promise<RuleResult<RuleLibrary>>;
  closeCodeRules: (viewId: string) => Promise<void>;
  saveCodeRule: (
    viewId: string,
    file: CodeRule,
    original: string | null
  ) => Promise<RuleResult<CodeRule>>;
  matchCodeRule: (viewId: string, markdown: string) => Promise<RuleResult<RuleMatches>>;
  askCodeRules: (
    viewId: string,
    question: RuleQuestion
  ) => Promise<RuleResult<Pick<RuleLibrary, 'turns' | 'historyWarning'>>>;
  stopCodeRules: (viewId: string) => Promise<void>;
  clearRuleChat: (viewId: string) => Promise<RuleResult<null>>;
  onTasksUpdate: (callback: (snapshot: ProjectTasksSnapshot) => void) => () => void;
  onGomindStatusUpdate: (
    callback: (payload: { projectId: string; status: GomindAuthStatus }) => void
  ) => () => void;
  listRelayAccounts: (projectId: string, force?: boolean) => Promise<RelayAccountsListResult>;
  deleteRelayAccount: (
    projectId: string,
    accountId: string
  ) => Promise<{ ok: boolean; error: string | null }>;
  startRelayAccountLogin: (
    req: AccountLoginStartRequest
  ) => Promise<{ loginId: string; error: string | null }>;
  sendRelayAccountLoginInput: (
    projectId: string,
    loginId: string,
    text: string
  ) => Promise<{ ok: boolean }>;
  cancelRelayAccountLogin: (projectId: string, loginId: string) => Promise<{ ok: boolean }>;
  openExternalUrl: (url: string) => Promise<{ ok: boolean }>;
  onAccountLoginEvent: (callback: (event: AccountLoginEvent) => void) => () => void;
  onInspectorStream: (callback: (event: InspectorStreamEvent) => void) => () => void;
  onSnapshotUpdate: (callback: (snapshot: ProjectSnapshot) => void) => () => void;
  onPollState: (callback: (state: { projectId: string; polling: boolean }) => void) => () => void;
  getPullRequestStatuses: (urls: string[]) => Promise<Record<string, PullRequestStatus>>;
  getBranchPullRequests: (
    repo: string,
    branch: string,
    force?: boolean
  ) => Promise<BranchPullRequestsResult>;
  runWorkspaceSkill: (request: WorkspaceSkillRequest) => Promise<SkillRunResult>;
  getAutopilotConfig: (projectId: string) => Promise<AutopilotConfigSnapshot>;
  saveAutopilotConfig: (request: AutopilotSaveRequest) => Promise<AutopilotSaveResult>;
  getAutopilotEnv: (projectId: string) => Promise<AutopilotEnvSnapshot>;
  saveAutopilotEnv: (request: AutopilotEnvSaveRequest) => Promise<AutopilotEnvSnapshot>;
  listAutopilotCatalog: (projectId: string) => Promise<AutopilotCatalogResult>;
  listProviderModels: (
    projectId: string,
    provider: ProviderKind,
    model?: string,
    sessionId?: string
  ) => Promise<ProviderModelChoice[] | null>;
  listAutopilotRuns: (projectId: string) => Promise<{
    ok: boolean;
    runs: AutopilotRunInfo[];
    error: string | null;
  }>;
  resolveAutopilotDependencies: (
    projectId: string,
    workspaceId: string
  ) => Promise<AutopilotDependencyLookupResult>;
  startAutopilot: (request: AutopilotStartRequest) => Promise<AutopilotStartResult>;
  stopBenriJob: (request: StopJobRequest) => Promise<StopJobResult>;
  stopAutopilot: (projectId: string, runId: string) => Promise<AutopilotActionResult>;
  resumeAutopilot: (request: AutopilotResumeRequest) => Promise<AutopilotActionResult>;
  archiveAutopilotRun: (projectId: string, runId: string) => Promise<AutopilotActionResult>;
  listProjectSkills: (projectId: string) => Promise<{
    ok: boolean;
    root: string | null;
    skills: RepoSkill[];
    agents?: string[];
    error: string | null;
  }>;
  getVoiceStatus: () => Promise<VoiceStatus>;
  downloadVoiceModel: () => Promise<VoiceActionResult>;
  cancelVoiceDownload: () => Promise<VoiceActionResult>;
  removeVoiceModel: () => Promise<VoiceActionResult>;
  requestVoiceMicAccess: () => Promise<VoiceMicAccessResult>;
  transcribeVoice: (pcm16: Uint8Array, sampleRate: number) => Promise<VoiceTranscribeResult>;
  onVoiceStatus: (callback: (status: VoiceStatus) => void) => () => void;
  getAssistantStatus: () => Promise<AssistantStatusResult>;
  listAssistantDocs: () => Promise<AssistantManualDoc[]>;
  readAssistantDoc: (file: string) => Promise<AssistantManualContent | null>;
  openAssistantHistory: () => Promise<AssistantHistoryResult>;
  deleteAssistantConversation: (conversationId: string) => Promise<AssistantHistoryResult>;
  sendAssistantMessage: (request: AssistantSendRequest) => Promise<AssistantSendResult>;
  cancelAssistantTurn: (turnId: string) => Promise<void>;
  installLocalCli: (provider: ProviderKind, runId: string) => Promise<AssistantSetupResult>;
  startLocalCliLogin: (provider: ProviderKind, runId: string) => Promise<AssistantSetupResult>;
  sendLocalCliLoginInput: (runId: string, text: string) => Promise<{ ok: boolean }>;
  cancelLocalCliSetup: (runId: string) => Promise<void>;
  onAssistantStream: (callback: (event: AssistantStreamEvent) => void) => () => void;
  onAssistantSetupEvent: (callback: (event: AssistantSetupEvent) => void) => () => void;
}
