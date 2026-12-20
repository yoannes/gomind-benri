import { Loader2, LockKeyhole, SquareTerminal } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { hasControlCharacters } from '../../shared/control-characters';
import type { SetupTerminalApi, SetupTerminalState } from '../../shared/types';
import './setup-terminal.css';

const status = {
  connecting: 'Opening SSH terminal…',
  verifying: 'Waiting for sudo…',
  lock: 'Waiting for the setup lock…',
  account: 'Preparing the shared account…',
  binary: 'Installing the relay…',
  systemd: 'Checking the relay service…',
  access: 'Applying project access…',
};

export function SetupTerminal({ terminal }: { terminal: SetupTerminalApi }) {
  const [state, setState] = useState<SetupTerminalState | null>(null);
  const [submitted, setSubmitted] = useState(0);
  const password = useRef<HTMLInputElement>(null);
  const prompt = state?.stage === 'password' && state.attempt !== submitted;
  const stage = state?.stage === 'password' ? 'verifying' : (state?.stage ?? 'connecting');

  useEffect(() => terminal.onStatus(setState), [terminal]);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' || (event.ctrlKey && event.key.toLowerCase() === 'c')) {
        event.preventDefault();
        terminal.cancel();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [terminal]);
  useEffect(() => {
    if (prompt) password.current?.focus();
  }, [prompt]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const input = password.current;
    if (!prompt || !input?.value) return;
    if (hasControlCharacters(input.value)) {
      input.setCustomValidity('Enter a single password without control characters.');
      input.reportValidity();
      return;
    }
    terminal.submit(state.attempt, input.value);
    input.value = '';
    setSubmitted(state.attempt);
  }

  return (
    <main className="setup-terminal">
      <title>Benri · Setup terminal</title>
      <h1>
        <SquareTerminal size={19} /> Shared server setup
      </h1>
      <form onSubmit={submit} autoComplete="off">
        <div className="setup-console">
          <div className="setup-host">
            <LockKeyhole size={13} /> SSH · {state?.target}
          </div>
          {prompt ? (
            <>
              <label htmlFor="setup-password">[sudo] Password</label>
              <input
                ref={password}
                id="setup-password"
                aria-describedby="setup-note"
                type="password"
                autoComplete="off"
                spellCheck={false}
                maxLength={1024}
                onInput={(event) => event.currentTarget.setCustomValidity('')}
                required
              />
            </>
          ) : (
            <div role="status">
              <Loader2 size={14} className="spin" /> {status[stage]}
            </div>
          )}
        </div>
        <p id="setup-note">
          {prompt && state.attempt > 1 && <strong role="alert">Try again. </strong>}
          {prompt
            ? 'Benri sends your password over SSH without saving it.'
            : 'This window closes automatically when setup finishes.'}
        </p>
        <footer>
          <button className="btn" type="button" onClick={() => terminal.cancel()}>
            Cancel
          </button>
          {prompt && (
            <button type="submit" className="btn btn-primary">
              Authorize
            </button>
          )}
        </footer>
      </form>
    </main>
  );
}
