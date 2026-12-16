import { spawn } from 'node:child_process';
import type { ProjectConfig, ProjectInput } from '../../src/shared/types';
import { type ExecResult, execLocal, getAugmentedEnv } from './local-command';
import { ensureRunningTailscaleBinary, getResolvedTailscaleBinary } from './tailscale';

export { type ExecResult, execLocal, getAugmentedEnv };

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildSshInvocation(
  project: Pick<
    ProjectConfig | ProjectInput,
    | 'connectionType'
    | 'serverAddress'
    | 'sshUser'
    | 'sshPort'
    | 'sshIdentityFile'
    | 'useTailscaleSsh'
  >,
  remoteScript: string,
  tailscaleBin?: string
): { bin: string; args: string[] } {
  const host = project.serverAddress.trim();
  const target = project.sshUser?.trim() ? `${project.sshUser.trim()}@${host}` : host;

  // Ensure remote non-interactive shells can locate docker/podman/orca binaries
  const wrappedCommand = `PATH="$HOME/.local/bin:/Applications/Orca.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; export PATH; ${remoteScript}`;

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
    'ControlMaster=auto',
    '-o',
    'ControlPersist=60',
    '-o',
    'ControlPath=/tmp/benri-ssh-%C',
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
  project: Pick<
    ProjectConfig | ProjectInput,
    | 'connectionType'
    | 'serverAddress'
    | 'sshUser'
    | 'sshPort'
    | 'sshIdentityFile'
    | 'useTailscaleSsh'
  >,
  remoteScript: string,
  timeoutMs = 18000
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
  return execLocal(bin, args, timeoutMs);
}

/**
 * Build SSH spawn args for a dedicated persistent stdio stream (no ControlMaster sharing,
 * so closing stdin / killing the child cleanly terminates the remote relay process).
 */
export async function buildPersistentSshInvocation(
  project: Pick<
    ProjectConfig | ProjectInput,
    | 'connectionType'
    | 'serverAddress'
    | 'sshUser'
    | 'sshPort'
    | 'sshIdentityFile'
    | 'useTailscaleSsh'
  >,
  remoteCommand: string
): Promise<{ bin: string; args: string[] }> {
  const host = project.serverAddress.trim();
  const target = project.sshUser?.trim() ? `${project.sshUser.trim()}@${host}` : host;
  const wrappedCommand = `PATH="$HOME/.local/bin:/Applications/Orca.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; export PATH; ${remoteCommand}`;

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
  project: Pick<
    ProjectConfig | ProjectInput,
    | 'connectionType'
    | 'serverAddress'
    | 'sshUser'
    | 'sshPort'
    | 'sshIdentityFile'
    | 'useTailscaleSsh'
  >,
  remoteScript: string,
  stdinContent: Buffer | string,
  timeoutMs = 30000
): Promise<ExecResult> {
  const start = Date.now();
  const { bin, args } = await buildPersistentSshInvocation(project, remoteScript);

  return new Promise((resolve) => {
    const child = spawn(bin, args, {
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
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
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

    if (typeof stdinContent === 'string') {
      child.stdin.write(stdinContent, 'utf8');
    } else {
      child.stdin.write(stdinContent);
    }
    child.stdin.end();
  });
}
