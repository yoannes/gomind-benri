import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  type CodeRule,
  isRulePath,
  maxRuleBytes,
  parseRule,
  type RuleMatches,
  type RuleResult,
} from '../../src/shared/code-rules';
import { hasControlCharacters } from '../../src/shared/control-characters';
import type { ProjectConfig } from '../../src/shared/types';
import { checkoutGuard } from './skills';
import { execRemote, execRemoteWithStdin, shellQuote } from './ssh';

export interface RulesTarget {
  root: string;
  repoRoot?: string;
  branch: string | null;
  directory: string;
}

const maxFiles = 512;
const maxTotal = 2 * 1024 * 1024;
const maxPaths = 20_000;

// Each traversal is relative to an open directory. Never let a symlink in the
// checkout redirect discovery, creation or replacement to another location.
const access = String.raw`import fcntl, hashlib, json, os, secrets, stat, sys
opts = json.loads(sys.argv[1])
folder = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
root = os.open('.', folder)
def identity(name):
    st = os.lstat(name)
    return [st.st_dev, st.st_ino]
stamp = json.dumps([identity('.'), identity('.git')])
def descend(path, create=False):
    fd = os.dup(root)
    for part in path.split('/'):
        if part in ('', '.', '..') or part.startswith('.'):
            sys.exit(43)
        if create:
            try:
                os.mkdir(part, mode=0o755, dir_fd=fd)
            except FileExistsError:
                pass
        child = os.open(part, folder, dir_fd=fd)
        os.close(fd)
        fd = child
    return fd
def read(fd, name):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=fd), 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            sys.exit(43)
        data = f.read(${maxRuleBytes} + 1)
        if len(data) > ${maxRuleBytes} or b'\0' in data:
            sys.exit(44)
        return data
`;

const scan = `
files = []
total = 0
def walk(fd, prefix, depth):
    global total
    if depth > 16:
        sys.exit(44)
    with os.scandir(fd) as entries:
        for item in entries:
            name = item.name
            if name.startswith('.') or name.lower() in ('agents.md', 'claude.md', 'gemini.md'):
                continue
            if item.is_dir(follow_symlinks=False):
                child = os.open(name, folder, dir_fd=fd)
                walk(child, prefix + name + '/', depth + 1)
                os.close(child)
            elif name.endswith('.md') and item.is_file(follow_symlinks=False):
                data = read(fd, name)
                total += len(data)
                if len(files) >= ${maxFiles} or total > ${maxTotal}:
                    sys.exit(44)
                files.append(dict(path=prefix + name, markdown=data.decode('utf-8')))
try:
    directory = descend(opts['directory'])
except FileNotFoundError:
    directory = None
if directory is not None:
    walk(directory, '', 1)
print(json.dumps(dict(stamp=stamp, files=files), ensure_ascii=False))
`;

const save = `
if stamp != opts['stamp']:
    sys.exit(42)
data = sys.stdin.buffer.read(${maxRuleBytes} + 1)
if not data or hashlib.sha256(data).hexdigest() != opts['digest']:
    sys.exit(43)
parent, name = (opts['directory'] + '/' + opts['path']).rsplit('/', 1)
expected = opts['expected']
try:
    fd = descend(parent, expected is None)
except FileNotFoundError:
    sys.exit(42)
fcntl.flock(fd, fcntl.LOCK_EX)
tmp = '.rule-' + secrets.token_hex(16)
with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd), 'wb') as f:
    try:
        f.write(data)
        f.flush()
        mode = 0o644
        if expected is not None:
            try:
                previous = read(fd, name)
            except FileNotFoundError:
                sys.exit(42)
            if hashlib.sha256(previous).hexdigest() != expected:
                sys.exit(42)
            mode = os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode & 0o777
        os.fchmod(f.fileno(), mode)
        if expected is None:
            try:
                os.link(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
            except FileExistsError:
                sys.exit(42)
        else:
            os.replace(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
    finally:
        try:
            os.unlink(tmp, dir_fd=fd)
        except FileNotFoundError:
            pass
print('saved')
`;

function command({ root, repoRoot, branch, directory }: RulesTarget, script: string, options = {}) {
  return `${checkoutGuard(repoRoot ?? root, root, branch)}
command -v python3 >/dev/null || exit 45
exec python3 -I -c ${shellQuote(access + script)} ${shellQuote(JSON.stringify({ directory, ...options }))}`;
}

export function validMarkdown(value: unknown): value is string {
  return (
    typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= maxRuleBytes
  );
}

export function withinRuleLimits(files: CodeRule[], candidate?: CodeRule) {
  const all = candidate ? [...files.filter((f) => f.path !== candidate.path), candidate] : files;
  return (
    all.length <= maxFiles &&
    all.reduce((bytes, file) => bytes + Buffer.byteLength(file.markdown), 0) <= maxTotal
  );
}

function validFile(file: unknown): file is CodeRule {
  return (
    !!file &&
    typeof file === 'object' &&
    'path' in file &&
    isRulePath(file.path) &&
    'markdown' in file &&
    validMarkdown(file.markdown)
  );
}

export async function readRuleFiles(
  project: ProjectConfig,
  target: RulesTarget,
  signal: AbortSignal
): Promise<RuleResult<{ files: CodeRule[]; stamp: string }>> {
  const result = await execRemote(project, command(target, scan), 20_000, signal);
  if (result.ok) {
    const data: unknown = JSON.parse(result.stdout);
    if (
      data &&
      typeof data === 'object' &&
      'files' in data &&
      'stamp' in data &&
      typeof data.stamp === 'string' &&
      data.stamp.length < 256 &&
      Array.isArray(data.files) &&
      data.files.length <= maxFiles &&
      data.files.every(validFile) &&
      withinRuleLimits(data.files)
    ) {
      const files = data.files.map(({ path, markdown }) => ({ path, markdown }));
      files.sort((a, b) => a.path.localeCompare(b.path));
      return { ok: true, value: { files, stamp: data.stamp } };
    }
  }
  const error =
    result.exitCode === 44
      ? 'Check file sizes and encoding. Use up to 512 UTF-8 rules, 128 KiB each and 2 MiB total.'
      : result.exitCode === 45
        ? 'Install Python 3 on the project server to use Code Rules.'
        : 'Could not read the rules folder. Check file names, permissions and symbolic links.';
  return { ok: false, code: 'unavailable', error };
}

function digest(content: string) {
  return createHash('sha256').update(content).digest('hex');
}

export async function writeRuleFile(
  project: ProjectConfig,
  target: RulesTarget,
  stamp: string,
  file: CodeRule,
  original: string | null
): Promise<RuleResult<CodeRule>> {
  const script = command(target, save, {
    stamp,
    path: file.path,
    expected: original === null ? null : digest(original),
    digest: digest(file.markdown),
  });
  const result = await execRemoteWithStdin(project, script, file.markdown, 20_000);
  if (result.ok && result.stdout.trim() === 'saved') return { ok: true, value: file };
  if (result.exitCode === 42)
    return {
      ok: false,
      code: 'conflict',
      error: 'The file or checkout changed. Copy your draft and refresh before editing again.',
    };
  return {
    ok: false,
    code: 'unconfirmed',
    error: 'Save couldn’t be confirmed. Check file permissions and refresh before retrying.',
  };
}

// Only paths are needed for scope previews and the agent’s stack discovery.
export async function ruleIndex(project: ProjectConfig, target: RulesTarget, signal: AbortSignal) {
  const script = `${checkoutGuard(target.root, target.root, target.branch)}
git ls-files --cached --others --exclude-standard -z`;
  const result = await execRemote(project, script, 20_000, signal);
  if (!result.ok || (result.stdout && !result.stdout.endsWith('\0'))) return null;
  const paths = result.stdout
    .split('\0')
    .filter(
      (path) =>
        path &&
        path.length <= 512 &&
        !hasControlCharacters(path) &&
        !path.startsWith(`${target.directory}/`) &&
        !/(^|\/)(\.env[^/]*|\.git|\.ssh|\.secrets?|.*\.(?:pem|key|p12))($|\/)/i.test(path)
    );
  return { paths: [...new Set(paths.slice(0, maxPaths))], partial: paths.length > maxPaths };
}

export type RuleIndex = Awaited<ReturnType<typeof ruleIndex>>;

export async function matchingFiles(
  index: RuleIndex,
  markdown: unknown,
  current: () => boolean
): Promise<RuleResult<RuleMatches>> {
  const scope = validMarkdown(markdown) && parseRule(markdown);
  if (!index || !scope || scope.error)
    return {
      ok: false,
      code: 'unavailable',
      error: 'Couldn’t preview matching files. Check the scope and refresh.',
    };
  const paths: string[] = [];
  let count = 0;
  const { patterns } = scope;
  for (let i = 0; i < index.paths.length; i++) {
    if (i % 100 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    if (!current()) return { ok: false, code: 'cancelled', error: 'Preview cancelled.' };
    const path = index.paths[i];
    if (patterns && !patterns.some((glob) => posix.matchesGlob(path, glob))) continue;
    if (count++ < 50) paths.push(path);
  }
  return { ok: true, value: { paths, count, partial: index.partial } };
}
