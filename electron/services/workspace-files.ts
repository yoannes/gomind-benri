import { createHash } from 'node:crypto';
import type { ProjectConfig } from '../../src/shared/types';
import {
  isWorkspaceFilePath,
  workspaceFileLimit as maxBytes,
  treeDestination,
  type WorkspaceFile,
  type WorkspaceFileEdit,
  type WorkspaceFileIndex,
  type WorkspaceFilePreview,
  type WorkspaceFileSave,
  type WorkspaceTreeEdit,
  type WorkspaceTreeResult,
} from '../../src/shared/workspace-files';
import { checkoutGuard } from './skills';
import { execRemote, execRemoteWithStdin, shellQuote } from './ssh';
import { directories, emptyFolders, maxFiles, treeEdit } from './workspace-tree-script';

interface Checkout {
  root: string;
  path: string;
  branch: string | null;
}

function inCheckout({ root, path, branch }: Checkout) {
  return `${checkoutGuard(root, path, branch)}
[ "$(pwd -P)" = "$workspace" ] && [ "$(git rev-parse --show-toplevel)" = "$workspace" ] || exit 1
export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1`;
}

// Porcelain v1 with rename detection off has exactly one NUL-terminated path
// per change. A deleted tracked file must not reappear from the index.
function parseChange(code: string): WorkspaceFile['change'] | 'deleted' {
  if (code === '??') return '?';
  if (code.includes('U') || code === 'AA' || code === 'DD') return 'U';
  if (code.endsWith('D') || code === 'D ') return 'deleted';
  return code.startsWith('A') ? 'A' : 'M';
}

function parseIndex(raw: string): WorkspaceFileIndex | null {
  if (!raw.endsWith('\0')) return null;
  const entries = raw.slice(0, -1).split('\0');
  const boundary = entries.indexOf('');
  if (boundary < 0) return null;
  const paths = new Map<string, WorkspaceFile['change']>();
  for (let i = 0; i < boundary; i++) {
    const path = entries[i];
    if (isWorkspaceFilePath(path.replace(/\/$/, ''))) paths.set(path, null);
  }
  for (let i = boundary + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (!/^(?:[ MADTU]{2}|\?\?) [\s\S]/.test(entry)) return null;
    const path = entry.slice(3);
    if (!isWorkspaceFilePath(path)) continue;
    const change = parseChange(entry.slice(0, 2));
    if (change === 'deleted') paths.delete(path);
    else paths.set(path, change);
  }
  return limitFiles(paths);
}

function limitFiles(paths: Map<string, WorkspaceFile['change']>) {
  const files: WorkspaceFile[] = [];
  for (const [path, change] of paths) {
    if (files.length === maxFiles) break;
    files.push(
      path.endsWith('/') ? { path: path.slice(0, -1), change, emptyFolder: true } : { path, change }
    );
  }
  return { files, partial: paths.size > maxFiles };
}

export async function listWorkspaceFiles(
  project: ProjectConfig,
  checkout: Checkout,
  signal: AbortSignal
) {
  const script = `${inCheckout(checkout)}
git -c core.fsmonitor=false ls-files --cached -z
if command -v python3 >/dev/null; then
  python3 -I -c ${shellQuote(emptyFolders)}
fi
printf '\\0'
git -c core.fsmonitor=false status --porcelain=v1 -z --no-renames --untracked-files=all`;
  const result = await execRemote(project, script, 15_000, signal);
  return result.ok ? parseIndex(result.stdout) : null;
}

// Previews and saves require a regular, Git-visible file.
const access = String.raw`import fcntl, hashlib, json, os, secrets, stat, subprocess, sys
path = os.fsencode(sys.argv[1])
${directories}
def parent():
    return directory(path.split(b'/')[:-1])
fd = parent()
name = path.split(b'/')[-1]
def check(st):
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        sys.exit(41)
    if st.st_size > ${maxBytes}:
        sys.exit(42)
def read(writing=False):
    check(os.stat(name, dir_fd=fd, follow_symlinks=False))
    args = ['git', '-c', 'core.fsmonitor=false', '--literal-pathspecs', 'ls-files',
            '-z', '--cached', '--others', '--exclude-standard', '--', path]
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE) as git:
        if git.stdout.read(len(path) + 1) != path + b'\0':
            sys.exit(41)
    if git.returncode:
        sys.exit(41)
    flags = (os.O_RDWR if writing else os.O_RDONLY) | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=fd), 'rb') as f:
        st = os.fstat(f.fileno())
        check(st)
        data = f.read(${maxBytes} + 1)
    if len(data) > ${maxBytes}:
        sys.exit(42)
    if b'\0' in data:
        sys.exit(43)
    try:
        data.decode('utf-8')
    except UnicodeDecodeError:
        sys.exit(43)
    return data, st
def identity(st):
    return st.st_dev, st.st_ino
def version(data, st):
    stamp = [identity(os.stat('.')), identity(os.lstat('.git')), identity(os.fstat(fd)),
             identity(st), st.st_mtime_ns, sys.argv[1]]
    return hashlib.sha256(json.dumps(stamp).encode() + data).hexdigest()
`;

const preview = `
data, st = read()
result = dict(text=data.decode('utf-8'), version=version(data, st))
sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode('utf-8'))`;

// Validate the entire upload before touching the destination. The directory
// lock also serializes Benri's other writers, including Code Rules.
const save = `
expected, digest, branch = sys.argv[2:]
data = sys.stdin.buffer.read(${maxBytes} + 1)
if len(data) > ${maxBytes} or hashlib.sha256(data).hexdigest() != digest:
    sys.exit(41)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
old, st = read(True)
if not st.st_mode & 0o222:
    sys.exit(41)
if version(old, st) != expected:
    sys.exit(44)
tmp = '.benri-' + secrets.token_hex(16)
flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
with os.fdopen(os.open(tmp, flags, 0o600, dir_fd=fd), 'wb') as f:
    try:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
        current = subprocess.check_output(['git', 'branch', '--show-current']).rstrip(b'\\n')
        if current != os.fsencode(branch) or identity(os.fstat(fd)) != identity(os.fstat(parent())):
            sys.exit(44)
        os.fchmod(f.fileno(), st.st_mode & 0o777)
        written = os.fstat(f.fileno())
        revision = version(data, written)
        if identity(written) != identity(os.stat(tmp, dir_fd=fd, follow_symlinks=False)):
            sys.exit(44)
        latest = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if identity(st) != identity(latest) or st.st_ctime_ns != latest.st_ctime_ns:
            sys.exit(44)
        os.replace(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
    except BaseException:
        candidate = os.stat(tmp, dir_fd=fd, follow_symlinks=False)
        if identity(candidate) == identity(os.fstat(f.fileno())):
            os.unlink(tmp, dir_fd=fd)
        raise
print(revision)`;

function fileCommand(checkout: Checkout, script: string, args: string[]) {
  return `${inCheckout(checkout)}
command -v python3 >/dev/null || exit 45
exec python3 -I -c ${shellQuote(script)} ${args.map(shellQuote).join(' ')}`;
}

export async function editWorkspaceTree(
  project: ProjectConfig,
  checkout: Checkout,
  edit: WorkspaceTreeEdit,
  signal: AbortSignal
): Promise<WorkspaceTreeResult> {
  const script = fileCommand(checkout, treeEdit, [
    edit.kind,
    edit.path,
    treeDestination(edit)?.split('/').at(-1) ?? '',
    'folder' in edit && edit.folder ? 'folder' : 'file',
    checkout.branch ?? '',
  ]);
  const result = await execRemote(project, script, 30_000, signal);
  if (result.ok && result.stdout.trim() === 'changed') return { kind: 'changed' };
  if (result.exitCode === 44) return { kind: 'exists' };
  if (result.exitCode === 45) return { kind: 'python-required' };
  if (result.exitCode === 1 || result.exitCode === 41) return { kind: 'unavailable' };
  return { kind: 'unconfirmed' };
}

function validVersion(version: unknown): version is string {
  return typeof version === 'string' && /^[a-f0-9]{64}$/.test(version);
}

function validText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maxBytes &&
    !value.includes('\0') &&
    !/[\uD800-\uDFFF]/u.test(value) &&
    Buffer.byteLength(value) <= maxBytes
  );
}

export function isWorkspaceFileEdit(edit: unknown): edit is WorkspaceFileEdit {
  return (
    !!edit &&
    typeof edit === 'object' &&
    'path' in edit &&
    isWorkspaceFilePath(edit.path) &&
    'version' in edit &&
    validVersion(edit.version) &&
    'text' in edit &&
    validText(edit.text)
  );
}

export async function readWorkspaceFile(
  project: ProjectConfig,
  checkout: Checkout,
  path: string,
  signal: AbortSignal
): Promise<WorkspaceFilePreview | null> {
  if (!isWorkspaceFilePath(path)) return null;
  const result = await execRemote(
    project,
    fileCommand(checkout, access + preview, [path]),
    15_000,
    signal
  );
  if (result.exitCode === 42) return { kind: 'too-large' };
  if (result.exitCode === 43) return { kind: 'binary' };
  if (result.exitCode === 45) return { kind: 'python-required' };
  if (!result.ok || Buffer.byteLength(result.stdout) > maxBytes * 6 + 128) return null;
  const file: unknown = JSON.parse(result.stdout);
  if (!file || typeof file !== 'object' || !('version' in file) || !validVersion(file.version))
    return null;
  if (!('text' in file) || !validText(file.text)) return null;
  return {
    kind: 'text',
    text: file.text,
    bytes: Buffer.byteLength(file.text),
    version: file.version,
  };
}

export async function writeWorkspaceFile(
  project: ProjectConfig,
  checkout: Checkout,
  edit: WorkspaceFileEdit,
  signal: AbortSignal
): Promise<WorkspaceFileSave> {
  const digest = createHash('sha256').update(edit.text).digest('hex');
  const script = fileCommand(checkout, access + save, [
    edit.path,
    edit.version,
    digest,
    checkout.branch ?? '',
  ]);
  const result = await execRemoteWithStdin(project, script, edit.text, 20_000, signal);
  const version = result.stdout.trim();
  if (result.ok && validVersion(version)) return { kind: 'saved', version };
  if (result.exitCode === 44) return { kind: 'conflict' };
  if (result.exitCode && [1, 41, 42, 43, 45].includes(result.exitCode))
    return { kind: 'unavailable' };
  return { kind: 'unconfirmed' };
}
