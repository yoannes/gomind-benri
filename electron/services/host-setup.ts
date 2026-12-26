import { spawn } from 'node:child_process';
import {
  type SharedHost,
  type SharedSetupResult,
  validMembers,
  validSharedHost,
} from '../../src/shared/shared-relay';
import type { ProjectInput, SharedRelayUpdateResult } from '../../src/shared/types';
import { hostCommand } from './host-command';
import { loadRelayBinary, mapRemotePlatformToArtifact } from './relay-manager';
import { parseSharedRegistry, sharedConnection } from './shared-discovery';
import {
  buildSshInvocation,
  execRemote,
  execRemoteWithStdin,
  getAugmentedEnv,
  sharedRepository,
  shellQuote,
} from './ssh';
import { ensureRunningTailscaleBinary } from './tailscale';

export type ConfirmHost = (info: {
  host: SharedHost;
  server: string;
  repository: string;
  previous: string[];
  members: string[];
}) => Promise<boolean>;

type Change = { action: 'setup' | 'join' | 'configure'; members: string[]; confirm: ConfirmHost };
type Registry = NonNullable<ReturnType<typeof parseSharedRegistry>>;

const errors: Record<number, string> = {
  64: 'Shared projects need a Linux server with Python 3.',
  65: 'Enter existing Linux usernames. Exclude root and benri.',
  74: 'The uploaded relay failed its checksum check.',
  76: 'The host or project membership changed. Refresh projects before continuing.',
  77: 'Your SSH login does not have access. Ask the host to add you and refresh projects.',
  78: 'Check the relay directory and membership files in the host account.',
  79: 'The project host is offline. Ask the host to reopen the project in Benri.',
};

function failure(status: number | null): Extract<SharedSetupResult, { ok: false }> {
  return {
    ok: false,
    code: status === 65 ? 'members' : 'recheck',
    error:
      errors[status ?? 0] ?? 'Could not confirm setup over SSH. Refresh projects before retrying.',
  };
}

function names(rows: string[]) {
  return rows.map((row) => row.split(' ')[1]);
}

async function writable(project: ProjectInput) {
  const root = shellQuote(sharedRepository(project));
  const check = await execRemote(
    project,
    `set -eu
cd -P ${root}
test -w .
test "$(git rev-parse --show-toplevel)" = "$(pwd -P)"
test -w "$(git rev-parse --git-dir)"
common=$(git rev-parse --git-common-dir)
test -w "$common"
test -w "$common/objects"
git worktree list --porcelain >/dev/null`,
    12000
  );
  return check.ok;
}

const checkoutError = {
  ok: false,
  code: 'checkout',
  error: 'Choose a Git checkout the host can open and write, including its Git metadata.',
} as const;

function approvedRows(state: Registry, change: Change) {
  if (!state.canManage) return undefined;
  const { host } = state;
  const previous = change.action === 'setup' ? state.members : [];
  return [...new Set([`${host.uid} ${host.login}`, ...previous, ...state.requested])];
}

async function apply(
  project: ProjectInput,
  state: Registry,
  change: Change,
  current: () => boolean
) {
  const { host, canManage, arch } = state;
  const repository = sharedRepository(project);
  const login = { ...project, sharedRelay: undefined };
  const previous = names(state.members);
  const approved = approvedRows(state, change);
  const members = names(approved ?? []);
  if (!validMembers(members)) return failure(65);
  if (canManage) {
    if (!(await writable(login))) return checkoutError;
    if (
      !current() ||
      !(await change.confirm({ host, server: login.serverAddress, repository, previous, members }))
    )
      return { ok: false, error: 'Sharing canceled.' } as const;
  }
  if (!current()) return failure(76);
  const artifact = mapRemotePlatformToArtifact('Linux', arch);
  if (!artifact) return { ok: false, error: 'Use a Linux server on x86-64 or ARM64.' } as const;
  const binary = loadRelayBinary(artifact);
  const result = await execRemoteWithStdin(
    login,
    hostCommand({
      host,
      repository,
      members,
      previous: state.members,
      login: state.login,
      approved,
      hash: binary.sha256,
      profile: project.sharedRelay,
    }),
    binary.buffer,
    60000
  );
  if (!result.ok) return failure(result.exitCode);
  return { ok: true, approved } as const;
}

async function status(
  project: ProjectInput,
  state: Registry,
  current: () => boolean,
  changed: boolean
): Promise<SharedSetupResult> {
  const permitted = state.paths.includes(sharedRepository(project));
  const checkoutReady = state.ready && permitted && (await writable(project));
  if (!current()) return failure(76);
  if (changed && (!permitted || !state.ready)) return failure(76);
  if (changed && !checkoutReady)
    return {
      ok: false,
      code: 'checkout',
      error:
        'Access was saved, but the host could not verify Git access. Check the checkout and refresh projects.',
    };
  return {
    ok: true,
    server: {
      host: state.host,
      login: state.login,
      admin: state.canManage,
      installed: state.ready || state.members.length > 0,
      ready: state.ready,
      permitted,
      checkoutReady,
      members: names(state.members),
      personalRelay: 'required',
    },
  };
}

function allowed(state: Registry, change: Change, repository: string) {
  if (change.action !== 'join') return state.canManage;
  return !state.canManage && change.members.length === 0 && state.paths.includes(repository);
}

export async function hostSetup(
  project: ProjectInput,
  current: () => boolean,
  change?: Change
): Promise<SharedSetupResult> {
  const host = project.sharedRelay?.host;
  const login = sharedConnection(project);
  if (!login || !validSharedHost(host)) return failure(76);
  if (change && !validMembers(change.members)) return failure(65);
  const repository = sharedRepository(project);
  const probe = await execRemote(
    login,
    hostCommand({ host, repository, members: change?.members }),
    12000
  );
  if (!probe.ok) return failure(probe.exitCode);
  const state = parseSharedRegistry(probe.stdout);
  if (!state || !current() || state.host.uid !== host.uid || state.host.login !== host.login)
    return failure(76);
  if (!change) return status(project, state, current, false);
  if (!allowed(state, change, repository)) return failure(77);
  const result = await apply(project, state, change, current);
  if (!result.ok) return result;
  if (!current()) return failure(76);
  const check = await execRemote(
    login,
    hostCommand({ host, repository, login: state.login }),
    12000
  );
  const after = check.ok && parseSharedRegistry(check.stdout);
  if (
    !after ||
    !current() ||
    after.login !== state.login ||
    (after.canManage && JSON.stringify(after.members) !== JSON.stringify(result.approved))
  )
    return failure(76);
  return status(project, after, current, true);
}

const MAX_UPDATE_OUTPUT_BYTES = 64 * 1024;
const UPDATE_TIMEOUT_MS = 35_000;

const SHARED_UPDATE_PYTHON = String.raw`import fcntl, hashlib, os, pwd, signal, sys, tempfile, time
from pathlib import Path

uid = os.getuid()
expected_uid = int(sys.argv[1])
expected_login = sys.argv[2]
expected_hash = sys.argv[3]

user = pwd.getpwuid(uid)
if uid != expected_uid or user.pw_name != expected_login:
    print("Only the project host can update the shared relay.", file=sys.stderr, flush=True)
    sys.exit(77)

if not uid or user.pw_name == 'benri' or os.environ.get('HOME') != user.pw_dir or not os.path.isabs(user.pw_dir):
    sys.exit(77)

base = Path(user.pw_dir) / '.local/share/benri-host'
binary = base / 'relay'
staged = base / 'relay.next'
os.umask(0o077)
base.mkdir(mode=0o700, parents=True, exist_ok=True)
if base.is_symlink() or base.stat().st_uid != uid or base.stat().st_mode & 0o077:
    print("Check the permissions of ~/.local/share/benri-host.", file=sys.stderr, flush=True)
    sys.exit(78)

print("Uploading bundled relay binary...", flush=True)
data = sys.stdin.buffer.read(32 * 1024 * 1024)
actual_hash = hashlib.sha256(data).hexdigest() if data else ""
if not data or actual_hash != expected_hash:
    print("Uploaded relay failed checksum verification.", file=sys.stderr, flush=True)
    sys.exit(74)
print(f"Verified checksum ({actual_hash[:8]}).", flush=True)

def replace(path, content, mode):
    with tempfile.NamedTemporaryFile(dir=base, delete=False) as f:
        try:
            f.write(content)
            f.flush()
            os.fchmod(f.fileno(), mode)
            os.replace(f.name, path)
        finally:
            if os.path.exists(f.name):
                os.unlink(f.name)

def find_listeners():
    me = os.getpid()
    found = []
    target = str(binary)
    for entry in os.listdir('/proc'):
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid == me:
            continue
        try:
            if os.stat(f'/proc/{pid}').st_uid != uid:
                continue
            raw = Path(f'/proc/{pid}/cmdline').read_bytes()
        except OSError:
            continue
        parts = [p.decode('utf-8', 'ignore') for p in raw.split(b'\0') if p]
        if len(parts) >= 2 and parts[0] == target and '--serve' in parts[1:]:
            found.append(pid)
    return found

with (base / 'lock').open('a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    replace(staged, data, 0o700)
    listeners = find_listeners()
    if listeners:
        print(f"Stopping previous shared relay listener (PID {', '.join(map(str, listeners))})...", flush=True)
        for pid in listeners:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        for _ in range(20):
            if not find_listeners():
                break
            time.sleep(0.25)
        if find_listeners():
            print("Shared relay listener did not exit within 5s.", file=sys.stderr, flush=True)
            sys.exit(1)
        print("Previous listener stopped.", flush=True)
    else:
        print("No running shared relay listener found.", flush=True)
    if binary.is_file() and not binary.is_symlink():
        replace(base / 'relay.previous', binary.read_bytes(), 0o700)
    os.replace(staged, binary)
    cli = base / 'benri'
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        link = Path(tmp) / 'benri'
        os.link(binary, link)
        os.replace(link, cli)
    print("Installed new relay binary.", flush=True)
`;

function sharedUpdateCommand(host: SharedHost, sha256: string): string {
  return `[ "$(uname -s)" = Linux ] && [ -x /usr/bin/python3 ] || exit 64
exec /usr/bin/python3 -I -c ${shellQuote(SHARED_UPDATE_PYTHON)} ${shellQuote(String(host.uid))} ${shellQuote(host.login)} ${shellQuote(sha256)}`;
}

function updateErrorMessage(code: number | null, timedOut: boolean, aborted: boolean): string {
  if (aborted) return 'Update canceled.';
  if (timedOut) return 'SSH update timed out after 35s.';
  if (code === 64) return 'Shared projects need a Linux server with Python 3.';
  if (code === 74) return 'The uploaded relay failed checksum verification.';
  if (code === 77) return 'Only the project host can update the shared relay.';
  if (code === 78) return 'Check the permissions of ~/.local/share/benri-host on the host.';
  return code === null
    ? 'SSH process terminated unexpectedly.'
    : `Update exited with code ${code}.`;
}

function streamSharedUpdate(
  bin: string,
  args: string[],
  payload: Buffer,
  onOutput: (stream: 'stdout' | 'stderr', text: string) => void,
  signal?: AbortSignal
): Promise<SharedRelayUpdateResult> {
  return new Promise<SharedRelayUpdateResult>((resolve) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: getAugmentedEnv() });
    let bytes = 0;
    let settled = false;
    let timedOut = false;

    const emit = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      if (settled || bytes >= MAX_UPDATE_OUTPUT_BYTES) return;
      bytes += chunk.byteLength;
      onOutput(stream, chunk.toString('utf8'));
    };

    const finish = (result: SharedRelayUpdateResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      child.kill('SIGTERM');
      finish({ ok: false, error: 'Update canceled.', exitCode: null });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, UPDATE_TIMEOUT_MS);

    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => emit('stdout', chunk));
    child.stderr.on('data', (chunk: Buffer) => emit('stderr', chunk));
    child.on('error', (err) => finish({ ok: false, error: err.message, exitCode: null }));
    child.on('close', (code) => {
      if (code === 0 && !timedOut && !signal?.aborted) {
        finish({ ok: true, exitCode: 0 });
      } else {
        finish({
          ok: false,
          error: updateErrorMessage(code, timedOut, Boolean(signal?.aborted)),
          exitCode: code,
        });
      }
    });
    child.stdin.end(payload);
  });
}

export async function updateSharedRelay(
  project: ProjectInput,
  onOutput: (stream: 'stdout' | 'stderr' | 'status', text: string) => void,
  signal?: AbortSignal
): Promise<SharedRelayUpdateResult> {
  const host = project.sharedRelay?.host;
  const login = sharedConnection(project);
  if (!login || !validSharedHost(host)) {
    return {
      ok: false,
      error: 'Only host-managed shared Linux relays can be updated here.',
      exitCode: null,
    };
  }
  onOutput('status', 'Checking remote Linux architecture…\n');
  const probe = await execRemote(login, 'uname -s && uname -m', 10_000, signal);
  if (signal?.aborted) return { ok: false, error: 'Update canceled.', exitCode: null };
  if (!probe.ok) {
    return {
      ok: false,
      error: probe.error ?? 'Could not connect to the project host over SSH.',
      exitCode: probe.exitCode,
    };
  }
  const [osName = '', arch = ''] = probe.stdout.trim().split(/\r?\n/);
  const artifact = mapRemotePlatformToArtifact(osName.trim(), arch.trim());
  if (!artifact || osName.trim() !== 'Linux') {
    return {
      ok: false,
      error: `Unsupported shared relay platform: ${osName.trim()} ${arch.trim()}`.trim(),
      exitCode: null,
    };
  }
  let binary: ReturnType<typeof loadRelayBinary>;
  try {
    binary = loadRelayBinary(artifact);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Bundled relay binary not found.',
      exitCode: null,
    };
  }
  onOutput('status', `Prepared ${artifact} (v${binary.version}, ${binary.sha256.slice(0, 8)}).\n`);
  const tailscaleBin =
    login.connectionType === 'tailscale' && login.useTailscaleSsh
      ? await ensureRunningTailscaleBinary()
      : undefined;
  if (signal?.aborted) return { ok: false, error: 'Update canceled.', exitCode: null };
  const { bin, args } = buildSshInvocation(
    login,
    sharedUpdateCommand(host, binary.sha256),
    tailscaleBin
  );
  return streamSharedUpdate(bin, args, binary.buffer, onOutput, signal);
}
