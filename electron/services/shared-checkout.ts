import type { SharedSetupResult } from '../../src/shared/shared-relay';
import type { ProjectInput } from '../../src/shared/types';
import { checkoutAcl } from './shared-checkout-acl';
import { sharedSetup } from './shared-setup';
import { execRemote, sharedRepository, shellQuote } from './ssh';

export type ConfirmCheckout = (host: string, root: string, grantFiles: boolean) => Promise<boolean>;

const checkoutError = (error: string) => ({ ok: false, code: 'checkout', error }) as const;
const unavailable = checkoutError(
  'Only the server administrator can grant access to a main Git checkout they own. Check the path and ownership.'
);

/** Parent directories of the checkout, from the filesystem root down. */
export function checkoutParents(root: string) {
  const parts = root.split('/').slice(1, -1);
  return ['/', ...parts.map((_, index) => `/${parts.slice(0, index + 1).join('/')}`)];
}

// Run as benri. Reports the first parent benri cannot search and whether the
// ACL grant covers it: a parent owned by the admin without search for others.
export function traversalProbe(parents: string[]) {
  return `set -eu
export PATH=/usr/bin:/bin
admin=$(cat /etc/benri-shared/admin)
i=0
for dir in ${parents.map(shellQuote).join(' ')}; do
  if ! test -x "$dir"; then
    fix=manual
    if [ "$(stat -c %u -- "$dir")" = "$admin" ]; then
      case $(stat -c %a -- "$dir") in *[1357]) ;; *) fix=repair ;; esac
    fi
    echo "$i $fix"
    exit 0
  fi
  i=$((i + 1))
done
echo none`;
}

/** Maps probe output to a blocked parent. Returns null when none is blocked or the output is unexpected. */
export function parseBlockedParent(stdout: string, parents: string[]) {
  const match = /^(\d+) (repair|manual)$/.exec(stdout.trim());
  const path = match ? parents[Number(match[1])] : undefined;
  return match && path ? { path, repairable: match[2] === 'repair' } : null;
}

async function blockedParent(project: ProjectInput, root: string) {
  const parents = checkoutParents(root);
  const result = await execRemote(project, traversalProbe(parents), 10000);
  return result.ok ? parseBlockedParent(result.stdout, parents) : null;
}

export function traversalError(path: string) {
  const argument = /^[\w./-]+$/.test(path) ? path : shellQuote(path);
  return checkoutError(
    `The benri account cannot enter ${path}, so it cannot reach the checkout. On the server, run sudo setfacl -m u:benri:x ${argument} to let it pass through without listing files, then try again.`
  );
}

function ownerCheck(root: string) {
  return `set -eu
export PATH=/usr/bin:/bin
test "$(id -u)" = "$(cat /etc/benri-shared/admin)"
cd -P ${shellQuote(root)}
test "$(pwd -P)" = ${shellQuote(root)}
test "$PWD" != "$HOME"
test -d .git && test ! -L .git || exit 1
test "$(stat -c %u .)" = "$(id -u)"
test "$(stat -c %u .git)" = "$(id -u)"
test "$(git rev-parse --show-toplevel)" = "$PWD"
test "$(git rev-parse --absolute-git-dir)" = "$PWD/.git"`;
}

// Run as the checkout owner, never as root. Pin each inode until setfacl
// returns so a concurrent rename cannot redirect a grant outside the tree.
const grantScript = `import pwd, stat, sys
${checkoutAcl}
uid = os.getuid()
target = pwd.getpwnam("benri").pw_uid
if not uid or not target or uid == target:
    sys.exit(81)
user = "user:" + str(target)
device = os.stat(".").st_dev
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
def grant(fds, kind):
    if not fds:
        return
    try:
        apply_acls(fds, user, kind)
    except ValueError:
        sys.exit(81)
    finally:
        for fd in fds:
            os.close(fd)
        fds.clear()

def fail(error):
    raise error

# Work bottom-up so existing subdirectories are handled before their parents.
batch = []
folders = []
for directory, dirs, files, parent in os.fwalk(".", topdown=False, onerror=fail):
    info = os.fstat(parent)
    if info.st_dev != device or info.st_uid != uid:
        continue
    for name in files:
        if not stat.S_ISREG(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
            continue
        fd = os.open(name, flags, dir_fd=parent)
        item = os.fstat(fd)
        if stat.S_ISREG(item.st_mode) and item.st_uid == uid and item.st_dev == device and item.st_nlink == 1:
            batch.append(fd)
        else:
            os.close(fd)
        if len(batch) == 100:
            grant(batch, "file")
    folders.append(os.dup(parent))
    if len(folders) == 100:
        grant(folders, "directory")
grant(batch, "file")
grant(folders, "directory")

# Only add search permission on private owner directories above the checkout.
parent = os.open("..", flags | os.O_DIRECTORY)
while True:
    here = os.fstat(parent)
    above = os.open("..", flags | os.O_DIRECTORY, dir_fd=parent)
    if here.st_uid == uid and not here.st_mode & stat.S_IXOTH:
        grant([os.dup(parent)], "parent")
    os.close(parent)
    if os.path.samestat(here, os.fstat(above)):
        os.close(above)
        break
    parent = above`;

async function grantAccess(project: ProjectInput, root: string, inode: string) {
  const result = await execRemote(
    { ...project, sharedRelay: undefined },
    `${ownerCheck(root)}
test "$(stat -c %d:%i .)" = ${shellQuote(inode)}
command -v python3 >/dev/null && command -v setfacl >/dev/null && command -v getfacl >/dev/null || exit 82
exec python3 -I -c ${shellQuote(grantScript)}`,
    120000
  );
  if (result.ok) return null;
  if (result.exitCode === 82)
    return checkoutError(
      'Install python3 and the acl tools on the server, or grant checkout access manually.'
    );
  if (result.exitCode === 81)
    return checkoutError(
      'Benri could not verify the checkout permissions. Check the benri account and Linux ACLs. Some permissions may already have changed.'
    );
  return checkoutError(
    'Could not confirm all checkout permissions. Check ownership and ACL support before retrying.'
  );
}

export async function repairSharedCheckout(
  project: ProjectInput,
  current: () => boolean,
  confirm: ConfirmCheckout
): Promise<SharedSetupResult> {
  const root = sharedRepository(project);
  if (!current() || root.endsWith('/*')) return unavailable;
  const checked = await sharedSetup(project, current);
  if (!checked.ok) return checked;
  const { server } = checked;
  if (!server.admin || !server.ready || !server.permitted || !current()) return unavailable;
  if (server.checkoutReady) return checked;
  return authorizeCheckout(project, current, confirm, root);
}

async function authorizeCheckout(
  project: ProjectInput,
  current: () => boolean,
  confirm: ConfirmCheckout,
  root: string
): Promise<SharedSetupResult> {
  const login = { ...project, sharedRelay: undefined };
  const owner = await execRemote(
    login,
    `${ownerCheck(root)}
stat -c %d:%i .`,
    10000
  );
  const inode = owner.stdout.trim();
  if (!owner.ok || !/^\d+:\d+$/.test(inode)) return unavailable;
  const writable = await execRemote(
    project,
    `cd -P ${shellQuote(root)} && test -w . && test -w .git && test -w .git/objects || exit 83`,
    10000
  );
  if (!writable.ok && writable.exitCode !== 83)
    return checkoutError(
      'Could not check file access through the shared service. Check the server again.'
    );
  // Stop before changing permissions when a parent the grant cannot cover blocks benri.
  const blocked = writable.ok || !current() ? null : await blockedParent(project, root);
  if (blocked && !blocked.repairable) return traversalError(blocked.path);
  if (!current() || !(await confirm(project.serverAddress, root, !writable.ok)) || !current())
    return checkoutError(
      'Checkout access unchanged. The shared service and project grants are still in place.'
    );
  if (!writable.ok) {
    const failure = await grantAccess(project, root, inode);
    if (failure) return failure;
  }
  if (!current()) return unavailable;
  return verifyCheckout(project, current, root, inode);
}

async function verifyCheckout(
  project: ProjectInput,
  current: () => boolean,
  root: string,
  inode: string
): Promise<SharedSetupResult> {
  const safe = await execRemote(
    project,
    `set -eu
cd -P ${shellQuote(root)}
test "$(pwd -P)" = ${shellQuote(root)}
test "$(stat -c %d:%i .)" = ${shellQuote(inode)}
test -w . && test -w .git && test -w .git/objects || exit 1
test "$(git -c safe.directory="$PWD" rev-parse --show-toplevel)" = "$PWD"
if ! git rev-parse --show-toplevel >/dev/null 2>&1; then
  git config --global --add safe.directory "$PWD"
fi`,
    12000
  );
  const blocked = safe.ok || !current() ? null : await blockedParent(project, root);
  if (blocked) return traversalError(blocked.path);
  if (!safe.ok || !current())
    return checkoutError(
      'Could not verify Git access. Check parent directory permissions and the benri Git configuration.'
    );
  const latest = await sharedSetup(project, current);
  if (!latest.ok || latest.server.checkoutReady) return latest;
  return checkoutError(
    'The shared checkout still needs write access. Check Git metadata and parent directories.'
  );
}
