import {
  BookOpenCheck,
  Brain,
  FileCode2,
  Folder,
  FolderGit2,
  GitBranch,
  KeyRound,
  Server,
} from 'lucide-react';
import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ProjectSettingsDraft } from '../../shared/assistant';
import { validSharedPath, validSharedProfile } from '../../shared/shared-relay';
import {
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProjectInput,
  type ProviderKind,
  type RelayStatus,
  type SshConfigHost,
  type TailscalePeer,
} from '../../shared/types';
import { useProjectFields } from './project-settings-fields';
import { sameRelayAccountScope } from './relay-account-scope';
import { useCodeRules } from './use-code-rules';
import { useConnectionTest } from './use-connection-test';
import { DEFAULT_GOMIND_URL, useGomindSettings, useWorkflowSettings } from './use-gomind-settings';
import { useProviderAccounts } from './use-provider-accounts';
import { useServerConnection } from './use-server-connection';
import { useSharedOnboarding } from './use-shared-onboarding';
export const sections = [
  { id: 'project', label: 'Project', icon: Folder, group: 'Setup' },
  { id: 'server', label: 'Server', icon: Server, group: null },
  { id: 'workspaces', label: 'Workspaces', icon: FolderGit2, group: null },
  { id: 'codeRules', label: 'Code Rules', icon: BookOpenCheck, group: null },
  { id: 'providers', label: 'AI providers', icon: KeyRound, group: 'Integrations' },
  { id: 'github', label: 'GitHub', icon: GitBranch, group: null },
  { id: 'gomind', label: 'Gomind', icon: Brain, group: null },
  { id: 'workflow', label: 'Task workflow', icon: FileCode2, group: null },
] as const;

type SettingsSection = (typeof sections)[number]['id'];
export type SettingsTarget = SettingsSection | 'relay';
export interface ProjectSettingsProps {
  initial: ProjectConfig | null;
  initialSection: SettingsTarget;
  draft?: ProjectSettingsDraft;
  navigationKey?: number;
  topRightSlot?: React.ReactNode;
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
}: ReturnType<typeof useServerConnection>) {
  return {
    connectionType,
    serverAddress: serverAddress.trim(),
    sshUser: sshUser.trim() || undefined,
    sshPort: sshPort.trim() ? Number(sshPort) : undefined,
    sshIdentityFile: sshIdentityFile.trim() || undefined,
    useTailscaleSsh: connectionType === 'tailscale' ? useTailscaleSsh : false,
  };
}

function sameRepoTarget(
  initial: ProjectConfig,
  connection: ReturnType<typeof sshConnection>,
  sharedRelay: ProjectConfig['sharedRelay'],
  repositoryPath: string
): boolean {
  return (
    initial.connectionType === connection.connectionType &&
    initial.serverAddress.trim() === connection.serverAddress &&
    (initial.sshUser?.trim() ?? '') === (connection.sshUser ?? '') &&
    (initial.sshPort ?? 22) === (connection.sshPort ?? 22) &&
    (initial.sshIdentityFile?.trim() ?? '') === (connection.sshIdentityFile ?? '') &&
    Boolean(initial.useTailscaleSsh) === connection.useTailscaleSsh &&
    Boolean(initial.sharedRelay) === Boolean(sharedRelay) &&
    (initial.repositoryPath?.trim().replace(/\/+$/, '') ?? '') ===
      repositoryPath.trim().replace(/\/+$/, '')
  );
}

function hasUnsavedProviders(
  initial: ProjectConfig | null,
  assigned: Record<ProviderKind, { id: string }>
): boolean {
  return PROVIDER_KINDS.some(
    (provider) => assigned[provider].id !== (initial?.[`${provider}AccountId`] ?? '')
  );
}

function hasProjectRecordChanges(
  initial: ProjectConfig | null,
  needsSetup: boolean,
  promotedFallback: boolean,
  workflowChanged: boolean,
  otherSectionChanged: boolean
): boolean {
  return !initial || needsSetup || promotedFallback || workflowChanged || otherSectionChanged;
}

function didAccountScopeChange(
  initial: ProjectConfig | null,
  connection: ReturnType<typeof sshConnection>,
  sharedRelay: ProjectConfig['sharedRelay'],
  repositoryPath: string
): boolean {
  return Boolean(
    initial && !sameRelayAccountScope(initial, { ...connection, sharedRelay, repositoryPath })
  );
}

function didRepoTargetChange(
  initial: ProjectConfig | null,
  connection: ReturnType<typeof sshConnection>,
  sharedRelay: ProjectConfig['sharedRelay'],
  repositoryPath: string
): boolean {
  return Boolean(initial && !sameRepoTarget(initial, connection, sharedRelay, repositoryPath));
}

function isGomindDirty(
  url: string,
  collection: string,
  defaults: { url: string; collection: string }
): boolean {
  return url !== defaults.url || collection !== defaults.collection;
}

function isSectionDirty(
  id: SettingsSection,
  values: Record<Exclude<SettingsSection, 'codeRules' | 'gomind'>, string>,
  original: Record<Exclude<SettingsSection, 'codeRules' | 'gomind'>, string>,
  flags: { rules: boolean; gomind: boolean; repoWorkflow: boolean }
): boolean {
  if (id === 'codeRules') return flags.rules;
  if (id === 'gomind') return flags.gomind;
  if (id === 'workflow') return values.workflow !== original.workflow || flags.repoWorkflow;
  return values[id] !== original[id];
}

export function useProjectSettings({
  initial,
  initialSection,
  draft,
  navigationKey,
  relay = null,
  onClose,
  onSave,
}: ProjectSettingsProps) {
  const serverFields = useServerConnection(initial, draft);
  const { connectionType, serverAddress, sshUser, sshPort, useTailscaleSsh, sshIdentityFile } =
    serverFields;
  const fields = useProjectFields(initial, draft);
  const { name, pollIntervalText, repositoryPath } = fields;
  const connection = sshConnection(serverFields);
  const onboarding = useSharedOnboarding(initial, fields, connection);
  const { sharedRelay, setSharedRelay } = onboarding;
  const gomind = useGomindSettings(initial, name, serverAddress, draft);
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
  const accountScopeChanged = didAccountScopeChange(
    initial,
    connection,
    sharedRelay,
    repositoryPath
  );
  const repoTargetChanged = didRepoTargetChange(initial, connection, sharedRelay, repositoryPath);
  const relayAccountUnsaved = accountScopeChanged || hasUnsavedProviders(initial, assigned);
  const workflow = useWorkflowSettings(
    initial,
    gomindCollection,
    assigned,
    relayAccountUnsaved,
    repoTargetChanged
  );
  const { workflowDrafting, workflowYaml } = workflow;
  const [section, selectSection] = useState<SettingsSection>(
    initialSection === 'relay' ? 'server' : initialSection
  );
  const rules = useCodeRules(
    initial,
    section === 'codeRules',
    initial?.sharedRelay ? undefined : gomindStatus?.user?.id
  );
  const form = useRef<HTMLFormElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const relayHeading = useRef<HTMLHeadingElement>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Load Gomind auth status and relay accounts when settings open
  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = window.benri.onGomindStatusUpdate(({ projectId, status }) => {
      if (projectId === projectKeyId) setGomindStatus(status);
    });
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
          url:
            initial?.gomind?.mcpUrl ||
            draft?.gomindMcpUrl ||
            (st.connected && st.mcpUrl) ||
            DEFAULT_GOMIND_URL,
          collection: initial?.gomind?.collection || draft?.gomindCollection || st.collection || '',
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
    draft?.gomindMcpUrl,
    draft?.gomindCollection,
    loadRelayAccounts,
    mountedRef,
    setGomindCollections,
    setGomindStatus,
    setGomindDefaults,
  ]);

  function selectHost(defaultName: string) {
    setFormError(null);
    if (sharedRelay) onboarding.discover();
    fields.suggestName(defaultName);
  }

  function handleSelectSshHost(host: SshConfigHost) {
    serverFields.selectSshHost(host);
    selectHost(host.alias);
  }

  function handleSelectTailscalePeer(peer: TailscalePeer) {
    serverFields.selectTailscalePeer(peer);
    selectHost(peer.hostName);
  }

  function accountFields() {
    if (accountScopeChanged) return {};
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
      promptSuggestions: fields.promptSuggestions,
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
  ];
  const { test, testing, testResult, dismissTest } = useConnectionTest(
    JSON.stringify([server, sharedRelay, repositoryPath])
  );
  const values = {
    github: '',
    target: JSON.stringify(connection),
    server: JSON.stringify(server),
    project: JSON.stringify([name, pollIntervalText, sharedRelay, fields.promptSuggestions]),
    workspaces: repositoryPath,
    providers: JSON.stringify(PROVIDER_KINDS.map((provider) => assigned[provider].id)),
    workflow: workflowYaml,
  };
  const [original] = useState(values);
  const changed = (id: SettingsSection) =>
    isSectionDirty(id, values, original, {
      rules: rules.dirty,
      gomind: isGomindDirty(gomindMcpUrl, gomindCollection, gomindDefaults),
      repoWorkflow: workflow.repoWorkflowDirty,
    });
  const dirty = sections.some(({ id }) => changed(id));
  const needsSetup =
    !!sharedRelay &&
    (!initial?.sharedRelay || values.target !== original.target || changed('workspaces'));
  // Relay status and update actions belong to the saved server, never a new target in the form.
  const relayTargetChanged =
    changed('server') || !!initial?.sharedRelay !== !!sharedRelay || needsSetup;
  const showRelayNotice = !sharedRelay && (!initial || relayTargetChanged);
  const sharedPathMissing =
    !!sharedRelay && (!validSharedPath({ repositoryPath }) || onboarding.missingGrant);
  const pending = pendingSection(
    Boolean(login) || deletingAccount,
    Boolean(gomindBusy),
    workflowDrafting,
    !!rules.busy
  );
  const showRelay = useCallback(() => {
    relayHeading.current?.focus({ preventScroll: true });
    relayHeading.current?.scrollIntoView({ block: 'start' });
  }, []);

  useLayoutEffect(() => {
    if (navigationKey === undefined) return;
    selectSection(initialSection === 'relay' ? 'server' : initialSection);
    scroll.current?.scrollTo(0, 0);
    if (initialSection === 'relay') showRelay();
  }, [navigationKey, initialSection, showRelay]);

  useLayoutEffect(() => {
    if (initialSection === 'relay') showRelay();
    else if (!initial) form.current?.querySelector<HTMLInputElement>('#project-name')?.focus();
  }, [initial, initialSection, showRelay]);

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
      if (document.querySelector('dialog.benri-assistant[open]')) return;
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
      setSection('project');
      setFormError('Check your Git name, commit email, editor and time zone.');
      return false;
    }
    if (!sharedPathMissing) return true;
    setSection('project');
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

  const reportInvalidInput = (invalid: HTMLInputElement) => {
    const panel = invalid.closest<HTMLElement>('[data-section]');
    if (panel) setSection(panel.dataset.section as SettingsSection);
    const label = invalid.labels?.[0]?.textContent;
    setFormError(
      invalid.validity.valueMissing || invalid.validity.patternMismatch
        ? `${label} is required.`
        : `${label} — ${invalid.validationMessage}`
    );
    requestAnimationFrame(() => invalid.focus());
  };

  const validate = () => {
    const invalid = form.current?.querySelector<HTMLInputElement>('input:invalid');
    if (!invalid) return validateShared();
    reportInvalidInput(invalid);
    return false;
  };

  const validateConnection = () => {
    const invalid = form.current?.querySelector<HTMLInputElement>(
      '#project-address:invalid, #project-port:invalid'
    );
    if (!invalid) return true;
    reportInvalidInput(invalid);
    return false;
  };

  const buildTestInput = (): ProjectInput => {
    const input = buildInput();
    if (!needsSetup) return input;
    const repo = repositoryPath.trim();
    const testRepository = !onboarding.joining && repo.startsWith('/') ? repo : '';
    return { ...input, sharedRelay: undefined, repositoryPath: testRepository };
  };

  const handleTest = async () => {
    const valid = needsSetup ? validateConnection() : validate();
    if (!valid) return;
    setFormError(null);
    const ok = await test(buildTestInput(), !initial && !sharedRelay ? connection : undefined);
    if (ok && !initial && needsSetup && !onboarding.discovery?.ok && !onboarding.searching)
      onboarding.discover();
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

  function validateWorkflow() {
    const error = workflow.repoWorkflowValidationError();
    if (!error) return true;
    setSection('workflow');
    setFormError(error);
    requestAnimationFrame(() =>
      form.current?.querySelector<HTMLTextAreaElement>('#workflow-yaml')?.focus()
    );
    return false;
  }

  function saveError(err: unknown) {
    if (needsSetup)
      return 'Could not finish saving this project. Refresh projects to check server access before retrying.';
    return err instanceof Error ? err.message : String(err);
  }

  function canSubmit() {
    if (rules.dirty) {
      setSection('codeRules');
      setFormError('Save or discard the rule draft before saving project settings.');
      return false;
    }
    if (saving || pending || onboarding.searching || onboarding.noAccess) return false;
    return validate() && validateWorkspace() && validateWorkflow();
  }

  async function commitRepoWorkflow(
    input: ProjectInput
  ): Promise<'failed' | 'unchanged' | 'saved'> {
    if (!workflow.repoWorkflowDirty) return 'unchanged';
    const promoted = !workflow.usingRepoWorkflow && workflow.hasSavedWorkflow;
    const saved = await workflow.saveRepoWorkflowDraft();
    if (!saved.ok) {
      setSection('workflow');
      return 'failed';
    }
    if (promoted) input.workflowYaml = undefined;
    return 'saved';
  }

  async function saveSettings() {
    const input = buildInput();
    if (needsSetup) {
      setSection('project');
      const profile = await onboarding.prepare(input);
      if (!profile) return;
      input.sharedRelay = profile;
    }
    const promotedFallback =
      workflow.repoWorkflowDirty && !workflow.usingRepoWorkflow && workflow.hasSavedWorkflow;
    const repoResult = await commitRepoWorkflow(input);
    if (repoResult === 'failed') return;
    const otherSectionChanged = sections.some(({ id }) => id !== 'workflow' && changed(id));
    if (
      hasProjectRecordChanges(
        initial,
        needsSetup,
        promotedFallback,
        workflowYaml !== original.workflow,
        otherSectionChanged
      )
    ) {
      await onSave(input, initial?.id, initial ? undefined : projectKeyId);
    }
    onClose();
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit()) return;
    setFormError(null);
    setSaving(true);
    try {
      await saveSettings();
    } catch (err) {
      setFormError(saveError(err));
    } finally {
      setSaving(false);
    }
  };

  const accountsBusy = relayAccountsLoading || deletingAccount || !!login || saving;

  const selectedSection = sections.find((item) => item.id === section) ?? sections[0];
  return {
    ...fields,
    ...serverFields,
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
    relay: relayTargetChanged ? null : relay,
    relayTargetChanged,
    accountScopeChanged,
    relayHeading,
    showRelay,
    dirty,
    handleTest,
    testing,
    showRelayNotice,
    formError,
    testResult,
    dismissTest,
    scroll,
    selectedSection,
    accountsBusy,
    handleSelectSshHost,
    handleSelectTailscalePeer,
  };
}
export interface SettingsProps {
  settings: ReturnType<typeof useProjectSettings>;
}
