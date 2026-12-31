import { useMemo, useState } from 'react';
import type { BenriJob } from '../../shared/jobs';
import type { AgentState, AgentTranscriptEntry, ClaudeUsageLimit } from '../../shared/types';
import type { AgentRow } from '../workspace-sessions';
import { AgentChat } from './AgentChat';
import type { ChatAction, ChatDraft } from './chat-draft';
import { JobList } from './JobList';
import { useInspectorStream } from './use-inspector-stream';

export function AgentSession({
  row,
  projectId,
  accountId,
  active,
  offline = false,
  actionsHost,
  draft,
  onDraft,
}: {
  row: AgentRow;
  projectId: string;
  accountId?: string;
  active: boolean;
  offline?: boolean;
  actionsHost: HTMLElement | null;
  draft: ChatDraft;
  onDraft: (action: ChatAction) => void;
}) {
  const [jobs, setJobs] = useState<BenriJob[] | null>();
  const [live, setLive] = useState(true);
  const [entries, setEntries] = useState<AgentTranscriptEntry[]>([]);
  const [agentLiveState, setAgentLiveState] = useState<AgentState | null>(null);
  const [turnId, setTurnId] = useState<string>();
  const [usageLimit, setUsageLimit] = useState<ClaudeUsageLimit | null>(null);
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
      if (ev.jobs !== undefined) {
        setJobs(ev.jobs);
        return;
      }
      if (ev.entries) {
        setEntries(ev.entries);
        onDraft({ type: 'transcript', entries: ev.entries });
      }
      if (ev.agentState) setAgentLiveState(ev.agentState);
      if (ev.claudeUsageLimit !== undefined) setUsageLimit(ev.claudeUsageLimit);
      setTurnId(ev.turnId);
      if (ev.providerSessionId !== undefined) setProviderSessionId(ev.providerSessionId);
      if (typeof ev.readOnly === 'boolean') setAgentReadOnly(ev.readOnly);
      if (typeof ev.limited === 'boolean') setLimited(ev.limited);
    }
  );

  return (
    <>
      <JobList
        compact
        jobs={jobs?.filter((job) => job.sessionId === agent.sessionId) ?? jobs}
        projectId={projectId}
        readOnly={agent.readOnly || agentReadOnly || !live || !!error}
      />
      <AgentChat
        projectId={projectId}
        agent={agent}
        accountId={accountId}
        active={active}
        actionsHost={actionsHost}
        state={agentLiveState ?? agent.state}
        turnId={turnId}
        usageLimit={usageLimit}
        providerSessionId={providerSessionId ?? agent.providerSessionId}
        readOnly={agent.readOnly || agentReadOnly}
        entries={entries}
        loading={loading || (live && !subId && !error)}
        limited={limited}
        live={live}
        onToggleLive={() => setLive((prev) => !prev)}
        error={error ?? (offline ? 'Waiting for the connection to resume…' : null)}
        updatedAt={updatedAt}
        source={source}
        draft={draft}
        onDraft={onDraft}
      />
    </>
  );
}
