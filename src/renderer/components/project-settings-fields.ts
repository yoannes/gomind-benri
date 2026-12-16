import { useState } from 'react';
import type {
  ConnectionType,
  OrcaMode,
  ProjectConfig,
  SshConfigHost,
  TailscalePeer,
} from '../../shared/types';
export function useProjectFields(initial: ProjectConfig | null) {
  const [name, setName] = useState(initial?.name ?? '');
  const [connectionType, setConnectionType] = useState<ConnectionType>(
    initial?.connectionType ?? 'ssh'
  );
  const [serverAddress, setServerAddress] = useState(initial?.serverAddress ?? '');
  const [sshUser, setSshUser] = useState(initial?.sshUser ?? '');
  const [sshPort, setSshPort] = useState(initial?.sshPort ? String(initial.sshPort) : '');
  const [sshIdentityFile, setSshIdentityFile] = useState(initial?.sshIdentityFile ?? '');
  const [useTailscaleSsh, setUseTailscaleSsh] = useState(Boolean(initial?.useTailscaleSsh));
  const [direct, setDirect] = useState(!initial || Boolean(initial.repositoryPath));
  const [repositoryPath, setRepositoryPath] = useState(
    initial?.repositoryPath ?? initial?.orcaRepoPath ?? ''
  );
  const [orcaMode, setOrcaMode] = useState<OrcaMode>(initial?.orcaMode ?? 'remote-ssh');
  const [orcaBinaryPath, setOrcaBinaryPath] = useState(initial?.orcaBinaryPath ?? '');
  const [orcaEnvironment, setOrcaEnvironment] = useState(initial?.orcaEnvironment ?? '');
  const [orcaRepoId, setOrcaRepoId] = useState(initial?.orcaRepoId ?? '');
  const [orcaRepoName, setOrcaRepoName] = useState(initial?.orcaRepoName ?? '');
  const [orcaRepoPath, setOrcaRepoPath] = useState(initial?.orcaRepoPath ?? '');
  const [pollIntervalSec, setPollIntervalSec] = useState(String(initial?.pollIntervalSec ?? 5));

  return {
    connectionType,
    orcaRepoPath,
    serverAddress,
    name,
    setName,
    pollIntervalSec,
    setPollIntervalSec,
    setConnectionType,
    setServerAddress,
    sshUser,
    setSshUser,
    sshPort,
    setSshPort,
    useTailscaleSsh,
    sshIdentityFile,
    setSshIdentityFile,
    setUseTailscaleSsh,
    direct,
    setDirect,
    repositoryPath,
    setRepositoryPath,
    orcaMode,
    setOrcaMode,
    orcaBinaryPath,
    setOrcaBinaryPath,
    orcaEnvironment,
    setOrcaEnvironment,
    orcaRepoId,
    setOrcaRepoId,
    setOrcaRepoName,
    setOrcaRepoPath,
    orcaRepoName,
  };
}

export function findMatchingSshHost(
  peer: TailscalePeer,
  sshHosts: SshConfigHost[]
): SshConfigHost | null {
  const peerTokens = new Set(
    [peer.hostName, peer.dnsName, ...peer.ips].filter(Boolean).map((s) => s.toLowerCase())
  );

  // 1. Exact IP or hostname match
  for (const h of sshHosts) {
    const hn = h.hostName.toLowerCase();
    const alias = h.alias.toLowerCase();
    if (peerTokens.has(hn) || peerTokens.has(alias)) return h;
  }

  // 2. Hostname prefix match (e.g. `home` matches `lab-box`, or `lab-box.tail...` starts with `lab-box`)
  const peerShort = peer.hostName.toLowerCase();
  for (const h of sshHosts) {
    const alias = h.alias.toLowerCase();
    const hn = h.hostName.toLowerCase();
    if (
      (alias.length >= 3 && (peerShort.includes(alias) || peerShort.endsWith(`-${alias}`))) ||
      (peerShort.length >= 3 && hn.startsWith(`${peerShort}.`))
    ) {
      return h;
    }
  }

  return null;
}
