import type { RelayStatus } from '../shared/types';

export function relayStateBadge(state: RelayStatus['state']) {
  if (state === 'connected') return { label: 'Connected', tone: 'green' };
  if (state === 'error') return { label: 'Error', tone: 'red' };
  if (state === 'disconnected') return { label: 'Disconnected', tone: 'gray' };
  if (state === 'installing') return { label: 'Installing…', tone: 'blue' };
  if (state === 'updating') return { label: 'Updating…', tone: 'blue' };
  if (state === 'reconnecting') return { label: 'Reconnecting…', tone: 'blue' };
  return { label: 'Connecting…', tone: 'blue' };
}

export function needsRelayUpdate(relay?: RelayStatus | null): boolean {
  if (relay?.state !== 'connected') return false;
  if (typeof relay.updateAvailable === 'boolean') return relay.updateAvailable;
  const versionMismatch =
    Boolean(relay.bundledVersion) &&
    Boolean(relay.version) &&
    relay.version !== relay.bundledVersion;
  const hashMismatch =
    Boolean(relay.bundledSha256Short) && relay.sha256Short !== relay.bundledSha256Short;
  const missingSandbox = relay.os === 'Linux' && relay.agentSandbox !== 'bubblewrap';
  return versionMismatch || hashMismatch || missingSandbox || !relay.mcpLogin || !relay.jobs;
}

export function relayUpdateDetail(relay: RelayStatus): string {
  if (relay.bundledVersion && relay.version && relay.version !== relay.bundledVersion) {
    return ` (running v${relay.version}, bundled v${relay.bundledVersion})`;
  }
  if (
    relay.bundledSha256Short &&
    relay.sha256Short &&
    relay.sha256Short !== relay.bundledSha256Short
  ) {
    return ` (running ${relay.sha256Short}, bundled ${relay.bundledSha256Short})`;
  }
  return '';
}

export function relayUpdateTarget(relay: RelayStatus): string | null {
  if (relay.bundledVersion && relay.version && relay.version !== relay.bundledVersion) {
    return `v${relay.bundledVersion}`;
  }
  if (
    relay.bundledSha256Short &&
    relay.sha256Short &&
    relay.sha256Short !== relay.bundledSha256Short
  ) {
    return relay.bundledSha256Short;
  }
  return null;
}

export function relayUpdateLabel(relay: RelayStatus): string {
  if (relay.bundledVersion && relay.version && relay.version !== relay.bundledVersion) {
    return `Relay update available (v${relay.version} → v${relay.bundledVersion})`;
  }
  if (
    relay.bundledSha256Short &&
    relay.sha256Short &&
    relay.sha256Short !== relay.bundledSha256Short
  ) {
    return `Relay update available (${relay.sha256Short} → ${relay.bundledSha256Short})`;
  }
  return 'Relay update available';
}
