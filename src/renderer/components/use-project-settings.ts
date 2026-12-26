import {
  BookOpenCheck,
  Brain,
  FileCode2,
  FolderGit2,
  GitBranch,
  KeyRound,
  Radio,
  Server,
} from 'lucide-react';
import type React from 'react';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { validSharedPath, validSharedProfile } from '../../shared/shared-relay';
import {
  type ConnectionTestResult,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProjectInput,
  type ProviderKind,
  type RelayStatus,
  type SshConfigHost,
  type TailscalePeer,
} from '../../shared/types';
import { findMatchingSshHost, useProjectFields } from './project-settings-fields';
import { useCodeRules } from './use-code-rules';
import { DEFAULT_GOMIND_URL, useGomindSettings, useWorkflowSettings } from './use-gomind-settings';
import { useProviderAccounts } from './use-provider-accounts';
import { useSharedOnboarding } from './use-shared-onboarding';
export const sections = [
  { id: 'connection', label: 'Project & server', icon: Server, group: 'Setup' },
  { id: 'relay', label: 'Relay', icon: Radio, group: null },
  { id: 'workspaces', label: 'Workspaces', icon: FolderGit2, group: null },
  { id: 'codeRules', label: 'Code Rules', icon: BookOpenCheck, group: null },
  { id: 'providers', label: 'AI providers', icon: KeyRound, group: 'Integrations' },
  { id: 'github', label: 'GitHub', icon: GitBranch, group: null },
  { id: 'gomind', label: 'Gomind', icon: Brain, group: null },
  { id: 'workflow', label: 'Task workflow', icon: FileCode2, group: null },
] as const;

export type SettingsSection = (typeof sections)[number]['id'];
export interface ProjectSettingsProps {
  initial: ProjectConfig | null;
  initialSection: SettingsSection;
  relay?: RelayStatus | null;
  onClose: () => void;
  onSave: (input: ProjectInput, existingId?: string, presetId?: string) => Promise<void>;
}
function pendingSection(
  accounts: boolean,
  gomind: boolean,
  workflow: boolean,
  rules: boolean
): SettingsSection | null {
  if (accounts) return 'providers';
  if (gomind) return 'gomind';
  if (workflow) return 'workflow';
  return rules ? 'codeRules' : null;
}

function sshConnection({
  connectionType,
  serverAddress,
  sshUser,
  sshPort,
  sshIdentityFile,
  useTailscaleSsh,
}: ReturnType<typeof useProjectFields>) {
  return {
    connectionType,
    serverAddress: serverAddress.trim(),
    sshUser: sshUser.trim() || undefined,
    sshPort: sshPort.trim() ? Number(sshPort) : undefined,
    sshIdentityFile: sshIdentityFile.trim() || undefined,
    useTailscaleSsh: connectionType === 'tailscale' ? useTailscaleSsh : false,
  };
}

export function useProjectSettings({
  initial,
  initialSection,
  relay = null,
  onClose,
  onSave,
}: ProjectSettingsProps) {
  const fields = useProjectFields(initial);
  const {
    connectionType,
    serverAddress,
    name,
    setName,
    pollIntervalText,
    setServerAddress,
    sshUser,
    setSshUser,
    sshPort,
    setSshPort,
    useTailscaleSsh,
    sshIdentityFile,
    setSshIdentityFile,
    repositoryPath,
  } = fields;
  const connection = sshConnection(fields);
  const onboarding = useSharedOnboarding(initial, fields, connection);
  const { sharedRelay, setSharedRelay } = onboarding;
  const gomind = useGomindSettings(initial, name, serverAddress);
  const {
    gomindStatus,
    gomindMcpUrl,
    gomindCollection,
    gomindBusy,
    projectKeyId,
    setGomindStatus,
    setGomindDefaults,
    setGomindCollections,
    gomindDefaults,
  } = gomind;
  const accounts = useProviderAccounts(initial, gomindStatus);
  const {
    login,
    deletingAccount,
    loadRelayAccounts,
    relayAccountsLoading,
    relayAccounts,
    assigned,
    mountedRef,
  } = accounts;
  const workflow = useWorkflowSettings(initial, gomindCollection, assigned);
  const { workflowDrafting, workflowYaml } = workflow;
  const [section, selectSection] = useState<SettingsSection>(initialSection);
  const rules = useCodeRules(
    initial,
    section === 'codeRules',
    initial?.sharedRelay ? undefined : gomindStatus?.user?.id
  );
  const form = useRef<HTMLFormElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  // Auto-detected local SSH config hosts
  const [sshHosts, setSshHosts] = useState<SshConfigHost[]>([]);
  const [sshHostsLoading, setSshHostsLoading] = useState(false);

  // Auto-detected Tailscale peers + backend state
  const [peers, setPeers] = useState<TailscalePeer[]>([]);
  const [tailscaleState, setTailscaleState] = useState<string | null>(null);
  const [tailscaleWarnings, setTailscaleWarnings] = useState<string[]>([]);
  const [peersLoading, setPeersLoading] = useState(false);
  const [peersError, setPeersError] = useState<string | null>(null);
  const [showPeers, setShowPeers] = useState(!initial);

  const [autoFillNote, setAutoFillNote] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<(ConnectionTestResult & { key: string }) | null>(
    null
  );
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const loadSshHosts = useCallback(async () => {
    setSshHostsLoading(true);
    try {
      const res = await window.benri.listSshConfigHosts();
      setSshHosts(res.hosts);
    } catch {
      setSshHosts([]);
    } finally {
      setSshHostsLoading(false);
    }
  }, []);

  const loadTailscalePeers = async () => {
    setPeersLoading(true);
    setPeersError(null);
    try {
      const res = await window.benri.listTailscalePeers();
      if (res.available) {
        setPeers(res.peers);
        setTailscaleState(res.backendState);
        setTailscaleWarnings(res.healthWarnings);
      } else {
        setPeers([]);
        setTailscaleState(null);
        setTailscaleWarnings([]);
        setPeersError(res.error ?? 'Tailscale CLI unavailable');
      }
    } catch (err) {
      setPeersError(err instanceof Error ? err.message : String(err));
    } finally {
      setPeersLoading(false);
    }
  };

  // Auto-scan ~/.ssh/config, load Gomind auth status, and load relay accounts when settings open
  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = window.benri.onGomindStatusUpdate(({ projectId, status }) => {
      if (projectId === projectKeyId) setGomindStatus(status);
    });
    void loadSshHosts();
    if (initial?.id) {
      void loadRelayAccounts({ force: false });
    }
    void window.benri
      .getGomindStatus(projectKeyId)
      .then(async (st) => {
        if (!mountedRef.current) return;
        setGomindStatus(st);
        // Account discovery can finish after the user starts editing.
        setGomindDefaults({
          url: initial?.gomind?.mcpUrl || (st.connected && st.mcpUrl) || DEFAULT_GOMIND_URL,
          collection: initial?.gomind?.collection || st.collection || '',
        });
        if (st.connected) {
          const res = await window.benri.listGomindCollections(projectKeyId);
          if (mountedRef.current && res.ok) setGomindCollections(res.collections);
        }
      })
      .catch(() => {});
    return () => {
      mountedRef.current = false;
      unsubscribe();
      void window.benri.cancelGomindConnect(projectKeyId);
    };
  }, [
    projectKeyId,
    initial?.id,
    initial?.gomind?.mcpUrl,
    initial?.gomind?.collection,
    loadSshHosts,
    loadRelayAccounts,
    mountedRef,
    setGomindCollections,
    setGomindStatus,
    setGomindDefaults,
  ]);

  // Scan on selection only. An empty result should wait for a manual refresh.
  const scanPeers = useEffectEvent(() => {
    if (!peers.length) void loadTailscalePeers();
  });

  useEffect(() => {
    if (connectionType === 'tailscale') scanPeers();
  }, [connectionType]);

  const remotePeers = useMemo(() => peers.filter((p) => !p.isSelf), [peers]);
  const selfPeer = useMemo(() => peers.find((p) => p.isSelf) ?? null, [peers]);

  const matchedSshForAddress = useMemo(() => {
    const addr = serverAddress.trim().toLowerCase();
    if (!addr) return null;
    return sshHosts.find((h) => h.alias.toLowerCase() === addr) ?? null;
  }, [serverAddress, sshHosts]);

  const handleSelectSshHost = (host: SshConfigHost) => {
    setFormError(null);
    setShowPeers(false);
    if (sharedRelay) onboarding.discover();
    setServerAddress(host.alias);
    if (!name.trim()) setName(host.alias);
    // Clear overrides so `ssh <alias>` inherits directly from ~/.ssh/config
    setSshUser('');
    setSshPort('');
    setSshIdentityFile('');
    const resolved = `${host.user ? `${host.user}@` : ''}${host.hostName}${host.port && host.port !== 22 ? `:${host.port}` : ''}`;
    setAutoFillNote(`Using ~/.ssh/config entry "${host.alias}" → ${resolved}`);
  };

  const handleSelectTailscalePeer = (peer: TailscalePeer) => {
    const preferredAddr = peer.dnsName || peer.ips[0] || peer.hostName;
    setFormError(null);
    setShowPeers(false);
    if (sharedRelay) onboarding.discover();
    setServerAddress(preferredAddr);
    if (!name.trim()) setName(peer.hostName);

    const matched = findMatchingSshHost(peer, sshHosts);
    if (matched) {
      applySshDefaults(matched);
    } else {
      setAutoFillNote(null);
    }
  };
  function applySshDefaults(matched: SshConfigHost) {
    if (matched.user) setSshUser(matched.user);
    if (matched.port && matched.port !== 22) setSshPort(String(matched.port));
    else setSshPort('');
    if (matched.identityFile) setSshIdentityFile(matched.identityFile);
    setAutoFillNote(
      `Auto-filled SSH settings from ~/.ssh/config "${matched.alias}" (${matched.user ?? 'default user'}${matched.port && matched.port !== 22 ? `, port ${matched.port}` : ''})`
    );
  }

  function accountFields() {
    if (Boolean(initial?.sharedRelay) !== Boolean(sharedRelay)) return {};
    const accountLabel = (provider: ProviderKind) => {
      const { id, label } = assigned[provider];
      if (!id) return undefined;
      return (
        relayAccounts.find((a) => a.id === id && a.provider === provider)?.label ||
        label ||
        undefined
      );
    };
    return {
      claudeAccountId: assigned.claude.id || undefined,
      claudeAccountLabel: accountLabel('claude'),
      codexAccountId: assigned.codex.id || undefined,
      codexAccountLabel: accountLabel('codex'),
      antigravityAccountId: assigned.antigravity.id || undefined,
      antigravityAccountLabel: accountLabel('antigravity'),
    };
  }

  const buildInput = (): ProjectInput => {
    const cleanedGomindUrl = gomindMcpUrl.trim();
    return {
      ...connection,
      name: name.trim() || serverAddress.trim(),
      sharedRelay,
      repositoryPath: repositoryPath.trim(),
      gomind:
        cleanedGomindUrl || gomindStatus?.connected
          ? {
              mcpUrl: cleanedGomindUrl || DEFAULT_GOMIND_URL,
              collection: gomindCollection.trim() || undefined,
            }
          : undefined,
      // Only the Benri draft is stored. An empty draft keeps using the repository file.
      workflowYaml: workflowYaml.trim() || undefined,
      ...accountFields(),
      pollIntervalSec: fields.pollIntervalSec,
    };
  };
  // Track the editable values, excluding discovery results and refreshed account labels.
  const server = [
    connectionType,
    serverAddress,
    sshUser,
    sshPort,
    sshIdentityFile,
    useTailscaleSsh,
    sharedRelay,
  ];
  const connectionKey = JSON.stringify([server, repositoryPath]);
  const values = {
    github: '',
    relay: '',
    target: JSON.stringify(connection),
    server: JSON.stringify(server),
    connection: JSON.stringify([name, pollIntervalText, server]),
    workspaces: repositoryPath,
    providers: JSON.stringify(PROVIDER_KINDS.map((provider) => assigned[provider].id)),
    workflow: workflowYaml,
  };
  const [original] = useState(values);
  const serverChanged = !initial || values.server !== original.server;
  const showRelayNotice = !sharedRelay && serverChanged;
  const changed = (id: SettingsSection) =>
    id === 'codeRules'
      ? rules.dirty
      : id === 'gomind'
        ? gomindMcpUrl !== gomindDefaults.url || gomindCollection !== gomindDefaults.collection
        : values[id] !== original[id];
  const dirty = sections.some(({ id }) => changed(id));
  const needsSetup =
    !!sharedRelay &&
    (!initial?.sharedRelay || values.target !== original.target || changed('workspaces'));
  const sharedPathMissing =
    !!sharedRelay && (!validSharedPath({ repositoryPath }) || onboarding.missingGrant);
  const pending = pendingSection(
    Boolean(login) || deletingAccount,
    Boolean(gomindBusy),
    workflowDrafting,
    !!rules.busy
  );
  useLayoutEffect(() => {
    if (!initial) form.current?.querySelector<HTMLInputElement>('#project-name')?.focus();
  }, [initial]);

  const setSection = (next: SettingsSection) => {
    if (next === section) return;
    selectSection(next);
    scroll.current?.scrollTo(0, 0);
  };

  const leaveSettings = () => {
    if (saving || rules.busy === 'save') return;
    if (
      (dirty || pending) &&
      !window.confirm(
        pending
          ? 'Leave settings and discard any unsaved changes? An action is still in progress.'
          : 'Discard unsaved changes to this project?'
      )
    )
      return;
    onClose();
  };

  const leaveSettingsRef = useRef(leaveSettings);
  leaveSettingsRef.current = leaveSettings;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      leaveSettingsRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // Hidden sections stay mounted to preserve drafts, account sign-in and search state.
  // Reveal the invalid field before focusing it, even when saving from another section.
  const validateShared = () => {
    if (!sharedRelay) return true;
    if (!validSharedProfile(sharedRelay)) {
      setSection('connection');
      setFormError('Check your Git name, commit email, editor and time zone.');
      return false;
    }
    if (!sharedPathMissing) return true;
    setSection('connection');
    setFormError(
      onboarding.joining
        ? 'Select an available shared project.'
        : 'Select a repository on the server or enter its absolute path.'
    );
    if (!onboarding.options.length) onboarding.setManual(true);
    requestAnimationFrame(() =>
      form.current?.querySelector<HTMLElement>('#shared-repository, #shared-picker')?.focus()
    );
    return false;
  };

  const validate = () => {
    const invalid = form.current?.querySelector<HTMLInputElement>('input:invalid');
    if (!invalid) return validateShared();
    const panel = invalid.closest<HTMLElement>('[data-section]');
    if (panel) setSection(panel.dataset.section as SettingsSection);
    const label = invalid.labels?.[0]?.textContent;
    setFormError(
      invalid.validity.valueMissing || invalid.validity.patternMismatch
        ? `${label} is required.`
        : `${label} — ${invalid.validationMessage}`
    );
    requestAnimationFrame(() => invalid.focus());
    return false;
  };

  const handleTest = async () => {
    if (!validate()) return;
    setFormError(null);
    setTesting(true);
    setTestResult(null);
    try {
      const result = await window.benri.testConnection(buildInput());
      setTestResult({ ...result, key: connectionKey });
    } catch (err) {
      setTestResult({
        key: connectionKey,
        ok: false,
        latencyMs: 0,
        hostname: null,
        os: null,
        containerRuntime: null,
        error: err instanceof Error ? err.message : String(err),
        details: [],
      });
    } finally {
      setTesting(false);
    }
  };

  function validateWorkspace() {
    if (!repositoryPath.trim().startsWith('/')) {
      setSection('workspaces');
      setFormError('Enter the absolute repository path on the server.');
      requestAnimationFrame(() =>
        form.current?.querySelector<HTMLInputElement>('#repository-path')?.focus()
      );
      return false;
    }
    return true;
  }

  function saveError(err: unknown) {
    if (needsSetup)
      return 'Could not finish saving this project. Refresh projects to check server access before retrying.';
    return err instanceof Error ? err.message : String(err);
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (rules.dirty) {
      setSection('codeRules');
      setFormError('Save or discard the rule draft before saving project settings.');
      return;
    }
    if (
      saving ||
      pending ||
      onboarding.searching ||
      onboarding.noAccess ||
      !validate() ||
      !validateWorkspace()
    )
      return;
    setFormError(null);
    setSaving(true);
    try {
      const input = buildInput();
      if (needsSetup) {
        setSection('connection');
        const profile = await onboarding.prepare(input);
        if (!profile) return;
        input.sharedRelay = profile;
      }
      await onSave(input, initial?.id, initial ? undefined : projectKeyId);
      onClose();
    } catch (err) {
      setFormError(saveError(err));
    } finally {
      setSaving(false);
    }
  };

  const tailscaleStopped = Boolean(tailscaleState && tailscaleState !== 'Running');

  const accountsBusy = relayAccountsLoading || deletingAccount || !!login || saving;

  const isTailscale = connectionType === 'tailscale';
  const scanning = isTailscale ? peersLoading : sshHostsLoading;
  const hostCount = isTailscale ? remotePeers.length : sshHosts.length;
  const selectedSection = sections.find((item) => item.id === section) ?? sections[0];
  return {
    ...fields,
    sharedRelay,
    setSharedRelay,
    onboarding,
    needsSetup,
    sharedPathMissing,
    ...gomind,
    ...accounts,
    ...workflow,
    rules,
    form,
    handleSubmit,
    setFormError,
    leaveSettings,
    saving,
    section,
    setSection,
    pending,
    changed,
    initial,
    relay,
    dirty,
    handleTest,
    testing,
    showRelayNotice,
    formError,
    testResult,
    connectionKey,
    setTestResult,
    scroll,
    selectedSection,
    accountsBusy,
    isTailscale,
    setAutoFillNote,
    showPeers,
    setShowPeers,
    hostCount,
    autoFillNote,
    matchedSshForAddress,
    scanning,
    loadTailscalePeers,
    loadSshHosts,
    sshHosts,
    handleSelectSshHost,
    tailscaleStopped,
    tailscaleState,
    tailscaleWarnings,
    peersError,
    remotePeers,
    peersLoading,
    selfPeer,
    handleSelectTailscalePeer,
  };
}
export interface SettingsProps {
  settings: ReturnType<typeof useProjectSettings>;
}
