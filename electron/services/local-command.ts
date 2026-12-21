import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  error: string | null;
}

const AUGMENTED_PATH_PARTS = [
  '/Applications/Orca.app/Contents/Resources/bin',
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/Applications/Tailscale.app/Contents/MacOS',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

export function getAugmentedEnv(): NodeJS.ProcessEnv {
  const current = process.env.PATH ?? '';
  const merged = [...AUGMENTED_PATH_PARTS, ...current.split(':').filter(Boolean)];
  const unique = Array.from(new Set(merged));
  return {
    ...process.env,
    PATH: unique.join(':'),
    // Force macOS Tailscale.app binary into CLI mode when Benri is launched from Finder/Dock
    // (where SHLVL and TERM are unset and Tailscale would otherwise attempt GUI mode).
    TAILSCALE_BE_CLI: '1',
  };
}

export async function execLocal(
  bin: string,
  args: string[],
  timeoutMs = 15000,
  signal?: AbortSignal
): Promise<ExecResult> {
  const start = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      signal,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: getAugmentedEnv(),
    });
    return {
      ok: true,
      stdout: stdout ?? '',
      stderr: stderr ?? '',
      exitCode: 0,
      durationMs: Date.now() - start,
      error: null,
    };
  } catch (err: unknown) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
      message?: string;
    };
    const exitCode = typeof e.code === 'number' ? e.code : null;
    const stderr = (e.stderr ?? '').trim();
    const message = e.killed
      ? `Command timed out after ${timeoutMs}ms`
      : stderr || e.message || 'Command failed';
    return {
      ok: false,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
      exitCode,
      durationMs: Date.now() - start,
      error: message,
    };
  }
}
