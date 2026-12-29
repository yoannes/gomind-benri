export const VOICE_MODEL_ID = 'parakeet-tdt-0.6b-v3-int8' as const;
export const VOICE_SAMPLE_RATE = 16000;
export const VOICE_MAX_SECONDS = 180;
export const VOICE_MAX_PCM16_BYTES = VOICE_SAMPLE_RATE * VOICE_MAX_SECONDS * 2;

export interface VoiceDownloadProgress {
  stage: 'runtime' | 'model' | 'extracting';
  loadedBytes: number;
  totalBytes: number;
  percent: number;
}

interface VoiceModelInfo {
  id: typeof VOICE_MODEL_ID;
  name: string;
  description: string;
  quality: string;
  downloadSizeBytes: number;
  installedBytes: number | null;
}

export interface VoiceStatus {
  supported: boolean;
  installed: boolean;
  downloading: boolean;
  progress: VoiceDownloadProgress | null;
  error: string | null;
  model: VoiceModelInfo;
}

export interface VoiceActionResult {
  ok: boolean;
  status: VoiceStatus;
  error?: string;
}

export interface VoiceMicAccessResult {
  granted: boolean;
  status: string;
}

export type VoiceTranscribeResult =
  { ok: true; text: string; durationMs: number } | { ok: false; error: string };

export interface VoicePreferences {
  enabled: boolean;
  deviceId: string;
}

export const DEFAULT_VOICE_PREFERENCES: VoicePreferences = {
  enabled: true,
  deviceId: '',
};
