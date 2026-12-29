import { VOICE_MAX_SECONDS, VOICE_SAMPLE_RATE } from '../shared/voice';

export interface MicrophoneOption {
  deviceId: string;
  label: string;
}

export interface VoiceRecorderHandle {
  stop: () => Promise<Uint8Array>;
  cancel: () => void;
}

export function float32ToPcm16(samples: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const value = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, value, true);
  }
  return new Uint8Array(buffer);
}

export function normalizeMicError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
      return 'Microphone access was denied. Allow Benri in System Settings → Privacy & Security → Microphone.';
    }
    if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
      return 'No microphone was found on this computer.';
    }
    if (error.name === 'NotReadableError') {
      return 'The selected microphone is busy or unavailable.';
    }
  }
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return 'Could not access the microphone.';
}

export async function enumerateMicrophones(): Promise<MicrophoneOption[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  const seen = new Set<string>();
  const inputs: MicrophoneOption[] = [];
  let index = 1;
  for (const device of devices) {
    if (device.kind !== 'audioinput') continue;
    if (!device.deviceId || device.deviceId === 'default' || device.deviceId === 'communications') {
      continue;
    }
    if (seen.has(device.deviceId)) continue;
    seen.add(device.deviceId);
    inputs.push({
      deviceId: device.deviceId,
      label: device.label.trim() || `Microphone ${index}`,
    });
    index += 1;
  }
  return inputs;
}

async function ensureMicPermission(): Promise<void> {
  if ('requestVoiceMicAccess' in window.benri) {
    const access = await window.benri.requestVoiceMicAccess();
    if (!access.granted) {
      throw new Error(
        'Microphone access was denied. Allow Benri in System Settings → Privacy & Security → Microphone.'
      );
    }
  }
}

export async function openMicrophoneStream(deviceId: string): Promise<MediaStream> {
  await ensureMicPermission();
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Audio recording is not available in this window.');
  }
  const baseAudio: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...baseAudio, deviceId: { exact: deviceId } },
        video: false,
      });
    } catch (err) {
      const missingDevice =
        err instanceof DOMException &&
        (err.name === 'OverconstrainedError' || err.name === 'NotFoundError');
      if (!missingDevice) throw err;
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio: baseAudio, video: false });
}

export function startMicLevelMonitor(
  stream: MediaStream,
  onLevel: (level: number) => void
): () => void {
  const audioCtx = new AudioContext();
  const source = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);
  let rafId = 0;
  let stopped = false;

  const tick = () => {
    if (stopped) return;
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const centered = (samples[i] - 128) / 128;
      sum += centered * centered;
    }
    const rms = Math.sqrt(sum / samples.length);
    onLevel(Math.min(1, rms * 3.5));
    rafId = window.requestAnimationFrame(tick);
  };

  rafId = window.requestAnimationFrame(tick);

  return () => {
    stopped = true;
    window.cancelAnimationFrame(rafId);
    source.disconnect();
    analyser.disconnect();
    void audioCtx.close().catch(() => {});
  };
}

function preferredRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type));
}

async function decodeBlobToPcm16(blob: Blob): Promise<Uint8Array> {
  const encoded = await blob.arrayBuffer();
  if (encoded.byteLength === 0) {
    throw new Error('No audio was captured.');
  }
  const decodeCtx = new AudioContext();
  try {
    const decoded = await decodeCtx.decodeAudioData(encoded);
    const frameCount = Math.max(1, Math.ceil(decoded.duration * VOICE_SAMPLE_RATE));
    const offline = new OfflineAudioContext(1, frameCount, VOICE_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return float32ToPcm16(rendered.getChannelData(0));
  } finally {
    void decodeCtx.close().catch(() => {});
  }
}

export async function startVoiceRecorder(
  deviceId: string,
  onLevel: (level: number) => void,
  onMaxDuration?: () => void
): Promise<VoiceRecorderHandle> {
  const stream = await openMicrophoneStream(deviceId);
  const stopMonitor = startMicLevelMonitor(stream, onLevel);
  const chunks: Blob[] = [];
  const mimeType = preferredRecorderMimeType();
  const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);

  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  };

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    window.clearTimeout(maxTimer);
    stopMonitor();
    onLevel(0);
    for (const track of stream.getTracks()) track.stop();
  };

  const maxTimer = window.setTimeout(() => {
    if (!released) onMaxDuration?.();
  }, VOICE_MAX_SECONDS * 1000);

  recorder.start(250);

  return {
    stop: async () => {
      const finished = new Promise<void>((resolve, reject) => {
        if (recorder.state === 'inactive') {
          resolve();
          return;
        }
        recorder.addEventListener('stop', () => resolve(), { once: true });
        recorder.addEventListener('error', () => reject(new Error('Audio recording failed.')), {
          once: true,
        });
        recorder.stop();
      });
      try {
        await finished;
      } finally {
        release();
      }
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      return decodeBlobToPcm16(blob);
    },
    cancel: () => {
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Recorder already stopped.
        }
      }
      release();
    },
  };
}
