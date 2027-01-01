import { contextBridge, ipcRenderer } from 'electron';
import type { AssistantSetupEvent, AssistantStreamEvent } from '../src/shared/assistant';
import type { TaskChatUpdateEvent } from '../src/shared/task-chat';
import type {
  AccountLoginEvent,
  AccountLoginStartRequest,
  BenriApi,
  BenriWindowApi,
  GomindAuthStatus,
  InspectorStreamEvent,
  InspectorSubscribeRequest,
  McpTerminalOutput,
  ProjectInput,
  ProjectSnapshot,
  ProjectTasksSnapshot,
  ProviderKind,
  SetupTerminalApi,
  SetupTerminalState,
  TaskCommentAddRequest,
  TaskStatusUpdateRequest,
} from '../src/shared/types';
import type { VoiceStatus } from '../src/shared/voice';

const api: BenriApi = {
  setWindowTheme: (id) => ipcRenderer.send('window:theme', id),
  githubStatus: (id, workspace) => ipcRenderer.invoke('github:status', id, workspace),
  githubConnect: (id, repository, level, prior) =>
    ipcRenderer.invoke('github:connect', id, repository, level, prior),
  githubCancel: (id) => ipcRenderer.invoke('github:cancel', id),
  githubDisconnect: (id, attempt) => ipcRenderer.invoke('github:disconnect', id, attempt),
  githubFetch: (id, attempt) => ipcRenderer.invoke('github:fetch', id, attempt),
  githubPublish: (id, workspace, request) =>
    ipcRenderer.invoke('github:publish', id, workspace, request),
  localGitIdentity: () => ipcRenderer.invoke('shared:git-identity'),
  discoverSharedProjects: (connection, scope, requestId) =>
    ipcRenderer.invoke('shared:discover', connection, scope, requestId),
  cancelSharedDiscovery: (requestId) => ipcRenderer.send('shared:cancel-discovery', requestId),
  readSharedTeammates: (requestId, connection, host, repository) =>
    ipcRenderer.invoke('shared:teammates', requestId, connection, host, repository),
  cancelSharedTeammates: (requestId) => ipcRenderer.send('shared:cancel-teammates', requestId),
  prepareSharedProject: (request) => ipcRenderer.invoke('shared:prepare', request),
  repairSharedCheckout: (id) => ipcRenderer.invoke('shared:repair-checkout', id),
  inspectSharedRelay: (id) => ipcRenderer.invoke('shared:inspect', id),
  configureSharedRelay: (id, members) => ipcRenderer.invoke('shared:configure', id, members),
  updateSharedRelay: (id, runId) => ipcRenderer.invoke('shared:update-relay', id, runId),
  cancelUpdateSharedRelay: (runId) => ipcRenderer.invoke('shared:cancel-update', runId),
  onSharedRelayUpdateOutput: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof cb>[0]) =>
      cb(payload);
    ipcRenderer.on('shared:update-output', listener);
    return () => {
      ipcRenderer.removeListener('shared:update-output', listener);
    };
  },
  cleanupPersonalRelay: (id) => ipcRenderer.invoke('shared:cleanup-personal', id),
  sharedStagedDiff: (id, workspaceId) => ipcRenderer.invoke('shared:staged', id, workspaceId),
  sharedActivity: (id, workspaceId) => ipcRenderer.invoke('shared:activity', id, workspaceId),
  listProjects: () => ipcRenderer.invoke('projects:list'),
  addProject: (input: ProjectInput, presetId?: string) =>
    ipcRenderer.invoke('projects:add', input, presetId),
  updateProject: (id: string, input: ProjectInput) =>
    ipcRenderer.invoke('projects:update', id, input),
  deleteProject: (id: string) => ipcRenderer.invoke('projects:delete', id),
  testConnection: (input: ProjectInput) => ipcRenderer.invoke('monitor:test-connection', input),
  listTailscalePeers: () => ipcRenderer.invoke('tailscale:peers'),
  listSshConfigHosts: () => ipcRenderer.invoke('ssh:config-hosts'),
  createTaskWorkspace: (request) => ipcRenderer.invoke('workspaces:create-for-task', request),
  getWorkspaceGit: (projectId, workspaceId, page) =>
    ipcRenderer.invoke('workspaces:git', projectId, workspaceId, page),
  cancelWorkspaceGit: (projectId, workspaceId) =>
    ipcRenderer.invoke('workspaces:cancel-git', projectId, workspaceId),
  listWorkspaceFiles: (target) => ipcRenderer.invoke('workspaces:list-files', target),
  readWorkspaceFile: (target, path) => ipcRenderer.invoke('workspaces:read-file', target, path),
  saveWorkspaceFile: (target, edit) => ipcRenderer.invoke('workspaces:save-file', target, edit),
  editWorkspaceTree: (target, edit) => ipcRenderer.invoke('workspaces:edit-tree', target, edit),
  cancelWorkspaceFiles: (target, kind) =>
    ipcRenderer.invoke('workspaces:cancel-files', target, kind),
  openTaskChat: (view) => ipcRenderer.invoke('workspaces:open-task-chat', view),
  deleteTaskChat: (view, id) => ipcRenderer.invoke('workspaces:delete-task-chat', view, id),
  sendTaskChat: (request) => ipcRenderer.invoke('workspaces:task-chat', request),
  endTaskChat: (viewId) => ipcRenderer.invoke('workspaces:end-task-chat', viewId),
  onTaskChatUpdate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, data: TaskChatUpdateEvent) =>
      callback(data);
    ipcRenderer.on('workspaces:task-chat-update', listener);
    return () => {
      ipcRenderer.removeListener('workspaces:task-chat-update', listener);
    };
  },
  removeWorkspace: (request) => ipcRenderer.invoke('workspaces:remove', request),
  runWorkspaceSetup: (projectId, workspaceId) =>
    ipcRenderer.invoke('workspaces:run-setup', projectId, workspaceId),
  getProjectUsage: (projectId: string, includeUnselected: boolean) =>
    ipcRenderer.invoke('relay:project-usage', projectId, includeUnselected),
  getAllSnapshots: () => ipcRenderer.invoke('monitor:get-snapshots'),
  getAutoRefresh: () => ipcRenderer.invoke('monitor:get-auto-refresh'),
  setAutoRefresh: (enabled: boolean) => ipcRenderer.invoke('monitor:set-auto-refresh', enabled),
  subscribeInspector: (req: InspectorSubscribeRequest) =>
    ipcRenderer.invoke('inspector:subscribe', req),
  unsubscribeInspector: (subId: string) => ipcRenderer.invoke('inspector:unsubscribe', subId),
  sendAgentMessage: ({
    projectId,
    sessionId,
    text,
    autoRecheck,
    images,
    reasoningEffort,
    effortFromDefault,
  }) =>
    ipcRenderer.invoke('benri:agent-send', {
      projectId,
      sessionId,
      text,
      autoRecheck,
      images,
      reasoningEffort,
      effortFromDefault,
    }),
  startMcpLogin: (request) => ipcRenderer.invoke('benri:mcp-login', request),
  cancelMcpLogin: (projectId, attemptId) =>
    ipcRenderer.invoke('benri:mcp-cancel', projectId, attemptId),
  updateMcpRelay: (projectId) => ipcRenderer.invoke('benri:mcp-update-relay', projectId),
  sendMcpTerminalInput: (projectId, attemptId, input) =>
    ipcRenderer.invoke('benri:mcp-input', projectId, attemptId, input),
  openMcpTerminalLink: (projectId, attemptId, url) =>
    ipcRenderer.invoke('benri:mcp-link', projectId, attemptId, url),
  onMcpTerminalOutput: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, data: McpTerminalOutput) => callback(data);
    ipcRenderer.on('benri:mcp-output', listener);
    return () => ipcRenderer.removeListener('benri:mcp-output', listener);
  },
  steerBenriAgent: (request) => ipcRenderer.invoke('benri:agent-steer', request),
  retryBenriAgent: (request) => ipcRenderer.invoke('benri:agent-retry', request),
  stopBenriAgent: (projectId: string, sessionId: string) =>
    ipcRenderer.invoke('benri:agent-stop', projectId, sessionId),
  listBenriSessions: (projectId: string) => ipcRenderer.invoke('benri:sessions-list', projectId),
  sendTerminalInput: (request) => ipcRenderer.invoke('benri:terminal-input', request),
  createBenriTerminal: (request) => ipcRenderer.invoke('benri:terminal-create', request),
  listWorkspaceAgents: (projectId: string, workspaceId: string) =>
    ipcRenderer.invoke('workspaces:list-agents', projectId, workspaceId),
  createWorkspaceTerminal: (request) => ipcRenderer.invoke('workspaces:create-terminal', request),
  createWorkspaceAgent: (request) => ipcRenderer.invoke('workspaces:create-agent', request),
  startProjectChat: (request) => ipcRenderer.invoke('workspaces:start-project-chat', request),
  killBenriTerminal: (projectId: string, handle: string) =>
    ipcRenderer.invoke('benri:terminal-kill', projectId, handle),
  closeTerminal: (projectId: string, handle: string) =>
    ipcRenderer.invoke('terminals:close', projectId, handle),
  closeAgent: (projectId: string, sessionId: string, confirmed: boolean) =>
    ipcRenderer.invoke('agents:close', projectId, sessionId, confirmed),
  deleteBenriSession: (projectId: string, sessionId: string) =>
    ipcRenderer.invoke('benri:session-delete', projectId, sessionId),
  getGomindStatus: (projectId: string) => ipcRenderer.invoke('gomind:status', projectId),
  getAllGomindStatuses: () => ipcRenderer.invoke('gomind:all-statuses'),
  connectGomind: (params: {
    projectId: string;
    projectName?: string;
    mcpUrl: string;
    collection?: string;
  }) => ipcRenderer.invoke('gomind:connect', params),
  cancelGomindConnect: (projectId: string) =>
    ipcRenderer.invoke('gomind:cancel-connect', projectId),
  verifyGomind: (projectId: string, mcpUrl?: string, collection?: string) =>
    ipcRenderer.invoke('gomind:verify', projectId, mcpUrl, collection),
  disconnectGomind: (projectId: string) => ipcRenderer.invoke('gomind:disconnect', projectId),
  listGomindCollections: (projectId: string) =>
    ipcRenderer.invoke('gomind:list-collections', projectId),
  getProjectTasks: (projectId: string) => ipcRenderer.invoke('gomind:tasks-get', projectId),
  syncProjectTasks: (projectId: string) => ipcRenderer.invoke('gomind:tasks-sync', projectId),
  getTaskComments: (projectId, taskId, mode) =>
    ipcRenderer.invoke('gomind:task-comments', projectId, taskId, mode),
  updateTaskStatus: (req: TaskStatusUpdateRequest) =>
    ipcRenderer.invoke('gomind:task-update-status', req),
  addTaskComment: (req: TaskCommentAddRequest) =>
    ipcRenderer.invoke('gomind:task-add-comment', req),
  draftWorkflowYaml: (params: {
    projectId: string;
    collection?: string;
    provider?: ProviderKind;
  }) => ipcRenderer.invoke('gomind:workflow-draft', params),
  getDefaultWorkflowYaml: (collection?: string) =>
    ipcRenderer.invoke('gomind:workflow-default', collection),
  readRepoWorkflow: (projectId: string) => ipcRenderer.invoke('workflow:read', projectId),
  writeRepoWorkflow: (request) => ipcRenderer.invoke('workflow:write', request),
  openCodeRules: (id, revision, view) => ipcRenderer.invoke('code-rules:open', id, revision, view),
  closeCodeRules: (view) => ipcRenderer.invoke('code-rules:close', view),
  saveCodeRule: (view, file, original) =>
    ipcRenderer.invoke('code-rules:save', view, file, original),
  matchCodeRule: (view, markdown) => ipcRenderer.invoke('code-rules:match', view, markdown),
  askCodeRules: (view, question) => ipcRenderer.invoke('code-rules:ask', view, question),
  stopCodeRules: (view) => ipcRenderer.invoke('code-rules:stop', view),
  clearRuleChat: (view) => ipcRenderer.invoke('code-rules:clear-chat', view),
  onTasksUpdate: (callback: (snapshot: ProjectTasksSnapshot) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: ProjectTasksSnapshot) => {
      callback(snapshot);
    };
    ipcRenderer.on('gomind:tasks-update', listener);
    return () => {
      ipcRenderer.removeListener('gomind:tasks-update', listener);
    };
  },
  onGomindStatusUpdate: (
    callback: (payload: { projectId: string; status: GomindAuthStatus }) => void
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { projectId: string; status: GomindAuthStatus }
    ) => {
      callback(payload);
    };
    ipcRenderer.on('gomind:status-update', listener);
    return () => {
      ipcRenderer.removeListener('gomind:status-update', listener);
    };
  },
  listRelayAccounts: (projectId: string, force?: boolean) =>
    ipcRenderer.invoke('relay:accounts-list', projectId, force),
  deleteRelayAccount: (projectId: string, accountId: string) =>
    ipcRenderer.invoke('relay:account-delete', projectId, accountId),
  startRelayAccountLogin: (req: AccountLoginStartRequest) =>
    ipcRenderer.invoke('relay:account-login-start', req),
  sendRelayAccountLoginInput: (projectId: string, loginId: string, text: string) =>
    ipcRenderer.invoke('relay:account-login-input', projectId, loginId, text),
  cancelRelayAccountLogin: (projectId: string, loginId: string) =>
    ipcRenderer.invoke('relay:account-login-cancel', projectId, loginId),
  openExternalUrl: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  onAccountLoginEvent: (callback: (event: AccountLoginEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: AccountLoginEvent) => {
      callback(payload);
    };
    ipcRenderer.on('relay:account-login-event', listener);
    return () => {
      ipcRenderer.removeListener('relay:account-login-event', listener);
    };
  },
  onInspectorStream: (callback: (event: InspectorStreamEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: InspectorStreamEvent) => {
      callback(payload);
    };
    ipcRenderer.on('inspector:stream-event', listener);
    return () => {
      ipcRenderer.removeListener('inspector:stream-event', listener);
    };
  },
  onSnapshotUpdate: (callback: (snapshot: ProjectSnapshot) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: ProjectSnapshot) => {
      callback(snapshot);
    };
    ipcRenderer.on('monitor:snapshot-update', listener);
    return () => {
      ipcRenderer.removeListener('monitor:snapshot-update', listener);
    };
  },
  onPollState: (callback: (state: { projectId: string; polling: boolean }) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      state: { projectId: string; polling: boolean }
    ) => {
      callback(state);
    };
    ipcRenderer.on('monitor:poll-state', listener);
    return () => {
      ipcRenderer.removeListener('monitor:poll-state', listener);
    };
  },
  getPullRequestStatuses: (urls: string[]) => ipcRenderer.invoke('github:pr-statuses', urls),
  getBranchPullRequests: (repo: string, branch: string, force?: boolean) =>
    ipcRenderer.invoke('github:branch-prs', repo, branch, force),
  listProjectSkills: (projectId) => ipcRenderer.invoke('skills:list', projectId),
  runWorkspaceSkill: (request) => ipcRenderer.invoke('skills:run', request),
  getAutopilotConfig: (projectId) => ipcRenderer.invoke('autopilot:get-config', projectId),
  saveAutopilotConfig: (request) => ipcRenderer.invoke('autopilot:save-config', request),
  getAutopilotEnv: (projectId) => ipcRenderer.invoke('autopilot:get-env', projectId),
  saveAutopilotEnv: (request) => ipcRenderer.invoke('autopilot:save-env', request),
  listAutopilotCatalog: (projectId) => ipcRenderer.invoke('autopilot:list-catalog', projectId),
  listProviderModels: (projectId, provider, model, sessionId) =>
    ipcRenderer.invoke('provider:models', projectId, provider, model, sessionId),
  listAutopilotRuns: (projectId) => ipcRenderer.invoke('autopilot:list-runs', projectId),
  resolveAutopilotDependencies: (projectId, workspaceId) =>
    ipcRenderer.invoke('autopilot:resolve-dependencies', projectId, workspaceId),
  startAutopilot: (request) => ipcRenderer.invoke('autopilot:start', request),
  stopBenriJob: (request) => ipcRenderer.invoke('benri:job-stop', request),
  stopAutopilot: (projectId, runId) => ipcRenderer.invoke('autopilot:stop', projectId, runId),
  resumeAutopilot: (request) => ipcRenderer.invoke('autopilot:resume', request),
  archiveAutopilotRun: (projectId, runId) =>
    ipcRenderer.invoke('autopilot:archive', projectId, runId),
  getVoiceStatus: () => ipcRenderer.invoke('voice:status'),
  downloadVoiceModel: () => ipcRenderer.invoke('voice:download'),
  cancelVoiceDownload: () => ipcRenderer.invoke('voice:cancel-download'),
  removeVoiceModel: () => ipcRenderer.invoke('voice:remove'),
  requestVoiceMicAccess: () => ipcRenderer.invoke('voice:request-mic-access'),
  transcribeVoice: (pcm16, sampleRate) => ipcRenderer.invoke('voice:transcribe', pcm16, sampleRate),
  onVoiceStatus: (callback: (status: VoiceStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: VoiceStatus) => {
      callback(status);
    };
    ipcRenderer.on('voice:status-update', listener);
    return () => {
      ipcRenderer.removeListener('voice:status-update', listener);
    };
  },
  getAssistantStatus: () => ipcRenderer.invoke('assistant:status'),
  listAssistantDocs: () => ipcRenderer.invoke('assistant:list-docs'),
  readAssistantDoc: (file: string) => ipcRenderer.invoke('assistant:read-doc', file),
  openAssistantHistory: () => ipcRenderer.invoke('assistant:open-history'),
  deleteAssistantConversation: (conversationId: string) =>
    ipcRenderer.invoke('assistant:delete-conversation', conversationId),
  sendAssistantMessage: (request) => ipcRenderer.invoke('assistant:send', request),
  cancelAssistantTurn: (turnId: string) => ipcRenderer.invoke('assistant:cancel-turn', turnId),
  installLocalCli: (provider: ProviderKind, runId: string) =>
    ipcRenderer.invoke('assistant:install-cli', provider, runId),
  startLocalCliLogin: (provider: ProviderKind, runId: string) =>
    ipcRenderer.invoke('assistant:login-cli', provider, runId),
  sendLocalCliLoginInput: (runId: string, text: string) =>
    ipcRenderer.invoke('assistant:login-input', runId, text),
  cancelLocalCliSetup: (runId: string) => ipcRenderer.invoke('assistant:cancel-setup', runId),
  onAssistantStream: (callback: (event: AssistantStreamEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: AssistantStreamEvent) => {
      callback(payload);
    };
    ipcRenderer.on('assistant:stream', listener);
    return () => {
      ipcRenderer.removeListener('assistant:stream', listener);
    };
  },
  onAssistantSetupEvent: (callback: (event: AssistantSetupEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: AssistantSetupEvent) => {
      callback(payload);
    };
    ipcRenderer.on('assistant:setup-event', listener);
    return () => {
      ipcRenderer.removeListener('assistant:setup-event', listener);
    };
  },
};

const setupTerminal: SetupTerminalApi = {
  themeId: process.argv.find((arg) => arg.startsWith('--benri-theme='))?.split('=')[1],
  onStatus: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: SetupTerminalState) =>
      callback(state);
    ipcRenderer.on('setup:status', listener);
    ipcRenderer.send('setup:ready');
    return () => ipcRenderer.removeListener('setup:status', listener);
  },
  submit: (attempt, password) => ipcRenderer.send('setup:answer', attempt, password),
  cancel: () => ipcRenderer.send('setup:cancel'),
};

const bridge: BenriWindowApi = process.argv.includes('--benri-setup-terminal')
  ? { setupTerminal }
  : api;
contextBridge.exposeInMainWorld('benri', bridge);
