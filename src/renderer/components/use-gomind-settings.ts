import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectSettingsDraft } from '../../shared/assistant';
import {
  type GomindAuthStatus,
  type GomindCollectionInfo,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProviderKind,
} from '../../shared/types';
import { parseWorkflowYaml } from '../../shared/workflow';
export const DEFAULT_GOMIND_URL = 'https://mcp.gominddb.com';
export function useGomindSettings(
  initial: ProjectConfig | null,
  name: string,
  serverAddress: string,
  draft?: ProjectSettingsDraft
) {
  // Gomind MCP settings & OAuth status
  const draftIdRef = useRef<string>(
    initial?.id ??
      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `proj-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  );
  const projectKeyId = initial?.id ?? draftIdRef.current;

  const [gomindDefaults, setGomindDefaults] = useState({
    url: initial?.gomind?.mcpUrl ?? draft?.gomindMcpUrl ?? DEFAULT_GOMIND_URL,
    collection: initial?.gomind?.collection ?? draft?.gomindCollection ?? '',
  });
  const [urlOverride, setGomindMcpUrl] = useState<string>();
  const [collectionOverride, setGomindCollection] = useState<string>();
  const gomindMcpUrl = urlOverride ?? gomindDefaults.url;
  const gomindCollection = collectionOverride ?? gomindDefaults.collection;
  const [gomindCollections, setGomindCollections] = useState<GomindCollectionInfo[]>([]);
  const [gomindStatus, setGomindStatus] = useState<GomindAuthStatus | null>(null);
  const [gomindBusy, setGomindBusy] = useState<'connect' | 'verify' | 'disconnect' | null>(null);
  const [gomindError, setGomindError] = useState<string | null>(null);

  const handleGomindConnect = async () => {
    const targetUrl = gomindMcpUrl.trim() || DEFAULT_GOMIND_URL;
    setGomindBusy('connect');
    setGomindError(null);
    try {
      const st = await window.benri.connectGomind({
        projectId: projectKeyId,
        projectName: name.trim() || serverAddress.trim() || 'Benri',
        mcpUrl: targetUrl,
        collection: gomindCollection.trim() || undefined,
      });
      setGomindStatus(st);
      if (st.connected) {
        void window.benri.listGomindCollections(projectKeyId).then((res) => {
          if (res.ok) setGomindCollections(res.collections);
        });
      }
      if (st.error) setGomindError(st.error);
    } catch (err) {
      setGomindError(err instanceof Error ? err.message : String(err));
    } finally {
      setGomindBusy(null);
    }
  };

  const handleGomindCancel = () => {
    void window.benri.cancelGomindConnect(projectKeyId);
    setGomindBusy(null);
  };

  const handleGomindVerify = async () => {
    setGomindBusy('verify');
    setGomindError(null);
    try {
      const st = await window.benri.verifyGomind(
        projectKeyId,
        gomindMcpUrl.trim() || DEFAULT_GOMIND_URL,
        gomindCollection.trim()
      );
      setGomindStatus(st);
      if (st.connected) {
        void window.benri.listGomindCollections(projectKeyId).then((res) => {
          if (res.ok) setGomindCollections(res.collections);
        });
      }
      if (st.error) setGomindError(st.error);
    } catch (err) {
      setGomindError(err instanceof Error ? err.message : String(err));
    } finally {
      setGomindBusy(null);
    }
  };

  const handleGomindDisconnect = async () => {
    setGomindBusy('disconnect');
    setGomindError(null);
    try {
      const st = await window.benri.disconnectGomind(projectKeyId);
      setGomindStatus(st);
    } catch (err) {
      setGomindError(err instanceof Error ? err.message : String(err));
    } finally {
      setGomindBusy(null);
    }
  };

  return {
    gomindStatus,
    gomindMcpUrl,
    setGomindMcpUrl,
    gomindCollection,
    setGomindCollection,
    gomindCollections,
    gomindBusy,
    handleGomindCancel,
    handleGomindVerify,
    handleGomindConnect,
    handleGomindDisconnect,
    gomindError,
    projectKeyId,
    setGomindStatus,
    setGomindDefaults,
    setGomindCollections,
    gomindDefaults,
  };
}

interface RepoWorkflowState {
  loading: boolean;
  yaml: string | null;
  hash: string | null;
  path: string | null;
  error: string | null;
}

function repoStateFromRead(
  res: Awaited<ReturnType<typeof window.benri.readRepoWorkflow>>
): RepoWorkflowState {
  return {
    loading: false,
    yaml: res.yaml?.trim() ? res.yaml : null,
    hash: res.ok ? res.hash : null,
    path: res.path,
    error: res.ok ? null : res.error,
  };
}

function repoStateFromError(err: unknown): RepoWorkflowState {
  return {
    loading: false,
    yaml: null,
    hash: null,
    path: null,
    error: err instanceof Error ? err.message : String(err),
  };
}

export function useWorkflowSettings(
  initial: ProjectConfig | null,
  gomindCollection: string,
  assigned: Record<ProviderKind, { id: string }>,
  relayAccountUnsaved: boolean,
  repoTargetChanged: boolean
) {
  // Local benri.yaml draft. Empty means "no copy saved in Benri", so the editor
  // shows the repository file without writing it into the project.
  const [workflowYaml, setWorkflowYaml] = useState(initial?.workflowYaml ?? '');
  const [repoWorkflow, setRepoWorkflow] = useState<RepoWorkflowState>({
    loading: Boolean(initial?.id),
    yaml: null,
    hash: null,
    path: null,
    error: null,
  });
  const [repoDraft, setRepoDraft] = useState<string | null>(null);
  const [repoConflict, setRepoConflict] = useState(false);
  const [workflowDrafting, setWorkflowDrafting] = useState(false);
  const [workflowDraftSummary, setWorkflowDraftSummary] = useState<string | null>(null);
  const [workflowDraftError, setWorkflowDraftError] = useState<string | null>(null);
  const readSeqRef = useRef(0);

  const canWriteRepoWorkflow = Boolean(
    initial?.id &&
      !repoTargetChanged &&
      !repoWorkflow.loading &&
      !repoWorkflow.error &&
      repoWorkflow.path
  );
  const repoYaml = repoWorkflow.yaml?.trim() ? repoWorkflow.yaml : '';
  const usingRepoWorkflow = Boolean(repoYaml);
  const hasSavedWorkflow = Boolean(workflowYaml.trim());
  const usingSavedWorkflow = !usingRepoWorkflow && hasSavedWorkflow;
  const displayedWorkflowYaml =
    repoDraft !== null ? repoDraft : usingRepoWorkflow ? repoYaml : workflowYaml;
  const repoWorkflowDirty = Boolean(
    canWriteRepoWorkflow &&
      repoDraft !== null &&
      (usingRepoWorkflow ? repoDraft !== repoYaml : Boolean(repoDraft.trim()))
  );

  const parsedWorkflow = useMemo(() => {
    if (!displayedWorkflowYaml.trim()) return null;
    return parseWorkflowYaml(displayedWorkflowYaml, gomindCollection);
  }, [displayedWorkflowYaml, gomindCollection]);

  const loadRepoWorkflow = useCallback(async (projectId: string) => {
    const seq = ++readSeqRef.current;
    setRepoWorkflow((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const res = await window.benri.readRepoWorkflow(projectId);
      if (readSeqRef.current === seq) setRepoWorkflow(repoStateFromRead(res));
    } catch (err: unknown) {
      if (readSeqRef.current === seq) setRepoWorkflow(repoStateFromError(err));
    }
  }, []);

  useEffect(() => {
    const projectId = initial?.id;
    if (!projectId) return;
    void loadRepoWorkflow(projectId);
    return () => {
      readSeqRef.current += 1;
    };
  }, [initial?.id, loadRepoWorkflow]);

  const setWorkflowEditor = (next: string) => {
    setWorkflowDraftError(null);
    setRepoConflict(false);
    if (!canWriteRepoWorkflow) {
      setWorkflowYaml(next);
      return;
    }
    if (!usingRepoWorkflow && !next.trim()) {
      setRepoDraft(null);
      setWorkflowYaml('');
      return;
    }
    setRepoDraft(next);
  };

  function applyWorkflowDraft(res: Awaited<ReturnType<typeof window.benri.draftWorkflowYaml>>) {
    if (res.yaml) {
      setWorkflowEditor(res.yaml);
    }
    if (res.summary) setWorkflowDraftSummary(res.summary);
    if (!res.ok) {
      setWorkflowDraftError(res.error ?? 'Could not draft workflow YAML.');
    }
  }

  const handleDraftWorkflowYaml = async () => {
    if (!initial?.id) {
      setWorkflowDraftError('Save the project first so its relay account can inspect the repo.');
      return;
    }
    if (relayAccountUnsaved) {
      setWorkflowDraftError(
        'Save your changes first so Benri can use the updated server and AI provider account.'
      );
      return;
    }
    const targetCol = gomindCollection.trim();
    if (!targetCol) {
      setWorkflowDraftError('Choose a collection in Gomind settings first.');
      return;
    }
    setWorkflowDrafting(true);
    setWorkflowDraftError(null);
    setWorkflowDraftSummary(null);
    try {
      const preferredProvider = PROVIDER_KINDS.find((provider) => assigned[provider].id);
      const res = await window.benri.draftWorkflowYaml({
        projectId: initial.id,
        collection: targetCol,
        provider: preferredProvider,
      });
      applyWorkflowDraft(res);
    } catch (err) {
      setWorkflowDraftError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorkflowDrafting(false);
    }
  };

  const reloadRepoWorkflow = async () => {
    if (!initial?.id || repoWorkflow.loading || workflowDrafting) return;
    if (
      repoWorkflowDirty &&
      !repoConflict &&
      !window.confirm('Discard your unsaved changes to benri.yaml and reload from the repository?')
    ) {
      return;
    }
    setRepoDraft(null);
    setRepoConflict(false);
    setWorkflowDraftError(null);
    setWorkflowDraftSummary(null);
    await loadRepoWorkflow(initial.id);
  };

  const repoWorkflowValidationError = (): string | null => {
    if (!repoWorkflowDirty) return null;
    if (!displayedWorkflowYaml.trim()) {
      return 'Workflow YAML cannot be empty when saving to the repository. Edit it or click Reload.';
    }
    if (parsedWorkflow && !parsedWorkflow.ok) {
      return parsedWorkflow.error;
    }
    return null;
  };

  const saveRepoWorkflowDraft = async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (!repoWorkflowDirty || !initial?.id || repoDraft === null) return { ok: true };
    const validationError = repoWorkflowValidationError();
    if (validationError) {
      setWorkflowDraftError(validationError);
      return { ok: false, error: validationError };
    }
    const res = await window.benri.writeRepoWorkflow({
      projectId: initial.id,
      yaml: repoDraft,
      expectedHash: repoWorkflow.hash,
    });
    if (!res.ok) {
      setRepoConflict(res.code === 'conflict');
      setWorkflowDraftError(res.error);
      return { ok: false, error: res.error };
    }
    const savedYaml = repoDraft.endsWith('\n') ? repoDraft : `${repoDraft}\n`;
    setRepoWorkflow({
      loading: false,
      yaml: savedYaml,
      hash: res.hash,
      path: res.path,
      error: null,
    });
    setRepoDraft(null);
    setRepoConflict(false);
    setWorkflowDraftError(null);
    return { ok: true };
  };

  const forgetSavedWorkflow = () => {
    setWorkflowYaml('');
    if (!usingRepoWorkflow) setRepoDraft(null);
    setRepoConflict(false);
    setWorkflowDraftSummary(null);
    setWorkflowDraftError(null);
  };

  return {
    workflowDrafting,
    parsedWorkflow,
    repoWorkflow,
    canWriteRepoWorkflow,
    repoTargetChanged,
    repoWorkflowDirty,
    repoConflict,
    usingRepoWorkflow,
    hasSavedWorkflow,
    usingSavedWorkflow,
    repoYaml,
    handleDraftWorkflowYaml,
    reloadRepoWorkflow,
    repoWorkflowValidationError,
    saveRepoWorkflowDraft,
    setWorkflowYaml: setWorkflowEditor,
    setWorkflowDraftError,
    forgetSavedWorkflow,
    displayedWorkflowYaml,
    workflowDraftSummary,
    workflowDraftError,
    workflowYaml,
  };
}
