import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TailscalePeer, TailscaleStatusResult } from '../../src/shared/types';
import { execLocal } from './local-command';

interface RawTailscaleNode {
  ID?: string;
  HostName?: string;
  DNSName?: string;
  TailscaleIPs?: string[];
  OS?: string;
  Online?: boolean;
  Active?: boolean;
}

interface RawTailscaleStatus {
  BackendState?: string;
  Health?: string[];
  Self?: RawTailscaleNode;
  Peer?: Record<string, RawTailscaleNode> | null;
}

let cachedRunningTailscaleBin: string | null = null;

function installedApps(appsDir: string): string[] {
  try {
    return fs
      .readdirSync(appsDir)
      .filter((name) => /^Tailscale.*\.app$/i.test(name))
      .sort()
      .map((name) => path.join(appsDir, name, 'Contents', 'MacOS', 'Tailscale'))
      .filter((binary) => fs.existsSync(binary));
  } catch {
    return [];
  }
}

function getTailscaleBinaryCandidates(): string[] {
  const candidates: string[] = [];

  if (process.platform === 'darwin') {
    const appDirs = ['/Applications', path.join(os.homedir(), 'Applications')];
    candidates.push(...appDirs.flatMap(installedApps));

    for (const cliPath of ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']) {
      try {
        if (fs.existsSync(cliPath)) {
          candidates.push(cliPath);
        }
      } catch {
        // ignore fs errors
      }
    }
  }

  candidates.push('tailscale');
  return Array.from(new Set(candidates));
}

export function getResolvedTailscaleBinary(): string {
  return cachedRunningTailscaleBin ?? 'tailscale';
}

export async function ensureRunningTailscaleBinary(): Promise<string> {
  if (cachedRunningTailscaleBin) return cachedRunningTailscaleBin;
  await listTailscalePeers();
  return getResolvedTailscaleBinary();
}

export function parseTailscaleStatusJson(raw: string): {
  backendState: string | null;
  healthWarnings: string[];
  peers: TailscalePeer[];
} {
  const parsed = JSON.parse(raw) as RawTailscaleStatus;
  const backendState = typeof parsed.BackendState === 'string' ? parsed.BackendState : null;
  const healthWarnings = Array.isArray(parsed.Health)
    ? parsed.Health.filter((h): h is string => typeof h === 'string' && h.trim() !== '')
    : [];
  const isRunning = backendState === null || backendState === 'Running';
  const peers: TailscalePeer[] = [];

  const toPeer = (node: RawTailscaleNode, isSelf: boolean, fallbackId: string): TailscalePeer => ({
    id: node.ID ?? fallbackId,
    hostName: node.HostName ?? fallbackId,
    dnsName: (node.DNSName ?? '').replace(/\.$/, ''),
    ips: Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs : [],
    os: node.OS ?? 'unknown',
    online: isSelf ? isRunning && (node.Online ?? true) : Boolean(node.Online),
    active: Boolean(node.Active),
    isSelf,
  });

  if (parsed.Self) {
    peers.push(toPeer(parsed.Self, true, 'self'));
  }

  if (parsed.Peer && typeof parsed.Peer === 'object') {
    for (const [key, node] of Object.entries(parsed.Peer)) {
      peers.push(toPeer(node, false, key));
    }
  }

  peers.sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? 1 : -1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostName.localeCompare(b.hostName);
  });

  return { backendState, healthWarnings, peers };
}

export function formatTailscaleOutputError(stdout: string, err: unknown): string {
  const trimmed = stdout.trim();
  if (trimmed && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    const singleLine = trimmed.replace(/\s+/g, ' ');
    return singleLine.length > 240 ? `${singleLine.slice(0, 237)}...` : singleLine;
  }
  return `Failed to parse tailscale status: ${err instanceof Error ? err.message : String(err)}`;
}

export async function listTailscalePeers(): Promise<TailscaleStatusResult> {
  const candidates = getTailscaleBinaryCandidates();

  const attempts = await Promise.all(
    candidates.map(async (bin) => {
      const res = await execLocal(bin, ['status', '--json'], 8000);
      if (!res.ok || !res.stdout.trim()) {
        const detail =
          res.stderr.trim() || res.stdout.trim() || res.error || 'Tailscale CLI unavailable';
        return { bin, ok: false as const, error: detail };
      }
      try {
        const parsed = parseTailscaleStatusJson(res.stdout);
        return { bin, ok: true as const, parsed };
      } catch (err) {
        return {
          bin,
          ok: false as const,
          error: formatTailscaleOutputError(res.stdout, err),
        };
      }
    })
  );

  const successful = attempts.filter(
    (a): a is { bin: string; ok: true; parsed: ReturnType<typeof parseTailscaleStatusJson> } => a.ok
  );

  if (successful.length === 0) {
    const bestError =
      attempts.find((a) => !a.ok && !/ENOENT/i.test(a.error))?.error ??
      attempts[0]?.error ??
      'Tailscale CLI not available';
    return {
      available: false,
      backendState: null,
      healthWarnings: [],
      peers: [],
      error: bestError,
    };
  }

  // Prefer an install that is Running (and has remote peers if multiple are Running)
  const best =
    successful.find(
      (a) => a.parsed.backendState === 'Running' && a.parsed.peers.some((p) => !p.isSelf)
    ) ??
    successful.find((a) => a.parsed.backendState === 'Running') ??
    successful[0];

  if (best.parsed.backendState === 'Running') {
    cachedRunningTailscaleBin = best.bin;
  }

  return {
    available: true,
    backendState: best.parsed.backendState,
    healthWarnings: best.parsed.healthWarnings,
    peers: best.parsed.peers,
    error: null,
  };
}
