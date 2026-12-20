import {
  type SharedHost,
  type SharedSetupResult,
  validMembers,
  validSharedHost,
} from '../../src/shared/shared-relay';
import type { ProjectInput } from '../../src/shared/types';
import { hostCommand } from './host-command';
import { loadRelayBinary, mapRemotePlatformToArtifact } from './relay-manager';
import { parseSharedRegistry, sharedConnection } from './shared-discovery';
import { execRemote, execRemoteWithStdin, sharedRepository, shellQuote } from './ssh';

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
