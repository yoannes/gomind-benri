import { X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { type TeammateDraft, teammateNames } from './teammate-draft';

interface Props {
  login: string;
  existing?: string[];
  draft: TeammateDraft;
  onChange: (draft: TeammateDraft) => void;
  disabled?: boolean;
  errorId?: string;
}

export function TeammateInput({ login, existing = [], draft, onChange, disabled, errorId }: Props) {
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (errorId) input.current?.focus();
  }, [errorId]);

  function add(text: string) {
    if (!text) return;
    onChange({ names: teammateNames({ ...draft, text }, login, existing), text: '' });
  }

  function remove(name: string) {
    onChange({ ...draft, names: draft.names.filter((item) => item !== name) });
    input.current?.focus();
  }

  return (
    <div className="shared-teammates">
      <span id="shared-existing-members" className="shared-existing-members">
        {existing.map((name) => (
          <span key={name} className="badge badge-blue">
            {name}
          </span>
        ))}
        {draft.names.map((name) => (
          <span key={name} className="badge badge-blue">
            {name}
            <button
              className="shared-remove-teammate"
              type="button"
              aria-label={`Remove ${name}`}
              disabled={disabled}
              onClick={() => remove(name)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        ))}
      </span>
      <input
        ref={input}
        id="shared-members"
        type="text"
        value={draft.text}
        placeholder="Add SSH username"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        aria-invalid={!!errorId}
        aria-describedby={errorId ?? 'shared-members-hint shared-existing-members'}
        onChange={(event) => {
          const text = event.target.value;
          if (/[,\s]/.test(text)) add(text);
          else onChange({ ...draft, text });
        }}
        onBlur={() => add(draft.text)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          add(draft.text);
        }}
      />
    </div>
  );
}
