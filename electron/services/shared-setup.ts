import { createHash } from 'node:crypto';
import type {
  PersonalCleanupResult,
  SharedServer,
  SharedSetupResult,
} from '../../src/shared/shared-relay';
import type { ProjectConfig } from '../../src/shared/types';
import { parsePersonalRelay, personalRelayProbe, personalRemovalScript } from './personal-relay';
import { loadRelayBinary, mapRemotePlatformToArtifact } from './relay-manager';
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

function policy(project: ProjectConfig) {
  return `${config}/projects/${createHash('sha256').update(sharedRepository(project)).digest('hex')}`;
}

function personal(project: ProjectConfig) {
  return { ...project, sharedRelay: undefined };
}

const login = /^[a-z_][a-z0-9_.-]{0,31}$/;
export function validMembers(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 64 &&
    value.every((v) => typeof v === 'string' && login.test(v) && v !== 'root' && v !== 'benri')
  );
}

function probe(project: ProjectConfig) {
  const file = policy(project);
  return `set -eu
[ "$(uname -s)" = Linux ] && [ -d /run/systemd/system ] || exit 64
uid=$(id -u)
echo "ARCH=$(uname -m)"
if [ -e ${config}/admin ]; then
  echo installed
  if [ "$(cat ${config}/admin)" = "$uid" ]; then
    echo admin
    if [ -f ${file} ]; then tail -n +2 ${file} | cut -d' ' -f2 | sed 's/^/MEMBER=/'; fi
  fi
  if [ -f ${file} ] && grep -q "^$uid " ${file}; then echo permitted; fi
  if [ -S ${sharedSocket} ] && [ -x ${sharedBinary} ] && systemctl is-active --quiet ${service}.service; then echo ready; fi
else
  echo absent
fi
${personalRelayProbe}`;
}

async function inspect(project: ProjectConfig) {
  const res = await execRemote(personal(project), probe(project), 12000);
  if (res.exitCode === 64) throw new Error('Shared mode requires a Linux server running systemd.');
  const lines = res.stdout.split(/\r?\n/);
  const arch = lines.find((line) => line.startsWith('ARCH='))?.slice(5);
  const artifact = mapRemotePlatformToArtifact('Linux', arch ?? '');
  if (!res.ok || !artifact || !(lines.includes('installed') || lines.includes('absent')))
    throw new Error(
      'Could not check the shared relay. Check your SSH connection and server platform.'
    );
  const members = lines.filter((line) => line.startsWith('MEMBER=')).map((line) => line.slice(7));
  if (!validMembers(members)) throw new Error('The server member list needs repair.');
  const installation = parsePersonalRelay(lines);
  const server: SharedServer = {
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
test -w "$(git rev-parse --git-common-dir)"`,
      12000
    );
    server.checkoutReady = checkout.ok;
  }
  return { server, artifact, installation };
}

export async function cleanupPersonalRelay(
  project: ProjectConfig,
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
printf '%s\\n' ${shellQuote(socketUnit)} > /etc/systemd/system/${service}.socket
printf '%s\\n' ${shellQuote(serviceUnit)} > /etc/systemd/system/${service}.service
systemctl daemon-reload
systemctl enable --now ${service}.socket ${service}.service`;
}

function setupScript(project: ProjectConfig, members: string[], hash: string | null) {
  const file = policy(project);
  const script = `set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022
exec 9>/run/benri-shared.lock
flock -w 10 9
uid="$SUDO_UID"
admin=$(id -nu "$uid")
printf '%s\\n' "$admin" | grep -Eq '^[a-z_][a-z0-9_.-]{0,31}$' || exit 65
[ "$uid" != 0 ] && [ "$admin" != benri ] || exit 77
if [ -f ${config}/admin ] && [ "$(cat ${config}/admin)" != "$uid" ]; then exit 77; fi
set -- "$admin" ${members.map(shellQuote).join(' ')}
[ "$(printf '%s\\n' "$@" | sort -u | wc -l)" -le 64 ] || exit 65
for user do
  n=$(id -u -- "$user") || exit 65
  [ "$n" != 0 ] && [ "$user" != benri ] || exit 65
done
${hash ? installScript(hash) : ''}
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
old=""
if [ -f ${file} ]; then old=$(tail -n +2 ${file} | cut -d' ' -f2); fi
mv "$policy" ${file}
for user in $old; do
  if ! awk 'FNR>1 && $2==name { found=1 } END {exit !found}' name="$user" ${config}/projects/*; then
    gpasswd -d "$user" benri-access >/dev/null
  fi
done
systemctl is-active --quiet ${service}.service`;
  return `exec sudo -n -- /bin/sh -c ${shellQuote(script)}`;
}

type Confirm = (info: {
  install: boolean;
  repository: string;
  members: string[];
  previous: string[];
}) => Promise<boolean>;

const errors: Record<number, string> = {
  65: 'Check the Linux usernames. Each teammate needs an existing SSH account.',
  73: 'An existing account, directory or service conflicts with Benri. No migration was attempted.',
  74: 'The uploaded relay did not pass its checksum check.',
  77: 'Only the original SSH administrator can change shared access.',
};

async function applySetup(
  project: ProjectConfig,
  change: { members: string[] },
  artifact: string,
  install: boolean
) {
  const binary = install ? loadRelayBinary(artifact) : null;
  const command = setupScript(project, change.members, binary?.sha256 ?? null);
  const result = await execRemoteWithStdin(personal(project), command, binary?.buffer ?? '', 60000);
  if (!result.ok)
    throw new Error(
      errors[result.exitCode ?? -1] ??
        'Setup was not confirmed. Check server status, systemd and non-interactive sudo access before retrying.'
    );
}

export async function sharedSetup(
  project: ProjectConfig,
  current: () => boolean,
  change?: { members: string[]; confirm: Confirm }
): Promise<SharedSetupResult> {
  try {
    const { server, artifact } = await inspect(project);
    if (!current()) throw new Error('Project settings changed. Reopen settings.');
    if (!change) return { ok: true, server };
    if (!validMembers(change.members)) throw new Error(errors[65]);
    if (server.installed && !server.admin) throw new Error(errors[77]);
    const install = !server.installed || !server.ready;
    const confirmed = await change.confirm({
      install,
      repository: sharedRepository(project),
      members: change.members,
      previous: server.members,
    });
    if (!confirmed || !current()) return { ok: false, error: 'Setup canceled.' };
    await applySetup(project, change, artifact, install);
    const latest = await inspect(project);
    if (!latest.server.ready || !latest.server.permitted || !current())
      throw new Error('Setup changed the server. Recheck server status before continuing.');
    return { ok: true, server: latest.server };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Shared server unavailable.' };
  }
}
