import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  safeStorage,
  shell,
  systemPreferences,
} from 'electron';
import type { AssistantSetupEvent, AssistantStreamEvent } from '../src/shared/assistant';
import type {
  AutopilotEnvSaveRequest,
  AutopilotResumeRequest,
  AutopilotSaveRequest,
  AutopilotStartRequest,
} from '../src/shared/autopilot';
import { isReasoningEffort, validModelId } from '../src/shared/autopilot-model';
import { validChatImages } from '../src/shared/chat-images';
import { hasControlCharacters } from '../src/shared/control-characters';
import { type StopJobRequest, validJobId } from '../src/shared/jobs';
import { type SharedSetupResult, validMembers } from '../src/shared/shared-relay';
import { isSkillName } from '../src/shared/skills';
import { DEFAULT_THEME, findTheme, type Theme } from '../src/shared/themes';
import {
  type AccountLoginEvent,
  type AccountLoginStartRequest,
  type AgentInfo,
  type AgentMessageRequest,
  type AgentRetryRequest,
  type AgentSteerRequest,
  type BenriTerminalCreateRequest,
  type GomindAuthStatus,
  type InspectorStreamEvent,
  type InspectorSubscribeRequest,
  type McpLoginRequest,
  type McpLoginResult,
  type McpRelayUpdateResult,
  PROVIDER_KINDS,
  type ProjectChatStartRequest,
  type ProjectConfig,
  type ProjectInput,
  type ProjectSnapshot,
  type ProjectTasksSnapshot,
  type ProviderKind,
  providerLabel,
  type TaskCommentAddRequest,
  type TaskStatusUpdateRequest,
  type TaskWorkspaceRequest,
  type TerminalInput,
  type TerminalInputRequest,
  type WorkspaceAgentCreateRequest,
  type WorkspaceAgentCreateResult,
  type WorkspaceRemoveRequest,
  type WorkspaceSkillRequest,
  type WorkspaceTerminalCreateRequest,
  type WriteRepoWorkflowRequest,
} from '../src/shared/types';
import type { VoiceStatus } from '../src/shared/voice';
import { buildDefaultWorkflowYaml } from '../src/shared/workflow';
import { appIconPath } from './app-icon';
import { installAppUpdates } from './services/app-updates';
import { resolveAssistantDocsDir } from './services/assistant-docs';
import { AutopilotService } from './services/autopilot';
import { BenriAssistantService } from './services/benri-assistant';
import { CodeRulesService } from './services/code-rules';
import { listSshConfigHosts } from './services/discovery';
import { GitHubService, type GitHubTarget } from './services/github';
import { GomindAuthService, type SecretCipher } from './services/gomind-auth';
import { GomindTasksService } from './services/gomind-tasks';
import { type ConfirmHost, hostSetup, updateSharedRelay } from './services/host-setup';
import { LocalCliManager } from './services/local-cli';
import { relaunchMacDevBundle } from './services/mac-dev-bundle';
import { FactoryMonitor, testProjectConnection } from './services/monitor';
import { usesPersonalRelay } from './services/personal-relay';
import { ProjectChatService } from './services/project-chat-tools';
import { PullRequestCache } from './services/pull-requests';
import { isRelayMessageId } from './services/relay-events';
import { isBenriAgentId, isBenriTerminalHandle, RelayManager } from './services/relay-manager';
import { normPath } from './services/session-merge';
import { type ConfirmCheckout, repairSharedCheckout } from './services/shared-checkout';
import {
  discoverSharedProjects,
  localGitIdentity,
  readSharedTeammates,
} from './services/shared-discovery';
import { prepareSharedProject } from './services/shared-onboarding';
import { type ConfirmSetup, cleanupPersonalRelay, sharedSetup } from './services/shared-setup';
import { accountEnvironment, installedCliAgents, isCliAgent } from './services/skill-agents';
import { SnapshotCache } from './services/snapshot-cache';
import { ProjectFileError, ProjectStore } from './services/store';
import { listTailscalePeers } from './services/tailscale';
import { TaskChatService } from './services/task-chat';
import { TaskChatStore } from './services/task-chat-store';
import { TaskWorkspaceService } from './services/task-workspace';
import { VoiceService } from './services/voice';
import { draftProjectWorkflowYaml } from './services/workflow-draft';
import { readRepoWorkflow, saveRepoWorkflow } from './services/workflow-file';
import { isWorkspaceCommitPage } from './services/workspace-git';
import { isFileTarget, WorkspaceOperations } from './services/workspace-operations';
import { WorkspaceRemoveService } from './services/workspace-remove';
import { setupTerminalWindow } from './setup-terminal-window';

function isValidWriteWorkflowRequest(value: unknown): value is WriteRepoWorkflowRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const req = value as Partial<WriteRepoWorkflowRequest>;
  const validHash =
    req.expectedHash === null ||
    (typeof req.expectedHash === 'string' && /^[a-f0-9]{64}$/.test(req.expectedHash));
  return (
    typeof req.projectId === 'string' &&
    req.projectId.trim().length > 0 &&
    typeof req.yaml === 'string' &&
    validHash
  );
}

let mainWindow: BrowserWindow | null = null;
let windowTheme: Theme = DEFAULT_THEME;
let store: ProjectStore;
let monitor: FactoryMonitor;
let relayManager: RelayManager;
let github: GitHubService;
let gomindAuth: GomindAuthService;
let gomindTasks: GomindTasksService;
let snapshotCache: SnapshotCache;
let taskChat: TaskChatService;
let projectChats: ProjectChatService;
let codeRules: CodeRulesService;
let voiceService: VoiceService;
let benriAssistant: BenriAssistantService;
const workspaceOperations = new WorkspaceOperations((id, workspaceId) => {
  const target = resolveWorkspace(id, workspaceId);
  if (!target || !monitor.getAllSnapshots()[id]?.connected) return null;
  const owner = target.project.sharedRelay
    ? relayManager.sharedOwner(id)
    : gomindAuth.getOwnerUser(id)?.id;
  return { ...target, owner };
});
let teammateRead: { id: string; controller: AbortController } | null = null;
let discoveryRead: { id: string; controller: AbortController } | null = null;
const relayUpdates = new Map<string, AbortController>();
// Closing the last macOS window suspends polling without changing this preference.
let autoRefreshEnabled = true;
const pullRequests = new PullRequestCache();

function broadcastSnapshot(snapshot: ProjectSnapshot): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('monitor:snapshot-update', snapshot);
  }
}

function broadcastTasksSnapshot(snapshot: ProjectTasksSnapshot): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('gomind:tasks-update', snapshot);
  }
}

function broadcastGomindStatus(projectId: string, status: GomindAuthStatus): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('gomind:status-update', { projectId, status });
  }
}

function broadcastPollState(projectId: string, polling: boolean): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('monitor:poll-state', { projectId, polling });
  }
}

function broadcastStreamEvent(event: InspectorStreamEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('inspector:stream-event', event);
  }
}

function broadcastAccountLoginEvent(event: AccountLoginEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('relay:account-login-event', event);
  }
}

function broadcastVoiceStatus(status: VoiceStatus): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('voice:status-update', status);
  }
}

function broadcastAssistantStream(event: AssistantStreamEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('assistant:stream', event);
  }
}

function broadcastAssistantSetup(event: AssistantSetupEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('assistant:setup-event', event);
  }
}

function isAllowedSessionPermission(permission: string, mediaTypes?: readonly string[]): boolean {
  if (permission === 'clipboard-read' || permission === 'clipboard-sanitized-write') return true;
  if (permission !== 'media') return false;
  if (!mediaTypes || mediaTypes.length === 0) return true;
  return mediaTypes.every((type) => type === 'audio');
}

function rendererUrl() {
  if (!app.isPackaged && process.env.BENRI_DEV === '1') {
    return new URL(process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173').href;
  }
  return pathToFileURL(path.join(__dirname, '..', '..', 'dist', 'index.html')).href;
}

function openMainWindow(): void {
  const iconPath = appIconPath(app.getAppPath(), app.isPackaged);
  const icon = iconPath ? nativeImage.createFromPath(iconPath) : undefined;
  if (icon && !icon.isEmpty()) app.dock?.setIcon(icon);
  mainWindow = new BrowserWindow({
    icon,
    show: false,
    width: 1360,
    height: 880,
    minWidth: 980,
    minHeight: 640,
    title: 'Benri',
    backgroundColor: '#0b0e14',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Wait for the renderer's first paint with the saved palette.
  const windowSession = mainWindow.webContents.session;
  windowSession.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    if (!webContents || webContents !== mainWindow?.webContents) return false;
    if (webContents.mainFrame.url !== rendererUrl()) return false;
    const mediaTypes =
      details.mediaType && details.mediaType !== 'unknown' ? [details.mediaType] : undefined;
    return isAllowedSessionPermission(permission, mediaTypes);
  });
  windowSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const trusted =
      webContents === mainWindow?.webContents && webContents.mainFrame.url === rendererUrl();
    const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined;
    callback(trusted && isAllowedSessionPermission(permission, mediaTypes));
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (!mainWindow) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      message: 'Discard unsaved file changes?',
      detail: 'You have edits in Benri that may not be saved on the project server.',
      buttons: ['Keep editing', 'Discard changes'],
      cancelId: 0,
      defaultId: 0,
    });
    if (choice === 1) event.preventDefault();
  });
  void mainWindow.loadURL(rendererUrl());

  mainWindow.on('closed', () => {
    workspaceOperations.clear();
    teammateRead?.controller.abort();
    discoveryRead?.controller.abort();
    for (const controller of relayUpdates.values()) controller.abort();
    relayUpdates.clear();
    taskChat.clear();
    codeRules.clear();
    benriAssistant?.clear();
    mainWindow = null;
  });

  void gomindAuth.hydrateMissingUsers();
  relayManager.syncProjects(store.list());
  applyAutoRefresh();
  if (autoRefreshEnabled) void monitor.refreshAll();
}

function applyAutoRefresh(): void {
  monitor.setAutoRefresh(autoRefreshEnabled);
  gomindTasks.setAutoRefresh(autoRefreshEnabled);
}

function stopServices(): void {
  workspaceOperations.clear();
  benriAssistant?.clear();
  codeRules?.clear();
  voiceService?.stop();
  github?.stop();
  monitor?.stop();
  gomindTasks?.stop();
  snapshotCache?.flush();
  relayManager?.stopAll();
  gomindAuth?.stopAll();
}

function resolveWorkspace(projectId: string, workspaceId: string) {
  const project = store.get(projectId);
  const snapshot = project && monitor.getAllSnapshots()[project.id];
  const workspace = snapshot?.workspaces.find((ws) => ws.id === workspaceId);
  if (!project || !workspace?.path) return null;
  return { project, workspace };
}

type ResolvedWorkspace = NonNullable<ReturnType<typeof resolveWorkspace>>;
async function syncProjectGomindAuth(projectId: string, force = false): Promise<void> {
  if (!relayManager || !gomindAuth || !store) return;
  const project = store.get(projectId);
  if (!project || !relayManager.isConnected(projectId)) return;
  const creds = await gomindAuth
    .getRelayCredentials(projectId, project.gomind?.mcpUrl)
    .catch(() => null);
  if (!creds) return;
  const res = await relayManager
    .syncGomindAuth(projectId, creds, { force })
    .catch(() => ({ synced: false, relayAuth: null }));
  if (res.relayAuth) {
    await gomindAuth.adoptRelayTokens(projectId, res.relayAuth).catch(() => false);
  }
}

async function prepareProjectGomindMcp(
  project: ProjectConfig
): Promise<{ url: string; token: string } | null> {
  if (!gomindAuth) return null;
  const creds = await gomindAuth
    .getRelayCredentials(project.id, project.gomind?.mcpUrl)
    .catch(() => null);
  if (creds) {
    let token = creds.accessToken;
    if (relayManager?.isConnected(project.id)) {
      const res = await relayManager
        .syncGomindAuth(project.id, creds)
        .catch(() => ({ synced: false, relayAuth: null }));
      if (res.relayAuth) {
        await gomindAuth.adoptRelayTokens(project.id, res.relayAuth).catch(() => false);
        token = res.relayAuth.accessToken;
      }
    }
    return { url: creds.mcpUrl, token };
  }
  return gomindAuth.getMcpConnection(project.id, project.gomind?.mcpUrl).catch(() => null);
}

async function prepareProjectGomindMcpUrl(project: ProjectConfig): Promise<string | null> {
  if (!gomindAuth || !relayManager?.isConnected(project.id)) return null;
  const creds = await gomindAuth
    .getRelayCredentials(project.id, project.gomind?.mcpUrl)
    .catch(() => null);
  if (!creds) return null;
  const res = await relayManager
    .syncGomindAuth(project.id, creds)
    .catch(() => ({ synced: false, relayAuth: null }));
  if (res.relayAuth) {
    await gomindAuth.adoptRelayTokens(project.id, res.relayAuth).catch(() => false);
  }
  return res.synced ? creds.mcpUrl : null;
}

async function startBenriWorkspaceAgent(
  { project, workspace }: ResolvedWorkspace,
  agent: string,
  prompt: string,
  request: WorkspaceAgentCreateRequest
): Promise<WorkspaceAgentCreateResult> {
  if (!isCliAgent(agent)) {
    return { ok: false, error: 'Benri chat mode supports Claude, Codex, and Antigravity.' };
  }
  if (request.reasoningEffort !== undefined && !isReasoningEffort(agent, request.reasoningEffort)) {
    return { ok: false, error: 'Invalid reasoning effort for this agent.' };
  }
  if (request.accountId || project.sharedRelay) {
    try {
      await accountEnvironment(
        project,
        { name: 'chat', arguments: '', agent, accountId: request.accountId },
        relayManager
      );
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  const title =
    request.title?.trim() ||
    (prompt ? prompt.split('\n', 1)[0].slice(0, 80) : providerLabel(agent));
  const gomindMcp = await prepareProjectGomindMcp(project);
  const started = await relayManager.startBenriAgent({
    projectId: project.id,
    provider: agent,
    reasoningEffort: request.reasoningEffort,
    worktreePath: workspace.path,
    title,
    prompt,
    accountId: request.accountId,
    gomindMcp,
  });
  if (!started.ok) return started;
  const createdAgent: AgentInfo = {
    sessionId: started.sessionId,
    source: 'benri',
    readOnly: false,
    owned: true,
    archived: false,
    kind: 'chat',
    agentType: agent,
    state: prompt ? 'working' : 'idle',
    title,
    worktreeId: workspace.id,
    worktreePath: workspace.path,
    terminalHandle: null,
    paneKey: null,
    lastPrompt: prompt || null,
    lastReply: null,
    createdAt: Date.now() / 1000,
    updatedAt: Date.now() / 1000,
  };
  monitor.applyWorkspaceAgent(project, createdAgent);
  void monitor.pollProject(project, true).catch(() => {});
  return {
    ok: true,
    surface: 'chat',
    agent: createdAgent,
  };
}

function projectChat(projectId: string, sessionId: string) {
  const snapshot = monitor.getAllSnapshots()[projectId];
  if (!snapshot?.connected) return;
  const projectScoped = snapshot.projectChats?.find(
    (agent) => agent.kind === 'chat' && agent.sessionId === sessionId
  );
  if (projectScoped && !projectScoped.readOnly && !projectScoped.archived) return projectScoped;
  for (const workspace of snapshot.workspaces) {
    const chat = workspace.agents.find(
      (agent) => agent.kind === 'chat' && agent.sessionId === sessionId
    );
    if (chat && !chat.readOnly && !chat.archived) return chat;
  }
}

function modelQuery(kind: unknown, model: unknown) {
  const provider = PROVIDER_KINDS.find((item) => item === kind);
  if (!provider || (model !== undefined && (provider !== 'antigravity' || !validModelId(model)))) {
    return null;
  }
  return { provider, model };
}

function modelAccount(projectId: string, provider: ProviderKind, sessionId: unknown) {
  if (sessionId === undefined) return '';
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) return null;
  const chat = projectChat(projectId, sessionId);
  if (chat?.source !== 'benri' || chat.agentType !== provider) return null;
  return chat.accountId ?? '';
}

function chatOptionsError({
  projectId,
  sessionId,
  images,
  reasoningEffort,
  effortFromDefault,
}: AgentMessageRequest) {
  if (
    (effortFromDefault !== undefined && typeof effortFromDefault !== 'boolean') ||
    (effortFromDefault && !reasoningEffort)
  )
    return 'Invalid default effort for this chat.';
  if (!images && reasoningEffort === undefined) return null;
  const chat = projectChat(projectId, sessionId);
  if (chat?.source !== 'benri') return 'Reopen this chat before sending.';
  if (reasoningEffort === undefined) return null;
  const provider = PROVIDER_KINDS.find((kind) => kind === chat.agentType);
  if (
    !provider ||
    (chat.autopilot && (effortFromDefault || chat.autopilot.role !== 'step')) ||
    !isReasoningEffort(provider, reasoningEffort)
  ) {
    return 'Invalid reasoning effort for this chat.';
  }
  return null;
}

function isAuthorizedFrame(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  const frame = event.senderFrame;
  return Boolean(
    frame && frame === mainWindow?.webContents.mainFrame && frame.url === rendererUrl()
  );
}

function registerAutopilotIpcHandlers(): void {
  const autopilot = new AutopilotService({
    getProject: (id) => store.get(id),
    updateProject: (id, input) => store.update(id, input),
    onProjectUpdated: (updated) => {
      relayManager.syncProjects(store.list());
      monitor.syncSchedules();
      gomindTasks.syncSchedules();
      void gomindTasks.syncProject(updated);
    },
    monitor,
    relay: relayManager,
    tasks: gomindTasks,
    prepareGomindMcpUrl: prepareProjectGomindMcpUrl,
  });

  ipcMain.handle('autopilot:get-config', (event, projectId: string) => {
    if (!isAuthorizedFrame(event) || typeof projectId !== 'string') {
      return {
        ok: false,
        source: 'none',
        config: null,
        repoRoot: null,
        repoPath: null,
        benriHash: null,
        repoHash: null,
        error: 'Unauthorized request.',
      };
    }
    return autopilot.getConfig(projectId);
  });

  ipcMain.handle('autopilot:save-config', (event, request: AutopilotSaveRequest) => {
    if (!isAuthorizedFrame(event) || !request || typeof request.projectId !== 'string') {
      return { ok: false, code: 'invalid', error: 'Invalid Autopilot save request.' };
    }
    return autopilot.saveConfig(request);
  });

  ipcMain.handle('autopilot:get-env', (event, projectId: string) => {
    if (!isAuthorizedFrame(event) || typeof projectId !== 'string') {
      return { ok: false, canEdit: false, entries: [], error: 'Unauthorized request.' };
    }
    return autopilot.getEnv(projectId);
  });

  ipcMain.handle('autopilot:save-env', (event, request: AutopilotEnvSaveRequest) => {
    if (
      !isAuthorizedFrame(event) ||
      !request ||
      typeof request.projectId !== 'string' ||
      !Array.isArray(request.entries)
    ) {
      return {
        ok: false,
        canEdit: false,
        entries: [],
        error: 'Invalid Autopilot environment request.',
      };
    }
    return autopilot.saveEnv(request);
  });

  ipcMain.handle('autopilot:list-catalog', (event, projectId: string) => {
    if (!isAuthorizedFrame(event) || typeof projectId !== 'string') {
      return { ok: false, root: null, skills: [], harnesses: [], error: 'Unauthorized request.' };
    }
    return autopilot.listCatalog(projectId);
  });

  ipcMain.handle(
    'provider:models',
    async (event, projectId: unknown, kind: unknown, model: unknown, sessionId: unknown) => {
      if (!isAuthorizedFrame(event) || typeof projectId !== 'string') return null;
      const query = modelQuery(kind, model);
      const project = store.get(projectId);
      if (!project || !query) return null;
      const account = modelAccount(projectId, query.provider, sessionId);
      if (account === null) return null;
      const models = await relayManager.listProviderModels(
        project,
        query.provider,
        query.model,
        account
      );
      if (store.get(projectId) !== project || !isAuthorizedFrame(event)) return null;
      return modelAccount(projectId, query.provider, sessionId) === account ? models : null;
    }
  );

  ipcMain.handle('autopilot:list-runs', (event, projectId: string) => {
    if (!isAuthorizedFrame(event) || typeof projectId !== 'string') {
      return { ok: false, runs: [], error: 'Unauthorized request.' };
    }
    return autopilot.listRuns(projectId);
  });

  ipcMain.handle(
    'autopilot:resolve-dependencies',
    (event, projectId: string, workspaceId: string) => {
      if (
        !isAuthorizedFrame(event) ||
        typeof projectId !== 'string' ||
        typeof workspaceId !== 'string'
      ) {
        return {
          ok: false,
          checkedGomind: false,
          taskId: null,
          predicates: [],
          dependsOnTaskIds: [],
          matchedWorkspaceIds: [],
          notes: [],
          error: 'Unauthorized request.',
        };
      }
      return autopilot.resolveDependencies(projectId, workspaceId);
    }
  );

  ipcMain.handle('autopilot:start', (event, request: AutopilotStartRequest) => {
    if (!isAuthorizedFrame(event) || !request || typeof request.projectId !== 'string') {
      return { ok: false, error: 'Invalid Autopilot start request.' };
    }
    return autopilot.startRun(request);
  });

  ipcMain.handle('autopilot:stop', (event, projectId: string, runId: string) => {
    if (
      !isAuthorizedFrame(event) ||
      typeof projectId !== 'string' ||
      typeof runId !== 'string' ||
      !/^benri-auto-[a-zA-Z0-9_-]{1,64}$/.test(runId)
    ) {
      return { ok: false, error: 'Invalid Autopilot stop request.' };
    }
    return autopilot.stopRun(projectId, runId);
  });

  ipcMain.handle('autopilot:resume', (event, request: AutopilotResumeRequest) => {
    if (
      !isAuthorizedFrame(event) ||
      !request ||
      typeof request.projectId !== 'string' ||
      typeof request.runId !== 'string' ||
      !/^benri-auto-[a-zA-Z0-9_-]{1,64}$/.test(request.runId)
    ) {
      return { ok: false, error: 'Invalid Autopilot resume request.' };
    }
    return autopilot.resumeRun(request);
  });

  ipcMain.handle('autopilot:archive', (event, projectId: string, runId: string) => {
    if (
      !isAuthorizedFrame(event) ||
      typeof projectId !== 'string' ||
      typeof runId !== 'string' ||
      !/^benri-auto-[a-zA-Z0-9_-]{1,64}$/.test(runId)
    ) {
      return { ok: false, error: 'Invalid Autopilot archive request.' };
    }
    return autopilot.archiveRun(projectId, runId);
  });
}

function withPersonalUsage(project: ProjectConfig, result: SharedSetupResult): SharedSetupResult {
  if (
    !result.ok ||
    result.server.personalRelay !== 'idle' ||
    !usesPersonalRelay(project, store.list())
  )
    return result;
  return { ok: true, server: { ...result.server, personalRelay: 'required' } };
}

const confirmHost: ConfirmHost = async ({ host, server, repository, previous, members }) => {
  const parent = mainWindow;
  if (!parent) return false;
  const answer = await dialog.showMessageBox(parent, {
    type: 'warning',
    title: 'Share a development environment',
    message: `Allow the team to run commands as ${host.login} on ${server}?`,
    detail: [
      repository,
      `All members can use ${host.login}’s files and credentials, including those outside this project. Only share a dedicated development machine with people you trust.`,
      `Previous members  ${previous.join(', ') || 'None'}`,
      `New members  ${members.join(', ')}`,
      'Benri runs the relay in your SSH account. It leaves Linux accounts and checkout permissions unchanged.',
    ].join('\n\n'),
    buttons: ['Cancel', previous.length ? 'Apply access' : 'Share project'],
    defaultId: 0,
    cancelId: 0,
  });
  return answer.response === 1 && !parent.isDestroyed();
};

const confirmSharedSetup: ConfirmSetup = async ({
  host,
  install,
  repository,
  previous,
  members: approved,
}) => {
  const parent = mainWindow;
  if (!parent) return null;
  const answer = await dialog.showMessageBox(parent, {
    type: 'warning',
    title: 'Benri shared relay',
    message: install ? 'Set up this shared Linux server?' : 'Replace this project’s member list?',
    detail: [
      host,
      repository,
      install
        ? 'Use sudo to create or repair the benri user, benri-access group, /var/lib/benri/workspaces, systemd service and local socket. Existing checkouts keep their ownership.'
        : 'Use sudo to update the project policy and Linux group.',
      `Previous members  ${previous.join(', ') || 'None'}`,
      `New members  ${approved.join(', ')}`,
      'If sudo needs a password, Benri will open a setup terminal here. The installing SSH user remains administrator. All members can run commands as benri and access its files, including saved credentials.',
    ].join('\n\n'),
    buttons: ['Cancel', install ? 'Set up server' : 'Apply access'],
    defaultId: 0,
    cancelId: 0,
  });
  if (answer.response !== 1 || parent.isDestroyed()) return null;
  return setupTerminalWindow(parent, rendererUrl(), windowTheme.id);
};

const confirmCheckout: ConfirmCheckout = async (host, root, grantFiles) => {
  if (!mainWindow) return false;
  const answer = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Shared checkout access',
    message: 'Allow benri to use this trusted checkout?',
    detail: [
      host,
      root,
      grantFiles
        ? 'Grant benri read and write access to files and directories you own here, including Git metadata and future files. Allow traversal of private parent directories you own. Ownership stays unchanged.'
        : 'The checkout is writable. Its file permissions will stay unchanged.',
      'Trust this exact directory in the benri Git configuration. All shared users can modify this checkout, including hooks and scripts you may run. Removing a project does not undo these changes.',
    ].join('\n\n'),
    buttons: ['Cancel', 'Allow checkout access'],
    defaultId: 0,
    cancelId: 0,
  });
  return answer.response === 1;
};

async function configureShared(project: ProjectConfig, current: () => boolean, members: string[]) {
  if (project.sharedRelay?.host) {
    const configured = await hostSetup(project, current, {
      action: 'configure',
      members,
      confirm: confirmHost,
    });
    if (configured.ok && current()) relayManager.restartShared(project.id);
    return configured;
  }
  const result = await sharedSetup(project, current, { members, confirm: confirmSharedSetup });
  if (!result.ok || !current()) return result;
  relayManager.restartShared(project.id);
  if (result.server.checkoutReady) return withPersonalUsage(project, result);
  return withPersonalUsage(project, await repairSharedCheckout(project, current, confirmCheckout));
}

async function sharedTeammates(
  event: Electron.IpcMainInvokeEvent,
  id: unknown,
  connection: unknown,
  host: unknown,
  repository: unknown
) {
  if (!isAuthorizedFrame(event) || typeof id !== 'string' || !id || id.length > 64) return null;
  teammateRead?.controller.abort();
  const controller = new AbortController();
  teammateRead = { id, controller };
  try {
    const names = await readSharedTeammates(connection, host, repository, controller.signal);
    return !controller.signal.aborted && isAuthorizedFrame(event) ? names : null;
  } catch {
    return null;
  } finally {
    if (teammateRead?.controller === controller) teammateRead = null;
  }
}

async function sharedDiscovery(
  event: Electron.IpcMainInvokeEvent,
  connection: unknown,
  scope: unknown,
  id: unknown
) {
  const unavailable = { ok: false, error: 'Could not check for shared projects.' };
  if (!isAuthorizedFrame(event) || typeof id !== 'string' || !id || id.length > 64)
    return unavailable;
  if (scope !== 'shared' && scope !== 'all') return unavailable;
  discoveryRead?.controller.abort();
  const controller = new AbortController();
  discoveryRead = { id, controller };
  try {
    const result = await discoverSharedProjects(connection, scope, controller.signal);
    return !controller.signal.aborted && isAuthorizedFrame(event) ? result : unavailable;
  } finally {
    if (discoveryRead?.controller === controller) discoveryRead = null;
  }
}

function registerSharedHandlers() {
  const busy = new Set<string>();
  const unavailable = { ok: false, error: 'Save a shared project before checking this server.' };
  ipcMain.handle('shared:git-identity', (event) =>
    isAuthorizedFrame(event) ? localGitIdentity() : null
  );
  ipcMain.handle('shared:discover', sharedDiscovery);
  ipcMain.on('shared:cancel-discovery', (event, id: unknown) => {
    if (isAuthorizedFrame(event) && discoveryRead && discoveryRead.id === id)
      discoveryRead.controller.abort();
  });
  ipcMain.handle('shared:teammates', sharedTeammates);
  ipcMain.on('shared:cancel-teammates', (event, id: unknown) => {
    if (isAuthorizedFrame(event) && teammateRead && teammateRead.id === id)
      teammateRead.controller.abort();
  });
  let preparing = false;
  ipcMain.handle('shared:prepare', async (event, request: unknown) => {
    if (!isAuthorizedFrame(event) || preparing || busy.size > 0)
      return {
        ok: false,
        error: 'Cannot start setup. Check for another server change in progress.',
      };
    preparing = true;
    try {
      return await prepareSharedProject(request, () => isAuthorizedFrame(event), confirmHost);
    } catch {
      return {
        ok: false,
        code: 'recheck',
        error:
          'Could not confirm setup. Refresh projects and check the server before trying again.',
      };
    } finally {
      preparing = false;
    }
  });
  ipcMain.handle('shared:repair-checkout', async (event, id: unknown) => {
    const project = isAuthorizedFrame(event) && typeof id === 'string' ? store.get(id) : undefined;
    if (!project?.sharedRelay || project.sharedRelay.host || !mainWindow) return unavailable;
    if (preparing || busy.has(project.id))
      return { ok: false, error: 'A server change is already in progress.' };
    busy.add(project.id);
    const current = () => store.get(project.id) === project && isAuthorizedFrame(event);
    try {
      const result = await repairSharedCheckout(project, current, confirmCheckout);
      if (result.ok && current()) void monitor.pollProject(project, true);
      return withPersonalUsage(project, result);
    } catch {
      return {
        ok: false,
        code: 'recheck',
        error: 'Could not confirm checkout access. Check the server again.',
      };
    } finally {
      busy.delete(project.id);
    }
  });
  ipcMain.handle('shared:inspect', async (event, id: unknown) => {
    const project = isAuthorizedFrame(event) && typeof id === 'string' ? store.get(id) : undefined;
    if (!project?.sharedRelay) return unavailable;
    const inspect = project.sharedRelay.host ? hostSetup : sharedSetup;
    const result = await inspect(
      project,
      () => store.get(project.id) === project && isAuthorizedFrame(event)
    );
    if (
      result.ok &&
      result.server.ready &&
      result.server.permitted &&
      !relayManager.isConnected(project.id)
    )
      relayManager.restartShared(project.id);
    return withPersonalUsage(project, result);
  });
  ipcMain.handle('shared:configure', async (event, id: unknown, members: unknown) => {
    const project = isAuthorizedFrame(event) && typeof id === 'string' ? store.get(id) : undefined;
    if (!project?.sharedRelay || !mainWindow) return unavailable;
    if (!validMembers(members))
      return {
        ok: false,
        code: 'members',
        error:
          'Use existing Linux usernames, up to 64 including the installer. Exclude root and benri.',
      };
    if (preparing || busy.has(project.id))
      return { ok: false, error: 'A server change is already in progress.' };
    busy.add(project.id);
    const current = () => store.get(project.id) === project && isAuthorizedFrame(event);
    try {
      return await configureShared(project, current, members);
    } catch {
      return {
        ok: false,
        code: 'recheck',
        error: 'Could not confirm server changes. Check the server again.',
      };
    } finally {
      busy.delete(project.id);
    }
  });
  async function handleSharedRelayUpdate(
    event: Electron.IpcMainInvokeEvent,
    id: unknown,
    runId: unknown
  ) {
    const project = isAuthorizedFrame(event) && typeof id === 'string' ? store.get(id) : undefined;
    if (!project?.sharedRelay?.host || !mainWindow) {
      return {
        ok: false as const,
        error: 'Only host-managed shared Linux relays can be updated here.',
        exitCode: null,
      };
    }
    if (typeof runId !== 'string' || !runId || runId.length > 64 || relayUpdates.has(runId)) {
      return { ok: false as const, error: 'Invalid update request.', exitCode: null };
    }
    if (preparing || busy.has(project.id)) {
      return {
        ok: false as const,
        error: 'A server change is already in progress.',
        exitCode: null,
      };
    }
    return runSharedRelayUpdate(event, project, runId);
  }

  async function runSharedRelayUpdate(
    event: Electron.IpcMainInvokeEvent,
    project: ProjectConfig,
    runId: string
  ) {
    const controller = new AbortController();
    busy.add(project.id);
    relayUpdates.set(runId, controller);
    const sendOutput = (stream: 'stdout' | 'stderr' | 'status', text: string) => {
      if (isAuthorizedFrame(event) && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('shared:update-output', { runId, stream, text });
      }
    };
    try {
      const result = await updateSharedRelay(project, sendOutput, controller.signal);
      if (result.ok && store.get(project.id) === project) {
        sendOutput('status', 'Starting updated listener and reconnecting Benri relay…\n');
        relayManager.restartShared(project.id);
      }
      return result;
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : 'Could not update the shared relay.',
        exitCode: null,
      };
    } finally {
      if (relayUpdates.get(runId) === controller) relayUpdates.delete(runId);
      busy.delete(project.id);
    }
  }

  ipcMain.handle('shared:update-relay', (event, id: unknown, runId: unknown) =>
    handleSharedRelayUpdate(event, id, runId)
  );
  ipcMain.handle('shared:cancel-update', (event, runId: unknown) => {
    if (!isAuthorizedFrame(event) || typeof runId !== 'string') return;
    relayUpdates.get(runId)?.abort();
  });
  ipcMain.handle('shared:cleanup-personal', async (event, id: unknown) => {
    const project = isAuthorizedFrame(event) && typeof id === 'string' ? store.get(id) : undefined;
    if (!project?.sharedRelay || project.sharedRelay.host || !mainWindow) return unavailable;
    const owner = relayManager.sharedOwner(project.id);
    if (!owner) return { ok: false, error: 'Connect to the shared relay before cleanup.' };
    if (preparing || busy.has(project.id))
      return { ok: false, error: 'A server change is already in progress.' };
    const current = () =>
      isAuthorizedFrame(event) &&
      store.get(project.id) === project &&
      relayManager.sharedOwner(project.id) === owner &&
      !usesPersonalRelay(project, store.list());
    busy.add(project.id);
    try {
      return await cleanupPersonalRelay(project, owner, current, async (login) => {
        if (!mainWindow) return false;
        const answer = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Clean up personal relay',
          message: `Remove the personal relay for ${login} on ${project.serverAddress}?`,
          detail: [
            'Only these two files will be removed from your SSH account.',
            '~/.local/share/benri/benri-relay\n~/.local/share/benri/benri-relay.sha256',
            'Credentials, session history, workspaces and the shared relay stay in place. Other desktops using single-user mode can reinstall the personal relay.',
          ].join('\n\n'),
          buttons: ['Cancel', 'Remove files'],
          defaultId: 0,
          cancelId: 0,
        });
        return answer.response === 1;
      });
    } finally {
      busy.delete(project.id);
    }
  });
  ipcMain.handle('shared:staged', async (event, id: unknown, workspaceId: unknown) => {
    if (!isAuthorizedFrame(event) || typeof id !== 'string' || typeof workspaceId !== 'string')
      return null;
    const target = resolveWorkspace(id, workspaceId);
    if (!target?.project.sharedRelay || !target.workspace.path) return null;
    const result = await relayManager.stagedDiff(target.project, target.workspace.path);
    const current = resolveWorkspace(id, workspaceId);
    return current?.project === target.project &&
      current.workspace.path === target.workspace.path &&
      isAuthorizedFrame(event)
      ? result
      : null;
  });
  ipcMain.handle('shared:activity', async (event, id: unknown, workspaceId: unknown) => {
    if (
      !isAuthorizedFrame(event) ||
      typeof id !== 'string' ||
      (workspaceId !== null && typeof workspaceId !== 'string')
    )
      return null;
    const project = store.get(id);
    if (!project?.sharedRelay) return null;
    const path = workspaceId === null ? null : resolveWorkspace(id, workspaceId)?.workspace.path;
    if (path === undefined) return null;
    const result = await relayManager.activity(project, path);
    return store.get(id) === project ? result : null;
  });
}

function githubTarget(
  event: Electron.IpcMainInvokeEvent,
  id: unknown,
  workspace?: unknown
): GitHubTarget | null {
  if (typeof id !== 'string' || !isAuthorizedFrame(event) || !mainWindow) return null;
  const project = store.get(id);
  const owner = relayManager.sharedOwner(id);
  if (!project?.sharedRelay || !owner) return null;
  const selected =
    typeof workspace === 'string' ? resolveWorkspace(id, workspace)?.workspace.path : undefined;
  if (workspace !== undefined && !selected) return null;
  const current = () =>
    isAuthorizedFrame(event) &&
    store.get(id) === project &&
    relayManager.sharedOwner(id) === owner &&
    (typeof workspace !== 'string' || resolveWorkspace(id, workspace)?.workspace.path === selected);
  return {
    project,
    current,
    workspace: selected ?? undefined,
    open: async (url) => {
      if (current()) await shell.openExternal(url);
    },
    confirm: async (message, detail, button, alternative) => {
      if (!current() || !mainWindow) return 0;
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        title: 'Benri · GitHub',
        message,
        detail,
        buttons: ['Cancel', button, ...(alternative ? [alternative] : [])],
        defaultId: 0,
        cancelId: 0,
      });
      return current() ? answer.response : 0;
    },
  };
}

function registerGitHubHandlers() {
  const unavailable = {
    ok: false,
    code: 'offline',
    error: 'Connect to the shared relay and refresh this project.',
  };
  ipcMain.handle('github:status', (event, id: unknown, workspace: unknown) => {
    const target = githubTarget(event, id, workspace);
    return target ? github.status(target) : unavailable;
  });
  ipcMain.handle(
    'github:connect',
    (event, id: unknown, repository: unknown, level: unknown, prior: unknown) => {
      const target = githubTarget(event, id);
      return target ? github.connect(target, repository, level, prior) : unavailable;
    }
  );
  ipcMain.handle('github:cancel', (event, id: unknown) => {
    if (isAuthorizedFrame(event) && typeof id === 'string') github.cancel(id);
  });
  for (const action of ['disconnect', 'fetch'] as const) {
    ipcMain.handle(`github:${action}`, (event, id: unknown, attempt: unknown) => {
      const target = githubTarget(event, id);
      return target ? github.operation(target, action, attempt) : unavailable;
    });
  }
  ipcMain.handle('github:publish', (event, id: unknown, workspace: unknown, request: unknown) => {
    const target = githubTarget(event, id, workspace);
    return target?.workspace ? github.publish(target, request) : unavailable;
  });
}

function claudeWorkspace(projectId: string, sessionId: string) {
  const chat = projectChat(projectId, sessionId);
  if (
    chat?.source !== 'benri' ||
    chat.agentType !== 'claude' ||
    !chat.worktreeId ||
    !chat.worktreePath ||
    chat.autopilot?.role === 'evaluator'
  )
    return null;
  const selected = resolveWorkspace(projectId, chat.worktreeId);
  return selected && normPath(selected.workspace.path) === normPath(chat.worktreePath)
    ? chat.worktreePath
    : null;
}

function validRetryAction(request: AgentRetryRequest): boolean {
  if (request.action === 'schedule') {
    return Number.isSafeInteger(request.resetAtMs) && request.resetAtMs > 0;
  }
  return request.action === 'retry' || request.action === 'cancel';
}

function validMcpRequest(request: McpLoginRequest) {
  return (
    typeof request?.projectId === 'string' &&
    request.projectId.length <= 256 &&
    typeof request.sessionId === 'string' &&
    /^benri-agent-[a-zA-Z0-9_-]{1,64}$/.test(request.sessionId) &&
    isRelayMessageId(request.attemptId) &&
    (request.mode === undefined || request.mode === 'terminal') &&
    typeof request.server === 'string' &&
    request.server.length <= 400 &&
    !!request.server.trim() &&
    !hasControlCharacters(request.server) &&
    !/[\u2028-\u202e\u2066-\u2069]/u.test(request.server)
  );
}

function currentMcpAttempt(
  event: Electron.IpcMainInvokeEvent,
  projectId: string,
  attemptId: string
) {
  return (
    isAuthorizedFrame(event) &&
    typeof projectId === 'string' &&
    projectId.length <= 256 &&
    isRelayMessageId(attemptId)
  );
}

function registerMcpHandlers() {
  const unavailable: McpLoginResult = {
    ok: false,
    code: 'unavailable',
    error: 'Open a writable Claude chat in this project to sign in.',
  };
  ipcMain.handle('benri:mcp-login', (event, request: McpLoginRequest) => {
    if (!isAuthorizedFrame(event) || !validMcpRequest(request)) return unavailable;
    const { projectId, sessionId, attemptId, server, mode } = request;
    const project = store.get(projectId);
    const worktreePath = claudeWorkspace(projectId, sessionId);
    if (!project || !worktreePath) return unavailable;
    const current = () =>
      isAuthorizedFrame(event) &&
      store.get(projectId) === project &&
      claudeWorkspace(projectId, sessionId) === worktreePath;
    return relayManager.startMcpLogin({
      projectId,
      sessionId,
      server,
      attemptId,
      mode,
      worktreePath,
      current,
      output: (data) => {
        if (current()) event.senderFrame?.send('benri:mcp-output', { attemptId, data });
      },
      confirm: async (origin) => {
        if (!mainWindow || !current()) return false;
        const result = await dialog.showMessageBox(mainWindow, {
          type: 'question',
          title: 'Benri · MCP',
          message: mode === 'terminal' ? 'Open Claude’s sign-in link?' : `Sign in to ${server}?`,
          detail: `Open ${origin} in your browser? Only continue if you trust this site. Claude will save the sign-in with this chat’s profile on the project server.`,
          buttons: ['Cancel', 'Open browser'],
          defaultId: 0,
          cancelId: 0,
        });
        return result.response === 1 && current();
      },
      open: (url) => shell.openExternal(url),
    });
  });
  ipcMain.handle('benri:mcp-cancel', (event, projectId: string, attemptId: string) => {
    if (currentMcpAttempt(event, projectId, attemptId))
      relayManager.cancelMcpLogin(projectId, attemptId);
  });
  ipcMain.handle(
    'benri:mcp-input',
    (event, projectId: string, attemptId: string, input: TerminalInput) =>
      currentMcpAttempt(event, projectId, attemptId)
        ? relayManager.sendMcpTerminalInput(projectId, attemptId, input)
        : unavailable
  );
  ipcMain.handle('benri:mcp-link', (event, projectId: string, attemptId: string, url: unknown) =>
    currentMcpAttempt(event, projectId, attemptId)
      ? relayManager.openMcpTerminalLink(projectId, attemptId, url)
      : unavailable
  );
  ipcMain.handle('benri:mcp-update-relay', (event, projectId: unknown): McpRelayUpdateResult => {
    const project =
      isAuthorizedFrame(event) && typeof projectId === 'string' && projectId.length <= 256
        ? store.get(projectId)
        : null;
    if (!project || project.sharedRelay) {
      return { ok: false, error: 'Open a personal project to update its relay.' };
    }
    return relayManager.updateMcpRelay(project);
  });
}

function registerWorkspaceOperations(service: TaskWorkspaceService) {
  ipcMain.handle('workspaces:git', (event, id: unknown, workspaceId: unknown, page: unknown) => {
    if (page !== undefined && !isWorkspaceCommitPage(page)) return null;
    return workspaceOperations.run(
      'git',
      id,
      workspaceId,
      () => isAuthorizedFrame(event),
      (...args) => service.workspaceGit(...args, page)
    );
  });
  ipcMain.handle('workspaces:cancel-git', (event, id: unknown, workspaceId: unknown) => {
    if (isAuthorizedFrame(event)) workspaceOperations.cancel('git', id, workspaceId);
  });
  ipcMain.handle('workspaces:list-files', (event, target: unknown) => {
    if (!isFileTarget(target)) return null;
    return workspaceOperations.run(
      'tree',
      target.projectId,
      target.workspaceId,
      () => isAuthorizedFrame(event),
      (...args) => service.workspaceFiles(...args),
      target.scope
    );
  });
  ipcMain.handle('workspaces:read-file', (event, target: unknown, path: unknown) => {
    if (!isFileTarget(target)) return null;
    return workspaceOperations.run(
      'preview',
      target.projectId,
      target.workspaceId,
      () => isAuthorizedFrame(event),
      (...args) => service.workspaceFile(...args, path),
      target.scope
    );
  });
  ipcMain.handle('workspaces:save-file', async (event, target: unknown, edit: unknown) => {
    if (!isFileTarget(target)) return { kind: 'invalid' };
    const result = await workspaceOperations.run(
      'save',
      target.projectId,
      target.workspaceId,
      () => isAuthorizedFrame(event),
      (...args) => service.saveWorkspaceFile(...args, edit),
      target.scope
    );
    return result ?? { kind: 'unconfirmed' };
  });
  ipcMain.handle('workspaces:edit-tree', async (event, target: unknown, edit: unknown) => {
    if (!isFileTarget(target)) return { kind: 'invalid' };
    const result = await workspaceOperations.run(
      'save',
      target.projectId,
      target.workspaceId,
      () => isAuthorizedFrame(event),
      (...args) => service.editWorkspaceTree(...args, edit),
      target.scope
    );
    return result ?? { kind: 'unconfirmed' };
  });
  ipcMain.handle('workspaces:cancel-files', (event, target: unknown, kind: unknown) => {
    if (isAuthorizedFrame(event) && isFileTarget(target) && (kind === 'tree' || kind === 'preview'))
      workspaceOperations.cancel(kind, target.projectId, target.workspaceId, target.scope);
  });
}

function registerCodeRules(history: TaskChatStore, workspaces: TaskWorkspaceService) {
  codeRules = new CodeRulesService({
    history,
    workspaces,
    relay: relayManager,
    getProject: (id) => store.get(id),
    owner: (project) =>
      project.sharedRelay
        ? relayManager.sharedOwner(project.id)
        : (gomindAuth.getOwnerUser(project.id)?.id ?? null),
  });
  ipcMain.handle('code-rules:open', (event, id: unknown, revision: unknown, view: unknown) =>
    codeRules.open(id, revision, view, () => isAuthorizedFrame(event))
  );
  ipcMain.handle('code-rules:close', (event, view: unknown) => {
    if (isAuthorizedFrame(event)) codeRules.close(view);
  });
  ipcMain.handle('code-rules:match', (event, view: unknown, markdown: unknown) =>
    codeRules.match(view, markdown, () => isAuthorizedFrame(event))
  );
  ipcMain.handle('code-rules:save', (event, view: unknown, file: unknown, original: unknown) =>
    codeRules.save(view, file, original, () => isAuthorizedFrame(event))
  );
  ipcMain.handle('code-rules:ask', (event, view: unknown, question: unknown) =>
    codeRules.ask(view, question, () => isAuthorizedFrame(event))
  );
  ipcMain.handle('code-rules:clear-chat', (event, view: unknown) =>
    codeRules.clearChat(view, () => isAuthorizedFrame(event))
  );
  ipcMain.handle('code-rules:stop', (event, view: unknown) => {
    if (isAuthorizedFrame(event)) codeRules.stop(view);
  });
}

function registerIpcHandlers(history: TaskChatStore): void {
  ipcMain.on('window:theme', (event, id: unknown) => {
    const theme = findTheme(id);
    if (!theme || !isAuthorizedFrame(event)) return;
    windowTheme = theme;
    nativeTheme.themeSource = theme.scheme;
  });
  registerMcpHandlers();
  registerGitHubHandlers();
  registerSharedHandlers();
  ipcMain.handle('projects:list', () => store.list());

  ipcMain.handle('projects:add', (_event, input: ProjectInput, presetId?: string) => {
    const created = store.add(input, presetId);
    relayManager.syncProjects(store.list());
    monitor.syncSchedules();
    gomindTasks.syncSchedules();
    void monitor.pollProject(created);
    return created;
  });

  ipcMain.handle('projects:update', (_event, id: string, input: ProjectInput) => {
    const previous = store.get(id);
    const previousOwner = gomindAuth.getOwnerUser(id)?.id ?? null;
    github.cancel(id);
    const updated = store.update(id, input);
    relayManager.syncProjects(store.list());
    monitor.syncSchedules();
    gomindTasks.syncSchedules();
    if (previous?.gomind?.mcpUrl && previous.gomind.mcpUrl !== updated.gomind?.mcpUrl) {
      void relayManager.clearGomindAuth(id, previous.gomind.mcpUrl, previousOwner);
    }
    void syncProjectGomindAuth(id, false);
    void monitor.pollProject(updated, true);
    void gomindTasks.syncProject(updated);
    return updated;
  });

  ipcMain.handle('projects:delete', (_event, id: string) => {
    const previousOwner = gomindAuth.getOwnerUser(id)?.id ?? null;
    github.cancel(id);
    const ok = store.delete(id);
    void relayManager.clearGomindAuth(id, undefined, previousOwner);
    gomindAuth.deleteProject(id);
    snapshotCache?.deleteProject(id);
    relayManager.syncProjects(store.list());
    monitor.syncSchedules();
    gomindTasks.syncSchedules();
    return { ok };
  });

  ipcMain.handle('monitor:test-connection', (_event, input: ProjectInput) =>
    testProjectConnection(input)
  );

  ipcMain.handle('tailscale:peers', () => listTailscalePeers());

  ipcMain.handle('ssh:config-hosts', () => listSshConfigHosts());

  const taskWorkspaces = new TaskWorkspaceService(
    (id) => store.get(id),
    gomindTasks,
    monitor,
    relayManager,
    prepareProjectGomindMcp
  );
  registerCodeRules(history, taskWorkspaces);
  taskChat = new TaskChatService({
    history,
    getProject: (id) => store.get(id),
    monitor,
    auth: gomindAuth,
    tasks: gomindTasks,
    workspaces: taskWorkspaces,
    relay: relayManager,
    prepareGomindMcp: prepareProjectGomindMcp,
    onUpdate: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('workspaces:task-chat-update', event);
      }
    },
  });
  ipcMain.handle('workspaces:open-task-chat', (event, view: unknown) =>
    taskChat.open(view, () => isAuthorizedFrame(event))
  );
  ipcMain.handle('workspaces:delete-task-chat', (event, view: unknown, id: unknown) =>
    taskChat.remove(view, id, () => isAuthorizedFrame(event))
  );
  ipcMain.handle('workspaces:task-chat', (event, request: unknown) =>
    taskChat.send(request, () => isAuthorizedFrame(event))
  );
  ipcMain.handle('workspaces:end-task-chat', (event, id: unknown) => {
    if (isAuthorizedFrame(event)) taskChat.end(id);
  });
  registerWorkspaceOperations(taskWorkspaces);
  ipcMain.handle('workspaces:create-for-task', (event, request: TaskWorkspaceRequest) =>
    isAuthorizedFrame(event)
      ? taskWorkspaces.create(request)
      : { ok: false, error: 'Request not allowed.' }
  );
  const workspaceRemovals = new WorkspaceRemoveService(
    (id) => store.get(id),
    monitor,
    relayManager
  );
  ipcMain.handle('workspaces:remove', (_event, request: WorkspaceRemoveRequest) =>
    workspaceRemovals.remove(request)
  );
  ipcMain.handle('workspaces:run-setup', (event, projectId: string, workspaceId: string) => {
    if (
      !isAuthorizedFrame(event) ||
      typeof projectId !== 'string' ||
      typeof workspaceId !== 'string' ||
      !projectId.trim() ||
      !workspaceId.trim()
    ) {
      return { ok: false, error: 'Invalid workspace setup request.' };
    }
    return taskWorkspaces.runSetup(projectId.trim(), workspaceId.trim());
  });
  projectChats = new ProjectChatService({
    getProject: (id) => store.get(id),
    monitor,
    auth: gomindAuth,
    tasks: gomindTasks,
    taskWorkspaces,
    workspaceRemove: workspaceRemovals,
    relay: relayManager,
    prepareGomindMcp: prepareProjectGomindMcp,
  });
  ipcMain.handle('workspaces:start-project-chat', (event, request: ProjectChatStartRequest) =>
    isAuthorizedFrame(event)
      ? projectChats.start(request)
      : { ok: false, error: 'Request not allowed.' }
  );

  ipcMain.handle('monitor:get-snapshots', () => monitor.getAllSnapshots());

  ipcMain.handle('monitor:get-auto-refresh', () => autoRefreshEnabled);

  ipcMain.handle('monitor:set-auto-refresh', (_event, enabled: boolean) => {
    if (typeof enabled !== 'boolean') throw new Error('Expected a boolean auto-sync setting.');
    autoRefreshEnabled = enabled;
    if (mainWindow) applyAutoRefresh();
    return { enabled };
  });

  ipcMain.handle('inspector:subscribe', (_event, req: InspectorSubscribeRequest) => {
    const project = store.get(req.projectId);
    if (!project) throw new Error(`Project not found: ${req.projectId}`);
    return relayManager.subscribeInspector(project, req);
  });

  ipcMain.handle('inspector:unsubscribe', (_event, subId: string) => {
    relayManager.unsubscribeInspector(subId);
    return { ok: true };
  });

  ipcMain.handle('benri:agent-send', async (event, request: AgentMessageRequest) => {
    if (
      !isAuthorizedFrame(event) ||
      !isBenriAgentId(request?.sessionId) ||
      typeof request.projectId !== 'string' ||
      typeof request.text !== 'string' ||
      !request.text.trim() ||
      request.text.includes('\0') ||
      (request.autoRecheck !== undefined && typeof request.autoRecheck !== 'boolean')
    )
      return { ok: false, error: 'Invalid agent session.' };
    const project = store.get(request.projectId);
    if (!project) {
      return { ok: false, error: 'This chat is no longer available in the selected project.' };
    }
    if (request.images !== undefined && !validChatImages(request.images)) {
      return { ok: false, error: 'Invalid or oversized image attachments.' };
    }
    const optionError = chatOptionsError(request);
    if (optionError) return { ok: false, error: optionError };
    const current = () => store.get(project.id) === project && !chatOptionsError(request);
    const gomindMcp = await prepareProjectGomindMcp(project);
    const result = await relayManager.sendBenriAgentMessage(project, request, gomindMcp, current);
    if (result.ok) void monitor.pollProject(project, true).catch(() => {});
    return result;
  });

  ipcMain.handle('benri:sessions-list', async (_event, projectId: string) => {
    const project = store.get(projectId);
    if (!project) return { ok: false, agents: [], terminals: [], error: 'Project not found.' };
    return relayManager.listBenriSessions(project.id);
  });

  ipcMain.handle('benri:agent-steer', (event, request: AgentSteerRequest) => {
    const frame = event.senderFrame;
    if (
      !frame ||
      frame !== mainWindow?.webContents.mainFrame ||
      frame.url !== rendererUrl() ||
      typeof request?.projectId !== 'string' ||
      request.projectId.length > 256 ||
      typeof request.sessionId !== 'string' ||
      !/^benri-agent-[a-zA-Z0-9_-]{1,64}$/.test(request.sessionId) ||
      !isRelayMessageId(request.turnId) ||
      !isRelayMessageId(request.queueId)
    ) {
      return { ok: false, error: 'Invalid steering request.' };
    }
    const { projectId, sessionId } = request;
    if (!store.get(projectId) || projectChat(projectId, sessionId)?.source !== 'benri') {
      return { ok: false, error: 'This chat is no longer writable in the selected project.' };
    }
    return relayManager.steerBenriAgent(request);
  });

  ipcMain.handle('benri:agent-retry', (event, request: AgentRetryRequest) => {
    const unavailable = { ok: false, error: 'This Claude chat is unavailable for retry.' };
    if (
      !isAuthorizedFrame(event) ||
      typeof request?.projectId !== 'string' ||
      request.projectId.length > 256 ||
      typeof request.sessionId !== 'string' ||
      !/^benri-agent-[a-zA-Z0-9_-]{1,64}$/.test(request.sessionId) ||
      !isRelayMessageId(request.limitId) ||
      !validRetryAction(request)
    )
      return unavailable;

    const { projectId, sessionId } = request;
    const project = store.get(projectId);
    const worktreePath = claudeWorkspace(projectId, sessionId);
    if (!project || !worktreePath) return unavailable;
    return relayManager.retryBenriAgent(
      request,
      worktreePath,
      () =>
        isAuthorizedFrame(event) &&
        store.get(projectId) === project &&
        claudeWorkspace(projectId, sessionId) === worktreePath
    );
  });

  ipcMain.handle('benri:job-stop', (event, request: StopJobRequest) => {
    const invalid = { ok: false, error: 'Job unavailable in this workspace.' };
    if (
      !isAuthorizedFrame(event) ||
      !request ||
      typeof request.projectId !== 'string' ||
      request.projectId.length > 256 ||
      !validJobId(request.jobId) ||
      typeof request.sessionId !== 'string' ||
      !/^benri-(agent|term)-[a-zA-Z0-9_-]{1,64}$/.test(request.sessionId)
    )
      return invalid;
    const project = store.get(request.projectId);
    const snapshot = project && monitor.getAllSnapshots()[project.id];
    const workspace = snapshot?.workspaces.find((w) => w.path && w.path === request.worktreePath);
    if (!project || !snapshot?.connected || !workspace?.path) return invalid;
    return relayManager.stopJob(project, workspace.path, request.sessionId, request.jobId);
  });

  ipcMain.handle('benri:agent-stop', async (_event, projectId: string, sessionId: string) => {
    const project = store.get(projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    const result = await relayManager.stopBenriAgent(projectId, sessionId);
    if (result.ok) void monitor.pollProject(project, true).catch(() => {});
    return result;
  });

  ipcMain.handle('benri:terminal-create', async (_event, request: BenriTerminalCreateRequest) => {
    const project = store.get(request.projectId);
    const snapshot = project && monitor.getAllSnapshots()[project.id];
    const workspace = snapshot?.workspaces.find((ws) => ws.id === request.workspaceId);
    if (!project || !workspace?.path) {
      return { ok: false, error: 'Workspace not found in the selected project.' };
    }
    const created = await relayManager.createBenriTerminal({
      projectId: project.id,
      worktreePath: workspace.path,
      title: request.title,
      command: request.command,
    });
    if (!created.ok) return created;
    const terminal = { ...created.terminal, worktreeId: workspace.id };
    monitor.applyWorkspaceTerminal(project, terminal);
    void monitor.pollProject(project, true).catch(() => {});
    return { ok: true, terminal };
  });

  ipcMain.handle('benri:terminal-kill', async (_event, projectId: string, handle: string) => {
    const project = store.get(projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    const result = await relayManager.killBenriTerminal(projectId, handle);
    if (result.ok) void monitor.pollProject(project, true).catch(() => {});
    return result;
  });

  ipcMain.handle('terminals:close', async (_event, projectId: string, handle: string) => {
    const project = store.get(projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    if (!isBenriTerminalHandle(handle)) return { ok: false, error: 'Invalid terminal handle.' };
    const result = await relayManager.archiveBenriSession(projectId, handle);
    if (result.ok) {
      monitor.removeWorkspaceTerminal(project, handle);
      void monitor.pollProject(project, true).catch(() => {});
    }
    return result;
  });

  ipcMain.handle(
    'agents:close',
    async (event, projectId: unknown, sessionId: unknown, confirmed: unknown) => {
      if (!isAuthorizedFrame(event)) return { ok: false, error: 'Request not allowed.' };
      const project = typeof projectId === 'string' ? store.get(projectId) : undefined;
      if (!project) return { ok: false, error: 'Project not found.' };
      if (typeof sessionId !== 'string' || !isBenriAgentId(sessionId)) {
        return { ok: false, error: 'Only Benri chats can be closed here.' };
      }
      // Same rule as the tab: only the user's own Benri chats, never an Autopilot step.
      const chat = projectChat(project.id, sessionId);
      if (chat?.source !== 'benri' || !chat.owned || chat.autopilot) {
        return { ok: false, error: 'This chat cannot be closed from here.' };
      }
      // Archiving stops the agent process. Unless the user confirmed, the relay
      // leaves a chat that is running a turn alone and reports it as busy.
      const result = await relayManager.archiveBenriSession(project.id, sessionId, {
        ifIdle: confirmed !== true,
      });
      if (result.ok) {
        monitor.removeWorkspaceAgent(project, sessionId);
        void monitor.pollProject(project, true).catch(() => {});
      }
      return result;
    }
  );

  ipcMain.handle('benri:session-delete', async (_event, projectId: string, sessionId: string) => {
    const project = store.get(projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    const result = await relayManager.deleteBenriSession(projectId, sessionId);
    if (result.ok) {
      if (isBenriTerminalHandle(sessionId)) {
        monitor.removeWorkspaceTerminal(project, sessionId);
      } else {
        monitor.removeWorkspaceAgent(project, sessionId);
      }
      void monitor.pollProject(project, true).catch(() => {});
    }
    return result;
  });

  ipcMain.handle(
    'workspaces:list-agents',
    async (_event, projectId: string, workspaceId: string) => {
      const target = resolveWorkspace(projectId, workspaceId);
      if (!target) {
        return {
          ok: false,
          benriAgents: [],
          error: 'Workspace not found.',
        };
      }
      const cliRes = await installedCliAgents(target.project).catch(() => []);
      return {
        ok: true,
        benriAgents: cliRes.filter(isCliAgent),
        error: null,
      };
    }
  );

  ipcMain.handle(
    'workspaces:create-terminal',
    async (_event, request: WorkspaceTerminalCreateRequest) => {
      const target = resolveWorkspace(request.projectId, request.workspaceId);
      if (!target) {
        return { ok: false, error: 'Workspace not found in the selected project.' };
      }
      const { project, workspace } = target;
      const title = request.title?.trim() || undefined;
      const command = request.command?.trim() || undefined;
      if (request.runtime !== 'benri') return { ok: false, error: 'Unsupported terminal runtime.' };
      const created = await relayManager.createBenriTerminal({
        projectId: project.id,
        worktreePath: workspace.path,
        title,
        command,
      });
      if (!created.ok) return created;
      const terminal = { ...created.terminal, worktreeId: workspace.id };
      monitor.applyWorkspaceTerminal(project, terminal);
      void monitor.pollProject(project, true).catch(() => {});
      return { ok: true, terminal };
    }
  );

  ipcMain.handle('workspaces:create-agent', async (event, request: WorkspaceAgentCreateRequest) => {
    if (!isAuthorizedFrame(event)) return { ok: false, error: 'Request not allowed.' };
    const target = resolveWorkspace(request.projectId, request.workspaceId);
    if (!target) {
      return { ok: false, error: 'Workspace not found in the selected project.' };
    }
    const agent = request.agent?.trim();
    if (!agent || !isSkillName(agent)) {
      return { ok: false, error: 'Select a valid agent.' };
    }
    const prompt = request.prompt?.trim() ?? '';
    if (request.runtime !== 'benri') return { ok: false, error: 'Unsupported agent runtime.' };
    return startBenriWorkspaceAgent(target, agent, prompt, request);
  });

  ipcMain.handle('benri:terminal-input', (event, request: TerminalInputRequest) => {
    if (!isAuthorizedFrame(event) || !isBenriTerminalHandle(request?.handle))
      return { ok: false, error: 'Invalid terminal handle.' };
    const project = store.get(request.projectId);
    if (!project) {
      return { ok: false, error: 'This terminal is no longer running in the selected project.' };
    }
    return relayManager.sendTerminalInput(project, request);
  });

  ipcMain.handle('gomind:status', async (_event, projectId: string) => {
    const project = store.get(projectId);
    const current = gomindAuth.getStatus(projectId, project?.gomind?.mcpUrl);
    if (current.connected && !current.user?.id) {
      await gomindAuth.ensureUserInfo(projectId);
      return gomindAuth.getStatus(projectId, project?.gomind?.mcpUrl);
    }
    return current;
  });

  ipcMain.handle('gomind:all-statuses', () => gomindAuth.getAllStatuses());

  ipcMain.handle(
    'gomind:connect',
    async (
      _event,
      params: { projectId: string; projectName?: string; mcpUrl: string; collection?: string }
    ) => {
      const status = await gomindAuth.connect(params);
      if (status.connected) void syncProjectGomindAuth(params.projectId, true);
      return status;
    }
  );

  ipcMain.handle('gomind:cancel-connect', (_event, projectId: string) => {
    gomindAuth.cancelConnect(projectId);
    return { ok: true };
  });

  ipcMain.handle(
    'gomind:verify',
    async (_event, projectId: string, mcpUrl?: string, collection?: string) => {
      const status = await gomindAuth.verify(projectId, mcpUrl, collection);
      if (status.connected) void syncProjectGomindAuth(projectId, false);
      return status;
    }
  );

  ipcMain.handle('gomind:disconnect', async (_event, projectId: string) => {
    const previousOwner = gomindAuth.getOwnerUser(projectId)?.id ?? null;
    const previousUrl = gomindAuth.getStatus(
      projectId,
      store.get(projectId)?.gomind?.mcpUrl
    ).mcpUrl;
    const status = await gomindAuth.disconnect(projectId);
    void relayManager.clearGomindAuth(projectId, previousUrl, previousOwner);
    return status;
  });

  ipcMain.handle('gomind:list-collections', (_event, projectId: string) =>
    gomindTasks.listCollections(projectId)
  );

  ipcMain.handle('gomind:tasks-get', (_event, projectId: string) => {
    const project = store.get(projectId);
    if (!project) {
      return {
        projectId,
        collection: null,
        configured: false,
        config: null,
        tasks: [],
        fetchedAt: null,
        syncing: false,
        error: null,
      };
    }
    return gomindTasks.getSnapshot(project);
  });

  ipcMain.handle('gomind:tasks-sync', (_event, projectId: string) => {
    const project = store.get(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    return gomindTasks.syncProject(project);
  });

  ipcMain.handle(
    'gomind:task-comments',
    (event, projectId: unknown, taskId: unknown, mode: unknown) => {
      const project =
        isAuthorizedFrame(event) && typeof projectId === 'string' && projectId.length <= 256
          ? store.get(projectId)
          : null;
      if (
        !project ||
        typeof taskId !== 'string' ||
        !taskId.trim() ||
        taskId.length > 4096 ||
        (mode !== undefined && mode !== 'recent')
      )
        return { ok: false, comments: [], error: 'Select a task in the current project.' };
      return gomindTasks.getTaskComments(project, taskId, mode);
    }
  );

  ipcMain.handle('gomind:task-update-status', (_event, req: TaskStatusUpdateRequest) => {
    const project = store.get(req.projectId);
    if (!project) return { ok: false, task: null, error: `Project not found: ${req.projectId}` };
    return gomindTasks.updateTaskStatus(project, req);
  });

  ipcMain.handle('gomind:task-add-comment', (_event, req: TaskCommentAddRequest) => {
    const project = store.get(req.projectId);
    if (!project) return { ok: false, comment: null, error: `Project not found: ${req.projectId}` };
    return gomindTasks.addTaskComment(project, req);
  });

  ipcMain.handle(
    'gomind:workflow-draft',
    (_event, params: { projectId: string; collection?: string; provider?: ProviderKind }) => {
      const project = store.get(params.projectId);
      if (!project) {
        return {
          ok: false,
          yaml: null,
          summary: null,
          provider: null,
          durationMs: 0,
          error: 'Save the project first before drafting workflow YAML with AI.',
        };
      }
      return draftProjectWorkflowYaml({
        project,
        gomindTasks,
        relayManager,
        collection: params.collection,
        provider: params.provider,
      });
    }
  );

  ipcMain.handle('gomind:workflow-default', (_event, collection?: string) =>
    buildDefaultWorkflowYaml(collection)
  );

  ipcMain.handle('workflow:read', (event, projectId: string) => {
    if (!isAuthorizedFrame(event) || typeof projectId !== 'string') {
      return {
        ok: false,
        root: null,
        path: null,
        yaml: null,
        hash: null,
        error: 'Unauthorized request.',
      };
    }
    const project = store.get(projectId);
    if (!project) {
      return {
        ok: false,
        root: null,
        path: null,
        yaml: null,
        hash: null,
        error: 'Save the project before reading benri.yaml from the repository.',
      };
    }
    return readRepoWorkflow(project);
  });

  ipcMain.handle('workflow:write', async (event, request: WriteRepoWorkflowRequest) => {
    if (!isAuthorizedFrame(event) || !isValidWriteWorkflowRequest(request)) {
      return { ok: false, code: 'invalid', error: 'Invalid workflow save request.' } as const;
    }
    const project = store.get(request.projectId);
    if (!project) {
      return {
        ok: false,
        code: 'failed',
        error: 'Save the project before updating benri.yaml in the repository.',
      } as const;
    }
    const result = await saveRepoWorkflow(project, request.yaml, request.expectedHash);
    if (result.ok) {
      void monitor.pollProject(project, true);
      void gomindTasks.syncProject(project);
    }
    return result;
  });

  ipcMain.handle('relay:accounts-list', (_event, projectId: string, force?: boolean) =>
    relayManager.listAccounts(projectId, Boolean(force))
  );
  ipcMain.handle('relay:project-usage', (_event, projectId: string, includeUnselected: boolean) =>
    relayManager.getProjectUsage(projectId, includeUnselected === true)
  );

  ipcMain.handle('relay:account-delete', (_event, projectId: string, accountId: string) =>
    relayManager.deleteAccount(projectId, accountId)
  );

  ipcMain.handle('relay:account-login-start', (_event, req: AccountLoginStartRequest) =>
    relayManager.startAccountLogin(req)
  );

  ipcMain.handle(
    'relay:account-login-input',
    (_event, projectId: string, loginId: string, text: string) =>
      relayManager.sendAccountLoginInput(projectId, loginId, text)
  );

  ipcMain.handle('relay:account-login-cancel', (_event, projectId: string, loginId: string) =>
    relayManager.cancelAccountLogin(projectId, loginId)
  );

  ipcMain.handle('github:pr-statuses', (_event, urls: string[]) =>
    pullRequests.getMany(Array.isArray(urls) ? urls : [])
  );

  ipcMain.handle('github:branch-prs', (event, repo: unknown, branch: unknown, force?: unknown) => {
    if (!isAuthorizedFrame(event)) {
      return {
        repo: '',
        branch: '',
        pullRequests: [],
        error: 'Unauthorized request.',
        fetchedAt: new Date().toISOString(),
      };
    }
    if (typeof repo !== 'string' || typeof branch !== 'string') {
      return {
        repo: '',
        branch: '',
        pullRequests: [],
        error: 'Invalid repository or branch.',
        fetchedAt: new Date().toISOString(),
      };
    }
    return pullRequests.getForBranch(repo, branch, force === true);
  });

  ipcMain.handle('skills:list', (_event, projectId: string) =>
    taskWorkspaces.listSkills(projectId)
  );
  ipcMain.handle('skills:run', (event, request: WorkspaceSkillRequest) =>
    isAuthorizedFrame(event)
      ? taskWorkspaces.runSkill(request)
      : { ok: false, error: 'Request not allowed.' }
  );
  registerAutopilotIpcHandlers();
  registerVoiceIpcHandlers();
  registerAssistantIpcHandlers();

  ipcMain.handle('shell:open-external', async (_event, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return { ok: true };
    }
    return { ok: false };
  });
}

function registerVoiceIpcHandlers(): void {
  ipcMain.handle('voice:status', (event) => {
    if (!isAuthorizedFrame(event)) {
      return {
        supported: false,
        installed: false,
        downloading: false,
        progress: null,
        error: 'Unauthorized request.',
        model: voiceService.getStatus().model,
      };
    }
    return voiceService.getStatus();
  });

  ipcMain.handle('voice:download', (event) => {
    if (!isAuthorizedFrame(event)) {
      return { ok: false, status: voiceService.getStatus(), error: 'Unauthorized request.' };
    }
    return voiceService.download();
  });

  ipcMain.handle('voice:cancel-download', (event) => {
    if (!isAuthorizedFrame(event)) {
      return { ok: false, status: voiceService.getStatus(), error: 'Unauthorized request.' };
    }
    return voiceService.cancelDownload();
  });

  ipcMain.handle('voice:remove', (event) => {
    if (!isAuthorizedFrame(event)) {
      return { ok: false, status: voiceService.getStatus(), error: 'Unauthorized request.' };
    }
    return voiceService.remove();
  });

  ipcMain.handle('voice:request-mic-access', async (event) => {
    if (!isAuthorizedFrame(event)) {
      return { granted: false, status: 'denied' };
    }
    if (process.platform !== 'darwin') {
      return { granted: true, status: 'granted' };
    }
    const current = systemPreferences.getMediaAccessStatus('microphone');
    if (current === 'granted') return { granted: true, status: current };
    if (current === 'denied' || current === 'restricted') {
      return { granted: false, status: current };
    }
    const granted = await systemPreferences.askForMediaAccess('microphone');
    return { granted, status: systemPreferences.getMediaAccessStatus('microphone') };
  });

  ipcMain.handle('voice:transcribe', (event, pcm16: unknown, sampleRate: unknown) => {
    if (!isAuthorizedFrame(event)) {
      return { ok: false, error: 'Unauthorized request.' };
    }
    if (!(pcm16 instanceof Uint8Array) || typeof sampleRate !== 'number') {
      return { ok: false, error: 'Invalid audio payload.' };
    }
    return voiceService.transcribe(pcm16, sampleRate);
  });
}

function registerAssistantIpcHandlers(): void {
  ipcMain.handle('assistant:status', (event) => {
    if (!isAuthorizedFrame(event)) return { clis: [], docsAvailable: false };
    return benriAssistant.getStatus();
  });

  ipcMain.handle('assistant:list-docs', (event) => {
    if (!isAuthorizedFrame(event)) return [];
    return benriAssistant.listDocs();
  });

  ipcMain.handle('assistant:read-doc', (event, file: unknown) => {
    if (!isAuthorizedFrame(event)) return null;
    return benriAssistant.readDoc(file);
  });

  ipcMain.handle('assistant:open-history', (event) => {
    if (!isAuthorizedFrame(event)) return { ok: false, code: 'unavailable' };
    return benriAssistant.openHistory();
  });

  ipcMain.handle('assistant:delete-conversation', (event, conversationId: unknown) => {
    if (!isAuthorizedFrame(event)) return { ok: false, code: 'unavailable' };
    return benriAssistant.deleteConversation(conversationId);
  });

  ipcMain.handle('assistant:send', (event, request: unknown) => {
    if (!isAuthorizedFrame(event)) {
      return { ok: false, code: 'unavailable', error: 'Unauthorized request.' };
    }
    return benriAssistant.send(request);
  });

  ipcMain.handle('assistant:cancel-turn', (event, turnId: unknown) => {
    if (!isAuthorizedFrame(event)) return;
    benriAssistant.cancelTurn(turnId);
  });

  ipcMain.handle('assistant:install-cli', (event, provider: unknown, runId: unknown) => {
    if (!isAuthorizedFrame(event)) return { ok: false, error: 'Unauthorized request.' };
    return benriAssistant.installCli(provider, runId);
  });

  ipcMain.handle('assistant:login-cli', (event, provider: unknown, runId: unknown) => {
    if (!isAuthorizedFrame(event)) return { ok: false, error: 'Unauthorized request.' };
    return benriAssistant.startLogin(provider, runId);
  });

  ipcMain.handle('assistant:login-input', (event, runId: unknown, text: unknown) => {
    if (!isAuthorizedFrame(event)) return { ok: false };
    return benriAssistant.sendLoginInput(runId, text);
  });

  ipcMain.handle('assistant:cancel-setup', (event, runId: unknown) => {
    if (!isAuthorizedFrame(event)) return;
    benriAssistant.cancelSetup(runId);
  });
}

async function openProjectStore(userDataDir: string): Promise<ProjectStore | null> {
  const file = path.join(userDataDir, 'projects.json');
  while (true) {
    try {
      return new ProjectStore(userDataDir);
    } catch (error) {
      const reason =
        error instanceof ProjectFileError ? error.message : 'Check the file permissions.';
      const { response } = await dialog.showMessageBox({
        type: 'error',
        message: 'Benri couldn’t open your saved projects',
        detail: `${reason} Benri left the file unchanged.\n\n${file}\n\nFix the problem or restore a backup, then retry. To start fresh, move the file aside and keep it for recovery.`,
        buttons: ['Retry', 'Show File and Quit', 'Quit'],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      });
      if (response === 0) continue;
      if (response === 1) shell.showItemInFolder(file);
      return null;
    }
  }
}

function createSecretCipher(): SecretCipher {
  return {
    async encrypt(plain) {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) return null;
      if (process.platform === 'linux') {
        // Electron can report an available encryptor without an OS secret store.
        const backend = safeStorage.getSelectedStorageBackend();
        if (backend === 'basic_text' || backend === 'unknown') return null;
      }
      const encrypted = await safeStorage.encryptStringAsync(plain);
      if (process.platform === 'linux') {
        // Chromium can fall back to its fixed POSIX key (v10) even with a keyring
        // selected. Only persist keyring (v11) or Secret portal (v12) ciphertext.
        const provider = encrypted.subarray(0, 3).toString('utf8');
        if (provider !== 'v11' && provider !== 'v12') return null;
      }
      return encrypted.toString('base64');
    },
    async decrypt(data) {
      const { result } = await safeStorage.decryptStringAsync(Buffer.from(data, 'base64'));
      return result;
    },
  };
}

function startApplication(): void {
  app.whenReady().then(async () => {
    const userDataDir = app.getPath('userData');
    const projects = await openProjectStore(userDataDir);
    if (!projects) {
      app.quit();
      return;
    }
    store = projects;
    const cipher = createSecretCipher();
    gomindAuth = new GomindAuthService(
      userDataDir,
      (url) => shell.openExternal(url),
      cipher,
      (projectId, status) => {
        gomindTasks?.syncSchedules();
        broadcastGomindStatus(projectId, status);
        relayManager?.onProjectOwnerChanged(projectId);
        monitor?.onProjectOwnerChanged(projectId);
      },
      (projectId) => {
        void syncProjectGomindAuth(projectId, true);
      }
    );
    try {
      await gomindAuth.ready;
    } catch {
      dialog.showErrorBox(
        'Could not secure saved GoMind sign-ins',
        'Benri could not read or update gomind-auth.json. Check the file and its permissions before restarting.'
      );
      app.quit();
      return;
    }
    snapshotCache = new SnapshotCache(userDataDir);
    monitor = new FactoryMonitor(() => store.list(), broadcastSnapshot, broadcastPollState, {
      cache: snapshotCache,
      getOwnerUserId: (projectId) => gomindAuth.getOwnerUser(projectId)?.id ?? null,
    });
    gomindTasks = new GomindTasksService(
      () => store.list(),
      gomindAuth,
      broadcastTasksSnapshot,
      snapshotCache,
      (projectId) => monitor.getAllSnapshots()[projectId]?.workspaces ?? []
    );
    monitor.hydrateFromCache();
    gomindTasks.hydrateFromCache();
    relayManager = new RelayManager({
      onStatus: (projectId, status) => {
        monitor.applyRelayStatus(projectId, status);
        if (status.state === 'connected') {
          void syncProjectGomindAuth(projectId, false);
        }
      },
      onHostContainers: (projectId, payload) =>
        monitor.applyRelayHostContainers(projectId, payload),
      onStreamEvent: broadcastStreamEvent,
      onAccountLoginEvent: broadcastAccountLoginEvent,
      onHostToolCall: (projectId, call) =>
        projectChats
          ? projectChats.executeHostTool(projectId, call)
          : Promise.resolve({ ok: false, error: 'Project chat service is not ready.' }),
      resolveOwnerUserId: async (projectId) =>
        (await gomindAuth.ensureUserInfo(projectId))?.id ?? null,
      getOwnerUserIdSync: (projectId) => gomindAuth.getOwnerUser(projectId)?.id ?? null,
      resolveOwnerUserName: async (projectId) =>
        (await gomindAuth.ensureUserInfo(projectId))?.name?.trim() || null,
    });
    gomindAuth.setRelayAuthPuller((projectId, mcpUrl, clientId) =>
      relayManager.getRelayGomindAuth(projectId, mcpUrl, clientId)
    );
    monitor.setBenriSessionsProvider((projectId) =>
      relayManager.listBenriSessions(projectId, { activeOnly: true })
    );
    monitor.setAutopilotRunsProvider((projectId) => relayManager.listAutopilotRuns(projectId));

    github = new GitHubService(relayManager);
    voiceService = new VoiceService(userDataDir, broadcastVoiceStatus);
    const chatHistoryStore = new TaskChatStore(userDataDir, cipher);
    benriAssistant = new BenriAssistantService({
      history: chatHistoryStore,
      docsDir: resolveAssistantDocsDir([path.join(app.getAppPath(), 'docs')]),
      cli: new LocalCliManager(),
      listProjects: () => store.list(),
      getSnapshots: () => monitor.getAllSnapshots(),
      getGomindStatuses: () => gomindAuth.getAllStatuses(),
      listSshConfigHosts,
      listTailscalePeers,
      onStream: broadcastAssistantStream,
      onSetupEvent: broadcastAssistantSetup,
    });
    registerIpcHandlers(chatHistoryStore);
    openMainWindow();
    installAppUpdates();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        openMainWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform === 'darwin') stopServices();
    else app.quit();
  });

  // The user can still cancel quitting while a workspace file has edits.
  app.on('will-quit', stopServices);
}

const relaunched = relaunchMacDevBundle({
  isPackaged: app.isPackaged,
  getCacheDir: () => path.join(app.getPath('home'), 'Library', 'Caches'),
  hideDock: () => app.dock?.hide(),
  showDock: () => {
    void app.dock?.show();
  },
  exit: (code) => app.exit(code),
  onFallback: startApplication,
});

if (!relaunched) {
  startApplication();
}
