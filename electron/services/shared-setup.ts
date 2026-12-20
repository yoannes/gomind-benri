import { createHash } from 'node:crypto';
import {
  type PersonalCleanupResult,
  type SharedServer,
  type SharedSetupResult,
  validMembers,
} from '../../src/shared/shared-relay';
import type { ProjectInput } from '../../src/shared/types';
import { parsePersonalRelay, personalRelayProbe, personalRemovalScript } from './personal-relay';
import { loadRelayBinary, mapRemotePlatformToArtifact } from './relay-manager';
import { sharedConnection } from './shared-discovery';
import { interactiveSetup, type OpenSetupTerminal } from './shared-terminal';
import {
  execRemote,
  execRemoteWithStdin,
  sharedBinary,
  sharedRepository,
  sharedSocket,
  shellQuote,
} from './ssh';

const config = '/etc/benri-shared';
const service = 'benri-shared';
const socketUnit = `[Unit]
Description=Benri team access
[Socket]
ListenStream=${sharedSocket}
SocketUser=root
SocketGroup=benri-access
SocketMode=0660
[Install]
WantedBy=sockets.target`;
const serviceUnit = `[Unit]
Description=Benri shared relay
Requires=benri-shared.socket
After=benri-shared.socket
[Service]
User=benri
Group=benri
WorkingDirectory=/var/lib/benri
Environment=HOME=/var/lib/benri SHELL=/bin/bash USER=benri LOGNAME=benri PATH=/var/lib/benri/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=${sharedBinary} --serve ${sharedSocket} ${config}/projects
Restart=on-failure
NoNewPrivileges=yes
UMask=0077
[Install]
WantedBy=multi-user.target`;

function policy(project: ProjectInput) {
  return `${config}/projects/${createHash('sha256').update(sharedRepository(project)).digest('hex')}`;
}

function personal(project: ProjectInput) {
  return { ...project, sharedRelay: undefined };
}

class SetupError extends Error {}

function memberProbe(members: string[]) {
  return `if [ ! -e ${config}/admin ] || [ "$(cat ${config}/admin)" = "$uid" ]; then
  set -- ${members.map(shellQuote).join(' ')}
  for user do
    if ! n=$(id -u -- "$user") || [ "$n" = 0 ]; then echo "INVALID=$user"; fi
  done
fi`;
}

function probe(project: ProjectInput, requested?: string[]) {
  const file = policy(project);
  return `set -eu
[ "$(uname -s)" = Linux ] && [ -d /run/systemd/system ] || exit 64
uid=$(id -u)
echo "LOGIN=$(id -un)"
echo "ARCH=$(uname -m)"
if [ -e ${config}/admin ]; then
  echo installed
  if [ "$(cat ${config}/admin)" = "$uid" ]; then
    echo admin
    if [ -f ${file} ]; then tail -n +2 ${file} | cut -d' ' -f2 | sed 's/^/MEMBER=/'; fi
  fi
  if [ -f ${file} ] && grep -Fxq -- "$uid $(id -un)" ${file}; then echo permitted; fi
  if [ -S ${sharedSocket} ] && [ -x ${sharedBinary} ] && systemctl is-active --quiet ${service}.service; then echo ready; fi
else
  echo absent
fi
${requested ? memberProbe(requested) : ''}
${personalRelayProbe}`;
}

async function inspect(project: ProjectInput, requested?: string[]) {
  if (!sharedConnection(project))
    throw new SetupError('Check your SSH host, personal username, port and key path.');
  const res = await execRemote(personal(project), probe(project, requested), 12000);
  if (res.exitCode === 64)
    throw new SetupError('Shared mode requires a Linux server running systemd.');
  const lines = res.stdout.split(/\r?\n/);
  const arch = lines.find((line) => line.startsWith('ARCH='))?.slice(5);
  const artifact = mapRemotePlatformToArtifact('Linux', arch ?? '');
  if (!res.ok || !artifact || !(lines.includes('installed') || lines.includes('absent')))
    throw new SetupError(
      'Could not check the shared relay. Check your SSH connection and server platform.'
    );
  const login = lines.find((line) => line.startsWith('LOGIN='))?.slice(6);
  if (!login || !validMembers([login]))
    throw new SetupError(
      'Use your personal Linux SSH login. The root and benri accounts cannot join.'
    );
  const members = lines.filter((line) => line.startsWith('MEMBER=')).map((line) => line.slice(7));
  if (!validMembers(members)) throw new SetupError('The server member list needs repair.');
  const installation = parsePersonalRelay(lines);
  const server: SharedServer = {
    login,
    installed: lines.includes('installed'),
    admin: lines.includes('admin'),
    permitted: lines.includes('permitted'),
    ready: lines.includes('ready'),
    checkoutReady: false,
    personalRelay: installation.state,
    members,
  };
  if (server.ready && server.permitted) {
    const checkout = await execRemote(
      project,
      `set -eu
cd -P ${shellQuote(sharedRepository(project))}
test -w .
test "$(git rev-parse --show-toplevel)" = "$(pwd -P)"
test -w "$(git rev-parse --git-dir)"
common=$(git rev-parse --git-common-dir)
test -w "$common"
test -w "$common/objects"
git worktree list --porcelain >/dev/null`,
      12000
    );
    server.checkoutReady = checkout.ok;
  }
  const invalid = requested?.filter((name) => lines.includes(`INVALID=${name}`)) ?? [];
  return { server, artifact, installation, invalid };
}

export async function cleanupPersonalRelay(
  project: ProjectInput,
  owner: string,
  current: () => boolean,
  confirm: (login: string) => Promise<boolean>
): Promise<PersonalCleanupResult> {
  const unavailable = {
    ok: false,
    error:
      'Check server again. Cleanup requires an idle personal relay and a working shared checkout.',
  } as const;
  if (!project.sharedRelay || !current()) return unavailable;
  const checked = await inspect(project).catch(() => null);
  if (!checked?.server.checkoutReady) return unavailable;
  const { installation } = checked;
  if (installation.state !== 'idle' || owner !== `ssh-${installation.uid}` || !current())
    return unavailable;
  if (!(await confirm(installation.login))) return { ok: true, removed: false };
  if (!current()) return unavailable;

  const command = `set -eu
PATH=/usr/bin:/bin
export PATH
test -S ${sharedSocket}
test -x ${sharedBinary}
systemctl is-active --quiet ${service}.service
grep -q "^$(id -u) " ${policy(project)}
${personalRemovalScript(installation)}`;
  const result = await execRemote(personal(project), command, 12000).catch(() => null);
  if (current() && result?.ok && result.stdout.trim() === 'removed')
    return { ok: true, removed: true };
  if (result?.ok && result.stdout.trim() === 'active')
    return {
      ok: false,
      error: 'The personal relay is active. Finish its sessions before cleanup.',
    };
  return {
    ok: false,
    error: 'Cleanup could not be confirmed. Check server again before retrying.',
  };
}

function installScript(hash: string) {
  return `
echo BENRI_SETUP=account
if [ ! -f ${config}/admin ]; then
  [ ! -e ${config} ] && [ ! -e /var/lib/benri ] && [ ! -e ${sharedBinary} ] || exit 73
  [ ! -e /etc/systemd/system/${service}.socket ] && [ ! -e /etc/systemd/system/${service}.service ] || exit 73
  if getent passwd benri >/dev/null || getent group benri-access >/dev/null || getent group benri >/dev/null; then exit 73; fi
  install -d -m 0755 ${config} ${config}/projects
  printf '%s\\n' "$uid" > ${config}/admin
fi
[ "$(cat ${config}/admin)" = "$uid" ] || exit 77
if [ ! -e ${config}/provisioned ]; then
  getent group benri-access >/dev/null || groupadd --system benri-access
  getent passwd benri >/dev/null || useradd --system --user-group --home-dir /var/lib/benri --create-home --shell /usr/sbin/nologin benri
  [ "$(id -u benri)" != 0 ] && [ "$(getent passwd benri | cut -d: -f6,7)" = '/var/lib/benri:/usr/sbin/nologin' ] || exit 73
  install -d -o benri -g benri -m 0700 /var/lib/benri/workspaces
  touch ${config}/provisioned
fi
echo BENRI_SETUP=binary
if [ ! -e ${sharedBinary} ]; then
  [ -d /usr/local/libexec ] || install -d /usr/local/libexec
  tmp=$(mktemp /usr/local/libexec/benri-install.XXXXXXXX)
  trap 'rm -f "$tmp"' EXIT
  cat > "$tmp"
  [ "$(sha256sum "$tmp" | cut -d' ' -f1)" = ${shellQuote(hash)} ] || exit 74
  chmod 0755 "$tmp"
  mv "$tmp" ${sharedBinary}
  trap - EXIT
else
  cat >/dev/null
fi
echo BENRI_SETUP=systemd
printf '%s\\n' ${shellQuote(socketUnit)} > /etc/systemd/system/${service}.socket
printf '%s\\n' ${shellQuote(serviceUnit)} > /etc/systemd/system/${service}.service
systemctl daemon-reload
systemctl enable --now ${service}.socket ${service}.service`;
}

function setupScript(
  project: ProjectInput,
  members: string[],
  hash: string | null,
  previous: string[]
) {
  const file = policy(project);
  return `set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022
echo BENRI_SETUP=lock
exec 9>/run/benri-shared.lock
flock -w 10 9 || exit 75
uid="$SUDO_UID"
admin=$(id -nu "$uid")
[ "$admin" = ${shellQuote(members[0])} ] || exit 77
printf '%s\\n' "$admin" | grep -Eq '^[a-z_][a-z0-9_.-]{0,31}$' || exit 65
[ "$uid" != 0 ] && [ "$admin" != benri ] || exit 77
if [ -f ${config}/admin ] && [ "$(cat ${config}/admin)" != "$uid" ]; then exit 77; fi
old=""
if [ -f ${file} ]; then old=$(tail -n +2 ${file} | cut -d' ' -f2); fi
[ "$old" = ${shellQuote(previous.join('\n'))} ] || exit 76
set -- ${members.map(shellQuote).join(' ')}
[ "$(printf '%s\\n' "$@" | sort -u | wc -l)" -le 64 ] || exit 65
for user do
  n=$(id -u -- "$user") || exit 65
  [ "$n" != 0 ] && [ "$user" != benri ] || exit 65
done
${hash ? installScript(hash) : ''}
echo BENRI_SETUP=access
[ "$(cat ${config}/admin)" = "$uid" ] || exit 77
policy=$(mktemp ${config}/members.XXXXXXXX)
trap 'rm -f "$policy"' EXIT
printf '%s\\n' ${shellQuote(sharedRepository(project))} > "$policy"
for user do
  n=$(id -u -- "$user")
  if ! grep -q "^$n " "$policy"; then
    usermod -a -G benri-access "$user"
    printf '%s %s\\n' "$n" "$user" >> "$policy"
  fi
done
chmod 0644 "$policy"
mv "$policy" ${file}
for user in $old; do
  if ! awk 'FNR>1 && $2==name { found=1 } END {exit !found}' name="$user" ${config}/projects/*; then
    gpasswd -d "$user" benri-access >/dev/null
  fi
done
echo BENRI_SETUP=systemd
systemctl is-active --quiet ${service}.service`;
}

export type ConfirmSetup = (info: {
  host: string;
  install: boolean;
  repository: string;
  members: string[];
  previous: string[];
}) => Promise<OpenSetupTerminal | null>;

const errors: Record<number, string> = {
  65: 'Check the Linux usernames. Each teammate needs an existing SSH account.',
  69: 'This SSH login cannot find sudo. Ask the server administrator to check the installation.',
  73: 'An existing account, directory or service conflicts with Benri. No migration was attempted.',
  74: 'The uploaded relay did not pass its checksum check.',
  75: 'Could not acquire the setup lock. Wait for any other setup to finish and check that flock is installed.',
  76: 'The project members changed. Refresh the list before applying changes.',
  124: 'The setup terminal timed out.',
  130: 'The setup terminal closed before setup finished.',
  80: 'The SSH transport did not provide a terminal. Use standard SSH for setup.',
  77: 'Only the original SSH administrator can change shared access.',
};

const stages = new Map([
  [
    'connecting',
    'Could not start the setup terminal. Check that sudo accepts a password prompt over SSH.',
  ],
  ['password', 'The server closed the sudo prompt before authorization.'],
  [
    'verifying',
    'Sudo did not confirm authorization. Check your password and administrator access.',
  ],
  ['sudo', 'The installer could not start with sudo. Check this login’s administrator access.'],
  ['lock', 'Could not start the installer. Check the SSH administrator and the setup lock.'],
  [
    'account',
    'Could not prepare the benri account and directories. Check the Linux account tools and available disk space.',
  ],
  [
    'binary',
    'Could not install the relay binary. Check available disk space and write access to the system installation directory.',
  ],
  [
    'systemd',
    'Could not start the shared relay. Check the benri-shared.socket and benri-shared.service units in systemd.',
  ],
  [
    'access',
    'Could not finish applying project access. Check the benri-access group and Linux accounts.',
  ],
]);

export function parseSetupFailure(exitCode: number | null, stdout: string) {
  const stage = stdout
    .split(/\r?\n/)
    .reverse()
    .find((line) => line.startsWith('BENRI_SETUP='))
    ?.slice('BENRI_SETUP='.length);
  const interrupted = exitCode === null || exitCode === 255;
  const error = interrupted
    ? 'The SSH connection ended before Benri could confirm setup.'
    : (errors[exitCode] ?? stages.get(stage ?? '') ?? 'The server could not complete setup.');
  if (!interrupted && (stage === 'sudo' || exitCode === 69)) return { ok: false, error } as const;
  return {
    ok: false,
    code: 'recheck',
    error: `${error} Check server status before retrying.`,
  } as const;
}

function installerBinary(artifact: string) {
  try {
    return loadRelayBinary(artifact);
  } catch (cause) {
    throw new SetupError(
      'The Linux relay is missing from this desktop build. Rebuild the relay or reinstall Benri.',
      { cause }
    );
  }
}

async function applySetup(
  project: ProjectInput,
  members: string[],
  artifact: string,
  install: boolean,
  previous: string[],
  current: () => boolean,
  openTerminal: OpenSetupTerminal
) {
  const binary = install ? installerBinary(artifact) : null;
  const script = setupScript(project, members, binary?.sha256 ?? null, previous);
  const login = personal(project);
  // Test authorization before launching the installer. Never replay it after an SSH failure.
  const auth = await execRemote(
    login,
    `export PATH=/usr/sbin:/usr/bin:/sbin:/bin
command -v sudo >/dev/null || exit 69
sudo -n -v >/dev/null 2>&1 || exit 79`,
    12000
  );
  if (!current()) throw new SetupError('Setup canceled.');
  if (auth.exitCode === 79) {
    const status = await interactiveSetup(
      login,
      members[0],
      script,
      binary?.buffer ?? '',
      current,
      openTerminal
    );
    if (status === null)
      throw new SetupError(
        'Terminal authorization was not confirmed. Check the server before trying again.'
      );
    return status.exitCode === 0
      ? null
      : parseSetupFailure(status.exitCode, `BENRI_SETUP=${status.stage}`);
  }
  if (!auth.ok) return parseSetupFailure(auth.exitCode, 'BENRI_SETUP=sudo');
  const command = `export PATH=/usr/sbin:/usr/bin:/sbin:/bin
echo BENRI_SETUP=sudo
exec sudo -n -- /bin/sh -c ${shellQuote(script)}`;
  const result = await execRemoteWithStdin(login, command, binary?.buffer ?? '', 60000);
  return result.ok ? null : parseSetupFailure(result.exitCode, result.stdout);
}

function accessConfirmed(server: SharedServer, members: string[]) {
  return (
    server.ready &&
    server.permitted &&
    server.admin &&
    server.members.length === members.length &&
    members.every((name) => server.members.includes(name))
  );
}

async function checkNewRepository(project: ProjectInput) {
  const root = sharedRepository(project);
  return (
    await execRemote(
      { ...project, sharedRelay: undefined },
      `set -eu
cd -P ${shellQuote(root)}
test -d .git || test -f .git
test "$(git rev-parse --show-toplevel)" = "$(pwd -P)"`,
      12000
    )
  ).ok;
}

async function configure(
  project: ProjectInput,
  current: () => boolean,
  server: SharedServer,
  artifact: string,
  members: string[],
  confirm: ConfirmSetup
): Promise<SharedSetupResult> {
  if (!server.permitted && !(await checkNewRepository(project)))
    return {
      ok: false,
      code: 'checkout',
      error: 'Choose the root of a Git checkout accessible to your SSH login.',
    };
  if (!current()) throw new SetupError('Project settings changed. Reopen settings.');
  const install = !server.installed || !server.ready;
  const openTerminal = await confirm({
    host: project.serverAddress,
    install,
    repository: sharedRepository(project),
    members,
    previous: server.members,
  });
  if (!openTerminal || !current()) return { ok: false, error: 'Setup canceled.' };
  const failure = await applySetup(
    project,
    members,
    artifact,
    install,
    server.members,
    current,
    openTerminal
  );
  if (failure) return failure;
  const latest = await inspect(project);
  if (!current() || !accessConfirmed(latest.server, members))
    throw new SetupError('Setup changed the server. Recheck server status before continuing.');
  return { ok: true, server: latest.server };
}

export async function sharedSetup(
  project: ProjectInput,
  current: () => boolean,
  change?: { members: string[]; confirm: ConfirmSetup }
): Promise<SharedSetupResult> {
  try {
    if (change && !validMembers(change.members))
      return { ok: false, code: 'members', error: errors[65] };
    const { server, artifact, invalid } = await inspect(project, change?.members);
    if (!current()) throw new SetupError('Project settings changed. Reopen settings.');
    if (!change) return { ok: true, server };
    if (!server.installed || project.sharedRelay?.host)
      throw new SetupError(
        'This project uses the old system service. Add a new shared project to host it under your SSH login.'
      );
    if (!server.admin) throw new SetupError(errors[77]);
    if (invalid.length)
      return {
        ok: false,
        code: 'members',
        error: `No eligible Linux account found for ${invalid.join(', ')}. Enter existing SSH usernames or remove them to continue.`,
      };
    const members = [...new Set([server.login, ...change.members])];
    if (!validMembers(members))
      return {
        ok: false,
        code: 'members',
        error: 'Add up to 63 teammates alongside your SSH login.',
      };
    return await configure(project, current, server, artifact, members, change.confirm);
  } catch (err) {
    return setupFailure(err);
  }
}

function setupFailure(err: unknown): SharedSetupResult {
  return {
    ok: false,
    code: 'recheck',
    error:
      err instanceof SetupError
        ? err.message
        : 'Could not confirm setup. Check the server again over SSH.',
  };
}
