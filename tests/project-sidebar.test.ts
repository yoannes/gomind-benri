import { expect, it } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseGitWorktrees } from '../electron/services/git-worktrees';
import { ProjectSidebar } from '../src/renderer/components/ProjectSidebar';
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
    orcaRuntime: {
      available: false,
      running: false,
      binaryUsed: null,
      version: null,
      error: null,
    },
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

function sidebar(snapshots: Record<string, ProjectSnapshot>) {
  const html = renderToStaticMarkup(
    createElement(ProjectSidebar, {
      dashboard: {
        projects: [
          { ...project('Atlas'), codexAccountId: 'example', codexAccountLabel: 'Atlas demo' },
          project('Studio'),
        ],
        snapshots,
        gomindStatuses: {},
        pollingIds: new Set(['atlas']),
        selectedId: 'studio',
        selectProject: () => {},
        setSettings: () => {},
        setHistoryOpen: () => {},
        handleDeleteProject: async () => {},
        handleToggleAutoRefresh: async () => {},
        autoRefresh: true,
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
