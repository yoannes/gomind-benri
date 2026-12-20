import { CheckCircle2, CircleAlert, Loader2, Square } from 'lucide-react';
import { useState } from 'react';
import type { BenriJob, JobStatus } from '../../shared/jobs';
import { formatTime } from '../format-time';
import './jobs.css';

const labels: Record<JobStatus, string> = {
  running: 'Running',
  stopping: 'Stopping',
  cancelled: 'Stopped',
  failed: 'Failed',
  succeeded: 'Completed',
  interrupted: 'Interrupted',
};

function active(job: BenriJob) {
  return job.status === 'running' || job.status === 'stopping';
}

interface Props {
  jobs?: BenriJob[] | null;
  projectId: string;
  readOnly?: boolean;
  compact?: boolean;
}

function JobRow({
  job,
  projectId,
  readOnly,
}: {
  job: BenriJob;
  projectId: string;
  readOnly?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function stop() {
    if (pending || readOnly || job.status !== 'running') return;
    setPending(true);
    setError('');
    try {
      const result = await window.benri.stopBenriJob({
        projectId,
        sessionId: job.sessionId,
        jobId: job.jobId,
        worktreePath: job.worktreePath,
      });
      if (!result.ok) setError(result.error);
    } catch {
      setError('Could not confirm the stop. Check the job status.');
    } finally {
      setPending(false);
    }
  }
  const Icon = active(job) ? Loader2 : job.status === 'succeeded' ? CheckCircle2 : CircleAlert;
  const stamp = new Date((job.finishedAt ?? job.startedAt) * 1000).toISOString();
  return (
    <li className="benri-job" data-nested={Boolean(job.parentJobId)} data-status={job.status}>
      <Icon size={13} className={active(job) ? 'spin' : undefined} aria-hidden="true" />
      <span className="benri-job-name">{job.title}</span>
      <span>
        {labels[job.status]}
        {job.exitCode ? ` · exit ${job.exitCode}` : ''}
      </span>
      <time dateTime={stamp}>{formatTime(stamp)}</time>
      {job.status === 'running' && !readOnly && (
        <button
          type="button"
          className="btn btn-sm"
          aria-label={`Stop ${job.title}`}
          disabled={pending}
          onClick={() => void stop()}
        >
          <Square size={10} /> {pending ? 'Stopping…' : 'Stop'}
        </button>
      )}
      {error && active(job) && <span role="alert">{error}</span>}
    </li>
  );
}

export function JobList({ jobs, projectId, readOnly, compact }: Props) {
  if (jobs === null)
    return (
      <span className="benri-jobs" role="status">
        Job status unavailable
      </span>
    );
  if (!jobs?.length) return null;
  const running = jobs.filter(active).length;
  const rows = (
    <ul>
      {jobs.map((job) => (
        <JobRow key={job.jobId} job={job} projectId={projectId} readOnly={readOnly} />
      ))}
    </ul>
  );
  const label = `Jobs · ${running} running · ${jobs.length} total`;
  return compact ? (
    <details className="benri-jobs compact">
      <summary>{label}</summary>
      {rows}
    </details>
  ) : (
    <section className="benri-jobs" aria-label="Step jobs">
      <strong>{label}</strong>
      {rows}
    </section>
  );
}
