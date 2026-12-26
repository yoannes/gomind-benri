import { useState } from 'react';
import {
  type ConnectionType,
  DEFAULT_POLL_INTERVAL_SEC,
  type ProjectConfig,
  type SshConfigHost,
  type TailscalePeer,
} from '../../shared/types';

function parsePollInterval(text: string) {
  const pollIntervalSec = text === '' ? DEFAULT_POLL_INTERVAL_SEC : Number(text);
  const pollError =
    Number.isInteger(pollIntervalSec) && pollIntervalSec >= 5 && pollIntervalSec <= 300
      ? ''
      : 'Enter a whole number from 5 to 300.';
  return { pollIntervalSec, pollError };
}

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
  const [repositoryPath, setRepositoryPath] = useState(initial?.repositoryPath ?? '');
  const [pollIntervalText, setPollIntervalText] = useState(
    String(initial?.pollIntervalSec ?? DEFAULT_POLL_INTERVAL_SEC)
  );

  return {
    connectionType,
    serverAddress,
    name,
    setName,
    ...parsePollInterval(pollIntervalText),
    pollIntervalText,
    setPollIntervalText,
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
    repositoryPath,
    setRepositoryPath,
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
