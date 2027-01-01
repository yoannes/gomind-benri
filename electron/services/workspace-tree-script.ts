import { privateWorkspaceName } from '../../src/shared/workspace-files';

export const maxFiles = 20_000;

// All paths are relative to the verified checkout. Pin every component before
// touching a child, including the parent shared by source and destination.
export const directories = `
folder = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
def directory(parts):
    fd = os.open('.', folder)
    try:
        for part in parts:
            child = os.open(part, folder, dir_fd=fd)
            os.close(fd)
            fd = child
            try:
                os.stat(b'.git', dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            raise ValueError('nested repository')
        return fd
    except BaseException:
        os.close(fd)
        raise
`;

const policy = String.raw`import os, re, stat, subprocess, sys
${directories}
private = re.compile(r'${privateWorkspaceName.source}', re.I)
def allowed(path):
    return (len(path) <= 4096 and path.count(b'/') < 64 and
            not re.search(r'[\x00-\x1f\x7f\\\ufffd\ud800-\udfff]', os.fsdecode(path)) and
            all(part not in (b'', b'.', b'..') and not private.match(os.fsdecode(part))
                for part in path.split(b'/')))
git = ['git', '-c', 'core.fsmonitor=false']
def ignored(paths):
    if not paths:
        return set()
    # A leading colon in a filename must not be parsed as pathspec magic.
    result = subprocess.run(git + ['check-ignore', '--stdin', '-z'],
                            input=b''.join(b'./' + p + b'\0' for p in paths), stdout=subprocess.PIPE)
    if result.returncode not in (0, 1):
        sys.exit(41)
    return {p[2:] for p in result.stdout.split(b'\0')[:-1]}
`;

// Git omits empty directories. Check untracked directory roots and parents
// of missing tracked files, pruning ignored children before descending.
export const emptyFolders =
  policy +
  String.raw`
pending = set()
missing = set()
with subprocess.Popen(git + ['ls-files', '--others', '--directory', '--deleted', '--exclude-standard', '-tz'],
                      stdout=subprocess.PIPE) as proc:
    for item in proc.stdout.read(8 * 1024 * 1024).split(b'\0')[:-1]:
        if item.startswith(b'? ') and item.endswith(b'/') and allowed(item[2:-1]):
            pending.add(item[2:])
        elif item.startswith(b'R ') and b'/' in item and allowed(item[2:]):
            missing.add(item[2:].rsplit(b'/', 1)[0] + b'/')
pending.update(missing - ignored(missing))
remaining = ${maxFiles}
while pending:
    children = set()
    for path in pending:
        try:
            fd = directory(path[:-1].split(b'/'))
            try:
                with os.scandir(fd) as entries:
                    empty = True
                    for entry in entries:
                        empty = False
                        if path in missing:
                            break
                        child = path + os.fsencode(entry.name)
                        if entry.is_dir(follow_symlinks=False) and allowed(child):
                            children.add(child + b'/')
                    if empty:
                        sys.stdout.buffer.write(path + b'\0')
                        remaining -= 1
                        if remaining < 0:
                            sys.exit(0)
            finally:
                os.close(fd)
        except (OSError, ValueError):
            continue
    pending = children - ignored(children)
`;

// Preflight the entire subtree before a recursive operation. Walk the same
// snapshot with no-follow descriptors so additions are never copied or deleted.
export const treeEdit =
  policy +
  String.raw`
import ctypes, fcntl, secrets, shutil
action, source, target, kind, branch = sys.argv[1:]
path = os.fsencode(source)
parts = path.split(b'/')
name = parts.pop()
dest = os.fsencode(target)
fd = directory(parts)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
root = os.fstat(fd)
def identity(st):
    return st.st_dev, st.st_ino
def verify():
    current = subprocess.check_output(git + ['branch', '--show-current']).rstrip(b'\n')
    current_fd = directory(parts)
    same = identity(root) == identity(os.fstat(current_fd))
    os.close(current_fd)
    if current != os.fsencode(branch) or not same:
        sys.exit(41)

paths = []
def scan(parent, item, rel):
    if len(paths) >= ${maxFiles} or not allowed(rel):
        sys.exit(41)
    st = os.stat(item, dir_fd=parent, follow_symlinks=False)
    is_dir = stat.S_ISDIR(st.st_mode)
    if st.st_dev != root.st_dev or not (is_dir or stat.S_ISREG(st.st_mode) and st.st_nlink == 1):
        sys.exit(41)
    paths.append(rel + (b'/' if is_dir else b''))
    children = {}
    if is_dir:
        child = os.open(item, folder, dir_fd=parent)
        try:
            with os.scandir(child) as entries:
                for entry in entries:
                    part = os.fsencode(entry.name)
                    children[part] = scan(child, part, rel + b'/' + part)
        finally:
            os.close(child)
    return st, children

def check(st, actual):
    if identity(st) != identity(actual) or st.st_ctime_ns != actual.st_ctime_ns:
        raise ValueError('entry changed')

def remove(parent, item, node):
    st, children = node
    check(st, os.stat(item, dir_fd=parent, follow_symlinks=False))
    if not stat.S_ISDIR(st.st_mode):
        os.unlink(item, dir_fd=parent)
        return
    child = os.open(item, folder, dir_fd=parent)
    try:
        check(st, os.fstat(child))
        for part, nested in children.items():
            remove(child, part, nested)
    finally:
        os.close(child)
    if identity(st) != identity(os.stat(item, dir_fd=parent, follow_symlinks=False)):
        raise ValueError('directory changed')
    os.rmdir(item, dir_fd=parent)

def copy(src, item, dst, node):
    st, children = node
    if stat.S_ISDIR(st.st_mode):
        original = os.open(item, folder, dir_fd=src)
        check(st, os.fstat(original))
        os.mkdir(item, 0o700, dir_fd=dst)
        clone = os.open(item, folder, dir_fd=dst)
        try:
            for part, nested in children.items():
                copy(original, part, clone, nested)
            check(st, os.fstat(original))
        finally:
            os.close(clone)
            os.close(original)
        return
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(item, flags, dir_fd=src), 'rb') as original:
        check(st, os.fstat(original.fileno()))
        with os.fdopen(os.open(item, create, 0o600, dir_fd=dst), 'wb') as clone:
            shutil.copyfileobj(original, clone)
            check(st, os.fstat(original.fileno()))
            os.fchmod(clone.fileno(), st.st_mode & 0o777)

# POSIX rename silently replaces a concurrently created file. Use the
# exclusive variant on both supported project host platforms.
def rename(parent, item):
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'darwin':
        result = libc.renameatx_np(parent, item, fd, dest, 4)  # RENAME_EXCL
    else:
        result = libc.renameat2(parent, item, fd, dest, 1)  # RENAME_NOREPLACE
    if result:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))

def duplicate(node):
    tmp = '.benri-' + secrets.token_hex(16)
    os.mkdir(tmp, 0o700, dir_fd=fd)
    stage = os.open(tmp, folder, dir_fd=fd)
    published = False
    try:
        copy(fd, name, stage, node)
        verify()
        rename(stage, name)
        published = True
    finally:
        # Limit cleanup to the pinned staging directory and our own copy.
        try:
            if not published:
                os.fchdir(stage)
                if os.path.lexists(name):
                    if stat.S_ISDIR(node[0].st_mode):
                        shutil.rmtree(name)
                    else:
                        os.unlink(name)
            if identity(os.fstat(stage)) == identity(os.stat(tmp, dir_fd=fd, follow_symlinks=False)):
                os.rmdir(tmp, dir_fd=fd)
        except OSError:
            if not published:
                raise
        finally:
            os.close(stage)

create = os.O_CREAT | os.O_WRONLY | os.O_EXCL | os.O_NOFOLLOW
creating = action in ('new-file', 'new-folder')
if not creating:
    node = scan(fd, name, path)
    if stat.S_ISDIR(node[0].st_mode) != (kind == 'folder'):
        sys.exit(41)
if dest:
    try:
        os.stat(dest, dir_fd=fd, follow_symlinks=False)
        sys.exit(44)
    except FileNotFoundError:
        pass
    if creating:
        paths.append(path + (b'/' if action == 'new-folder' else b''))
    else:
        next_path = b'/'.join(parts + [dest])
        paths += [next_path + p[len(path):] for p in paths]
if ignored(paths):
    sys.exit(41)
verify()
try:
    if action == 'new-folder':
        os.mkdir(name, 0o755, dir_fd=fd)
    elif action == 'new-file':
        os.close(os.open(name, create, 0o644, dir_fd=fd))
    elif action == 'duplicate':
        duplicate(node)
    elif action == 'rename':
        check(node[0], os.stat(name, dir_fd=fd, follow_symlinks=False))
        rename(fd, name)
    elif action == 'delete':
        remove(fd, name, node)
except FileExistsError:
    sys.exit(44)
except (OSError, ValueError):
    sys.exit(46 if action == 'delete' else 41)
print('changed')`;
