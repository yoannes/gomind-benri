import { basename } from 'node:path/posix';
import { hasControlCharacters } from '../../src/shared/control-characters';
import {
  type SharedConnection,
  type SharedDiscovery,
  type SharedHost,
  type SharedRepositoryOption,
  validMembers,
  validSharedHost,
  validSharedPath,
  validSharedProfile,
} from '../../src/shared/shared-relay';
import type { ProjectInput } from '../../src/shared/types';
import { DEFAULT_POLL_INTERVAL_SEC } from '../../src/shared/types';
import { hostCommand } from './host-command';
import { type ExecResult, execLocal, execRemote } from './ssh';

export async function localGitIdentity() {
  const [name, email] = await Promise.all(
    ['user.name', 'user.email'].map((key) =>
      execLocal('git', ['config', '--global', '--get', key], 3000)
    )
  );
  if (!name.ok || !email.ok) return null;
  const identity = { gitName: name.stdout.trim(), gitEmail: email.stdout.trim() };
  return validSharedProfile({ ...identity, editor: '', timezone: '' }) ? identity : null;
}

function validPort(port: unknown) {
  return (
    port === undefined ||
    (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535)
  );
}

function validIdentity(path: unknown) {
  return (
    path === undefined ||
    (typeof path === 'string' &&
      path.length <= 4096 &&
      !hasControlCharacters(path) &&
      /^(?:\/|~\/)/.test(path))
  );
}

// Drafts have no stored ID. Rebuild only the personal SSH connection. Never
// accept a command, executable, or shared profile from it.
export function sharedConnection(value: unknown): ProjectInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { connectionType, serverAddress, sshUser, sshPort, sshIdentityFile, useTailscaleSsh } =
    value as Partial<SharedConnection>;
  if (connectionType !== 'ssh' && connectionType !== 'tailscale') return null;
  if (
    typeof serverAddress !== 'string' ||
    !/^[a-zA-Z0-9_[\]:][a-zA-Z0-9_.%[\]:-]{0,254}$/.test(serverAddress)
  )
    return null;
  if (sshUser !== undefined && !validMembers([sshUser])) return null;
  if (!validPort(sshPort) || !validIdentity(sshIdentityFile)) return null;
  if (useTailscaleSsh !== undefined && typeof useTailscaleSsh !== 'boolean') return null;
  return {
    connectionType,
    serverAddress,
    sshUser,
    sshPort,
    sshIdentityFile,
    useTailscaleSsh,
    name: serverAddress,
    pollIntervalSec: DEFAULT_POLL_INTERVAL_SEC,
  };
}

// Limit discovery to common project folders and skip hidden and build directories.
// NUL framing keeps a filename containing a newline from adding another row.
const scan = `{
  set -- "$HOME"
  for root in /srv /opt /*/git; do if [ -d "$root" ]; then set -- "$@" "$root"; fi; done
  if timeout 5 find "$@" -maxdepth 6 -type d -name .git -printf '%h\\0' -prune -o -type d \\( -name '.*' -o -name node_modules -o -name target -o -name vendor \\) -prune 2>/dev/null; then
    printf 'DONE\\0'
  fi
} | head -z -n 201`;

function rootPath(value: string) {
  return value === value.trim() && validSharedPath({ repositoryPath: value })
    ? value.replace(/\/+$/, '')
    : null;
}

function grantRows(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 64 &&
    value.every((row) => {
      if (typeof row !== 'string') return false;
      const [id, login] = row.split(' ');
      return `${Number(id)} ${login}` === row && validSharedHost({ uid: Number(id), login });
    })
  );
}

export function parseSharedRegistry(stdout: string) {
  try {
    const record: unknown = JSON.parse(stdout);
    if (!record || typeof record !== 'object') return null;
    const { login, host, paths, ready, arch, members, requested } = record as Record<
      string,
      unknown
    >;
    if (
      typeof login !== 'string' ||
      !validMembers([login]) ||
      !validSharedHost(host) ||
      !Array.isArray(paths) ||
      paths.length > 512 ||
      !paths.every((path) => typeof path === 'string' && rootPath(path) === path) ||
      typeof ready !== 'boolean' ||
      typeof arch !== 'string' ||
      !grantRows(members) ||
      !grantRows(requested)
    )
      return null;
    return {
      login,
      host,
      canManage: login === host.login,
      paths: paths as string[],
      ready,
      arch,
      members,
      requested,
    };
  } catch {
    return null;
  }
}

export function parseSharedTeammates(stdout: string, host: SharedHost, repository: string) {
  const registry = parseSharedRegistry(stdout);
  if (
    !registry?.canManage ||
    registry.host.uid !== host.uid ||
    registry.host.login !== host.login ||
    !registry.paths.includes(repository) ||
    !registry.members.includes(`${host.uid} ${host.login}`)
  )
    return null;

  const teammates = new Set<string>();
  for (const row of registry.members) {
    const [uid, login] = row.split(' ');
    if (Number(uid) !== host.uid && login !== host.login) teammates.add(login);
  }
  return [...teammates];
}

export async function readSharedTeammates(
  connection: unknown,
  host: unknown,
  repository: unknown,
  signal: AbortSignal
) {
  const project = sharedConnection(connection);
  if (
    !project ||
    !validSharedHost(host) ||
    typeof repository !== 'string' ||
    rootPath(repository) !== repository
  )
    return null;

  // Use the personal login and the registry's read-only lookup, even if the relay is offline.
  const command = hostCommand({ host, login: host.login, repository });
  const result = await execRemote(project, command, 10000, signal);
  return result.ok ? parseSharedTeammates(result.stdout, host, repository) : null;
}

async function findRepositories(
  project: ProjectInput,
  repos: Map<string, SharedRepositoryOption>,
  signal: AbortSignal
) {
  const git = await execRemote(project, scan, 9000, signal);
  const paths = git.ok ? git.stdout.split('\0') : [];
  const complete = paths.pop() === '' && paths.at(-1) === 'DONE';
  for (const value of paths.slice(0, 200)) {
    const path = rootPath(value);
    if (path && !repos.has(path)) repos.set(path, { path, name: basename(path), source: 'git' });
  }
  return !complete;
}

const SSH_FAILURE_PATTERNS: ReadonlyArray<
  readonly [RegExp, (project: Pick<ProjectInput, 'connectionType' | 'sshPort'>) => string]
> = [
  [/timed out/i, () => 'SSH connection timed out. Check the server address, port and network.'],
  [
    /connection refused/i,
    (project) =>
      project.sshPort && project.sshPort !== 22
        ? `SSH connection was refused on port ${project.sshPort}. Check the port or clear it to use port 22.`
        : 'SSH connection was refused. Check that SSH is running on the server and the port is correct.',
  ],
  [
    /could not resolve hostname|nodename nor servname|name or service not known/i,
    (project) =>
      project.connectionType === 'tailscale'
        ? 'Could not resolve the Tailscale address. Check that Tailscale is connected or try the Tailscale IP.'
        : 'Could not resolve the server address. Check the hostname or IP address.',
  ],
  [
    /permission denied|too many authentication failures/i,
    () => 'SSH authentication failed. Check your username, identity key and SSH agent.',
  ],
  [
    /host key verification failed|remote host identification has changed/i,
    () => 'SSH host key verification failed. Check ~/.ssh/known_hosts for this server.',
  ],
  [
    /no route to host|network is unreachable/i,
    () => 'Server is unreachable on the network. Check your connection or Tailscale status.',
  ],
];

export function describeSharedDiscoveryFailure(
  result: Pick<ExecResult, 'ok' | 'exitCode' | 'stderr' | 'error'>,
  project: Pick<ProjectInput, 'connectionType' | 'useTailscaleSsh' | 'sshPort'>
): string {
  if (result.exitCode === 64) return 'Choose a Linux server with Python 3 installed.';
  if (result.exitCode === 77) return 'Use your personal SSH login.';
  if (result.ok) {
    return 'Could not read shared projects. Check your SSH connection and server setup.';
  }
  if (project.connectionType === 'tailscale' && project.useTailscaleSsh) {
    return 'Tailscale SSH failed. Check that Tailscale is connected and tailscale set --ssh is enabled on the server, or turn off Use Tailscale SSH.';
  }
  const detail = `${result.stderr}\n${result.error ?? ''}`;
  const matched = SSH_FAILURE_PATTERNS.find(([pattern]) => pattern.test(detail));
  if (matched) return matched[1](project);
  return 'Could not read shared projects. Check your SSH connection and server setup.';
}

export async function discoverSharedProjects(
  value: unknown,
  scope: 'shared' | 'all',
  signal: AbortSignal
): Promise<SharedDiscovery> {
  const project = sharedConnection(value);
  if (!project)
    return { ok: false, error: 'Check your SSH host, personal username, port and key path.' };
  try {
    const result = await execRemote(project, hostCommand({}), 10000, signal);
    const list = result.ok && parseSharedRegistry(result.stdout);
    if (!list) return { ok: false, error: describeSharedDiscoveryFailure(result, project) };
    const repos = new Map<string, SharedRepositoryOption>();
    for (const path of list.paths)
      repos.set(path, { path, name: basename(path), source: 'shared' });
    // Testing a connection only reads grants. Folder scans require explicit team setup.
    const partial =
      scope === 'all' && list.canManage && (await findRepositories(project, repos, signal));
    return {
      ok: true,
      login: list.login,
      host: list.host,
      canManage: list.canManage,
      repositories: [...repos.values()],
      partial,
    };
  } catch {
    return {
      ok: false,
      error: 'Could not search this server. Check your SSH connection and try again.',
    };
  }
}
