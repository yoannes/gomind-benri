import { basename } from 'node:path/posix';
import { hasControlCharacters } from '../../src/shared/control-characters';
import {
  type SharedConnection,
  type SharedDiscovery,
  type SharedRepositoryOption,
  validMembers,
  validSharedHost,
  validSharedPath,
  validSharedProfile,
} from '../../src/shared/shared-relay';
import type { ProjectInput } from '../../src/shared/types';
import { DEFAULT_POLL_INTERVAL_SEC } from '../../src/shared/types';
import { hostCommand } from './host-command';
import { listOrcaRepos } from './orca';
import { execLocal, execRemote } from './ssh';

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
// accept a command, executable, shared profile or local Orca mode from it.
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

async function findRepositories(project: ProjectInput, repos: Map<string, SharedRepositoryOption>) {
  const [git, orca] = await Promise.all([execRemote(project, scan, 9000), listOrcaRepos(project)]);
  for (const repo of orca.repos.slice(0, 200)) {
    const path = rootPath(repo.path);
    if (!path || repo.kind !== 'git' || repos.has(path)) continue;
    const name = repo.displayName;
    repos.set(path, {
      path,
      name: name.length <= 200 && !hasControlCharacters(name) ? name : basename(path),
      source: 'orca',
    });
  }
  const paths = git.ok ? git.stdout.split('\0') : [];
  const complete = paths.pop() === '' && paths.at(-1) === 'DONE';
  for (const value of paths.slice(0, 200)) {
    const path = rootPath(value);
    if (path && !repos.has(path)) repos.set(path, { path, name: basename(path), source: 'git' });
  }
  return !complete || orca.repos.length > 200;
}

export async function discoverSharedProjects(value: unknown): Promise<SharedDiscovery> {
  const project = sharedConnection(value);
  if (!project)
    return { ok: false, error: 'Check your SSH host, personal username, port and key path.' };
  try {
    const result = await execRemote(project, hostCommand({}), 10000);
    if (result.exitCode === 64)
      return { ok: false, error: 'Choose a Linux server with Python 3 installed.' };
    if (result.exitCode === 77) return { ok: false, error: 'Use your personal SSH login.' };
    const list = result.ok && parseSharedRegistry(result.stdout);
    if (!list)
      return {
        ok: false,
        error: 'Could not read shared projects. Check your SSH connection and server setup.',
      };
    const repos = new Map<string, SharedRepositoryOption>();
    for (const path of list.paths)
      repos.set(path, { path, name: basename(path), source: 'shared' });
    const partial = list.canManage && (await findRepositories(project, repos));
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
