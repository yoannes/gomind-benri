import { Check, Moon, Settings, Sun, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { THEMES, type Theme } from '../../shared/themes';
import { useTheme } from '../theme';
import { VoiceSettings } from './VoiceSettings';
import './app-settings.css';

function ThemePreview({ theme }: { theme: Theme }) {
  return (
    <svg
      className="theme-preview"
      data-theme={theme.id}
      data-scheme={theme.scheme}
      viewBox="0 0 192 96"
      aria-hidden="true"
    >
      <rect width="192" height="96" fill="var(--bg-canvas)" />
      <path d="M0 0H192V21H56V96H0Z" fill="var(--bg-sidebar)" />
      <path d="M56 0V96M0 21H192" fill="none" stroke="var(--border)" />
      <g fill="var(--text-muted)">
        <circle cx="10" cy="11" r="2" />
        <circle cx="17" cy="11" r="2" />
        <circle cx="24" cy="11" r="2" />
      </g>
      <rect x="66" y="9" width="40" height="4" rx="2" fill="var(--text-primary)" />
      <rect x="160" y="6" width="22" height="10" rx="3" fill="var(--accent)" />
      <rect x="5" y="29" width="46" height="14" rx="4" fill="var(--accent-soft)" />
      <path d="M12 36H42" stroke="var(--accent)" strokeWidth="4" strokeLinecap="round" />
      <path
        d="M12 52H35M12 65H41M12 78H30"
        stroke="var(--text-muted)"
        strokeWidth="3"
        strokeLinecap="round"
      />
      {[30, 62].map((y) => (
        <g key={y} transform={`translate(66 ${y})`}>
          <rect width="116" height="25" rx="5" fill="var(--bg-card)" stroke="var(--border)" />
          <circle cx="10" cy="10" r="3" fill={y === 30 ? 'var(--green)' : 'var(--amber)'} />
          <rect
            x="18"
            y="8"
            width={y === 30 ? 42 : 56}
            height="4"
            rx="2"
            fill="var(--text-primary)"
          />
          <rect
            x="18"
            y="16"
            width={y === 30 ? 59 : 35}
            height="3"
            rx="1.5"
            fill="var(--text-muted)"
          />
          <rect x="89" y="8" width="19" height="9" rx="4.5" fill="var(--accent-soft)" />
        </g>
      ))}
    </svg>
  );
}

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const { theme, selectTheme, saveFailed } = useTheme();

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      className="app-settings"
      ref={dialog}
      aria-labelledby={titleId}
      closedby="any"
      onClose={(event) => {
        if (!event.currentTarget.open) onClose();
      }}
    >
      <header>
        <h2 id={titleId}>
          <Settings size={17} /> Settings
        </h2>
        <button type="button" aria-label="Close settings" onClick={() => dialog.current?.close()}>
          <X size={18} />
        </button>
      </header>
      <fieldset>
        <legend>Appearance</legend>
        <p>Choose a theme for all projects on this device.</p>
        <div className="theme-options">
          {THEMES.map((preset) => {
            const selected = preset.id === theme.id;
            const Icon = preset.scheme === 'dark' ? Moon : Sun;
            return (
              <label key={preset.id} className="theme-option">
                <input
                  type="radio"
                  name="theme"
                  value={preset.id}
                  aria-description={`${preset.scheme} theme`}
                  checked={selected}
                  onChange={() => selectTheme(preset)}
                />
                <ThemePreview theme={preset} />
                <span className="theme-label">
                  <Icon size={14} aria-hidden="true" />
                  {preset.name}
                  <span className="theme-check" aria-hidden="true">
                    {selected && <Check size={12} strokeWidth={3} />}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        {saveFailed && (
          <p role="alert">Couldn’t save this theme. It will apply until you close the window.</p>
        )}
      </fieldset>
      <VoiceSettings />
    </dialog>
  );
}

export function AppSettings({
  open: controlledOpen,
  onOpenChange,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
} = {}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  return (
    <>
      <button
        type="button"
        className="btn btn-sm"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Settings size={13} />
        Settings
      </button>
      {open && <SettingsDialog onClose={() => setOpen(false)} />}
    </>
  );
}
