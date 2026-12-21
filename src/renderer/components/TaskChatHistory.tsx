import { Check, History, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import type { TaskChatConversation } from '../../shared/task-chat';
import { providerLabel } from '../../shared/types';
import { ProviderIcon } from './ProviderIcon';
import './task-chat-history.css';

interface Props {
  conversations: TaskChatConversation[];
  selectedId: string | null;
  deleting: boolean;
  onSelect: (id: string) => void;
  onRemove: (id: string) => void;
}

const timestamp = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export function TaskChatHistory({
  conversations,
  selectedId,
  deleting,
  onSelect,
  onRemove,
}: Props) {
  const [confirm, setConfirm] = useState<string | null>(null);
  if (!conversations.length) {
    return (
      <div className="task-chat-empty">
        <History size={20} />
        <strong>No chats yet</strong>
        <span>Your conversations appear here after the first reply.</span>
      </div>
    );
  }
  return (
    <ul className="task-chat-history" aria-label="Task chat history" aria-busy={deleting}>
      {conversations.map(({ id, updatedAtMs, turns }) => {
        const title = turns[0].question;
        const last = turns[turns.length - 1];
        const active = id === selectedId;
        const confirming = confirm === id;
        return (
          <li key={id}>
            <button
              type="button"
              className="task-chat-row"
              aria-current={active}
              title={title}
              disabled={deleting}
              onClick={() => onSelect(id)}
            >
              <strong>{title}</strong>
              <span>
                <ProviderIcon provider={last.provider} />
                {providerLabel(last.provider)} · {turns.length}{' '}
                {turns.length === 1 ? 'reply' : 'replies'}
                <time dateTime={new Date(updatedAtMs).toISOString()}>
                  {timestamp.format(updatedAtMs)}
                </time>
              </span>
              {active && <Check size={15} />}
            </button>
            <div className="task-chat-confirm">
              <button
                type="button"
                className="btn btn-icon task-chat-delete"
                title={confirming ? 'Cancel deletion' : 'Delete conversation'}
                aria-label={confirming ? 'Cancel deletion' : `Delete conversation “${title}”`}
                disabled={deleting}
                onClick={() => setConfirm(confirming ? null : id)}
              >
                {confirming ? <X size={14} /> : <Trash2 size={14} />}
              </button>
              {confirming && (
                <button
                  className="btn btn-sm btn-danger"
                  type="button"
                  disabled={deleting}
                  onClick={() => {
                    setConfirm(null);
                    onRemove(id);
                  }}
                >
                  Delete chat
                </button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
