import { Check, Download, LoaderCircle, Mic, Square, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { VoiceDownloadProgress, VoiceStatus } from '../../shared/voice';
import { formatMegabytes, useVoice } from '../voice';
import {
  enumerateMicrophones,
  type MicrophoneOption,
  normalizeMicError,
  openMicrophoneStream,
  startMicLevelMonitor,
} from '../voice-audio';
import './voice-settings.css';

function progressLabel(progress: VoiceDownloadProgress | null): string {
  if (!progress) return 'Starting download…';
  if (progress.stage === 'extracting') return 'Extracting model…';
  const target = progress.stage === 'runtime' ? 'speech runtime' : 'Parakeet TDT v3';
  return `Downloading ${target} (${progress.percent}%)`;
}

function VoiceModelActions({
  status,
  removing,
  onDownload,
  onCancel,
  onRemove,
}: {
  status: VoiceStatus | null;
  removing: boolean;
  onDownload: () => void;
  onCancel: () => void;
  onRemove: () => void;
}) {
  if (status && !status.supported) {
    return <span className="voice-model-status">macOS &amp; Linux only</span>;
  }
  if (status?.downloading) {
    return (
      <button type="button" className="btn btn-sm" onClick={onCancel} title="Cancel download">
        <X size={13} /> Cancel
      </button>
    );
  }
  if (status?.installed) {
    return (
      <>
        <span className="voice-model-ready">
          <Check size={13} strokeWidth={2.6} /> In use
        </span>
        <button
          type="button"
          className="voice-icon-btn"
          disabled={removing}
          aria-label="Remove Parakeet TDT v3"
          title="Remove downloaded model"
          onClick={onRemove}
        >
          {removing ? <LoaderCircle size={14} className="spin" /> : <Trash2 size={14} />}
        </button>
      </>
    );
  }
  return (
    <button
      type="button"
      className="btn btn-sm btn-primary"
      disabled={!status}
      onClick={onDownload}
    >
      <Download size={13} /> Download
    </button>
  );
}

function VoiceModelCard({
  status,
  removing,
  onDownload,
  onCancel,
  onRemove,
}: {
  status: VoiceStatus | null;
  removing: boolean;
  onDownload: () => void;
  onCancel: () => void;
  onRemove: () => void;
}) {
  const model = status?.model;
  const sizeLabel = model
    ? formatMegabytes(model.installedBytes ?? model.downloadSizeBytes)
    : '518 MB';
  const percent = status?.progress?.percent ?? 0;

  return (
    <div className="voice-card">
      <div className="voice-model-row">
        <div className="voice-row-copy">
          <span className="voice-row-title">{model?.name ?? 'Parakeet TDT v3'}</span>
          <span className="voice-row-desc">
            {model?.description ?? 'Fast, offline. Auto-detects 25 European languages.'}
          </span>
        </div>
        <span className="voice-model-meta">{model?.quality ?? 'Very good'}</span>
        <span className="voice-model-size">{sizeLabel}</span>
        <div className="voice-model-actions">
          <VoiceModelActions
            status={status}
            removing={removing}
            onDownload={onDownload}
            onCancel={onCancel}
            onRemove={onRemove}
          />
        </div>
      </div>

      {status?.downloading && (
        <div className="voice-progress">
          <div className="voice-progress-head">
            <span>{progressLabel(status.progress)}</span>
            {status.progress && (
              <span>
                {formatMegabytes(status.progress.loadedBytes)} /{' '}
                {formatMegabytes(status.progress.totalBytes)}
              </span>
            )}
          </div>
          <div
            className="voice-progress-bar"
            role="progressbar"
            aria-label="Parakeet download progress"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="voice-progress-fill" style={{ width: `${percent}%` }} />
          </div>
        </div>
      )}
      {status?.error && (
        <p className="voice-error" role="alert">
          {status.error}
        </p>
      )}
    </div>
  );
}

export function VoiceSettings() {
  const { status, preferences, setEnabled, setDeviceId, download, cancelDownload, removeModel } =
    useVoice();
  const [mics, setMics] = useState<MicrophoneOption[]>([]);
  const [testingMic, setTestingMic] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const testStopRef = useRef<(() => void) | null>(null);
  const toggleId = useId();
  const micSelectId = useId();

  const stopMicTest = useCallback(() => {
    testStopRef.current?.();
    testStopRef.current = null;
    setTestingMic(false);
    setMicLevel(0);
  }, []);

  const refreshMics = useCallback(async () => {
    try {
      setMics(await enumerateMicrophones());
    } catch {
      // Ignore enumeration errors before permission is granted.
    }
  }, []);

  useEffect(() => {
    void refreshMics();
    const media = navigator.mediaDevices;
    if (!media?.addEventListener) return undefined;
    const onChange = () => void refreshMics();
    media.addEventListener('devicechange', onChange);
    return () => media.removeEventListener('devicechange', onChange);
  }, [refreshMics]);

  useEffect(() => () => stopMicTest(), [stopMicTest]);

  async function toggleMicTest() {
    if (testingMic) {
      stopMicTest();
      return;
    }
    setMicError(null);
    try {
      const stream = await openMicrophoneStream(preferences.deviceId);
      await refreshMics();
      const stopLevel = startMicLevelMonitor(stream, setMicLevel);
      testStopRef.current = () => {
        stopLevel();
        for (const track of stream.getTracks()) track.stop();
      };
      setTestingMic(true);
    } catch (err) {
      setMicError(normalizeMicError(err));
      stopMicTest();
    }
  }

  async function handleRemove() {
    setRemoving(true);
    try {
      await removeModel();
    } finally {
      setRemoving(false);
    }
  }

  const savedMicMissing =
    Boolean(preferences.deviceId) && !mics.some((mic) => mic.deviceId === preferences.deviceId);
  const levelPercent = Math.round(micLevel * 100);

  return (
    <fieldset className="voice-settings">
      <legend>Voice</legend>
      <p>Talk instead of typing in chat composers using local on-device transcription.</p>

      <div className="voice-card">
        <div className="voice-row">
          <div className="voice-row-copy">
            <label htmlFor={toggleId} className="voice-row-title">
              Dictation
            </label>
            <span className="voice-row-desc">Show the microphone button in chat composers.</span>
          </div>
          <label className="voice-switch">
            <input
              id={toggleId}
              type="checkbox"
              role="switch"
              aria-checked={preferences.enabled}
              checked={preferences.enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            <span className="voice-switch-track" aria-hidden="true" />
          </label>
        </div>
      </div>

      <div className="voice-section-label">Speech model · On this computer</div>
      <VoiceModelCard
        status={status}
        removing={removing}
        onDownload={() => void download()}
        onCancel={() => void cancelDownload()}
        onRemove={() => void handleRemove()}
      />

      <div className="voice-section-label">Microphone</div>
      <div className="voice-card">
        <div className="voice-row voice-mic-row">
          <div className="voice-row-copy">
            <label htmlFor={micSelectId} className="voice-row-title">
              Input
            </label>
            <span className="voice-row-desc">Follows your system setting unless you pick one.</span>
          </div>
          <div className="voice-mic-controls">
            <select
              id={micSelectId}
              className="voice-select"
              value={preferences.deviceId}
              onChange={(event) => {
                if (testingMic) stopMicTest();
                setDeviceId(event.target.value);
              }}
            >
              <option value="">System default</option>
              {savedMicMissing && (
                <option value={preferences.deviceId}>Saved microphone (disconnected)</option>
              )}
              {mics.map((mic) => (
                <option key={mic.deviceId} value={mic.deviceId}>
                  {mic.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={`btn btn-sm ${testingMic ? 'voice-testing' : ''}`}
              onClick={() => void toggleMicTest()}
            >
              {testingMic ? <Square size={12} /> : <Mic size={13} />}
              {testingMic ? 'Stop test' : 'Test'}
            </button>
          </div>
        </div>
        {testingMic && (
          <meter
            className="voice-meter"
            aria-label="Microphone level"
            value={levelPercent}
            min={0}
            max={100}
          />
        )}
        {micError && (
          <p className="voice-error" role="alert">
            {micError}
          </p>
        )}
      </div>
    </fieldset>
  );
}
