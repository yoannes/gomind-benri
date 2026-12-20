import type { StageProgress } from '../../shared/jobs';
import { formatTime } from '../format-time';

export function StepProgress({
  updates,
  attempt,
}: {
  updates?: StageProgress[] | null;
  attempt: number;
}) {
  if (updates === null) return <span role="status">Progress unavailable</span>;
  if (!updates?.length) return null;
  const latest = updates[updates.length - 1];
  const stamp = new Date(latest.updatedAt * 1000).toISOString();
  return (
    <section className="benri-stages" aria-label="Step progress">
      <div className="benri-stages-meta">
        <strong>Attempt {attempt}</strong>
        <time dateTime={stamp}>Last report {formatTime(stamp)}</time>
      </div>
      {updates.map((update) => (
        <div className="benri-stage" key={update.stage}>
          <span>{update.stage}</span>
          <progress aria-label={update.stage} value={update.completed} max={update.total} />
          <span>
            {update.completed} / {update.total}
          </span>
          {update.message && <span className="benri-stage-message">{update.message}</span>}
        </div>
      ))}
    </section>
  );
}
