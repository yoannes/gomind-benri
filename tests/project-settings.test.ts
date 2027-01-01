import { expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectFileError, ProjectStore } from '../electron/services/store';
import { sameRelayAccountScope } from '../src/renderer/components/relay-account-scope';

it('keeps the task workflow when saving another settings section and supports clearing it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'benri-settings-'));
  try {
    const workflowYaml = 'version: 1\ngomind:\n  collection: demo-tasks';
    const project = new ProjectStore(dir).add({
      name: 'Demo',
      connectionType: 'ssh',
      serverAddress: 'demo',
      pollIntervalSec: 5,
      workflowYaml,
    });
    const store = new ProjectStore(dir);
    expect(store.get(project.id)?.workflowYaml).toBe(workflowYaml);
    store.update(project.id, { ...project, pollIntervalSec: 30 });
    const reopened = new ProjectStore(dir).get(project.id);
    expect(reopened?.pollIntervalSec).toBe(30);
    expect(reopened?.workflowYaml).toBe(workflowYaml);

    store.update(project.id, { ...project, workflowYaml: '' });
    expect(new ProjectStore(dir).get(project.id)?.workflowYaml).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('only migrates checkout paths known to belong to the project server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'benri-legacy-'));
  try {
    const file = join(dir, 'projects.json');
    const sharedRelay = { gitName: 'Dev', gitEmail: 'dev@example.test', editor: '', timezone: '' };
    const legacy = {
      name: 'Demo',
      connectionType: 'ssh',
      serverAddress: 'demo',
      pollIntervalSec: 5,
      createdAt: 'v1',
      updatedAt: 'v1',
      orcaRepoId: 'old',
      orcaRepoPath: '/srv/demo',
      orcaMode: 'remote-ssh',
    };
    const text = JSON.stringify([
      { ...legacy, id: 'remote', sharedRelay },
      { ...legacy, id: 'direct', repositoryPath: '/srv/selected' },
      { ...legacy, id: 'paired', orcaMode: 'local-environment' },
      { ...legacy, id: 'invalid', orcaRepoPath: 'relative' },
      { ...legacy, id: 'all', orcaRepoPath: undefined, orcaRepoId: undefined },
    ]);
    writeFileSync(file, text);
    const store = new ProjectStore(dir);
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(store.get('remote')).toMatchObject({ repositoryPath: '/srv/demo', sharedRelay });
    expect(store.get('direct')?.repositoryPath).toBe('/srv/selected');
    for (const id of ['paired', 'invalid', 'all']) {
      expect(store.get(id)?.id).toBe(id);
      expect(store.get(id)?.repositoryPath).toBeUndefined();
    }
    const paired = store.get('paired');
    if (!paired) throw new Error('Missing project');
    store.update(paired.id, { ...paired, repositoryPath: '/srv/confirmed' });
    expect(readFileSync(file, 'utf8')).not.toContain('orca');
    const reopened = new ProjectStore(dir);
    expect(reopened.get('paired')?.repositoryPath).toBe('/srv/confirmed');
    expect(reopened.get('remote')).toMatchObject({ repositoryPath: '/srv/demo', sharedRelay });
    const remote = { ...legacy, id: 'remote', sharedRelay };
    for (const invalid of [
      { orcaMode: 'local-environment' },
      { orcaMode: 'unknown' },
      { orcaRepoPath: 42 },
    ]) {
      writeFileSync(file, JSON.stringify([{ ...remote, ...invalid }]));
      expect(() => new ProjectStore(dir)).toThrow(ProjectFileError);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('detects when relay account scope changes across server, login, mode and shared repo', () => {
  const personal = {
    serverAddress: 'dev.example.test',
    sshUser: 'alice',
    sshPort: 22,
    repositoryPath: '/srv/app',
  };
  const shared = {
    ...personal,
    sharedRelay: { gitName: 'Alice', gitEmail: 'alice@example.test', editor: '', timezone: '' },
  };

  expect(
    sameRelayAccountScope(personal, {
      serverAddress: ' DEV.EXAMPLE.TEST ',
      sshUser: ' alice ',
      sshPort: undefined,
      repositoryPath: '/srv/other',
    })
  ).toBe(true);

  expect(
    sameRelayAccountScope(shared, {
      ...shared,
      repositoryPath: '/srv/app/',
    })
  ).toBe(true);

  for (const changed of [
    { ...personal, serverAddress: 'other.example.test' },
    { ...personal, sshUser: 'bob' },
    { ...personal, sshUser: undefined },
    { ...personal, sshPort: 2222 },
    { ...personal, sharedRelay: shared.sharedRelay },
  ]) {
    expect(sameRelayAccountScope(personal, changed)).toBe(false);
  }

  expect(sameRelayAccountScope(shared, { ...shared, repositoryPath: '/srv/other' })).toBe(false);
  expect(sameRelayAccountScope(shared, personal)).toBe(false);
});
