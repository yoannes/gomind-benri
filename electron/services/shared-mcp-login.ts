import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ProjectConfig } from '../../src/shared/types';
import { McpLogin, type McpLoginTarget } from './mcp-login';
import { buildPersistentSshInvocation, getAugmentedEnv, sharedRepository, shellQuote } from './ssh';

// Run through the existing shared bridge, which has already authenticated the
// SSH member. Keep the temporary executable under the host's relay data.
const launcher = `import hashlib, os, subprocess, sys, tempfile
size = int(sys.argv[1])
if not 0 < size <= 32 * 1024 * 1024:
    sys.exit(74)
data = sys.stdin.buffer.read(size)
if len(data) != size or hashlib.sha256(data).hexdigest() != sys.argv[2]:
    sys.exit(74)
with tempfile.TemporaryDirectory(prefix='mcp-', dir=os.path.expanduser('~/.local/share/benri')) as folder:
    path = os.path.join(folder, 'benri-relay')
    with open(path, 'xb') as file:
        file.write(data)
        os.fchmod(file.fileno(), 0o700)
    child = subprocess.Popen([path, '--shared-mcp-login', *sys.argv[3:]])
sys.exit(child.wait())
`;

interface Binary {
  buffer: Buffer;
  sha256: string;
}

function command(project: ProjectConfig, binary: Binary) {
  const args = [
    String(binary.buffer.length),
    binary.sha256,
    sharedRepository(project),
    project.sharedRelay?.host ? 'host' : 'system',
  ];
  return `exec /usr/bin/python3 -I -c ${shellQuote(launcher)} ${args.map(shellQuote).join(' ')}`;
}

function receiveMessages(
  child: ChildProcessWithoutNullStreams,
  receive: (message: Record<string, unknown>) => void,
  fail: () => void
) {
  let pending = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    pending += chunk;
    if (pending.length > 128 * 1024) return fail();
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      try {
        const message: unknown = JSON.parse(line);
        if (!message || typeof message !== 'object' || Array.isArray(message)) return fail();
        receive(message as Record<string, unknown>);
      } catch {
        return fail();
      }
    }
  });
  child.stderr.resume();
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', fail);
}

function closeChild(child: ChildProcessWithoutNullStreams) {
  child.stdin.end();
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }, 500).unref();
}

interface SharedMcpOptions {
  project: ProjectConfig;
  binary: Binary;
  target: McpLoginTarget;
  ownerUserId: string;
}

class SharedMcpConnection {
  private child?: ChildProcessWithoutNullStreams;
  private ready = false;
  private canceled = false;
  private readonly options: SharedMcpOptions;
  readonly login: McpLogin;

  constructor(options: SharedMcpOptions) {
    this.options = options;
    this.login = new McpLogin(this, options.target, options.ownerUserId);
  }

  async callRpc(message: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const { project, binary, target } = this.options;
    const { bin, args } = await buildPersistentSshInvocation(project, command(project, binary));
    if (this.canceled || !target.current()) return { code: 'unavailable' };
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: getAugmentedEnv() });
    this.child = child;
    try {
      return await this.exchange(child, message, timeoutMs);
    } finally {
      this.ready = false;
      this.child = undefined;
      closeChild(child);
    }
  }

  private exchange(
    child: ChildProcessWithoutNullStreams,
    request: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    const reqId = randomUUID();
    let timer: NodeJS.Timeout;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        if (this.ready) reject(new Error('Shared MCP connection closed'));
        else resolve({ code: 'bridge' });
      };
      const complete = (message: Record<string, unknown>) => {
        if (message.ok !== true) return fail();
        settled = true;
        resolve(message.result);
      };
      const start = (hello: Record<string, unknown>) => {
        if (
          hello.type !== 'hello' ||
          hello.mcpLogin !== true ||
          (this.options.target.mode === 'terminal' && hello.mcpLoginTerminal !== true) ||
          hello.sharedOwner !== this.options.ownerUserId ||
          this.canceled ||
          !this.options.target.current()
        ) {
          return fail();
        }
        this.ready = true;
        clearTimeout(timer);
        timer = setTimeout(fail, timeoutMs);
        if (!this.sendCommand({ ...request, reqId })) fail();
      };
      timer = setTimeout(fail, 20000);
      receiveMessages(
        child,
        (message) => {
          if (settled) return;
          if (!this.ready) return start(message);
          if (message.type === 'mcp_login_url' || message.type === 'mcp_login_output') {
            this.login.receive(message);
          }
          if (message.type === 'rpc_result' && message.reqId === reqId) complete(message);
        },
        fail
      );
      child.stdin.write(this.options.binary.buffer);
    }).finally(() => clearTimeout(timer));
  }

  sendCommand(message: Record<string, unknown>): boolean {
    if (message.type === 'mcp_login_cancel') {
      this.canceled = true;
      if (!this.ready) this.child?.stdin.destroy();
    }
    if (!this.ready || !this.child?.stdin.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }
}

export function sharedMcpLogin(
  project: ProjectConfig,
  binary: Binary,
  target: McpLoginTarget,
  ownerUserId: string
): McpLogin {
  return new SharedMcpConnection({ project, binary, target, ownerUserId }).login;
}
