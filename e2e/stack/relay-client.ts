import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface RelayEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface RelayClient {
  readonly homeDir: string;
  readonly workDir: string;
  send(command: Record<string, unknown>): void;
  sendRaw(line: string): void;
  waitFor(predicate: (event: RelayEvent) => boolean, timeoutMs?: number): Promise<RelayEvent>;
  rpc(command: Record<string, unknown>, timeoutMs?: number): Promise<RelayEvent>;
  close(): Promise<number | null>;
}

export function resolveNativeRelayBinary(repoRoot: string): string {
  const os = process.platform === 'darwin' ? 'darwin' : 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const archName = os === 'linux' && arch === 'arm64' ? 'aarch64' : arch;
  const candidate = path.join(
    repoRoot,
    'electron',
    'relay',
    'bin',
    `benri-relay-${os}-${archName}`
  );
  if (!existsSync(candidate)) {
    throw new Error(
      `Native benri-relay binary missing at ${candidate}. Run \`bun run build:relay\`.`
    );
  }
  return candidate;
}

export function spawnRelayClient(repoRoot: string): RelayClient {
  const binary = resolveNativeRelayBinary(repoRoot);
  const root = path.join(
    tmpdir(),
    `benri-relay-e2e-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  );
  const homeDir = path.join(root, 'home');
  const workDir = path.join(root, 'workspace');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const child: ChildProcessWithoutNullStreams = spawn(binary, [], {
    cwd: workDir,
    env: {
      HOME: homeDir,
      USER: 'benri-test',
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
      TERM: 'xterm-256color',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const queue: RelayEvent[] = [];
  const waiters: Array<{
    predicate: (event: RelayEvent) => boolean;
    resolve: (event: RelayEvent) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  let buffer = '';
  let reqCounter = 1;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        const parsed = JSON.parse(line) as RelayEvent;
        const idx = waiters.findIndex((w) => w.predicate(parsed));
        if (idx !== -1) {
          const [waiter] = waiters.splice(idx, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(parsed);
        } else {
          queue.push(parsed);
        }
      }
      nl = buffer.indexOf('\n');
    }
  });

  function waitFor(
    predicate: (event: RelayEvent) => boolean,
    timeoutMs = 10_000
  ): Promise<RelayEvent> {
    const queuedIdx = queue.findIndex(predicate);
    if (queuedIdx !== -1) {
      const [found] = queue.splice(queuedIdx, 1);
      return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.resolve === resolve);
        if (i !== -1) waiters.splice(i, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for relay event`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  }

  function sendRaw(line: string): void {
    child.stdin.write(`${line}\n`);
  }

  function send(command: Record<string, unknown>): void {
    sendRaw(JSON.stringify(command));
  }

  function rpc(command: Record<string, unknown>, timeoutMs = 10_000): Promise<RelayEvent> {
    const reqId = `req-${reqCounter++}`;
    send({ ...command, reqId });
    return waitFor((ev) => ev.type === 'rpc_result' && ev.reqId === reqId, timeoutMs);
  }

  async function close(): Promise<number | null> {
    if (child.exitCode === null && child.signalCode === null) {
      send({ type: 'shutdown' });
      child.stdin.end();
    }
    const code = await new Promise<number | null>((resolve) => {
      if (child.exitCode !== null) {
        resolve(child.exitCode);
        return;
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(null);
      }, 5000);
      child.once('exit', (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Relay client closed'));
    }
    rmSync(root, { recursive: true, force: true });
    return code;
  }

  return { homeDir, workDir, send, sendRaw, waitFor, rpc, close };
}
