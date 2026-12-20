export type JobStatus =
  | 'running'
  | 'stopping'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface BenriJob {
  jobId: string;
  sessionId: string;
  parentJobId: string | null;
  worktreePath: string;
  title: string;
  status: JobStatus;
  startedAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  signal: number | null;
  reason: string | null;
}

export interface StageProgress {
  stage: string;
  sequence: number;
  completed: number;
  total: number;
  message: string;
  updatedAt: number;
}

export interface StopJobRequest {
  projectId: string;
  sessionId: string;
  worktreePath: string;
  jobId: string;
}

export type StopJobResult = { ok: true } | { ok: false; error: string };

export function validJobId(value: unknown): value is string {
  return typeof value === 'string' && /^benri-job-[0-9a-f]{32}$/.test(value);
}
