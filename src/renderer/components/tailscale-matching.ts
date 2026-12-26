import type { SshConfigHost, TailscalePeer } from '../../shared/types';

const TAILSCALE_IPV4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/;
const TAILSCALE_IPV6 = /^fd7a:115c:a1e0:/i;

function normalizeHost(value: string): string {
  return value.trim().replace(/\.$/, '').toLowerCase();
}

export function matchesTailscalePeer(peer: TailscalePeer, address: string): boolean {
  const normalized = normalizeHost(address);
  if (!normalized) return false;
  return [peer.dnsName, peer.hostName, ...peer.ips].some(
    (token) => normalizeHost(token) === normalized
  );
}

export function isTailscaleAddress(address: string, peers: TailscalePeer[]): boolean {
  const normalized = normalizeHost(address);
  if (!normalized) return false;
  if (
    normalized.endsWith('.ts.net') ||
    TAILSCALE_IPV4.test(normalized) ||
    TAILSCALE_IPV6.test(normalized)
  ) {
    return true;
  }
  return peers.some((peer) => matchesTailscalePeer(peer, normalized));
}

function matchesHostLabel(peer: TailscalePeer, host: SshConfigHost): boolean {
  const name = normalizeHost(peer.hostName);
  const alias = normalizeHost(host.alias);
  const target = normalizeHost(host.hostName);
  if (isTailscaleAddress(target, [])) return false;
  return (
    (alias.length >= 3 && (name.endsWith(`-${alias}`) || name.startsWith(`${alias}-`))) ||
    (name.length >= 3 && target.startsWith(`${name}.`))
  );
}

export function findMatchingSshHost(peer: TailscalePeer, hosts: SshConfigHost[]) {
  return (
    hosts.find((host) => matchesTailscalePeer(peer, host.hostName)) ??
    hosts.find((host) => matchesTailscalePeer(peer, host.alias)) ??
    hosts.find((host) => matchesHostLabel(peer, host))
  );
}

export function findMatchingTailscalePeer(
  address: string,
  hosts: SshConfigHost[],
  peers: TailscalePeer[]
) {
  const alias = normalizeHost(address);
  if (!alias) return null;
  const host = hosts.find((candidate) => normalizeHost(candidate.alias) === alias);
  const remote = peers.filter((peer) => !peer.isSelf);
  // A configured destination takes precedence over a similar machine name.
  if (host) {
    const targets = remote.filter((peer) => matchesTailscalePeer(peer, host.hostName));
    if (targets.length === 1) return { peer: targets[0], host };
    if (targets.length || isTailscaleAddress(host.hostName, [])) return null;
  }
  const exact = remote.filter((peer) => matchesTailscalePeer(peer, alias));
  const matches =
    exact.length || !host ? exact : remote.filter((peer) => matchesHostLabel(peer, host));
  if (matches.length !== 1) return null;
  const peer = matches[0];
  return { peer, host: host ?? findMatchingSshHost(peer, hosts) };
}

export function tailscaleSshDefaults(peer: TailscalePeer, host: SshConfigHost) {
  const peerAddresses = new Set([peer.dnsName, ...peer.ips].map(normalizeHost).filter(Boolean));
  const hostName = normalizeHost(host.hostName);
  const usePort = Boolean(host.port && host.port !== 22 && peerAddresses.has(hostName));
  return {
    user: host.user ?? '',
    port: usePort ? String(host.port) : '',
    identityFile: host.identityFile ?? '',
    note: `Auto-filled SSH settings from ~/.ssh/config "${host.alias}" (${host.user ?? 'default user'}${usePort ? `, port ${host.port}` : ''})`,
  };
}
