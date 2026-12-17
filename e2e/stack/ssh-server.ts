import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import ssh2, { type AuthContext, type Connection, type ServerChannel } from 'ssh2';

const { Server, utils } = ssh2;

export interface LoopbackSshServer {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly user: string;
  readonly clientKeyPath: string;
  readonly remoteHome: string;
  readonly localBinDir: string;
  setRejectAuth(reject: boolean): void;
  dropConnections(): void;
  close(): Promise<void>;
}

interface ParsedPubKey {
  readonly algo: string;
  readonly data: Buffer;
}

function generateKeyPair(keyPath: string): void {
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', keyPath], {
    stdio: 'ignore',
  });
  chmodSync(keyPath, 0o600);
}

function parsePublicKey(pubKeyPath: string): ParsedPubKey {
  const parsed = utils.parseKey(readFileSync(pubKeyPath, 'utf8'));
  if (parsed instanceof Error || Array.isArray(parsed)) {
    throw new Error(`Failed to parse generated SSH key at ${pubKeyPath}`);
  }
  return { algo: parsed.type, data: parsed.getPublicSSH() };
}

function buildRemoteEnv(remoteHome: string, localBinDir: string): NodeJS.ProcessEnv {
  const basePath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  return {
    HOME: remoteHome,
    USER: 'benri-test',
    LOGNAME: 'benri-test',
    SHELL: '/bin/sh',
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    PATH: `${localBinDir}:${basePath}`,
  };
}

function bindChannelToChild(
  stream: ServerChannel,
  child: ChildProcess,
  children: Set<ChildProcess>
): void {
  children.add(child);
  child.stdin?.on('error', () => {});
  stream.on('data', (chunk: Buffer) => {
    if (child.stdin && !child.stdin.destroyed) child.stdin.write(chunk);
  });
  stream.on('end', () => {
    if (child.stdin && !child.stdin.destroyed) child.stdin.end();
  });
  stream.on('close', () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    if (!stream.destroyed) stream.write(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (!stream.destroyed) stream.stderr.write(chunk);
  });
  child.on('close', (code, signal) => {
    children.delete(child);
    if (stream.destroyed) return;
    if (typeof code === 'number') stream.exit(code);
    else stream.exit(signal ?? 'TERM', false, '');
    stream.end();
  });
}

function handleExecCommand(
  stream: ServerChannel,
  command: string,
  remoteHome: string,
  localBinDir: string,
  children: Set<ChildProcess>
): void {
  const child = spawn('/bin/sh', ['-c', command], {
    cwd: remoteHome,
    env: buildRemoteEnv(remoteHome, localBinDir),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  bindChannelToChild(stream, child, children);
}

function verifyAuth(ctx: AuthContext, allowedKey: ParsedPubKey, rejectAuth: boolean): void {
  if (rejectAuth) {
    ctx.reject();
    return;
  }
  if (ctx.method !== 'publickey') {
    ctx.reject(['publickey']);
    return;
  }
  const matchesKey =
    ctx.key.algo === allowedKey.algo &&
    ctx.key.data.length === allowedKey.data.length &&
    ctx.key.data.equals(allowedKey.data);
  if (!matchesKey) {
    ctx.reject(['publickey']);
    return;
  }
  if (ctx.signature && ctx.blob) {
    const parsed = utils.parseKey(ctx.key.data);
    if (parsed instanceof Error || Array.isArray(parsed)) {
      ctx.reject(['publickey']);
      return;
    }
    if (!parsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) {
      ctx.reject(['publickey']);
      return;
    }
  }
  ctx.accept();
}

export async function startLoopbackSshServer(rootDir: string): Promise<LoopbackSshServer> {
  const sshDir = path.join(rootDir, 'ssh-server');
  const remoteHome = path.join(rootDir, 'remote-home');
  const localBinDir = path.join(remoteHome, '.local', 'bin');
  mkdirSync(sshDir, { recursive: true });
  mkdirSync(localBinDir, { recursive: true });

  const hostKeyPath = path.join(sshDir, 'host_ed25519');
  const clientKeyPath = path.join(sshDir, 'client_ed25519');
  generateKeyPair(hostKeyPath);
  generateKeyPair(clientKeyPath);
  const allowedKey = parsePublicKey(`${clientKeyPath}.pub`);

  const connections = new Set<Connection>();
  const children = new Set<ChildProcess>();
  let rejectAuth = false;

  const server = new Server({ hostKeys: [readFileSync(hostKeyPath)] }, (client) => {
    connections.add(client);
    client.on('close', () => connections.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => verifyAuth(ctx, allowedKey, rejectAuth));
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _rejectExec, info) => {
          const stream = acceptExec();
          handleExecCommand(stream, info.command, remoteHome, localBinDir, children);
        });
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;

  return {
    host: '127.0.0.1',
    port: address.port,
    user: 'benri-test',
    clientKeyPath,
    remoteHome,
    localBinDir,
    setRejectAuth(reject) {
      rejectAuth = reject;
    },
    dropConnections() {
      for (const client of connections) client.end();
      for (const child of children) child.kill('SIGTERM');
    },
    async close() {
      for (const client of connections) client.end();
      for (const child of children) child.kill('SIGKILL');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(sshDir, { recursive: true, force: true });
    },
  };
}
