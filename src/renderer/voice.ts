import { createContext, useContext } from 'react';
import {
  DEFAULT_VOICE_PREFERENCES,
  type VoiceActionResult,
  type VoicePreferences,
  type VoiceStatus,
} from '../shared/voice';

const STORAGE_KEY = 'benri:voice:v1';

export function readVoicePreferences(): VoicePreferences {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw || raw.length > 2048) return DEFAULT_VOICE_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<VoicePreferences>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : '',
    };
  } catch {
    return DEFAULT_VOICE_PREFERENCES;
  }
}

export function saveVoicePreferences(preferences: VoicePreferences): boolean {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences));
    return true;
  } catch {
    return false;
  }
}

export function formatMegabytes(bytes: number): string {
  const mb = Math.max(1, Math.round(bytes / (1024 * 1024)));
  return `${mb} MB`;
}

export interface VoiceContextValue {
  status: VoiceStatus | null;
  preferences: VoicePreferences;
  setEnabled: (enabled: boolean) => void;
  setDeviceId: (deviceId: string) => void;
  download: () => Promise<VoiceActionResult>;
  cancelDownload: () => Promise<VoiceActionResult>;
  removeModel: () => Promise<VoiceActionResult>;
}

export const VoiceContext = createContext<VoiceContextValue | null>(null);

export function useVoice(): VoiceContextValue {
  const value = useContext(VoiceContext);
  if (!value) throw new Error('Missing voice provider.');
  return value;
}

export function useOptionalVoice(): VoiceContextValue | null {
  return useContext(VoiceContext);
}
