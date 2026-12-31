import { spawn } from 'node:child_process';
import { validSharedHost } from '../../src/shared/shared-relay';
import type { ProjectInput } from '../../src/shared/types';
import { type ExecResult, execLocal, getAugmentedEnv } from './local-command';
import { ensureRunningTailscaleBinary, getResolvedTailscaleBinary } from './tailscale';

export { type ExecResult, execLocal, getAugmentedEnv };

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

type Connection = Pick<
  ProjectInput,
  | 'connectionType'
  | 'serverAddress'
  | 'sshUser'
  | 'sshPort'
  | 'sshIdentityFile'
  | 'useTailscaleSsh'
  | 'repositoryPath'
  | 'sharedRelay'
>;

export const hostSocket = '@benri-host-v1';
const hostBinary = '$HOME/.local/share/benri-host/relay';
export const sharedBinary = '/usr/local/libexec/benri-shared';
export const sharedSocket = '/run/benri-shared.sock';

export function sharedRepository(project: Connection) {
  const root = (project.repositoryPath || '').trim().replace(/\/+$/, '');
  if (!root.startsWith('/') || root.includes('\n') || root.includes('\0'))
    throw new Error('Select a shared repository first.');
  return root;
}

export function sharedBridge(project: Connection, script?: string) {
  const { host, ...identity } = project.sharedRelay ?? {};
  const profile = JSON.stringify({ ...identity, repository: sharedRepository(project) });
  const args = `${shellQuote(profile)}${script === undefined ? '' : ` ${shellQuote(script)}`}`;
  if (host === undefined) return `exec ${sharedBinary} --bridge ${sharedSocket} ${args}`;
  if (!validSharedHost(host)) throw new Error('Invalid project host.');
  return `[ "$(id -u -- ${shellQuote(host.login)})" = ${host.uid} ] || exit 77
exec "${hostBinary}" --host-bridge ${hostSocket} ${host.uid} ${args}`;
}

function remoteCommandFor(project: Connection, script: string) {
  const command = `PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; export PATH; ${script}`;
  return project.sharedRelay ? sharedBridge(project, command) : command;
}

export function buildSshInvocation(
  project: Connection,
  remoteScript: string,
  tailscaleBin?: string
): { bin: string; args: string[] } {
  const host = project.serverAddress.trim();
  const target = project.sshUser?.trim() ? `${project.sshUser.trim()}@${host}` : host;

  // Ensure remote non-interactive shells can locate docker/podman binaries
  const wrappedCommand = remoteCommandFor(project, remoteScript);

  if (project.connectionType === 'tailscale' && project.useTailscaleSsh) {
    return {
      bin: tailscaleBin ?? getResolvedTailscaleBinary(),
      args: ['ssh', target, '--', 'sh', '-c', wrappedCommand],
    };
  }

  const args: string[] = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=8',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=2',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    project.sharedRelay ? 'ControlMaster=no' : 'ControlMaster=auto',
    '-o',
    'ControlPersist=60',
    '-o',
    project.sharedRelay ? 'ControlPath=none' : 'ControlPath=/tmp/benri-ssh-%C',
  ];

  if (project.sshPort && Number.isFinite(project.sshPort) && project.sshPort !== 22) {
    args.push('-p', String(project.sshPort));
  }

  if (project.sshIdentityFile?.trim()) {
    args.push('-i', project.sshIdentityFile.trim());
  }

  args.push(target, 'sh', '-c', shellQuote(wrappedCommand));
  return { bin: 'ssh', args };
}

export async function execRemote(
  project: Connection,
  remoteScript: string,
  timeoutMs = 18000,
  signal?: AbortSignal
): Promise<ExecResult> {
  if (!project.serverAddress?.trim()) {
    return {
      ok: false,
      stdout: '',
      stderr: '',
      exitCode: null,
      durationMs: 0,
      error: 'Server address is empty',
    };
  }
  const tailscaleBin =
    project.connectionType === 'tailscale' && project.useTailscaleSsh
      ? await ensureRunningTailscaleBinary()
      : undefined;
  const { bin, args } = buildSshInvocation(project, remoteScript, tailscaleBin);
  return execLocal(bin, args, timeoutMs, signal);
}

/**
 * Build SSH spawn args for a dedicated persistent stdio stream (no ControlMaster sharing,
 * so closing stdin / killing the child cleanly terminates the remote relay process).
 */
export async function buildPersistentSshInvocation(
  project: Connection,
  remoteCommand: string
): Promise<{ bin: string; args: string[] }> {
  const host = project.serverAddress.trim();
  const target = project.sshUser?.trim() ? `${project.sshUser.trim()}@${host}` : host;
  const wrappedCommand = remoteCommandFor(project, remoteCommand);

  if (project.connectionType === 'tailscale' && project.useTailscaleSsh) {
    const bin = await ensureRunningTailscaleBinary();
    return {
      bin,
      args: ['ssh', target, '--', 'sh', '-c', wrappedCommand],
    };
  }

  const args: string[] = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=8',
    '-o',
    'ServerAliveInterval=10',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
  ];

  if (project.sshPort && Number.isFinite(project.sshPort) && project.sshPort !== 22) {
    args.push('-p', String(project.sshPort));
  }

  if (project.sshIdentityFile?.trim()) {
    args.push('-i', project.sshIdentityFile.trim());
  }

  args.push(target, 'sh', '-c', shellQuote(wrappedCommand));
  return { bin: 'ssh', args };
}

/**
 * Run a remote command over SSH while piping bytes or UTF-8 content to stdin (for safe binary/file uploads).
 */
export async function execRemoteWithStdin(
  project: Connection,
  remoteScript: string,
  stdinContent: Buffer | string,
  timeoutMs = 30000,
  signal?: AbortSignal
): Promise<ExecResult> {
  const start = Date.now();
  const { bin, args } = await buildPersistentSshInvocation(project, remoteScript);
  signal?.throwIfAborted();

  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: getAugmentedEnv(),
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      resolve({
        ok: false,
        stdout,
        stderr,
        exitCode: null,
        durationMs: Date.now() - start,
        error: `Command timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 8 * 1024 * 1024) stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        stdout,
        stderr,
        exitCode: null,
        durationMs: Date.now() - start,
        error: err.message,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const ok = code === 0;
      resolve({
        ok,
        stdout,
        stderr,
        exitCode: code,
        durationMs: Date.now() - start,
        error: ok ? null : stderr.trim() || `Exited with code ${code}`,
      });
    });

    child.stdin.on('error', () => {
      /* The close event reports rejected uploads. */
    });
    if (typeof stdinContent === 'string') {
      child.stdin.write(stdinContent, 'utf8');
    } else {
      child.stdin.write(stdinContent);
    }
    child.stdin.end();
  });
}
