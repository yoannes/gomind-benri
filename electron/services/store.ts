import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasControlCharacters } from '../../src/shared/control-characters';
import { validSharedPath, validSharedProfile } from '../../src/shared/shared-relay';
import type { ProjectConfig, ProjectInput } from '../../src/shared/types';
import { DEFAULT_POLL_INTERVAL_SEC } from '../../src/shared/types';

/** Safe to show during recovery. Never include the contents of the file. */
export class ProjectFileError extends Error {}

export class ProjectStore {
  private readonly filePath: string;
  private savedText: string | undefined;
  private projects: ProjectConfig[];

  constructor(storageDir: string) {
    this.filePath = path.join(storageDir, 'projects.json');
    this.savedText = this.readFile();
    this.projects = this.savedText === undefined ? [] : parseProjects(this.savedText);
  }

  private readFile(): string | undefined {
    const file = fs.lstatSync(this.filePath, { throwIfNoEntry: false });
    if (!file) return undefined;
    if (!file.isFile()) throw new ProjectFileError('Expected projects.json to be a regular file.');
    return fs.readFileSync(this.filePath, 'utf8');
  }

  private save(projects: ProjectConfig[]): void {
    assertProjects(projects);
    const text = JSON.stringify(projects, null, 2);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
      if (this.readFile() !== this.savedText) {
        throw new ProjectFileError(
          'Another process changed projects.json. Restart Benri before saving.'
        );
      }
      fs.renameSync(tmp, this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') fs.rmSync(tmp, { force: true });
      throw error;
    }
    this.savedText = text;
    this.projects = projects;
  }

  list(): ProjectConfig[] {
    return [...this.projects];
  }

  get(id: string): ProjectConfig | undefined {
    return this.projects.find((p) => p.id === id);
  }

  add(input: ProjectInput, presetId?: string): ProjectConfig {
    const now = new Date().toISOString();
    const project: ProjectConfig = {
      ...sanitizeInput(input),
      id: presetId?.trim() || crypto.randomUUID(),
      createdAt: now,
      updatedAt: now,
    };
    this.save([...this.projects, project]);
    return project;
  }

  update(id: string, input: ProjectInput): ProjectConfig {
    const idx = this.projects.findIndex((p) => p.id === id);
    if (idx === -1) {
      throw new Error(`Project not found: ${id}`);
    }
    const existing = this.projects[idx];
    const updated: ProjectConfig = {
      ...sanitizeInput(input),
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    };
    const projects = [...this.projects];
    projects[idx] = updated;
    this.save(projects);
    return updated;
  }

  delete(id: string): boolean {
    const projects = this.projects.filter((p) => p.id !== id);
    if (projects.length === this.projects.length) return false;
    this.save(projects);
    return true;
  }
}

function parseProjects(text: string): ProjectConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON parser errors can include private project data.
    throw new ProjectFileError('Invalid JSON in projects.json.');
  }
  if (Array.isArray(parsed)) parsed = parsed.map(migrateCheckout);
  assertProjects(parsed);
  return parsed;
}

// A paired environment can point at a different machine. Only reuse a path
// explicitly associated with this SSH host. Leave unresolved projects editable.
function migrateCheckout(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const project: Record<string, unknown> = { ...value };
  const mode = project.orcaMode;
  const paired = mode === 'local-environment';
  if (
    (mode !== undefined && !paired && mode !== 'remote-ssh') ||
    (paired && project.sharedRelay !== undefined)
  ) {
    throw new ProjectFileError('Invalid project list in projects.json.');
  }
  const root = project.orcaRepoPath;
  if (
    project.repositoryPath === undefined &&
    !paired &&
    typeof root === 'string' &&
    root.startsWith('/') &&
    !hasControlCharacters(root)
  ) {
    project.repositoryPath = root;
  }
  for (const key of [
    'orcaBinaryPath',
    'orcaEnvironment',
    'orcaMode',
    'orcaRepoId',
    'orcaRepoName',
    'orcaRepoPath',
  ]) {
    if (project[key] !== undefined && typeof project[key] !== 'string') {
      throw new ProjectFileError('Invalid project list in projects.json.');
    }
    delete project[key];
  }
  return project;
}

function assertProjects(value: unknown): asserts value is ProjectConfig[] {
  if (!Array.isArray(value) || !value.every(isProject)) {
    throw new ProjectFileError('Invalid project list in projects.json.');
  }
  if (new Set(value.map((project) => project.id)).size !== value.length) {
    throw new ProjectFileError('Duplicate project ID in projects.json.');
  }
}

function isProject(value: unknown): value is ProjectConfig {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<ProjectConfig>;
  return (
    [p.id, p.name, p.serverAddress, p.createdAt, p.updatedAt].every(
      (field) => typeof field === 'string' && field.trim() !== ''
    ) &&
    (p.connectionType === 'ssh' || p.connectionType === 'tailscale') &&
    (p.sharedRelay === undefined || (validSharedProfile(p.sharedRelay) && validSharedPath(p))) &&
    Number.isFinite(p.pollIntervalSec) &&
    (p.promptSuggestions === undefined || typeof p.promptSuggestions === 'boolean') &&
    (p.sshPort === undefined || Number.isFinite(p.sshPort)) &&
    (p.useTailscaleSsh === undefined || typeof p.useTailscaleSsh === 'boolean') &&
    (p.gomind === undefined ||
      (typeof p.gomind?.mcpUrl === 'string' &&
        (p.gomind.collection === undefined || typeof p.gomind.collection === 'string'))) &&
    [
      p.sshUser,
      p.sshIdentityFile,
      p.repositoryPath,
      p.workflowYaml,
      p.claudeAccountId,
      p.claudeAccountLabel,
      p.codexAccountId,
      p.codexAccountLabel,
      p.antigravityAccountId,
      p.antigravityAccountLabel,
    ].every((field) => field === undefined || typeof field === 'string')
  );
}

function optional(value?: string) {
  return value?.trim() || undefined;
}

function assignedAccounts(input: ProjectInput) {
  return {
    claudeAccountId: optional(input.claudeAccountId),
    claudeAccountLabel: input.claudeAccountId?.trim()
      ? optional(input.claudeAccountLabel)
      : undefined,
    codexAccountId: optional(input.codexAccountId),
    codexAccountLabel: input.codexAccountId?.trim() ? optional(input.codexAccountLabel) : undefined,
    antigravityAccountId: optional(input.antigravityAccountId),
    antigravityAccountLabel: input.antigravityAccountId?.trim()
      ? optional(input.antigravityAccountLabel)
      : undefined,
  };
}

function validateShared(input: ProjectInput, repositoryPath: string | undefined) {
  if (input.sharedRelay !== undefined) {
    if (!validSharedProfile(input.sharedRelay))
      throw new Error('Check your shared Git name, email, editor and time zone.');
    if (!validSharedPath({ ...input, repositoryPath })) {
      throw new Error('Shared mode needs a repository path in Workspaces.');
    }
  }
}

function sanitizeInput(input: ProjectInput): ProjectInput {
  const repositoryPath = optional(input.repositoryPath);
  if (repositoryPath && (!repositoryPath.startsWith('/') || hasControlCharacters(repositoryPath))) {
    throw new Error('Enter the absolute repository path on the project server.');
  }
  validateShared(input, repositoryPath);
  const poll = Number.isFinite(input.pollIntervalSec)
    ? Math.max(5, Math.min(300, Math.round(input.pollIntervalSec)))
    : DEFAULT_POLL_INTERVAL_SEC;

  return {
    name: input.name.trim() || input.serverAddress.trim(),
    connectionType: input.connectionType === 'tailscale' ? 'tailscale' : 'ssh',
    serverAddress: input.serverAddress.trim(),
    sshUser: optional(input.sshUser),
    sshPort:
      input.sshPort && Number.isFinite(input.sshPort) && input.sshPort > 0
        ? Math.round(input.sshPort)
        : undefined,
    sshIdentityFile: optional(input.sshIdentityFile),
    useTailscaleSsh: Boolean(input.useTailscaleSsh),
    sharedRelay: input.sharedRelay,
    repositoryPath,
    gomind: input.gomind?.mcpUrl?.trim()
      ? {
          mcpUrl: input.gomind.mcpUrl.trim().replace(/\/+$/, ''),
          collection: optional(input.gomind.collection),
        }
      : undefined,
    workflowYaml: optional(input.workflowYaml),
    ...assignedAccounts(input),
    ...(input.promptSuggestions === false && { promptSuggestions: false }),
    pollIntervalSec: poll,
  };
}
