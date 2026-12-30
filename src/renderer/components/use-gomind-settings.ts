import { useEffect, useMemo, useRef, useState } from 'react';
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

export function useWorkflowSettings(
  initial: ProjectConfig | null,
  gomindCollection: string,
  assigned: Record<ProviderKind, { id: string }>
) {
  // Local benri.yaml draft. Empty means "no copy saved in Benri", so the editor
  // shows the repository file without writing it into the project.
  const [workflowYaml, setWorkflowYaml] = useState(initial?.workflowYaml ?? '');
  const [repoWorkflow, setRepoWorkflow] = useState<{
    loading: boolean;
    yaml: string | null;
    path: string | null;
    error: string | null;
  }>({ loading: Boolean(initial?.id), yaml: null, path: null, error: null });
  const [workflowDrafting, setWorkflowDrafting] = useState(false);
  const [workflowDraftSummary, setWorkflowDraftSummary] = useState<string | null>(null);
  const [workflowDraftError, setWorkflowDraftError] = useState<string | null>(null);

  function applyWorkflowDraft(res: Awaited<ReturnType<typeof window.benri.draftWorkflowYaml>>) {
    if (res.yaml) {
      setWorkflowYaml(res.yaml);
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

  useEffect(() => {
    const projectId = initial?.id;
    if (!projectId) return;
    let cancelled = false;
    void window.benri
      .readRepoWorkflow(projectId)
      .then((res) => {
        if (cancelled) return;
        setRepoWorkflow({
          loading: false,
          yaml: res.yaml?.trim() ? res.yaml : null,
          path: res.path,
          error: res.ok ? null : res.error,
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setRepoWorkflow({
          loading: false,
          yaml: null,
          path: null,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [initial?.id]);

  const repoYaml = repoWorkflow.yaml?.trim() ? repoWorkflow.yaml : '';
  const usingRepoWorkflow = Boolean(repoYaml);
  const hasSavedWorkflow = Boolean(workflowYaml.trim());
  const usingSavedWorkflow = !usingRepoWorkflow && hasSavedWorkflow;
  const displayedWorkflowYaml = usingRepoWorkflow ? repoYaml : workflowYaml;

  const parsedWorkflow = useMemo(() => {
    if (!displayedWorkflowYaml.trim()) return null;
    return parseWorkflowYaml(displayedWorkflowYaml, gomindCollection);
  }, [displayedWorkflowYaml, gomindCollection]);

  const forgetSavedWorkflow = () => {
    setWorkflowYaml('');
    setWorkflowDraftSummary(null);
    setWorkflowDraftError(null);
  };

  return {
    workflowDrafting,
    parsedWorkflow,
    repoWorkflow,
    usingRepoWorkflow,
    hasSavedWorkflow,
    usingSavedWorkflow,
    repoYaml,
    handleDraftWorkflowYaml,
    setWorkflowYaml,
    setWorkflowDraftError,
    forgetSavedWorkflow,
    displayedWorkflowYaml,
    workflowDraftSummary,
    workflowDraftError,
    workflowYaml,
  };
}
