import { PROVIDER_KINDS, type ProviderKind, providerLabel } from '../../shared/types';
import type { useAgentEfforts } from '../use-agent-efforts';
import { effortLabel } from './autopilot-agent-label';
import { ProviderIcon } from './ProviderIcon';

interface Props {
  efforts: ReturnType<typeof useAgentEfforts>;
}

function DefaultEffortField({ efforts, provider }: Props & { provider: ProviderKind }) {
  const selected = efforts.saved[provider];
  const levels = efforts.levels[provider];
  const loading = efforts.available && levels === undefined;
  return (
    <label>
      <span>
        <ProviderIcon provider={provider} />
        {providerLabel(provider)}
      </span>
      <select
        aria-label={`${providerLabel(provider)} default effort`}
        value={selected ?? ''}
        disabled={!efforts.available || loading || (!levels?.length && !selected)}
        onChange={(event) => efforts.change(provider, event.target.value)}
      >
        <option value="">{loading ? 'Loading…' : 'Provider default'}</option>
        {selected && !levels?.includes(selected) && (
          <option disabled hidden value={selected}>
            {loading ? 'Loading…' : `${effortLabel(selected)} (inactive)`}
          </option>
        )}
        {levels?.map((level) => (
          <option key={level} value={level}>
            {effortLabel(level)}
          </option>
        ))}
      </select>
      {levels === null && <small role="status">Levels unavailable</small>}
      {levels?.length === 0 && <small role="status">No adjustable effort</small>}
    </label>
  );
}

export function DefaultEffortFields(props: Props) {
  return (
    <section className="usage-efforts" aria-label="Default reasoning effort">
      <div className="usage-effort-heading">
        <h3>Default reasoning effort</h3>
        <span>For chats in this project</span>
      </div>
      <div className="usage-effort-fields">
        {PROVIDER_KINDS.map((provider) => (
          <DefaultEffortField key={provider} provider={provider} {...props} />
        ))}
      </div>
      {props.efforts.error && (
        <p className="usage-error" role="alert">
          {props.efforts.error}
        </p>
      )}
    </section>
  );
}
