import { useMemo, useState } from 'react';
import type { BenriJob } from '../../shared/jobs';
import type {
  AgentChatStats,
  AgentState,
  AgentTranscriptEntry,
  ClaudeUsageLimit,
  InspectorStreamEvent,
} from '../../shared/types';
import type { AgentRow } from '../workspace-sessions';
import { AgentChat } from './AgentChat';
import type { ChatAction, ChatDraft } from './chat-draft';
import { JobList } from './JobList';
import { useInspectorStream } from './use-inspector-stream';

interface LiveAgentMeta {
  state?: AgentState;
  chat?: AgentChatStats | null;
  turnId?: string;
  usageLimit?: ClaudeUsageLimit | null;
  providerSessionId?: string | null;
  autoRecheck?: boolean;
  readOnly?: boolean;
  limited?: boolean;
}

function mergeLiveMeta(prev: LiveAgentMeta, ev: InspectorStreamEvent): LiveAgentMeta {
  return {
    state: ev.agentState ?? prev.state,
    turnId: ev.turnId,
    chat: ev.chat !== undefined ? ev.chat : prev.chat,
    usageLimit: ev.claudeUsageLimit !== undefined ? ev.claudeUsageLimit : prev.usageLimit,
    providerSessionId:
      ev.providerSessionId !== undefined ? ev.providerSessionId : prev.providerSessionId,
    autoRecheck: typeof ev.autoRecheck === 'boolean' ? ev.autoRecheck : prev.autoRecheck,
    readOnly: typeof ev.readOnly === 'boolean' ? ev.readOnly : prev.readOnly,
    limited: typeof ev.limited === 'boolean' ? ev.limited : prev.limited,
  };
}

export function AgentSession({
  row,
  projectId,
  accountId,
  canAutoRecheck,
  autopilotRechecking,
  active,
  offline = false,
  actionsHost,
  draft,
  onDraft,
}: {
  row: AgentRow;
  projectId: string;
  accountId?: string;
  canAutoRecheck?: boolean;
  autopilotRechecking?: boolean;
  active: boolean;
  offline?: boolean;
  actionsHost: HTMLElement | null;
  draft: ChatDraft;
  onDraft: (action: ChatAction) => void;
}) {
  const [jobs, setJobs] = useState<BenriJob[] | null>();
  const [live, setLive] = useState(true);
  const [entries, setEntries] = useState<AgentTranscriptEntry[]>([]);
  const [meta, setMeta] = useState<LiveAgentMeta>({});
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
      setMeta((prev) => mergeLiveMeta(prev, ev));
    }
  );

  return (
    <>
      <JobList
        compact
        jobs={jobs?.filter((job) => job.sessionId === agent.sessionId) ?? jobs}
        projectId={projectId}
        readOnly={agent.readOnly || meta.readOnly || !live || !!error}
      />
      <AgentChat
        projectId={projectId}
        agent={agent}
        accountId={accountId}
        canAutoRecheck={canAutoRecheck}
        autoRecheck={meta.autoRecheck ?? agent.autoRecheck}
        autopilotRechecking={autopilotRechecking}
        active={active}
        actionsHost={actionsHost}
        state={meta.state ?? agent.state}
        turnId={meta.turnId}
        chat={meta.chat}
        usageLimit={meta.usageLimit ?? null}
        providerSessionId={meta.providerSessionId ?? agent.providerSessionId}
        readOnly={agent.readOnly || meta.readOnly}
        entries={entries}
        loading={loading || (live && !subId && !error)}
        limited={Boolean(meta.limited)}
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
