import { useId } from 'react';
import { type AutopilotStep, reviewRoundError } from '../../shared/autopilot';

export function ReviewRoundField({
  steps,
  index,
  disabled,
  onChange,
}: {
  steps: AutopilotStep[];
  index: number;
  disabled: boolean;
  onChange: (limit: number) => void;
}) {
  const hint = useId();
  const control = useId();
  const review = steps[index];
  if (review.type !== 'code_review') return null;
  const before = steps[index - 1];
  const after = steps[index + 1];
  const ready = before?.type === 'skill' && after?.type === 'skill';
  const limit = review.maxRounds ?? 1;
  const error = reviewRoundError(steps, index);
  let description =
    'To repeat rounds, add a repair skill before Code review and a verification skill after it.';
  if (ready) {
    description =
      limit === 1
        ? 'Choose more rounds to retry when verification finds a branch failure.'
        : `After a recovery commit, repeat Code review → ${after.skill || 'verification'}. Coverage skills repeat only for confirmed coverage gaps.`;
  }
  return (
    <div className="field autopilot-review-rounds">
      <label htmlFor={control}>Maximum review rounds</label>
      <select
        id={control}
        aria-label={`Step ${index + 1} maximum review rounds`}
        aria-describedby={hint}
        aria-invalid={Boolean(error)}
        value={limit}
        disabled={disabled || (!ready && limit === 1)}
        onChange={(event) => onChange(Number(event.target.value))}
      >
        <option value={1}>1 round</option>
        <option value={2}>Up to 2 rounds</option>
        <option value={3}>Up to 3 rounds</option>
      </select>
      <span id={hint}>{error ?? description}</span>
    </div>
  );
}
