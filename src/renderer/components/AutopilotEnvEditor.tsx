import { KeyRound, Loader2, Lock, Plus, Trash2 } from 'lucide-react';
import { type EnvDraft, makeEnvDraft } from './autopilot-env-draft';

interface Props {
  id: string;
  rows: EnvDraft[];
  loading: boolean;
  canEdit: boolean;
  loadError: string | null;
  hasCodeReview: boolean;
  disabled: boolean;
  onChange: (next: EnvDraft[]) => void;
}

function EnvRow({
  row,
  editable,
  onUpdate,
  onRemove,
}: {
  row: EnvDraft;
  editable: boolean;
  onUpdate: (patch: Partial<EnvDraft>) => void;
  onRemove: () => void;
}) {
  const placeholder =
    row.secret && row.keepExisting
      ? '•••••••• (saved on relay)'
      : row.secret
        ? 'Secret value'
        : 'Value';

  return (
    <div className="autopilot-env-row">
      <input
        type="text"
        className="mono"
        value={row.name}
        disabled={!editable}
        maxLength={128}
        spellCheck={false}
        autoComplete="off"
        aria-label="Variable name"
        placeholder="TYPESAFE_API_KEY"
        onChange={(e) => onUpdate({ name: e.target.value, keepExisting: false, wasSecret: false })}
      />
      <input
        type={row.secret ? 'password' : 'text'}
        className="mono"
        value={row.value}
        disabled={!editable}
        spellCheck={false}
        autoComplete="new-password"
        aria-label={`Value for ${row.name.trim() || 'environment variable'}`}
        placeholder={placeholder}
        onChange={(e) => onUpdate({ value: e.target.value, keepExisting: false })}
      />
      <label className="autopilot-env-secret">
        <input
          type="checkbox"
          checked={row.secret}
          disabled={!editable}
          onChange={(e) => {
            const nextSecret = e.target.checked;
            if (!nextSecret && row.keepExisting) {
              onUpdate({ secret: false, keepExisting: false, value: '' });
            } else {
              onUpdate({
                secret: nextSecret,
                keepExisting: nextSecret && row.wasSecret && row.value === '',
              });
            }
          }}
        />
        <span>Secret</span>
      </label>
      {editable && (
        <button
          type="button"
          className="btn btn-icon btn-sm"
          title="Remove variable"
          aria-label={`Remove ${row.name.trim() || 'environment variable'}`}
          onClick={onRemove}
        >
          <Trash2 size={13} />
        </button>
      )}
    </div>
  );
}

export function AutopilotEnvEditor({
  id,
  rows,
  loading,
  canEdit,
  loadError,
  hasCodeReview,
  disabled,
  onChange,
}: Props) {
  const editable = canEdit && !disabled && !loading && !loadError;
  const hasTypesafe = rows.some((row) => row.name.trim() === 'TYPESAFE_API_KEY');

  const updateRow = (index: number, patch: Partial<EnvDraft>) => {
    onChange(rows.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };

  const removeRow = (index: number) => {
    onChange(rows.filter((_, i) => i !== index));
  };

  return (
    <div className="field">
      <div className="autopilot-env-head">
        <label htmlFor={`${id}-add-env`}>Environment variables</label>
        <span className="autopilot-env-scope">
          Stored on relay · shared across all flows · never written to <code>benri.yaml</code>
        </span>
      </div>

      {loading ? (
        <div className="skill-loading" role="status">
          <Loader2 size={14} className="spin" /> Loading relay environment…
        </div>
      ) : loadError ? (
        <div className="autopilot-env-notice" role="status">
          {loadError} Flow steps can still be saved without changing relay environment variables.
        </div>
      ) : (
        <div className="autopilot-env-box">
          {!canEdit && (
            <div className="autopilot-env-notice" role="status">
              <Lock size={12} /> Managed by the project host on the relay. Secret values stay
              hidden.
            </div>
          )}

          {rows.length > 0 && (
            <div className="autopilot-env-list">
              {rows.map((row, index) => (
                <EnvRow
                  key={row.key}
                  row={row}
                  editable={editable}
                  onUpdate={(patch) => updateRow(index, patch)}
                  onRemove={() => removeRow(index)}
                />
              ))}
            </div>
          )}

          {editable && (
            <div className="autopilot-env-actions">
              <button
                id={`${id}-add-env`}
                type="button"
                className="btn btn-sm"
                disabled={rows.length >= 64}
                onClick={() => onChange([...rows, makeEnvDraft()])}
              >
                <Plus size={13} /> Add variable
              </button>
              {hasCodeReview && !hasTypesafe && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={rows.length >= 64}
                  onClick={() => onChange([...rows, makeEnvDraft('TYPESAFE_API_KEY', true)])}
                >
                  <KeyRound size={12} /> Add TYPESAFE_API_KEY
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
