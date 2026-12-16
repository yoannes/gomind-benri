import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronRight,
  CircleAlert,
  CornerDownLeft,
  Keyboard,
  LoaderCircle,
  Square,
} from 'lucide-react';
import { type KeyboardEvent, type RefObject, useEffect, useRef, useState } from 'react';
import { hasControlCharacters } from '../../shared/control-characters';
import type { TerminalInput } from '../../shared/types';
import './terminal-input.css';

interface Props {
  field: RefObject<HTMLInputElement | null>;
  projectId: string;
  handle: string;
  subId: string | null;
  unavailable: string | null;
  onInput: () => void;
}

const keyCodes: Record<string, string> = {
  ArrowUp: '\x1b[A',
  ArrowDown: '\x1b[B',
  ArrowRight: '\x1b[C',
  ArrowLeft: '\x1b[D',
  Home: '\x1b[H',
  End: '\x1b[F',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  Backspace: '\x7f',
  Delete: '\x1b[3~',
  Escape: '\x1b',
  Tab: '\t',
  Enter: '\r',
};

const shortcuts = [
  { key: 'Escape', label: 'Esc' },
  { key: 'Tab', label: 'Tab' },
  { key: 'ArrowLeft', icon: ArrowLeft },
  { key: 'ArrowUp', icon: ArrowUp },
  { key: 'ArrowDown', icon: ArrowDown },
  { key: 'ArrowRight', icon: ArrowRight },
];

export function TerminalInputBar({ field, projectId, handle, subId, unavailable, onInput }: Props) {
  const [draft, setDraft] = useState('');
  const [direct, setDirect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const composing = useRef(false);
  const [composition, setComposition] = useState('');
  const disabled = !!unavailable || !subId;

  // Serialize writes and batch consecutive keystrokes while Orca is responding.
  // A buffer belongs to one live subscription only. Never replay it on reconnect.
  const buffer = useRef<{ queue: TerminalInput[]; writing: boolean }>({
    queue: [],
    writing: false,
  });
  useEffect(() => {
    setDirect(false);
    setBusy(false);
    setSent(false);
    if (subId && !disabled) field.current?.focus();
    return () => {
      if (buffer.current.writing)
        setError('Input unconfirmed. Check the terminal before sending it again.');
      buffer.current = { queue: [], writing: false };
    };
  }, [disabled, subId, field]);

  useEffect(() => {
    composing.current = false;
    setComposition('');
    setSent(false);
    if (!direct) return;
    const stopDirect = () => setDirect(false);
    window.addEventListener('blur', stopDirect);
    return () => window.removeEventListener('blur', stopDirect);
  }, [direct]);

  useEffect(() => {
    if (!sent) return;
    const timer = setTimeout(() => setSent(false), 1200);
    return () => clearTimeout(timer);
  }, [sent]);

  const drainQueue = async (
    pending: typeof buffer.current,
    session: string,
    clearDraft: boolean
  ) => {
    while (true) {
      const next = pending.queue.shift();
      if (!next) break;
      const result = await window.benri.sendTerminalInput({
        projectId,
        handle,
        subId: session,
        input: next,
      });
      if (buffer.current !== pending) return;
      if (!result.ok) throw new Error(result.error);
      if (clearDraft) setDraft('');
    }
    setSent(true);
  };
  function queueInput(input: TerminalInput) {
    const pending = buffer.current;
    if (input.kind === 'interrupt') pending.queue.length = 0;
    const last = pending.queue.at(-1);
    if (input.kind === 'keys' && last?.kind === 'keys') last.text += input.text;
    else pending.queue.push(input);
  }

  async function flushInput(pending: typeof buffer.current, session: string, clearDraft: boolean) {
    pending.writing = true;
    setBusy(true);
    onInput();
    try {
      await drainQueue(pending, session, clearDraft);
    } catch (err) {
      if (buffer.current !== pending) return;
      pending.queue.length = 0;
      setDirect(false);
      setError(err instanceof Error ? err.message : 'Check the terminal before sending again.');
    } finally {
      pending.writing = false;
      if (buffer.current === pending) setBusy(false);
    }
  }

  const write = async (input: TerminalInput, clearDraft = false) => {
    if (disabled || !subId) return;
    const pending = buffer.current;
    if (pending.writing && !direct && input.kind !== 'interrupt') return;
    setSent(false);
    setError('');
    queueInput(input);
    if (pending.writing) return;

    await flushInput(pending, subId, clearDraft);
  };

  const sendKey = (key: string) => {
    const complete = !direct && key === 'Tab' && !!draft;
    void write({ kind: 'keys', text: (complete ? draft : '') + keyCodes[key] }, complete);
  };

  function interrupt(event: KeyboardEvent<HTMLInputElement>) {
    if (
      event.currentTarget.selectionStart !== event.currentTarget.selectionEnd ||
      window.getSelection()?.toString()
    )
      return;
    event.preventDefault();
    if (!event.repeat) void write({ kind: 'interrupt' });
  }

  function forwardKey(key: string) {
    if (direct && keyCodes[key]) return true;
    if (!draft) return ['ArrowUp', 'ArrowDown'].includes(key);
    return key === 'Tab';
  }

  function handleControlKey(event: KeyboardEvent<HTMLInputElement>) {
    if (!event.ctrlKey) return false;
    const key = event.key;
    if (key.toLowerCase() === 'c') {
      interrupt(event);
    } else if (direct && /^[a-z]$/i.test(key)) {
      event.preventDefault();
      void write({ kind: 'keys', text: String.fromCharCode(key.toUpperCase().charCodeAt(0) - 64) });
    } else return false;
    return true;
  }

  function submitLine(event: KeyboardEvent<HTMLInputElement>) {
    event.preventDefault();
    if (!event.repeat) void write({ kind: 'line', text: draft }, true);
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.metaKey) return;
    if (handleControlKey(event)) return;
    const { key } = event;
    if (!direct && key === 'Enter') {
      submitLine(event);
    } else if (key === 'Tab' && event.shiftKey) {
      // Always leave a keyboard-only path back to the toolbar.
      return;
    } else if (forwardKey(key)) {
      event.preventDefault();
      sendKey(key);
    }
  };

  function renderSendButton() {
    return (
      <>
        {!disabled && (
          <button
            type="button"
            className="terminal-submit"
            title={draft && !direct ? 'Send command and press Enter' : 'Send Enter'}
            disabled={busy && !direct}
            onClick={() => {
              field.current?.focus();
              if (direct) sendKey('Enter');
              else void write({ kind: 'line', text: draft }, true);
            }}
          >
            {draft && !direct ? 'Send' : 'Enter'}
            {busy ? (
              <LoaderCircle className="spin" size={14} />
            ) : sent ? (
              <Check size={14} />
            ) : (
              <CornerDownLeft size={14} />
            )}
          </button>
        )}
      </>
    );
  }

  function renderShortcuts() {
    return (
      <div className="terminal-shortcuts">
        <button
          type="button"
          aria-pressed={direct}
          disabled={disabled || busy}
          title="Forward keystrokes immediately while the input is focused"
          onClick={() => {
            setDirect(!direct);
            field.current?.focus();
          }}
        >
          <Keyboard size={15} /> Direct typing
        </button>
        {shortcuts.map(({ key, label, icon: Icon }) => (
          <button
            type="button"
            key={key}
            title={key === 'Tab' ? 'Send Tab for completion' : `Send ${key}`}
            aria-label={`Send ${key}`}
            disabled={disabled || (busy && !direct)}
            onClick={() => {
              field.current?.focus();
              sendKey(key);
            }}
          >
            {Icon ? <Icon size={13} /> : label}
          </button>
        ))}
        <span role="status">{!disabled && (busy ? 'Sending…' : sent ? 'Sent' : '')}</span>
        <button
          type="button"
          className="terminal-interrupt"
          title="Interrupt the foreground process"
          disabled={disabled}
          onClick={() => {
            field.current?.focus();
            void write({ kind: 'interrupt' });
          }}
        >
          <Square size={10} fill="currentColor" /> Ctrl+C
        </button>
      </div>
    );
  }

  return (
    <div className="terminal-input-bar" data-direct={direct}>
      {error && !disabled && (
        <div role="alert" className="terminal-input-error">
          <CircleAlert size={14} />
          {error}
        </div>
      )}
      <div className="terminal-field">
        <ChevronRight size={17} />
        <input
          ref={field}
          aria-label={direct ? 'Direct terminal input' : 'Terminal command'}
          title="Input is passed to the Orca CLI. Use Open in Orca for passwords and secrets."
          placeholder={
            unavailable ||
            (direct ? 'Typing directly in the terminal…' : 'Type a command or reply…')
          }
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          disabled={disabled}
          readOnly={busy && !direct}
          value={disabled ? '' : direct ? composition : draft}
          onKeyDown={onKeyDown}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={(event) => {
            composing.current = false;
            setComposition('');
            if (direct && event.data) void write({ kind: 'keys', text: event.data });
          }}
          onChange={(event) => {
            setError('');
            if (!direct) setDraft(event.target.value);
            else if (composing.current) setComposition(event.target.value);
            else if (event.target.value) {
              void write({ kind: 'keys', text: event.target.value });
            }
          }}
          onPaste={(event) => {
            if (hasControlCharacters(event.clipboardData.getData('text').replaceAll('\t', ''))) {
              event.preventDefault();
              setError('Paste one line of plain text at a time. Nothing was sent.');
            }
          }}
        />
        {renderSendButton()}
      </div>
      {renderShortcuts()}
    </div>
  );
}
