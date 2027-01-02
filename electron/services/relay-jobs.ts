import {
  type BenriJob,
  type JobStatus,
  type PlaywrightReport,
  type StageProgress,
  validJobId,
} from '../../src/shared/jobs';

function number(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function time(value: unknown): value is number {
  return typeof value === 'number' && value > 0 && value < 8640000000000;
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function status(value: unknown): value is JobStatus {
  return (
    value === 'queued' ||
    value === 'running' ||
    value === 'stopping' ||
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'cancelled' ||
    value === 'interrupted'
  );
}

function optionalCount(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number | null {
  return value === null || (number(value) && value <= max);
}

function playwrightReport(value: unknown): PlaywrightReport | undefined {
  if (!value || typeof value !== 'object') return;
  const {
    position,
    limit,
    waitMs,
    runMs,
    cpuCount,
    peakLoad1,
    peakCpuPercent,
    peakIoWaitPercent,
    minAvailableMib,
    logIncomplete,
  } = value as Record<string, unknown>;
  if (!number(limit) || limit < 1 || limit > 16 || !optionalCount(position, 128) || position === 0)
    return;
  if (!number(waitMs) || !optionalCount(runMs) || !optionalCount(cpuCount) || cpuCount === 0)
    return;
  if (
    peakLoad1 !== null &&
    (typeof peakLoad1 !== 'number' || !Number.isFinite(peakLoad1) || peakLoad1 < 0)
  )
    return;
  if (
    !optionalCount(peakCpuPercent, 100) ||
    !optionalCount(peakIoWaitPercent, 100) ||
    !optionalCount(minAvailableMib) ||
    typeof logIncomplete !== 'boolean'
  )
    return;
  return {
    position,
    limit,
    waitMs,
    runMs,
    cpuCount,
    peakLoad1,
    peakCpuPercent,
    peakIoWaitPercent,
    minAvailableMib,
    logIncomplete,
  };
}

function validReport(state: JobStatus, raw: unknown, report?: PlaywrightReport) {
  if (!report) return raw === undefined && state !== 'queued';
  if (state === 'queued') return report.position !== null && report.runMs === null;
  if (state === 'running') return report.position === null && report.runMs !== null;
  return true;
}

function parseJob(item: unknown, session: string): BenriJob | null {
  if (!item || typeof item !== 'object') return null;
  const {
    jobId,
    sessionId,
    parentJobId,
    worktreePath,
    title,
    status: state,
    startedAt,
    finishedAt,
    exitCode,
    signal,
    reason,
    playwright: report,
  } = item as Record<string, unknown>;
  if (
    !validJobId(jobId) ||
    sessionId !== session ||
    !text(worktreePath, 4096) ||
    !worktreePath.startsWith('/')
  )
    return null;
  if (!status(state) || !text(title, 120) || !title.trim() || !time(startedAt)) return null;
  const playwright = playwrightReport(report);
  if (!validReport(state, report, playwright)) return null;
  return {
    jobId,
    sessionId,
    parentJobId: validJobId(parentJobId) ? parentJobId : null,
    worktreePath,
    title,
    status: state,
    startedAt,
    finishedAt: time(finishedAt) ? finishedAt : null,
    exitCode: number(exitCode) ? exitCode : null,
    signal: number(signal) ? signal : null,
    reason: text(reason, 160) ? reason : null,
    playwright,
  };
}

export function relayJobs(raw: unknown, session: unknown): BenriJob[] | null {
  if (
    !Array.isArray(raw) ||
    raw.length > 320 ||
    typeof session !== 'string' ||
    !/^benri-(agent|term)-[\w-]{1,64}$/.test(session)
  )
    return null;
  const jobs = raw
    .map((item) => parseJob(item, session))
    .filter((job): job is BenriJob => job !== null);
  return jobs.length === raw.length ? jobs : null;
}

function stageProgress(value: unknown): StageProgress | null {
  if (!value || typeof value !== 'object') return null;
  const { stage, sequence, completed, total, message, updatedAt } = value as Record<
    string,
    unknown
  >;
  if (!number(sequence) || !number(completed) || !number(total) || total === 0 || completed > total)
    return null;
  if (!text(stage, 64) || !stage.trim() || !text(message, 320) || !time(updatedAt)) return null;
  return { stage, sequence, completed, total, message, updatedAt };
}

export function relayProgress(raw: unknown): StageProgress[] | null {
  if (!Array.isArray(raw) || raw.length > 32) return null;
  const stages = raw.map(stageProgress).filter((stage): stage is StageProgress => stage !== null);
  return stages.length === raw.length ? stages : null;
}
