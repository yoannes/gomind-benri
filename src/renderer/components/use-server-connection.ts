import { useEffect, useState } from 'react';
import type { ProjectSettingsDraft } from '../../shared/assistant';
import type {
  BenriApi,
  ConnectionType,
  ProjectConfig,
  SshConfigHost,
  TailscalePeer,
  TailscaleStatusResult,
} from '../../shared/types';
import {
  findMatchingSshHost,
  findMatchingTailscalePeer,
  isTailscaleAddress,
  tailscaleSshDefaults,
} from './tailscale-matching';

function connectionDraft(initial: ProjectConfig | null, draft?: ProjectSettingsDraft) {
  const port = initial?.sshPort ?? draft?.sshPort;
  return {
    serverAddress: initial?.serverAddress ?? draft?.serverAddress ?? '',
    sshUser: initial?.sshUser ?? draft?.sshUser ?? '',
    sshPort: port ? String(port) : '',
    sshIdentityFile: initial?.sshIdentityFile ?? '',
    useTailscaleSsh: initial?.connectionType === 'tailscale' && !!initial.useTailscaleSsh,
    autoFillNote: '',
  };
}

type Draft = ReturnType<typeof connectionDraft>;
type SshConfig = Awaited<ReturnType<BenriApi['listSshConfigHosts']>>;

function peerDraft(peer: TailscalePeer, host: SshConfigHost | undefined, source?: Draft) {
  const defaults = host && tailscaleSshDefaults(peer, host);
  return {
    serverAddress: peer.dnsName || peer.ips[0] || peer.hostName,
    sshUser: source?.sshUser || defaults?.user || '',
    sshPort: defaults?.port ?? '',
    sshIdentityFile: source?.sshIdentityFile || defaults?.identityFile || '',
    autoFillNote: source
      ? `Matched “${source.serverAddress.trim()}” to ${peer.hostName} on Tailscale.`
      : (defaults?.note ?? ''),
  };
}

function useHostDiscovery(isTailscale: boolean) {
  const [config, setConfig] = useState<SshConfig | null>(null);
  const [status, setStatus] = useState<TailscaleStatusResult | null>(null);

  useEffect(() => {
    if (config) return;
    let canceled = false;
    void window.benri.listSshConfigHosts().then(
      (result) => {
        if (!canceled) setConfig(result);
      },
      () => {
        if (!canceled) setConfig({ hosts: [], error: 'Could not read SSH settings.' });
      }
    );
    return () => {
      canceled = true;
    };
  }, [config]);

  useEffect(() => {
    if (!isTailscale || status) return;
    let canceled = false;
    void window.benri.listTailscalePeers().then(
      (result) => {
        if (!canceled) setStatus(result);
      },
      () => {
        if (!canceled)
          setStatus({
            available: false,
            backendState: null,
            healthWarnings: [],
            peers: [],
            error: 'Could not scan Tailscale machines.',
          });
      }
    );
    return () => {
      canceled = true;
    };
  }, [isTailscale, status]);

  return {
    config,
    status,
    loadSshHosts: () => setConfig(null),
    loadTailscalePeers: () => setStatus(null),
  };
}

function initialServerState(initial: ProjectConfig | null, prefill?: ProjectSettingsDraft) {
  const initialType: ConnectionType = initial?.connectionType ?? prefill?.connectionType ?? 'ssh';
  const base = connectionDraft(initial, prefill);
  return {
    initialType,
    initialSsh: { ...base, useTailscaleSsh: false },
    initialTailscale: initialType === 'tailscale' ? base : null,
    initialPickerOpen: !initial && !prefill?.serverAddress,
  };
}

export function useServerConnection(initial: ProjectConfig | null, prefill?: ProjectSettingsDraft) {
  const [{ initialType, initialSsh, initialTailscale, initialPickerOpen }] = useState(() =>
    initialServerState(initial, prefill)
  );
  const [connectionType, setConnectionType] = useState<ConnectionType>(initialType);
  const isTailscale = connectionType === 'tailscale';
  const [ssh, setSsh] = useState(initialSsh);
  const [tailscale, setTailscale] = useState<Draft | null>(initialTailscale);
  const [pickerOpen, setShowPeers] = useState<boolean | null>(initialPickerOpen);
  const { config, status, loadSshHosts, loadTailscalePeers } = useHostDiscovery(isTailscale);
  const tailscaleStopped = Boolean(status?.backendState && status.backendState !== 'Running');

  // A null draft awaits both scans. Any edit or explicit selection owns the draft from then on.
  useEffect(() => {
    if (!isTailscale || tailscale || !config || !status?.available || tailscaleStopped) return;
    const match = findMatchingTailscalePeer(ssh.serverAddress, config.hosts, status.peers);
    if (!match) return;
    setTailscale({ ...peerDraft(match.peer, match.host, ssh), useTailscaleSsh: false });
  }, [isTailscale, tailscale, config, status, tailscaleStopped, ssh]);

  const draft = isTailscale ? (tailscale ?? connectionDraft(null)) : ssh;
  const { serverAddress } = draft;
  const sshHosts = config?.hosts ?? [];
  const peers = status?.peers ?? [];
  const remotePeers = peers.filter((peer) => !peer.isSelf);
  const matchedSshForAddress = sshHosts.find(
    (host) => host.alias.toLowerCase() === serverAddress.trim().toLowerCase()
  );

  function handleSelectConnectionType(next: ConnectionType) {
    if (next === connectionType) return;
    setConnectionType(next);
    setShowPeers(null);
    if (next === 'tailscale' && !tailscale && isTailscaleAddress(ssh.serverAddress, [])) {
      setTailscale(ssh);
    }
  }

  function updateConnection(changes: Partial<Draft>) {
    const next = { ...draft, autoFillNote: '', ...changes };
    if (isTailscale) {
      setTailscale(next);
    } else {
      setSsh(next);
      setTailscale(null);
    }
  }

  function selectSshHost(host: SshConfigHost) {
    // Clear overrides so ssh inherits the selected config entry.
    setSsh({ ...connectionDraft(null), serverAddress: host.alias });
    setTailscale(null);
    setShowPeers(false);
  }

  function selectTailscalePeer(peer: TailscalePeer) {
    setTailscale({
      ...peerDraft(peer, findMatchingSshHost(peer, sshHosts)),
      useTailscaleSsh: draft.useTailscaleSsh,
    });
    setShowPeers(false);
  }

  return {
    ...draft,
    connectionType,
    isTailscale,
    updateConnection,
    handleSelectConnectionType,
    showPeers: pickerOpen ?? !serverAddress.trim(),
    setShowPeers,
    matchedSshForAddress,
    nonTailscaleAddress:
      isTailscale &&
      !!serverAddress.trim() &&
      !!status &&
      !isTailscaleAddress(serverAddress, peers),
    scanning: !config || (isTailscale && !status),
    hostCount: isTailscale ? remotePeers.length : sshHosts.length,
    loadTailscalePeers,
    loadSshHosts,
    sshHosts,
    sshHostsError: config?.error,
    selectSshHost,
    tailscaleStopped,
    tailscaleState: status?.backendState,
    tailscaleWarnings: status?.healthWarnings ?? [],
    peersError: status && !status.available ? status.error || 'Tailscale CLI unavailable' : null,
    remotePeers,
    peersLoading: !status,
    selfPeer: peers.find((peer) => peer.isSelf),
    selectTailscalePeer,
  };
}
