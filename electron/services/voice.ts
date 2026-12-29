import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  VoiceActionResult,
  VoiceDownloadProgress,
  VoiceStatus,
  VoiceTranscribeResult,
} from '../../src/shared/voice';
import {
  buildSherpaArgs,
  encodePcm16Wav,
  isValidDownloadUrl,
  parseSherpaTranscript,
  VOICE_MODEL_ASSET,
  VOICE_MODEL_METADATA,
  VOICE_MODEL_REQUIRED_FILES,
  type VoiceArchiveAsset,
  type VoiceRuntimeAsset,
  voiceRuntimeAsset,
} from './voice-protocol';

const execFileAsync = promisify(execFile);

const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const EXTRACT_TIMEOUT_MS = 3 * 60 * 1000;
const TRANSCRIBE_TIMEOUT_MS = 90 * 1000;

function isRegularFile(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function directoryBytes(dirPath: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) total += directoryBytes(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    }
  } catch {
    return total;
  }
  return total;
}

function safeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.name === 'AbortError') return 'Download canceled.';
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 240);
  }
  return fallback;
}

async function writeChunk(writer: fs.WriteStream, chunk: Uint8Array): Promise<void> {
  if (writer.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    writer.once('drain', resolve);
    writer.once('error', reject);
  });
}

async function finishStream(writer: fs.WriteStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    writer.end(() => resolve());
    writer.once('error', reject);
  });
}

async function streamToVerifiedFile(
  body: ReadableStream<Uint8Array>,
  destinationPath: string,
  totalBytes: number,
  onProgress: (loadedBytes: number, totalBytes: number) => void
): Promise<string> {
  const hash = crypto.createHash('sha256');
  const writer = fs.createWriteStream(destinationPath, { mode: 0o600 });
  const reader = body.getReader();
  let loadedBytes = 0;
  let lastEmit = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      hash.update(value);
      loadedBytes += value.byteLength;
      await writeChunk(writer, value);
      const now = Date.now();
      if (now - lastEmit >= 120) {
        lastEmit = now;
        onProgress(loadedBytes, totalBytes);
      }
    }
    await finishStream(writer);
    onProgress(loadedBytes, totalBytes);
    return hash.digest('hex');
  } catch (err) {
    writer.destroy();
    throw err;
  }
}

async function downloadVerifiedArchive(
  asset: VoiceArchiveAsset,
  destinationPath: string,
  signal: AbortSignal,
  onProgress: (loadedBytes: number, totalBytes: number) => void
): Promise<void> {
  if (!isValidDownloadUrl(asset.url)) {
    throw new Error('Invalid speech model download URL.');
  }
  const response = await fetch(asset.url, { signal, redirect: 'follow' });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (HTTP ${response.status}).`);
  }
  const contentLength = Number(response.headers.get('content-length') ?? '0');
  const totalBytes =
    Number.isFinite(contentLength) && contentLength > 0 ? contentLength : asset.sizeBytes;
  const actualSha = await streamToVerifiedFile(
    response.body,
    destinationPath,
    totalBytes,
    onProgress
  );
  if (actualSha !== asset.sha256) {
    throw new Error('Downloaded archive failed SHA-256 verification.');
  }
}

async function extractTarBz2(
  archivePath: string,
  destinationDir: string,
  signal: AbortSignal
): Promise<void> {
  await execFileAsync('tar', ['-xjf', archivePath, '-C', destinationDir], {
    signal,
    timeout: EXTRACT_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
  });
}

export class VoiceService {
  private readonly voiceRoot: string;
  private readonly runtime: VoiceRuntimeAsset | null;
  private readonly onStatusChange: (status: VoiceStatus) => void;
  private downloadController: AbortController | null = null;
  private downloadPromise: Promise<VoiceActionResult> | null = null;
  private progress: VoiceDownloadProgress | null = null;
  private lastError: string | null = null;
  private readonly activeTranscriptions = new Set<AbortController>();

  constructor(
    userDataDir: string,
    onStatusChange: (status: VoiceStatus) => void,
    runtime: VoiceRuntimeAsset | null = voiceRuntimeAsset()
  ) {
    this.voiceRoot = path.join(userDataDir, 'voice');
    this.runtime = runtime;
    this.onStatusChange = onStatusChange;
  }

  private runtimeDir(): string | null {
    return this.runtime ? path.join(this.voiceRoot, 'runtime', this.runtime.dirName) : null;
  }

  private runtimeBinaryPath(): string | null {
    const dir = this.runtimeDir();
    if (!dir || !this.runtime) return null;
    return path.join(dir, this.runtime.binaryRelPath);
  }

  private runtimeLibDir(): string | null {
    const dir = this.runtimeDir();
    if (!dir || !this.runtime) return null;
    return path.join(dir, this.runtime.libDirRelPath);
  }

  private modelDir(): string {
    return path.join(this.voiceRoot, 'models', VOICE_MODEL_ASSET.dirName);
  }

  private isRuntimeInstalled(): boolean {
    const bin = this.runtimeBinaryPath();
    return Boolean(bin && isRegularFile(bin));
  }

  private isModelInstalled(): boolean {
    const dir = this.modelDir();
    return VOICE_MODEL_REQUIRED_FILES.every((file) => isRegularFile(path.join(dir, file)));
  }

  getStatus(): VoiceStatus {
    const supported = this.runtime !== null;
    const installed = supported && this.isRuntimeInstalled() && this.isModelInstalled();
    const downloadSizeBytes = VOICE_MODEL_ASSET.sizeBytes + (this.runtime?.sizeBytes ?? 0);
    const runtimeDir = this.runtimeDir();
    const installedBytes =
      installed && runtimeDir ? directoryBytes(this.modelDir()) + directoryBytes(runtimeDir) : null;
    return {
      supported,
      installed,
      downloading: this.downloadController !== null,
      progress: this.progress,
      error: this.lastError,
      model: {
        ...VOICE_MODEL_METADATA,
        downloadSizeBytes,
        installedBytes,
      },
    };
  }

  private emitStatus(): VoiceStatus {
    const status = this.getStatus();
    this.onStatusChange(status);
    return status;
  }

  download(): Promise<VoiceActionResult> {
    if (!this.runtime) {
      return Promise.resolve({
        ok: false,
        status: this.getStatus(),
        error: 'Local Parakeet dictation is only supported on macOS and Linux.',
      });
    }
    if (this.downloadPromise) return this.downloadPromise;
    if (this.isRuntimeInstalled() && this.isModelInstalled()) {
      this.lastError = null;
      return Promise.resolve({ ok: true, status: this.emitStatus() });
    }

    const runtime = this.runtime;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    this.downloadController = controller;
    this.lastError = null;

    const promise = this.runDownload(runtime, controller.signal)
      .then(() => {
        this.lastError = null;
        return { ok: true, status: this.emitStatus() };
      })
      .catch((err: unknown) => {
        const canceled = controller.signal.aborted;
        const message = canceled
          ? 'Download canceled.'
          : safeErrorMessage(err, 'Could not download Parakeet TDT v3.');
        this.lastError = canceled ? null : message;
        return { ok: false, status: this.emitStatus(), error: message };
      })
      .finally(() => {
        clearTimeout(timer);
        this.downloadController = null;
        this.downloadPromise = null;
        this.progress = null;
        this.emitStatus();
      });

    this.downloadPromise = promise;
    this.emitStatus();
    return promise;
  }

  private async runDownload(runtime: VoiceRuntimeAsset, signal: AbortSignal): Promise<void> {
    const needRuntime = !this.isRuntimeInstalled();
    const needModel = !this.isModelInstalled();
    const totalBytes =
      (needRuntime ? runtime.sizeBytes : 0) + (needModel ? VOICE_MODEL_ASSET.sizeBytes : 0);
    let completedBytes = 0;

    const updateProgress = (stage: VoiceDownloadProgress['stage'], loaded: number) => {
      const boundedLoaded = Math.min(totalBytes, completedBytes + loaded);
      const percent =
        totalBytes > 0 ? Math.min(99, Math.round((boundedLoaded / totalBytes) * 100)) : 0;
      this.progress = { stage, loadedBytes: boundedLoaded, totalBytes, percent };
      this.emitStatus();
    };

    if (needRuntime) {
      await this.installArchive(
        runtime,
        path.join(this.voiceRoot, 'runtime'),
        signal,
        (loaded) => updateProgress('runtime', loaded),
        () => {
          completedBytes += runtime.sizeBytes;
          this.progress = {
            stage: 'extracting',
            loadedBytes: completedBytes,
            totalBytes,
            percent:
              totalBytes > 0 ? Math.min(99, Math.round((completedBytes / totalBytes) * 100)) : 95,
          };
          this.emitStatus();
        }
      );
      if (!this.isRuntimeInstalled()) {
        throw new Error('Speech runtime extracted without the expected binary.');
      }
    }

    if (needModel) {
      await this.installArchive(
        VOICE_MODEL_ASSET,
        path.join(this.voiceRoot, 'models'),
        signal,
        (loaded) => updateProgress('model', loaded),
        () => {
          completedBytes += VOICE_MODEL_ASSET.sizeBytes;
          this.progress = {
            stage: 'extracting',
            loadedBytes: totalBytes,
            totalBytes,
            percent: 99,
          };
          this.emitStatus();
        }
      );
      if (!this.isModelInstalled()) {
        throw new Error('Parakeet model extracted without the required model files.');
      }
    }
  }

  private async installArchive(
    asset: VoiceArchiveAsset,
    targetParentDir: string,
    signal: AbortSignal,
    onDownloadProgress: (loadedBytes: number) => void,
    onExtracting: () => void
  ): Promise<void> {
    const tmpRoot = path.join(this.voiceRoot, 'tmp');
    fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    fs.mkdirSync(targetParentDir, { recursive: true, mode: 0o700 });

    const suffix = crypto.randomBytes(6).toString('hex');
    const archivePath = path.join(tmpRoot, `${asset.filename}.${suffix}.tmp`);
    const stageDir = path.join(tmpRoot, `extract-${suffix}`);
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });

    try {
      await downloadVerifiedArchive(asset, archivePath, signal, (loaded) =>
        onDownloadProgress(loaded)
      );
      onExtracting();
      await extractTarBz2(archivePath, stageDir, signal);

      const extracted = path.join(stageDir, asset.dirName);
      if (!fs.existsSync(extracted) || fs.lstatSync(extracted).isSymbolicLink()) {
        throw new Error(`Archive did not contain expected folder ${asset.dirName}.`);
      }

      const finalDir = path.join(targetParentDir, asset.dirName);
      const backupDir = `${finalDir}.old-${suffix}`;
      if (fs.existsSync(finalDir)) {
        fs.renameSync(finalDir, backupDir);
      }
      try {
        fs.renameSync(extracted, finalDir);
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch (err) {
        if (fs.existsSync(backupDir) && !fs.existsSync(finalDir)) {
          fs.renameSync(backupDir, finalDir);
        }
        throw err;
      }
    } finally {
      fs.rmSync(archivePath, { force: true });
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }

  cancelDownload(): VoiceActionResult {
    this.downloadController?.abort();
    return { ok: true, status: this.getStatus() };
  }

  remove(): VoiceActionResult {
    this.downloadController?.abort();
    for (const controller of this.activeTranscriptions) controller.abort();
    this.activeTranscriptions.clear();
    try {
      fs.rmSync(this.voiceRoot, { recursive: true, force: true });
      this.lastError = null;
      return { ok: true, status: this.emitStatus() };
    } catch (err) {
      const error = safeErrorMessage(err, 'Could not remove Parakeet model files.');
      this.lastError = error;
      return { ok: false, status: this.emitStatus(), error };
    }
  }

  async transcribe(pcm16: Uint8Array, sampleRate: number): Promise<VoiceTranscribeResult> {
    const binary = this.runtimeBinaryPath();
    const libDir = this.runtimeLibDir();
    if (!binary || !libDir || !this.isRuntimeInstalled() || !this.isModelInstalled()) {
      return { ok: false, error: 'Download Parakeet TDT v3 in Settings before dictating.' };
    }

    let wav: Buffer;
    try {
      wav = encodePcm16Wav(pcm16, sampleRate);
    } catch (err) {
      return { ok: false, error: safeErrorMessage(err, 'Invalid audio recording.') };
    }

    const wavDir = fs.mkdtempSync(path.join(os.tmpdir(), 'benri-voice-'));
    const wavPath = path.join(wavDir, 'clip.wav');
    const controller = new AbortController();
    this.activeTranscriptions.add(controller);
    const start = Date.now();

    try {
      fs.writeFileSync(wavPath, wav, { mode: 0o600 });
      const threads = Math.max(2, Math.min(4, os.cpus().length || 2));
      const args = buildSherpaArgs(this.modelDir(), wavPath, threads);
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
      };
      if (process.platform === 'darwin') {
        env.DYLD_LIBRARY_PATH = libDir;
      } else {
        env.LD_LIBRARY_PATH = libDir;
      }
      const { stdout } = await execFileAsync(binary, args, {
        signal: controller.signal,
        timeout: TRANSCRIBE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        env,
      });
      const text = parseSherpaTranscript(stdout);
      if (text === null) {
        return { ok: false, error: 'Parakeet returned an unreadable response.' };
      }
      return { ok: true, text, durationMs: Date.now() - start };
    } catch (err) {
      return { ok: false, error: safeErrorMessage(err, 'Speech transcription failed.') };
    } finally {
      this.activeTranscriptions.delete(controller);
      fs.rmSync(wavDir, { recursive: true, force: true });
    }
  }

  stop(): void {
    this.downloadController?.abort();
    for (const controller of this.activeTranscriptions) controller.abort();
    this.activeTranscriptions.clear();
  }
}
