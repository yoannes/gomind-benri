import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FinishedRun, Reporter } from 'e2e';

const execFileAsync = promisify(execFile);

interface StepRecord {
  readonly kind?: string;
  readonly api?: string;
  readonly label?: string;
  readonly startedAt?: string;
  readonly durationMs?: number;
}

interface ArtifactRecord {
  readonly kind?: string;
  readonly path?: string;
  readonly startedAt?: string;
}

interface AttemptRecord {
  readonly status?: string;
  readonly startedAt?: string;
  readonly durationMs?: number;
  readonly artifacts?: readonly ArtifactRecord[];
  readonly steps?: readonly StepRecord[];
}

interface ResultRecord {
  readonly titlePath?: readonly string[];
  readonly file?: string;
  readonly status?: string;
  readonly attempts?: readonly AttemptRecord[];
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

async function hasFfmpeg(): Promise<boolean> {
  try {
    await execFileAsync('ffmpeg', ['-version']);
    return true;
  } catch {
    return false;
  }
}

async function extractFrame(videoPath: string, offsetSec: number, dest: string): Promise<boolean> {
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-ss',
      offsetSec.toFixed(3),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-q:v',
      '5',
      dest,
    ]);
    return existsSync(dest);
  } catch {
    return false;
  }
}

async function extractStepScreenshots(
  videoPath: string,
  videoStartMs: number,
  steps: readonly StepRecord[],
  outDir: string
): Promise<string[]> {
  mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  let index = 0;
  for (const step of steps) {
    if (!step.startedAt) continue;
    index += 1;
    const endMs = Date.parse(step.startedAt) + (step.durationMs ?? 0);
    const offsetSec = Math.max(0, (endMs - videoStartMs) / 1000);
    const label = slug(`${step.api ?? 'step'}-${step.label ?? ''}`);
    const filename = `${String(index).padStart(3, '0')}-${label || 'step'}.jpg`;
    if (await extractFrame(videoPath, offsetSec, path.join(outDir, filename))) {
      written.push(filename);
    }
  }
  return written;
}

function renderEvidenceSection(
  index: number,
  title: string,
  status: string,
  videoRel: string | null,
  shotsDirName: string,
  shots: readonly string[]
): string {
  const lines = [`## ${String(index).padStart(2, '0')}. ${title} (${status})`, ''];
  if (videoRel) lines.push(`- Video: \`${videoRel}\``);
  for (const shot of shots) {
    lines.push(`- \`screenshots/${shotsDirName}/${shot}\``);
  }
  lines.push('');
  return lines.join('\n');
}

async function collectResultEvidence(
  result: ResultRecord,
  index: number,
  resultsRoot: string,
  baseDir: string,
  ffmpegAvailable: boolean
): Promise<string> {
  const title = result.titlePath?.join(' > ') || result.file || `test-${index}`;
  const attempt = result.attempts?.at(-1);
  const videoArtifact = attempt?.artifacts?.find((a) => a.kind === 'video' && a.path);
  const dirName = `${String(index).padStart(2, '0')}-${slug(title)}`;

  const sourceVideo = videoArtifact?.path ? path.resolve(resultsRoot, videoArtifact.path) : null;
  if (!sourceVideo || !existsSync(sourceVideo)) {
    return renderEvidenceSection(index, title, result.status ?? 'unknown', null, dirName, []);
  }

  const videosDir = path.join(baseDir, 'videos');
  mkdirSync(videosDir, { recursive: true });
  const destVideo = path.join(videosDir, `${dirName}.webm`);
  copyFileSync(sourceVideo, destVideo);

  const canExtract =
    ffmpegAvailable && Boolean(videoArtifact?.startedAt) && Boolean(attempt?.steps);
  const shots = canExtract
    ? await extractStepScreenshots(
        destVideo,
        Date.parse(videoArtifact?.startedAt ?? ''),
        attempt?.steps ?? [],
        path.join(baseDir, 'screenshots', dirName)
      )
    : [];

  return renderEvidenceSection(
    index,
    title,
    result.status ?? 'unknown',
    `videos/${dirName}.webm`,
    dirName,
    shots
  );
}

export function evidenceReporter(outDir?: string): Reporter {
  const baseDir =
    outDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'evidences');

  return {
    name: 'benri-evidence',
    async onRunFinished(run: FinishedRun) {
      rmSync(baseDir, { recursive: true, force: true });
      mkdirSync(baseDir, { recursive: true });

      const report = run.report as { run?: { results?: readonly ResultRecord[] } };
      const results = (report.run?.results ?? []).filter((r) => r.status !== 'skipped');
      const resultsRoot = path.resolve(run.outputDir, 'results');
      const ffmpegAvailable = await hasFfmpeg();
      const sections: string[] = ['# E2E Evidence', ''];

      for (let i = 0; i < results.length; i += 1) {
        sections.push(
          await collectResultEvidence(results[i], i + 1, resultsRoot, baseDir, ffmpegAvailable)
        );
      }

      const indexPath = path.join(baseDir, 'index.md');
      writeFileSync(indexPath, `${sections.join('\n').trim()}\n`, 'utf8');
      return [{ label: 'Evidence', text: path.relative(process.cwd(), indexPath) }];
    },
  };
}
