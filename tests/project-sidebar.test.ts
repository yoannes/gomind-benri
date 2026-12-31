import { expect, it } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseGitWorktrees } from '../electron/services/git-worktrees';
import { relayAgent, relayTerminal } from '../electron/services/relay-events';
import { ProjectSidebar } from '../src/renderer/components/ProjectSidebar';
import type { Creation } from '../src/renderer/components/use-workspace-creation';
import type { ProjectConfig, ProjectSnapshot } from '../src/shared/types';

function project(name: string): ProjectConfig {
  return {
    id: name.toLowerCase(),
    name,
    connectionType: 'ssh',
    serverAddress: 'example.test',
    repositoryPath: '/demo/main',
    pollIntervalSec: 5,
    createdAt: '',
    updatedAt: '',
  };
}

function snapshot(projectId: string): ProjectSnapshot {
  return {
    projectId,
    fetchedAt: '',
    durationMs: 10,
    connected: true,
    connectionError: null,
    overallHealth: 'healthy',
    host: null,
    containerRuntime: { available: false, runtime: null, error: null },
    containers: [],
    projectContainerIds: null,
    workspaces: parseGitWorktrees(
      'worktree /demo/main\0branch refs/heads/main\0\0' +
        `worktree /demo/${projectId}-preview\0branch refs/heads/feature\0\0`,
      '/demo/main'
    ),
    orphanTerminals: [],
    allPorts: [],
    warnings: [],
  };
}

function sidebar(
  snapshots: Record<string, ProjectSnapshot>,
  options: {
    isRemoving?: (workspaceId: string | null, projectId?: string) => boolean;
    creatingForProject?: (projectId: string) => Creation[];
  } = {}
) {
  const { isRemoving = () => false, creatingForProject = () => [] } = options;
  const html = renderToStaticMarkup(
    createElement(ProjectSidebar, {
      dashboard: {
        projects: [
          { ...project('Atlas'), codexAccountId: 'example', codexAccountLabel: 'Atlas demo' },
          project('Studio'),
        ],
        snapshots,
        tasksSnapshots: {},
        nowMs: Date.parse('2026-12-15T10:35:00Z'),
        gomindStatuses: {},
        pollingIds: new Set(['atlas']),
        selectedId: 'studio',
        selectedWorkspaceId: 'git:/demo/main',
        selectProject: () => {},
        selectWorkspace: () => {},
        setSettings: () => {},
        setHistoryOpen: () => {},
        handleDeleteProject: async () => {},
        handleToggleAutoRefresh: async () => {},
        autoRefresh: true,
        workspaceCreation: { creatingForProject },
        workspaceRemoval: { isRemoving },
      },
    })
  );
  return (selector: string, attribute?: string) => {
    const labels: string[] = [];
    new globalThis.HTMLRewriter()
      .on(selector, {
        element(element) {
          if (attribute) labels.push(element.getAttribute(attribute) ?? '');
        },
        text(chunk) {
          if (!attribute && chunk.text) labels.push(chunk.text);
        },
      })
      .transform(html);
    return labels;
  };
}

it('nests workspaces under each project and scopes identical worktree IDs to the selected project', () => {
  const atlas = snapshot('atlas');
  atlas.workspaces[0].terminals = [
    {
      ...relayTerminal({ handle: 'dev', status: 'running' }),
      agentIdentity: 'claude',
      agentState: 'waiting',
      agentSessionId: 'attached',
    },
  ];
  atlas.workspaces[0].agents = [
    {
      ...relayAgent({ sessionId: 'attached', agentType: 'claude', state: 'waiting' }),
      terminalHandle: 'dev',
    },
    relayAgent({ sessionId: 'review', agentType: 'codex', state: 'working' }),
  ];
  atlas.workspaces[1].lastActivityAt = '2026-12-15T10:30:00Z';
  const labels = sidebar({ atlas, studio: snapshot('studio') });
  const atlasRows = 'ul[aria-label="Workspaces in Atlas"] button';
  const studioRows = 'ul[aria-label="Workspaces in Studio"] button';
  expect(labels(`${atlasRows} .sidebar-workspace-heading`)).toEqual([
    'main',
    'Root',
    'atlas-preview',
    '5m',
  ]);
  expect(labels(`${studioRows} .sidebar-workspace-heading`)).toEqual([
    'main',
    'Root',
    'studio-preview',
  ]);
  expect(labels(`${atlasRows} .sidebar-workspace-badge`)).toEqual(['main', 'feature']);
  expect(labels(`${atlasRows} .sidebar-workspace-meta`)).toEqual(['main', '2', 'feature']);
  expect(labels(`${atlasRows} .sidebar-workspace-agents > span`, 'title')).toEqual([
    'Claude · Needs input',
    'Codex · Working',
  ]);
  expect(labels(`${atlasRows} .sidebar-workspace-status`, 'title')).toEqual(['Needs input']);
  expect(labels(`${atlasRows} .sidebar-workspace-terminals`)).toEqual(['2']);
  expect(labels('ul ul button[aria-current="true"] .sidebar-workspace-heading')).toEqual([
    'main',
    'Root',
  ]);
  expect(labels(`${atlasRows}[aria-current="true"]`)).toEqual([]);
});

it('keeps project controls without stale workspace rows while loading or after removal', () => {
  const labels = sidebar({ studio: { ...snapshot('studio'), workspaces: [] } });
  expect(labels('.project-name')).toEqual(['Atlas', 'Studio']);
  expect(labels('ul ul button')).toEqual([]);
});

it('keeps the menu separate from dashboard navigation and scopes it to each project', () => {
  const labels = sidebar({ atlas: snapshot('atlas') });
  const atlas = '.project-menu[aria-label="Atlas"]';
  const studio = '.project-menu[aria-label="Studio"]';
  const toggles = '.project-card > .project-menu-toggle';
  expect(labels(toggles, 'aria-label')).toEqual([
    'Project actions for Atlas',
    'Project actions for Studio',
  ]);
  expect(labels(toggles, 'popovertarget')).toEqual(labels('.project-card > .project-menu', 'id'));
  for (const menu of [atlas, studio]) {
    expect(labels(`${menu} > button`)).toEqual([
      'Session history',
      'Accounts',
      'Project settings',
      'Delete project',
    ]);
  }
  expect(labels(`${atlas} .project-accounts dd`)).toEqual(['Atlas demo']);
  expect(labels(`${studio} .project-accounts dd`)).toEqual([]);
  expect(labels(`${atlas} .project-menu-status`)).toContain('Syncing…');
  expect(labels(`${studio} .project-menu-status`)).toContain('Awaiting data');
});

it('shows a completed chat in the session count and drops stale workspaces on disconnect', () => {
  const studio = snapshot('studio');
  studio.workspaces[1].agents.push({
    sessionId: 'chat-1',
    kind: 'chat',
    title: 'Status check',
    agentType: 'codex',
    state: 'done',
    worktreeId: studio.workspaces[1].id,
    worktreePath: studio.workspaces[1].path,
    terminalHandle: null,
    paneKey: null,
    lastPrompt: null,
    lastReply: null,
  });
  expect(sidebar({ studio })('.sidebar-workspace-terminals')).toEqual(['1']);
  expect(sidebar({ studio: { ...studio, connected: false } })('ul ul button')).toEqual([]);
  expect(
    sidebar({ studio: { ...studio, connected: false, stale: true } })(
      '.sidebar-workspaces',
      'data-stale'
    )
  ).toEqual(['true']);
  expect(
    sidebar({ studio: { ...studio, connected: false, stale: true } })('.sidebar-workspace-name')
  ).toEqual(['main', 'studio-preview']);
});

it('shows removing feedback scoped to the matching project and workspace', () => {
  const atlas = snapshot('atlas');
  const studio = snapshot('studio');
  studio.workspaces[1] = { ...atlas.workspaces[1] };
  const labels = sidebar(
    { atlas, studio },
    {
      isRemoving: (workspaceId, projectId) =>
        projectId === 'atlas' && workspaceId === atlas.workspaces[1].id,
    }
  );
  const atlasRemoving = 'ul[aria-label="Workspaces in Atlas"] button[data-removing="true"]';
  const studioRemoving = 'ul[aria-label="Workspaces in Studio"] button[data-removing="true"]';
  expect(labels(`${atlasRemoving} .sidebar-workspace-status`, 'data-state')).toEqual(['removing']);
  expect(labels(`${atlasRemoving} .sidebar-workspace-removing`)).toEqual(['Removing…']);
  expect(labels(studioRemoving)).toEqual([]);
});

it('shows a grayed-out Creating workspace item below Root and deduplicates once the worktree appears', () => {
  const atlas = snapshot('atlas');
  const studio = snapshot('studio');
  const labels = sidebar(
    { atlas, studio },
    {
      creatingForProject: (projectId) =>
        projectId === 'atlas'
          ? [
              { projectId: 'atlas', taskId: 'GO-99' },
              { projectId: 'atlas', taskId: 'feature' },
            ]
          : [],
    }
  );
  const atlasRows = 'ul[aria-label="Workspaces in Atlas"] button';
  expect(labels(`${atlasRows} .sidebar-workspace-name`)).toEqual([
    'main',
    'GO-99',
    'atlas-preview',
  ]);
  const atlasCreating = `${atlasRows}[data-creating="true"]`;
  expect(labels(`${atlasCreating} .sidebar-workspace-creating`)).toEqual([
    'Creating workspace',
    'Creating workspace',
  ]);
  expect(labels(`${atlasCreating} .sidebar-workspace-status`, 'data-state')).toEqual([
    'creating',
    'creating',
  ]);
  expect(labels(atlasCreating, 'disabled')).toEqual(['', '']);
  expect(labels('ul[aria-label="Workspaces in Studio"] button[data-creating="true"]')).toEqual([]);
});

it('highlights relay updates in the sidebar card and project actions menu', () => {
  const atlas = {
    ...snapshot('atlas'),
    relay: {
      state: 'connected' as const,
      version: '2.8.2',
      bundledVersion: '2.9.0',
      sha256Short: 'f8df3b3d',
      bundledSha256Short: 'a4c873cf',
      updateAvailable: true,
      os: 'Linux',
      arch: 'x86_64',
      installAction: null,
      error: null,
      connectedAt: '2026-12-15T10:30:00Z',
    },
  };
  const studio = {
    ...snapshot('studio'),
    relay: {
      state: 'connected' as const,
      version: '2.9.0',
      bundledVersion: '2.9.0',
      sha256Short: 'a4c873cf',
      bundledSha256Short: 'a4c873cf',
      updateAvailable: false,
      os: 'Linux',
      arch: 'x86_64',
      installAction: null,
      error: null,
      connectedAt: '2026-12-15T10:30:00Z',
    },
  };
  const labels = sidebar({ atlas, studio });
  expect(labels('.project-relay-update')).toEqual(['Relay update']);
  expect(labels('.project-relay-update', 'title')).toEqual([
    'Relay update available (v2.8.2 → v2.9.0)',
  ]);
  expect(labels('.project-menu-toggle', 'data-update')).toEqual(['true', '']);
  expect(labels('.project-menu[aria-label="Atlas"] .project-relay-outdated')).toEqual([
    'Relay v2.8.2 · update',
  ]);
  expect(labels('.project-menu[aria-label="Atlas"] > button.project-relay-action')).toEqual([
    'Update relay',
    'v2.9.0',
  ]);
  expect(labels('.project-menu[aria-label="Studio"] > button.project-relay-action')).toEqual([]);
});

it('shows working sidebar feedback for an active autopilot editor chat even when the run failed', () => {
  const makeRun = (status: 'failed' | 'running') => ({
    runId: 'benri-auto-1',
    flowId: 'review',
    flowName: 'Review',
    worktreePath: '/demo/atlas-preview',
    worktreeId: 'git:/demo/atlas-preview',
    ownerUserId: null,
    readOnly: false,
    archived: false,
    status,
    currentStepIndex: 2,
    context: null,
    error: status === 'failed' ? 'Code review stopped' : null,
    steps: [],
    createdAt: 1,
    updatedAt: 2,
  });
  const editorTag = {
    runId: 'benri-auto-1',
    flowId: 'review',
    stepIndex: 2,
    attempt: 1,
    role: 'step' as const,
  };
  const atlas = snapshot('atlas');
  const feature = atlas.workspaces[1];
  feature.autopilot = makeRun('failed');
  feature.agents = [
    relayAgent({ sessionId: 'ag-1', agentType: 'antigravity', state: 'done' }),
    {
      ...relayAgent({ sessionId: 'editor-1', agentType: 'claude', state: 'working' }),
      autopilot: editorTag,
    },
  ];
  const featureRow = 'ul[aria-label="Workspaces in Atlas"] li:nth-child(2) button';
  const workingLabels = sidebar({ atlas });
  expect(workingLabels(`${featureRow} .sidebar-workspace-status`, 'data-state')).toEqual([
    'working',
  ]);
  expect(workingLabels(`${featureRow} .sidebar-workspace-status`, 'title')).toEqual(['Working']);
  expect(workingLabels(`${featureRow} .sidebar-workspace-agents > span`, 'title')).toEqual([
    'Claude · Working',
    'Antigravity · done',
  ]);
  expect(workingLabels(`${featureRow} [title="Autopilot: failed"]`, 'title')).toEqual([
    'Autopilot: failed',
  ]);

  feature.agents[1] = { ...feature.agents[1], state: 'done' };
  const idleLabels = sidebar({ atlas });
  expect(idleLabels(`${featureRow} .sidebar-workspace-status`, 'data-state')).toEqual(['blocked']);
  expect(idleLabels(`${featureRow} .sidebar-workspace-status`, 'title')).toEqual([
    'Autopilot failed',
  ]);
  expect(idleLabels(`${featureRow} .sidebar-workspace-agents > span`, 'title')).toEqual([
    'Antigravity · done',
  ]);

  feature.autopilot = makeRun('running');
  feature.agents[1] = { ...feature.agents[1], state: 'working' };
  const runningLabels = sidebar({ atlas });
  expect(runningLabels(`${featureRow} .sidebar-workspace-status`, 'data-state')).toEqual([
    'working',
  ]);
  expect(runningLabels(`${featureRow} .sidebar-workspace-agents > span`, 'title')).toEqual([
    'Antigravity · done',
  ]);
});
