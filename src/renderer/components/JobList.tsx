import { CheckCircle2, CircleAlert, Clock, Loader2, Square } from 'lucide-react';
import { useState } from 'react';
import type { BenriJob, JobStatus, PlaywrightReport } from '../../shared/jobs';
import { formatTime } from '../format-time';
import './jobs.css';

const labels: Record<JobStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  stopping: 'Stopping',
  cancelled: 'Stopped',
  failed: 'Failed',
  succeeded: 'Completed',
  interrupted: 'Interrupted',
};

function stoppable(job: BenriJob) {
  return job.status === 'running' || job.status === 'queued';
}

function working(job: BenriJob) {
  return job.status === 'running' || job.status === 'stopping';
}

function elapsed(ms: number) {
  if (ms < 1000) return '<1s';
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function measurements(report: PlaywrightReport) {
  const fields: string[] = [];
  fields.push(`Waited ${elapsed(report.waitMs)}`);
  if (report.runMs !== null) fields.push(`Run ${elapsed(report.runMs)}`);
  const cpus = report.cpuCount === null ? '' : ` / ${report.cpuCount} CPUs`;
  if (report.peakLoad1 !== null) fields.push(`Peak load ${report.peakLoad1}${cpus}`);
  if (report.peakCpuPercent !== null) fields.push(`Peak CPU ${report.peakCpuPercent}%`);
  if (report.peakIoWaitPercent !== null) fields.push(`Peak I/O wait ${report.peakIoWaitPercent}%`);
  if (report.minAvailableMib !== null)
    fields.push(`Min available RAM ${(report.minAvailableMib / 1024).toFixed(1)} GiB`);
  return fields;
}

function PlaywrightStats({ job }: { job: BenriJob }) {
  const report = job.playwright;
  if (!report) return null;
  const fields = ['Playwright'];
  if (job.status === 'queued') {
    fields.push('Waiting for host capacity', `Host limit ${report.limit}`);
    if (report.waitMs >= 1000) fields.push(`Waited ${elapsed(report.waitMs)}`);
  } else {
    fields.push(...measurements(report));
  }
  if (report.logIncomplete) fields.push('Resource log incomplete');
  return <span className="benri-playwright-stats">{fields.join(' · ')}</span>;
}

function jobIcon(job: BenriJob) {
  if (job.status === 'queued') return Clock;
  if (working(job)) return Loader2;
  return job.status === 'succeeded' ? CheckCircle2 : CircleAlert;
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
    if (pending || readOnly || !stoppable(job)) return;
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
  const Icon = jobIcon(job);
  const stamp = new Date((job.finishedAt ?? job.startedAt) * 1000).toISOString();
  return (
    <li className="benri-job" data-nested={Boolean(job.parentJobId)} data-status={job.status}>
      <Icon size={13} className={working(job) ? 'spin' : undefined} aria-hidden="true" />
      <span className="benri-job-name">{job.title}</span>
      <span>
        {labels[job.status]}
        {job.status === 'queued' && job.playwright?.position ? ` #${job.playwright.position}` : ''}
        {job.exitCode ? ` · exit ${job.exitCode}` : ''}
      </span>
      <time dateTime={stamp}>{formatTime(stamp)}</time>
      {stoppable(job) && !readOnly && (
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
      <PlaywrightStats job={job} />
      {error && stoppable(job) && <span role="alert">{error}</span>}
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
  const running = jobs.filter(working).length;
  const queued = jobs.filter((job) => job.status === 'queued').length;
  const rows = (
    <ul>
      {jobs.map((job) => (
        <JobRow key={job.jobId} job={job} projectId={projectId} readOnly={readOnly} />
      ))}
    </ul>
  );
  const label = `Jobs · ${running} running${queued ? ` · ${queued} queued` : ''} · ${jobs.length} total`;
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
