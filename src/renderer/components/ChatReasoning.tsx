import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import {
  type CodexModelChoice,
  providerEfforts,
  type ReasoningEffort,
} from '../../shared/autopilot-model';
import {
  type AgentChatStats,
  type AgentTranscriptEntry,
  type ProviderKind,
  providerLabel,
} from '../../shared/types';
import { effortLabel } from './autopilot-agent-label';
import { ProviderIcon } from './ProviderIcon';
import './chat-reasoning.css';

interface Props {
  projectId: string;
  provider: ProviderKind;
  chat?: AgentChatStats | null;
  entries: AgentTranscriptEntry[];
  effort: ReasoningEffort | null;
  disabled: boolean;
  onChange: (level: ReasoningEffort | null) => void;
}

function useEfforts({ projectId, provider, chat }: Props, open: boolean) {
  const [choices, setChoices] = useState<CodexModelChoice[] | null>();
  useEffect(() => {
    if (!open || provider !== 'codex' || choices !== undefined) return;
    let cancelled = false;
    void window.benri
      .listAutopilotCodexModels(projectId)
      .catch(() => null)
      .then((items) => {
        if (!cancelled) setChoices(items);
      });
    return () => {
      cancelled = true;
    };
  }, [open, provider, projectId, choices]);

  if (provider === 'codex' && choices === undefined) return null;
  return providerEfforts(provider, chat?.model, choices);
}

function EffortPicker(props: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { provider, chat, effort, disabled, onChange } = props;
  const levels = useEfforts(props, open);
  const model = chat?.model ?? providerLabel(provider);
  const label = effort ? effortLabel(effort) : 'Default';
  return (
    <>
      <button
        type="button"
        className="chat-effort"
        popoverTarget={id}
        aria-label={`Reasoning effort, ${label}, ${model}`}
        title={`${model} · Reasoning effort for the next message`}
        disabled={disabled}
      >
        <ProviderIcon provider={provider} />
        <span className="chat-model">{model}</span>
        {label}
        <ChevronDown size={13} />
      </button>
      <section
        id={id}
        popover="auto"
        aria-label="Reasoning effort"
        className="chat-settings-popover chat-efforts"
        onToggle={(event) => setOpen(event.newState === 'open')}
      >
        <strong>Reasoning effort</strong>
        <small>{model} · Applies from the next message</small>
        {[null, ...(levels ?? [])].map((level) => (
          <button
            type="button"
            key={level ?? 'default'}
            aria-pressed={effort === level}
            disabled={disabled}
            popoverTarget={id}
            popoverTargetAction="hide"
            onClick={() => onChange(level)}
          >
            {level ? effortLabel(level) : 'Default'}
            {effort === level && <Check size={15} />}
          </button>
        ))}
        {!levels && <small role="status">Loading Codex effort levels…</small>}
      </section>
    </>
  );
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

function visibleTokens(entries: AgentTranscriptEntry[]) {
  const characters = entries.reduce(
    (total, entry) => (entry.kind === 'message' ? total + (entry.text?.length ?? 0) : total),
    0
  );
  return Math.ceil(characters / 4);
}

function useContextSize({ entries, chat }: Pick<Props, 'entries' | 'chat'>) {
  const used = chat?.usedTokens;
  const capacity = chat?.windowTokens;
  const estimate = useMemo(
    () => (used === undefined ? visibleTokens(entries) : 0),
    [entries, used]
  );
  const tokens = used ?? estimate;
  const percent = capacity && used !== undefined ? Math.round((100 * used) / capacity) : undefined;
  const prefix = chat?.estimated || used === undefined ? '≈' : '';
  const size = capacity ? ` of ${capacity.toLocaleString()}` : '';
  const detail =
    used === undefined
      ? estimate
        ? `About ${estimate.toLocaleString()} tokens in visible messages`
        : 'No context usage reported yet'
      : `${prefix}${used.toLocaleString()}${size} tokens used`;
  const value = percent !== undefined ? `${percent}%` : compact.format(tokens);
  const label = used !== undefined || estimate ? `${prefix}${value}` : '—';
  return { used, capacity, estimate, percent, detail, label };
}

function ContextMeter(props: Pick<Props, 'entries' | 'chat'>) {
  const id = useId();
  const { chat } = props;
  const { used, capacity, estimate, percent, detail, label } = useContextSize(props);
  return (
    <>
      <button
        type="button"
        className="chat-context"
        popoverTarget={id}
        title={detail}
        aria-label={`Context window, ${detail}`}
        data-near-limit={percent !== undefined && percent >= 90}
      >
        <svg
          width="17"
          height="17"
          viewBox="0 0 20 20"
          aria-hidden="true"
          fill="none"
          strokeWidth="2.5"
        >
          <circle cx="10" cy="10" r="7.5" stroke="currentColor" opacity=".32" />
          {percent !== undefined && (
            <circle
              cx="10"
              cy="10"
              r="7.5"
              stroke="currentColor"
              pathLength="100"
              strokeDasharray={`${Math.min(percent, 100)} 100`}
              transform="rotate(-90 10 10)"
            />
          )}
        </svg>
        {label}
      </button>
      <section
        id={id}
        popover="auto"
        className="chat-settings-popover chat-context-info"
        aria-label="Context window"
      >
        <strong>Context window</strong>
        <span>{detail}</span>
        {percent !== undefined && <progress max="100" value={percent} aria-label="Context used" />}
        {capacity && used === undefined && (
          <span>Window size · {capacity.toLocaleString()} tokens</span>
        )}
        {!capacity && <small>The provider hasn’t reported a window size.</small>}
        {used === undefined && estimate > 0 && (
          <small>
            Rough estimate from visible text. Tools, images and compaction can change actual usage.
          </small>
        )}
        {chat?.estimated && <small>The provider estimated this usage.</small>}
        {chat?.turnInputTokens !== undefined && (
          <small>
            Last turn across all calls · {chat.turnInputTokens.toLocaleString()} input tokens
          </small>
        )}
      </section>
    </>
  );
}

export function ChatReasoning(props: Props) {
  return (
    <div className="chat-reasoning">
      <EffortPicker {...props} />
      <ContextMeter chat={props.chat} entries={props.entries} />
    </div>
  );
}
