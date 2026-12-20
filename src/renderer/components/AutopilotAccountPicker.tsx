import { useId } from 'react';
import { type ProviderKind, providerLabel } from '../../shared/types';
import { ProviderIcon } from './ProviderIcon';

interface Props {
  choices: { provider: ProviderKind; label: string }[];
  serverDefaults: ProviderKind[];
  disabled: boolean;
  onChange: (providers: ProviderKind[]) => void;
}

export function AutopilotAccountPicker({ choices, serverDefaults, disabled, onChange }: Props) {
  const id = useId();
  if (!choices.length) return null;
  return (
    <div className="field">
      <div className={choices.length > 1 ? 'form-grid' : 'field'}>
        {choices.map(({ provider, label }) => (
          <div className="field" key={provider}>
            <label htmlFor={`${id}-${provider}`}>
              <ProviderIcon provider={provider} /> {providerLabel(provider)} account
            </label>
            <select
              id={`${id}-${provider}`}
              aria-describedby={`${id}-hint`}
              disabled={disabled}
              value={serverDefaults.includes(provider) ? 'server' : 'project'}
              onChange={(event) => {
                const next = serverDefaults.filter((item) => item !== provider);
                if (event.target.value === 'server') next.push(provider);
                onChange(next);
              }}
            >
              <option value="project">{label}</option>
              <option value="server">Server default</option>
            </select>
          </div>
        ))}
      </div>
      <span className="field-hint" id={`${id}-hint`}>
        Choose Server default for MCP connections set up in the server terminal. Each provider uses
        one account throughout this run.
      </span>
    </div>
  );
}
