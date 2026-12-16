import { expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../electron/services/store';

it('keeps the task workflow when saving another settings section and supports clearing it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'benri-settings-'));
  try {
    const workflowYaml = 'version: 1\ngomind:\n  collection: demo-tasks';
    const project = new ProjectStore(dir).add({
      name: 'Demo',
      connectionType: 'ssh',
      serverAddress: 'demo',
      orcaMode: 'remote-ssh',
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
