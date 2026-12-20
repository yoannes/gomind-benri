import {
  type SharedProjectRequest,
  type SharedSetupResult,
  validMembers,
  validSharedPath,
  validSharedProfile,
} from '../../src/shared/shared-relay';
import { type ConfirmHost, hostSetup } from './host-setup';
import { sharedConnection } from './shared-discovery';

function draft(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const { connection, repository, action, profile, teammates } =
    value as Partial<SharedProjectRequest>;
  const login = sharedConnection(connection);
  if (
    !login ||
    !repository ||
    !validSharedPath({ repositoryPath: repository }) ||
    !validSharedProfile(profile)
  )
    return null;
  if (action !== 'setup' && action !== 'join') return null;
  return {
    project: { ...login, repositoryPath: repository, sharedRelay: profile },
    action,
    teammates,
  } as const;
}

export async function prepareSharedProject(
  value: unknown,
  current: () => boolean,
  confirm: ConfirmHost
): Promise<SharedSetupResult> {
  const request = draft(value);
  if (!request) return { ok: false, error: 'Check the server, Git identity and repository.' };
  const { project, teammates, action } = request;
  if (!validMembers(teammates) || (action === 'join' && teammates.length))
    return {
      ok: false,
      code: 'members',
      error: 'Use existing Linux usernames separated by commas. Exclude root and benri.',
    };
  return hostSetup(project, current, { action, members: teammates, confirm });
}
