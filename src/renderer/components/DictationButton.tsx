import { LoaderCircle, Mic, Square } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { VOICE_SAMPLE_RATE } from '../../shared/voice';
import { useOptionalVoice } from '../voice';
import { normalizeMicError, startVoiceRecorder, type VoiceRecorderHandle } from '../voice-audio';
import './dictation-button.css';

interface Props {
  active: boolean;
  disabled: boolean;
  onTranscript: (text: string) => void;
  onError: (message: string | null) => void;
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function DictationButton({ active, disabled, onTranscript, onError }: Props) {
  const voice = useOptionalVoice();
  const [phase, setPhase] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [level, setLevel] = useState(0);
  const recorderRef = useRef<VoiceRecorderHandle | null>(null);
  const mountedRef = useRef(true);
  const finishRef = useRef<() => Promise<void>>(async () => {});

  const cancelRecording = useCallback(() => {
    recorderRef.current?.cancel();
    recorderRef.current = null;
    if (mountedRef.current) {
      setPhase('idle');
      setElapsedSec(0);
      setLevel(0);
    }
  }, []);

  const finishRecording = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    recorderRef.current = null;
    setPhase('transcribing');
    setLevel(0);
    try {
      const pcm16 = await recorder.stop();
      const result = await window.benri.transcribeVoice(pcm16, VOICE_SAMPLE_RATE);
      if (!mountedRef.current) return;
      if (!result.ok) {
        onError(result.error);
      } else if (!result.text.trim()) {
        onError('No speech detected.');
      } else {
        onError(null);
        onTranscript(result.text.trim());
      }
    } catch (err) {
      if (mountedRef.current) onError(normalizeMicError(err));
    } finally {
      if (mountedRef.current) {
        setPhase('idle');
        setElapsedSec(0);
      }
    }
  }, [onError, onTranscript]);

  finishRef.current = finishRecording;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recorderRef.current?.cancel();
      recorderRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!active && phase === 'recording') cancelRecording();
  }, [active, phase, cancelRecording]);

  useEffect(() => {
    if (phase !== 'recording') return undefined;
    const timer = window.setInterval(() => setElapsedSec((prev) => prev + 1), 1000);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelRecording();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [phase, cancelRecording]);

  if (!voice?.preferences.enabled || !voice.status?.installed) return null;

  async function handleClick() {
    if (phase === 'transcribing') return;
    if (phase === 'recording') {
      await finishRecording();
      return;
    }
    onError(null);
    setElapsedSec(0);
    try {
      const recorder = await startVoiceRecorder(
        voice?.preferences.deviceId ?? '',
        (nextLevel) => {
          if (mountedRef.current) setLevel(nextLevel);
        },
        () => {
          void finishRef.current();
        }
      );
      if (!mountedRef.current) {
        recorder.cancel();
        return;
      }
      recorderRef.current = recorder;
      setPhase('recording');
    } catch (err) {
      if (mountedRef.current) onError(normalizeMicError(err));
    }
  }

  const label =
    phase === 'recording'
      ? 'Stop dictating'
      : phase === 'transcribing'
        ? 'Transcribing speech'
        : 'Dictate message';

  return (
    <button
      type="button"
      className={`dictation-btn dictation-${phase}`}
      disabled={disabled || phase === 'transcribing'}
      aria-label={label}
      aria-pressed={phase === 'recording'}
      title={phase === 'recording' ? 'Stop and transcribe (Esc to cancel)' : label}
      onClick={() => void handleClick()}
    >
      {phase === 'transcribing' ? (
        <LoaderCircle size={15} className="spin" />
      ) : phase === 'recording' ? (
        <>
          <span
            className="dictation-level"
            aria-hidden="true"
            style={{ transform: `scaleY(${Math.max(0.25, level)})` }}
          />
          <span className="dictation-timer">{formatDuration(elapsedSec)}</span>
          <Square size={11} fill="currentColor" />
        </>
      ) : (
        <Mic size={16} />
      )}
    </button>
  );
}
