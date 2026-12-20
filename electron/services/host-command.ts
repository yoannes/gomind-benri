import type { SharedHost } from '../../src/shared/shared-relay';
import { hostSocket, shellQuote } from './ssh';

// Run in the connecting SSH account. Discovery must work before the bridge
// is installed and without access to the host's filesystem.
const registry = String.raw`import hashlib, json, os, pwd, socket, struct, sys
from pathlib import Path

uid = os.getuid()
user = pwd.getpwuid(uid)
if not uid or user.pw_name == 'benri' or os.environ['HOME'] != user.pw_dir or not os.path.isabs(user.pw_dir):
    sys.exit(77)
base = Path(user.pw_dir) / '.local/share/benri-host'
projects = base / 'projects'
binary = base / 'relay'
address = '\0${hostSocket.slice(1)}'
request = json.loads(sys.argv[1])
root = request.get('repository', '')
policy = projects / hashlib.sha256(root.encode()).hexdigest()
expected = request.get('host')
os.umask(0o077)

def discover():
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(4)
        try:
            sock.connect(address)
        except ConnectionRefusedError:
            return None, []
        _, owner, _ = struct.unpack('3i', sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        host = dict(uid=owner, login=pwd.getpwuid(owner).pw_name)
        if expected and host != expected:
            sys.exit(76)
        sock.sendall(bytes(4))
        with sock.makefile('rb') as stream:
            size, = struct.unpack('!I', stream.read(4))
            if size > 4 * 1024 * 1024:
                sys.exit(78)
            raw = stream.read(size)
            if len(raw) != size:
                sys.exit(78)
            return host, json.loads(raw)

def grants():
    if not policy.exists():
        return []
    saved, *rows = policy.read_text().rstrip('\n').split('\n')
    if saved != root:
        sys.exit(78)
    return rows

def account(name):
    try:
        member = pwd.getpwnam(name)
    except KeyError:
        sys.exit(65)
    if not member.pw_uid or member.pw_name != name or name == 'benri':
        sys.exit(65)
    return str(member.pw_uid) + ' ' + name

me = dict(login=user.pw_name, uid=uid)
host, paths = discover()
if not host and expected and expected != me:
    sys.exit(79)
admin = (host or me) == me
if request.get('login', user.pw_name) != user.pw_name:
    sys.exit(76)
`;

const inspect = `
rows = grants() if admin and root else []
if admin and not host and projects.is_dir():
    for file in projects.iterdir():
        saved, *users = file.read_text().rstrip('\\n').split('\\n')
        if file.name != hashlib.sha256(saved.encode()).hexdigest():
            sys.exit(78)
        if account(user.pw_name) in users:
            paths.append(saved)
print(json.dumps(dict(login=user.pw_name,host=host or me,paths=paths,ready=bool(host),
                      arch=os.uname().machine,members=rows,
                      requested=[account(name) for name in request.get('members', [])])))
`;

// Serialize policy changes across desktops. Recheck both the existing policy
// and the invited UIDs after confirmation, before publishing a grant.
const install = String.raw`
import fcntl, subprocess, tempfile, time

def replace(path, data, mode):
    with tempfile.NamedTemporaryFile(dir=base, delete=False) as f:
        try:
            f.write(data)
            f.flush()
            os.fchmod(f.fileno(), mode)
            os.replace(f.name, path)
        finally:
            if os.path.exists(f.name):
                os.unlink(f.name)

def start():
    env = dict(HOME=user.pw_dir, USER=user.pw_name, LOGNAME=user.pw_name,
               SHELL=user.pw_shell, PATH=os.environ['PATH'], LANG='C.UTF-8')
    child = subprocess.Popen([str(binary), '--serve', '${hostSocket}', str(projects)],
        cwd=user.pw_dir, env=env, start_new_session=True, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
    for _ in range(50):
        if child.poll() is not None:
            sys.exit(79)
        time.sleep(0.05)
        if discover()[0] == me:
            return
    child.terminate()
    child.wait(timeout=2)
    sys.exit(79)

resume = request.get('resume')
if resume:
    if not binary.is_file():
        sys.exit(79)
    if host:
        sys.exit(0 if root in paths else 77)
elif admin:
    if not request.get('approved') or expected != me:
        sys.exit(77)
elif request.get('approved') or root not in paths:
    sys.exit(77)

base.mkdir(mode=0o700, parents=True, exist_ok=True)
if base.is_symlink() or base.stat().st_uid != uid or base.stat().st_mode & 0o077:
    sys.exit(78)
with (base / 'lock').open('a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    host, paths = discover()
    if admin and not resume and grants() != request['previous']:
        sys.exit(76)
    if resume:
        if account(user.pw_name) not in grants():
            sys.exit(77)
    else:
        if admin:
            rows = [account(name) for name in request['members']]
            if rows != request['approved'] or rows[0] != account(user.pw_name):
                sys.exit(76)
        elif not host or root not in paths:
            sys.exit(77)
        data = sys.stdin.buffer.read(32 * 1024 * 1024)
        if not data or hashlib.sha256(data).hexdigest() != request['hash']:
            sys.exit(74)
        # A running relay launches children from its own executable. Keep it
        # in place across desktop upgrades, including during revocation.
        if not (admin and host):
            if not binary.exists() or hashlib.sha256(binary.read_bytes()).hexdigest() != request['hash']:
                replace(binary, data, 0o700)
    if admin:
        projects.mkdir(mode=0o700, exist_ok=True)
        if not resume:
            replace(base / 'admin', str(uid).encode(), 0o600)
        if not host:
            start()
        if not resume:
            replace(policy, ('\n'.join([root] + rows) + '\n').encode(), 0o600)
`;

type Options = {
  repository?: string;
  host?: SharedHost;
  login?: string;
  members?: string[];
  previous?: string[];
  approved?: string[];
  hash?: string;
  resume?: boolean;
};

export function hostCommand(options: Options) {
  const script = registry + (options.hash || options.resume ? install : inspect);
  return `[ "$(uname -s)" = Linux ] && [ -x /usr/bin/python3 ] || exit 64
exec /usr/bin/python3 -I -c ${shellQuote(script)} ${shellQuote(JSON.stringify(options))}`;
}
