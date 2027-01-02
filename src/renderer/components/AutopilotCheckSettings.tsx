import { useId } from 'react';
import type { AutopilotConfig } from '../../shared/autopilot';

type Policy = NonNullable<AutopilotConfig['baselineFailures']>;

export function AutopilotCheckSettings({
  attempts,
  baseline,
  busy,
  onAttempts,
  onBaseline,
}: {
  attempts?: number;
  baseline: Policy;
  busy: boolean;
  onAttempts: (attempts: number | undefined) => void;
  onBaseline: (policy: Policy) => void;
}) {
  const id = useId();
  return (
    <div className="flow-agent">
      <h4>Test verification</h4>
      <p className="field-hint">
        Benri checks job exits and returns failures to the same agent. Coverage and verification
        share one repair limit across review rounds.
      </p>
      <div className="field">
        <label htmlFor={id}>Automatic repairs</label>
        <select
          id={id}
          value={attempts ?? 'default'}
          disabled={busy}
          onChange={(event) => {
            const value = event.target.value;
            onAttempts(value === 'default' ? undefined : Number(value));
          }}
        >
          <option value="default">Default · 2 for tests, off for other steps</option>
          <option value={0}>Off · stop on failure</option>
          <option value={1}>1 attempt, then stop</option>
          <option value={2}>2 attempts, then pass managed test failures</option>
        </select>
        {(attempts ?? 2) === 2 && (
          <p className="field-hint">
            After two repairs, outstanding test failures count as SUCCESS and the next step can
            start, including shipping. You can see the actual results in Jobs.
          </p>
        )}
      </div>
      <div className="field">
        <label htmlFor={`${id}-baseline`}>Pre-existing failures · all project flows</label>
        <select
          id={`${id}-baseline`}
          value={baseline}
          disabled={busy}
          onChange={(event) => {
            const value = event.target.value;
            if (value === 'block' || value === 'report' || value === 'repair') onBaseline(value);
          }}
        >
          <option value="report">Record confirmed unrelated failures and continue</option>
          <option value="repair">Repair when authorized</option>
          <option value="block">Stop for input</option>
        </select>
        <p className="field-hint">
          Reporting requires evidence from the merge base. Project permissions still apply.
        </p>
      </div>
    </div>
  );
}
