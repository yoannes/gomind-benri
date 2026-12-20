import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import type { XtermViewHandle } from './XtermView';
import './skill-run.css';

const XtermView = lazy(() =>
  import('./XtermView').then((module) => ({ default: module.XtermView }))
);

interface Props {
  projectId: string;
  attemptId: string;
  server: string;
  ready: boolean;
  terminalRef: (view: XtermViewHandle | null) => void;
  onClose: () => void;
}

export function McpLoginTerminal({
  projectId,
  attemptId,
  server,
  ready,
  terminalRef,
  onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function openLink(url: string) {
    try {
      const result = await window.benri.openMcpTerminalLink(projectId, attemptId, url);
      setError(result.ok ? null : result.error);
    } catch {
      setError('Could not open your browser for sign-in.');
    }
  }

  return (
    <dialog
      ref={dialog}
      className="skill-picker mcp-terminal-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => event.preventDefault()}
    >
      <header className="skill-picker-head">
        <div>
          <h2 id={titleId}>Sign in to {server} in Claude</h2>
          <p>
            Select <strong>{server}</strong>, choose <strong>Authenticate</strong> and open the link
            Claude shows. If your browser can’t load the redirect page, paste its address into
            Claude.
          </p>
        </div>
        <button type="button" className="btn" onClick={onClose}>
          Close terminal
        </button>
      </header>
      {!ready && <p role="status">Connecting to Claude’s terminal…</p>}
      <Suspense>
        <XtermView
          ref={terminalRef}
          subId={attemptId}
          interactive={ready}
          scrollback={0}
          sendInput={(id, input) => window.benri.sendMcpTerminalInput(projectId, id, input)}
          onLink={(url) => void openLink(url)}
          onError={setError}
        />
      </Suspense>
      {error && (
        <p className="chat-failed" role="alert">
          {error}
        </p>
      )}
    </dialog>
  );
}
