import type { ProjectInput, RelayStatus } from '../../src/shared/types';
import { hostCommand } from './host-command';
import { describeSharedDiscoveryFailure } from './shared-discovery';
import { sharedBinary, sharedBridge, sharedRepository, sharedSocket } from './ssh';

// Keep the SSH login alive between resuming a listener and attaching to it.
// The probe runs in a subshell because it execs Python. Only the validated
// bridge may read the desktop's command stream.
export function sharedRelayCommand(project: ProjectInput): string {
  const host = project.sharedRelay?.host;
  const check = host
    ? hostCommand({ host, repository: sharedRepository(project), resume: true })
    : `test -x ${sharedBinary} && test -S ${sharedSocket} || exit 79`;
  return `(
${check}
) </dev/null || exit $?
${sharedBridge(project)}`;
}

export function sharedRelayFailure(
  project: ProjectInput,
  exitCode: number | null,
  stderr: string
): { sharedFailure: NonNullable<RelayStatus['sharedFailure']>; error: string } {
  switch (exitCode) {
    case 76:
      return {
        sharedFailure: 'access',
        error: 'The shared host changed. Verify the host in Team access.',
      };
    case 77:
      return {
        sharedFailure: 'access',
        error: 'Shared project access denied. Check your SSH login and Team access.',
      };
    case 78:
      return {
        sharedFailure: 'access',
        error: 'The host could not verify the shared project files. Check Team access.',
      };
    case 64:
    case 255:
      return {
        sharedFailure: 'ssh',
        error: describeSharedDiscoveryFailure(
          { ok: false, exitCode, stderr, error: null },
          project
        ),
      };
    case 79:
    case 125:
    case 126:
    case 127:
      if (!project.sharedRelay?.host) {
        return {
          sharedFailure: 'relay',
          error: 'The shared system relay is unavailable. Contact the server administrator.',
        };
      }
      return {
        sharedFailure: 'relay',
        error:
          exitCode === 79
            ? 'The shared relay is missing or offline. The host can reopen the project or repair the relay in Server settings.'
            : 'The shared relay could not open a session. The host can repair it in Server settings.',
      };
    default:
      return {
        sharedFailure: 'relay',
        error: 'The shared relay connection closed unexpectedly.',
      };
  }
}
