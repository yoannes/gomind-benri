import type { ProjectConfig } from './types';

// Compare locally or hash for storage. Never write the host and path details to a preference key.
export function projectTarget(project: ProjectConfig) {
  return JSON.stringify([
    project.connectionType,
    project.serverAddress,
    project.sshUser,
    project.sshPort,
    project.sshIdentityFile,
    project.useTailscaleSsh,
    project.repositoryPath,
    project.orcaMode,
    project.orcaEnvironment,
    project.orcaRepoId,
    project.orcaRepoPath,
    project.orcaBinaryPath,
    Boolean(project.sharedRelay),
    project.gomind?.mcpUrl,
  ]);
}
