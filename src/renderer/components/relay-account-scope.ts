interface RelayAccountTarget {
  serverAddress: string;
  sshUser?: string;
  sshPort?: number;
  sharedRelay?: unknown;
  repositoryPath?: string;
}

function normalizePort(port?: number): number {
  return typeof port === 'number' && Number.isFinite(port) && port > 0 ? Math.round(port) : 22;
}

function normalizeRepository(path?: string): string {
  return (path ?? '').trim().replace(/\/+$/, '');
}

export function sameRelayAccountScope(a: RelayAccountTarget, b: RelayAccountTarget): boolean {
  const shared = Boolean(a.sharedRelay);
  return (
    shared === Boolean(b.sharedRelay) &&
    a.serverAddress.trim().toLowerCase() === b.serverAddress.trim().toLowerCase() &&
    (a.sshUser?.trim() ?? '') === (b.sshUser?.trim() ?? '') &&
    normalizePort(a.sshPort) === normalizePort(b.sshPort) &&
    (!shared || normalizeRepository(a.repositoryPath) === normalizeRepository(b.repositoryPath))
  );
}
