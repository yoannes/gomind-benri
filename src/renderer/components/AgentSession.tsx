import { useMemo, useState } from 'react';
import type { AgentState, AgentTranscriptEntry } from '../../shared/types';
import type { AgentRow } from '../workspace-sessions';
import { AgentChat } from './AgentChat';
import type { ChatAction, ChatDraft } from './chat-draft';
import { useInspectorStream } from './use-inspector-stream';

export function AgentSession({
  row,
  projectId,
  active,
  actionsHost,
  draft,
  onDraft,
}: {
  row: AgentRow;
  projectId: string;
  active: boolean;
  actionsHost: HTMLElement | null;
  draft: ChatDraft;
  onDraft: (action: ChatAction) => void;
}) {
  const [live, setLive] = useState(true);
  const [entries, setEntries] = useState<AgentTranscriptEntry[]>([]);
  const [agentLiveState, setAgentLiveState] = useState<AgentState | null>(null);
  const [turnId, setTurnId] = useState<string>();
  const [providerSessionId, setProviderSessionId] = useState<string | null>(null);
  const [agentReadOnly, setAgentReadOnly] = useState<boolean | undefined>(undefined);
  const [limited, setLimited] = useState(false);
  const { agent } = row;
  const request = useMemo(
    () =>
      agent.sessionId ? { kind: 'agent' as const, projectId, sessionId: agent.sessionId } : null,
    [projectId, agent.sessionId]
  );
  const { subId, loading, error, source, updatedAt } = useInspectorStream(
    request,
    active && live,
    (ev) => {
      if (ev.entries) {
        setEntries(ev.entries);
        onDraft({ type: 'transcript', entries: ev.entries });
      }
      if (ev.agentState) setAgentLiveState(ev.agentState);
      setTurnId(ev.turnId);
      if (ev.providerSessionId !== undefined) setProviderSessionId(ev.providerSessionId);
      if (typeof ev.readOnly === 'boolean') setAgentReadOnly(ev.readOnly);
      if (typeof ev.limited === 'boolean') setLimited(ev.limited);
    }
  );

  return (
    <AgentChat
      projectId={projectId}
      agent={agent}
      active={active}
      actionsHost={actionsHost}
      state={agentLiveState ?? agent.state}
      turnId={turnId}
      providerSessionId={providerSessionId ?? agent.providerSessionId}
      readOnly={agent.readOnly || agentReadOnly}
      entries={entries}
      loading={loading || (live && !subId && !error)}
      limited={limited}
      live={live}
      onToggleLive={() => setLive((prev) => !prev)}
      error={error}
      updatedAt={updatedAt}
      source={source}
      draft={draft}
      onDraft={onDraft}
    />
  );
}
