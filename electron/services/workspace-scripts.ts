import { posix as path } from 'node:path';
import { hasControlCharacters } from '../../src/shared/control-characters';
import type {
  ProjectConfig,
  TerminalInfo,
  WorkspaceScriptsConfig,
  WorkspaceSetupResult,
} from '../../src/shared/types';
import { chooseWorkflowYaml } from '../../src/shared/workflow';
import { parseWorkspaceScriptsFromYaml } from '../../src/shared/workspace-scripts';
import type { FactoryMonitor } from './monitor';
import type { RelayManager } from './relay-manager';
import { type ExecResult, execRemote, shellQuote } from './ssh';
import { readHostWorkflow } from './workflow-file';

const SETUP_SSH_TIMEOUT_MS = 300_000;
const ARCHIVE_SSH_TIMEOUT_MS = 180_000;
const MAX_ERROR_DETAIL_CHARS = 600;

export interface WorkspaceScriptContext {
  rootPath: string;
  worktreePath: string;
  worktreeName: string;
  branch: string | null;
}

export type LoadedWorkspaceScripts =
  { ok: true; scripts: WorkspaceScriptsConfig; runSetup: boolean } | { ok: false; error: string };

function normPath(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function normalizeScriptBody(script: string): string {
  if (script.includes('\0')) {
    throw new Error('Workspace script cannot contain NUL bytes.');
  }
  const normalized = script.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) {
    throw new Error('Workspace script is empty.');
  }
  return normalized;
}

function validateScriptContext(ctx: WorkspaceScriptContext): WorkspaceScriptContext {
  const rootPath = normPath(ctx.rootPath);
  const worktreePath = normPath(ctx.worktreePath);
  const worktreeName = ctx.worktreeName.trim() || path.basename(worktreePath);
  const branch = ctx.branch?.trim() || null;

  if (!path.isAbsolute(rootPath) || hasControlCharacters(rootPath)) {
    throw new Error('Invalid repository root path for workspace script.');
  }
  if (!path.isAbsolute(worktreePath) || hasControlCharacters(worktreePath)) {
    throw new Error('Invalid worktree path for workspace script.');
  }
  if (rootPath === worktreePath) {
    throw new Error('Workspace setup and archive scripts do not run on the main checkout.');
  }
  if (!worktreeName || hasControlCharacters(worktreeName)) {
    throw new Error('Invalid worktree name for workspace script.');
  }
  if (branch && hasControlCharacters(branch)) {
    throw new Error('Invalid branch name for workspace script.');
  }
  return { rootPath, worktreePath, worktreeName, branch };
}

function envAssignments(ctx: WorkspaceScriptContext): string {
  return [
    `BENRI_ROOT_PATH=${shellQuote(ctx.rootPath)}`,
    `BENRI_WORKTREE_PATH=${shellQuote(ctx.worktreePath)}`,
    `BENRI_WORKTREE_NAME=${shellQuote(ctx.worktreeName)}`,
    `BENRI_WORKTREE_BRANCH=${shellQuote(ctx.branch ?? '')}`,
  ].join(' ');
}

/**
 * Single-line command safe to send into a detached interactive Benri terminal PTY.
 * Uses `sh -euc` so multiline scripts run with stdin still attached to the PTY.
 */
export function buildSetupTerminalCommand(script: string, rawCtx: WorkspaceScriptContext): string {
  const ctx = validateScriptContext(rawCtx);
  const body = normalizeScriptBody(script);
  const envPrefix = `env ${envAssignments(ctx)}`;
  if (!body.includes('\n')) {
    return `${envPrefix} sh -euc ${shellQuote(body)}`;
  }
  const lines = body.split('\n').map(shellQuote).join(' ');
  return `${envPrefix} sh -euc "$(printf '%s\\n' ${lines})"`;
}

/**
 * Synchronous remote shell script for `execRemote` (archive hooks and SSH-only setup).
 */
export function buildRemoteHookScript(script: string, rawCtx: WorkspaceScriptContext): string {
  const ctx = validateScriptContext(rawCtx);
  const body = normalizeScriptBody(script);
  return `set -eu
export BENRI_ROOT_PATH=${shellQuote(ctx.rootPath)}
export BENRI_WORKTREE_PATH=${shellQuote(ctx.worktreePath)}
export BENRI_WORKTREE_NAME=${shellQuote(ctx.worktreeName)}
export BENRI_WORKTREE_BRANCH=${shellQuote(ctx.branch ?? '')}
if [ -d "$BENRI_WORKTREE_PATH" ]; then
  cd -P -- "$BENRI_WORKTREE_PATH"
else
  cd -P -- "$BENRI_ROOT_PATH"
fi
sh -eu -c ${shellQuote(body)}`;
}

function formatHookFailure(kind: 'Setup' | 'Archive', res: ExecResult): string {
  const raw = (res.stderr.trim() || res.stdout.trim() || res.error || '').trim();
  const detail =
    raw.length > MAX_ERROR_DETAIL_CHARS
      ? `…${raw.slice(-MAX_ERROR_DETAIL_CHARS).trimStart()}`
      : raw;
  const code = res.exitCode !== null ? ` (exit ${res.exitCode})` : '';
  return detail ? `${kind} script failed${code}: ${detail}` : `${kind} script failed${code}.`;
}

/**
 * Read workspace scripts from the primary checkout's `benri.yaml` (never the target worktree),
 * falling back to saved project YAML via `chooseWorkflowYaml`.
 */
export async function loadWorkspaceScripts(
  project: ProjectConfig,
  rootPath: string,
  signal?: AbortSignal
): Promise<LoadedWorkspaceScripts> {
  const repoFile = await readHostWorkflow(project, rootPath, signal, true);
  if (!repoFile.ok) {
    return {
      ok: false,
      error: repoFile.error ?? 'Could not read benri.yaml from the repository root.',
    };
  }
  const chosen = chooseWorkflowYaml(project.workflowYaml, repoFile.yaml);
  if (!chosen) {
    return { ok: true, scripts: { setup: null, archive: null }, runSetup: true };
  }
  return parseWorkspaceScriptsFromYaml(chosen.yaml);
}

export interface SetupRunnerDeps {
  relay?: Partial<Pick<RelayManager, 'isConnected' | 'createBenriTerminal'>>;
  monitor?: Partial<Pick<FactoryMonitor, 'applyWorkspaceTerminal' | 'pollProject'>>;
  workspaceId?: string;
}

export async function runWorkspaceSetupScript(
  project: ProjectConfig,
  ctx: WorkspaceScriptContext,
  script: string,
  deps: SetupRunnerDeps = {}
): Promise<WorkspaceSetupResult> {
  let terminalCommand: string;
  let remoteScript: string;
  try {
    terminalCommand = buildSetupTerminalCommand(script, ctx);
    remoteScript = buildRemoteHookScript(script, ctx);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  if (deps.relay?.createBenriTerminal && deps.relay.isConnected?.(project.id) !== false) {
    const created = await deps.relay.createBenriTerminal({
      projectId: project.id,
      worktreePath: ctx.worktreePath,
      title: 'Setup',
      command: terminalCommand,
    });
    if (!created.ok) {
      return { ok: false, error: created.error };
    }
    const terminal: TerminalInfo = {
      ...created.terminal,
      worktreeId: deps.workspaceId ?? created.terminal.worktreeId,
    };
    deps.monitor?.applyWorkspaceTerminal?.(project, terminal);
    void deps.monitor?.pollProject?.(project, true).catch(() => {});
    return { ok: true, terminal };
  }

  const res = await execRemote(project, remoteScript, SETUP_SSH_TIMEOUT_MS);
  if (!res.ok) {
    return { ok: false, error: formatHookFailure('Setup', res) };
  }
  return { ok: true };
}

export async function runWorkspaceArchiveScript(
  project: ProjectConfig,
  ctx: WorkspaceScriptContext,
  script: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  let remoteScript: string;
  try {
    remoteScript = buildRemoteHookScript(script, ctx);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const res = await execRemote(project, remoteScript, ARCHIVE_SSH_TIMEOUT_MS);
  if (!res.ok) {
    return { ok: false, error: formatHookFailure('Archive', res) };
  }
  return { ok: true };
}
