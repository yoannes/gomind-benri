import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import type { VoiceStatus } from '../../shared/voice';
import { readVoicePreferences, saveVoicePreferences, VoiceContext } from '../voice';

export function VoiceProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [preferences, setPreferences] = useState(readVoicePreferences);

  useEffect(() => {
    let active = true;
    void window.benri
      .getVoiceStatus()
      .then((initial) => {
        if (active) setStatus(initial);
      })
      .catch(() => {});
    const unsubscribe = window.benri.onVoiceStatus((next) => {
      if (active) setStatus(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const setEnabled = useCallback((enabled: boolean) => {
    setPreferences((prev) => {
      const next = { ...prev, enabled };
      saveVoicePreferences(next);
      return next;
    });
  }, []);

  const setDeviceId = useCallback((deviceId: string) => {
    setPreferences((prev) => {
      const next = { ...prev, deviceId };
      saveVoicePreferences(next);
      return next;
    });
  }, []);

  const download = useCallback(async () => {
    const result = await window.benri.downloadVoiceModel();
    setStatus(result.status);
    return result;
  }, []);

  const cancelDownload = useCallback(async () => {
    const result = await window.benri.cancelVoiceDownload();
    setStatus(result.status);
    return result;
  }, []);

  const removeModel = useCallback(async () => {
    const result = await window.benri.removeVoiceModel();
    setStatus(result.status);
    return result;
  }, []);

  const value = useMemo(
    () => ({
      status,
      preferences,
      setEnabled,
      setDeviceId,
      download,
      cancelDownload,
      removeModel,
    }),
    [status, preferences, setEnabled, setDeviceId, download, cancelDownload, removeModel]
  );

  return <VoiceContext value={value}>{children}</VoiceContext>;
}
