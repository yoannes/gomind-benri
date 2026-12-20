import type { SharedServer } from '../../src/shared/shared-relay';
import type { ProjectConfig } from '../../src/shared/types';
import { shellQuote } from './ssh';

const binary = 'benri-relay';
const checksum = `${binary}.sha256`;
export const REMOTE_RELAY_DIR = '$HOME/.local/share/benri';
export const REMOTE_RELAY_BIN = `${REMOTE_RELAY_DIR}/${binary}`;
export const REMOTE_RELAY_SHA = `${REMOTE_RELAY_DIR}/${checksum}`;

export function usesPersonalRelay(project: ProjectConfig, projects: ProjectConfig[]) {
  return projects.some(
    (other) =>
      !other.sharedRelay &&
      other.serverAddress.trim().toLowerCase() === project.serverAddress.trim().toLowerCase() &&
      (other.sshPort ?? 22) === (project.sshPort ?? 22) &&
      (other.sshUser?.trim() ?? '') === (project.sshUser?.trim() ?? '')
  );
}

// Run inside the personal SSH login. Stay in the checked directory for removal.
// A detached terminal, agent or Autopilot worker also runs as benri-relay.
const checkFiles = `PATH=/usr/bin:/bin
export PATH
uid=$(id -u) || exit 1
login=$(id -un) || exit 1
[ "$uid" != 0 ] && [ "$login" != benri ] || exit 1
[ -n "$HOME" ] && [ "$HOME" = "$(getent passwd "$uid" | cut -d: -f6)" ] || exit 1
cd -P "$HOME" || exit 1
[ "$(pwd -P)" = "$HOME" ] && [ "$(stat -c %u .)" = "$uid" ] || exit 1
for part in .local share benri; do
  [ ! -L "$part" ] || exit 1
  if [ ! -e "$part" ]; then echo absent; exit 0; fi
  cd -P "./$part" || exit 1
  [ "$(stat -c %u .)" = "$uid" ] || exit 1
done
if [ ! -e ${binary} ] && [ ! -e ${checksum} ] && [ ! -L ${binary} ] && [ ! -L ${checksum} ]; then
  echo absent
  exit 0
fi
for file in ${binary} ${checksum}; do
  [ ! -L "$file" ] && [ -f "$file" ] && [ "$(stat -c %u:%h "$file")" = "$uid:1" ] || exit 1
done
[ -x ${binary} ] && [ "$(stat -c %s ${checksum})" -le 65 ] || exit 1
digest=$(sha256sum ${binary}) || exit 1
digest=\${digest%% *}
[ "$(cat ${checksum})" = "$digest" ] || exit 1
if pgrep -u "$uid" -x ${binary} >/dev/null; then
  echo active
  exit 0
else
  [ "$?" = 1 ] || exit 1
fi`;

export const personalRelayProbe = `personal=$(
${checkFiles}
echo "idle:$uid:$login:$digest"
) || personal=unverified
echo "PERSONAL=$personal"`;

type PersonalRelay =
  | { state: Exclude<SharedServer['personalRelay'], 'idle' | 'required'> }
  | { state: 'idle'; uid: string; login: string; digest: string };

export function parsePersonalRelay(lines: string[]): PersonalRelay {
  const records = lines.filter((line) => line.startsWith('PERSONAL='));
  if (records.length !== 1) return { state: 'unverified' };
  const status = records[0].slice('PERSONAL='.length);
  if (status === 'absent' || status === 'active') return { state: status };
  const match = /^idle:([1-9]\d{0,9}):([a-z_][a-z0-9_.-]{0,31}):([a-f0-9]{64})$/.exec(status);
  if (!match || match[2] === 'benri' || match[2] === 'root') return { state: 'unverified' };
  return { state: 'idle', uid: match[1], login: match[2], digest: match[3] };
}

export function personalRemovalScript(target: Extract<PersonalRelay, { state: 'idle' }>) {
  return `${checkFiles}
[ "$uid:$login:$digest" = ${shellQuote(`${target.uid}:${target.login}:${target.digest}`)} ] || exit 1
rm -- ${binary} ${checksum} || exit 1
[ ! -e ${binary} ] && [ ! -e ${checksum} ] || exit 1
echo removed`;
}
