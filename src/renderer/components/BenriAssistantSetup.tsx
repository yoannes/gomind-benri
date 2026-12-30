import {
  BookOpen,
  Check,
  Copy,
  Download,
  ExternalLink,
  LoaderCircle,
  LogIn,
  RefreshCw,
  Square,
} from 'lucide-react';
import { useState } from 'react';
import type { LocalCliStatus } from '../../shared/assistant';
import { type ProviderKind, providerLabel } from '../../shared/types';
import { ProviderIcon } from './ProviderIcon';
import type { SetupRunState } from './use-benri-assistant';

interface Props {
  clis: LocalCliStatus[];
  loading: boolean;
  setupRun: SetupRunState | null;
  onInstall: (provider: ProviderKind) => void;
  onLogin: (provider: ProviderKind) => void;
  onUseProvider: (provider: ProviderKind) => void;
  onSubmitCode: (code: string) => Promise<boolean>;
  onCancelSetup: () => void;
  onRefresh: () => void;
  onOpenManual: () => void;
}

function ActiveSetupView({
  run,
  onSubmitCode,
  onCancel,
  onRetry,
  onContinueLogin,
  installedNow,
}: {
  run: SetupRunState;
  onSubmitCode: (code: string) => Promise<boolean>;
  onCancel: () => void;
  onRetry: () => void;
  onContinueLogin: () => void;
  installedNow: boolean;
}) {
  const [code, setCode] = useState('');
  const [copied, setCopied] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const name = providerLabel(run.provider);
  const title = run.kind === 'install' ? `Installing ${name} CLI` : `Signing in to ${name}`;

  async function handleCopy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  }

  async function handleCodeSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!code.trim() || submitting) return;
    setSubmitting(true);
    try {
      const ok = await onSubmitCode(code);
      if (ok) setCode('');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="assistant-setup-card">
      <div className="assistant-setup-head">
        <ProviderIcon provider={run.provider} />
        <strong>{title}</strong>
        {run.phase === 'running' && <LoaderCircle size={14} className="spin" />}
      </div>

      {run.authUrl && (
        <div className="assistant-auth-box">
          <p>Finish sign-in in your browser:</p>
          <div className="assistant-auth-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void window.benri.openExternalUrl(run.authUrl)}
            >
              <ExternalLink size={13} />
              Open sign-in page
            </button>
            {run.deviceCode && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleCopy(run.deviceCode)}
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                Code: <code>{run.deviceCode}</code>
              </button>
            )}
          </div>
        </div>
      )}

      {run.needsCodeInput && run.phase === 'running' && (
        <form className="assistant-code-form" onSubmit={(e) => void handleCodeSubmit(e)}>
          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Paste authorization code…"
            aria-label="Authorization code"
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={!code.trim() || submitting}
          >
            Submit
          </button>
        </form>
      )}

      {run.output && <pre className="assistant-setup-log">{run.output.trim()}</pre>}

      {run.phase === 'error' && (
        <p className="assistant-error" role="alert">
          {run.error}
        </p>
      )}

      {run.phase === 'completed' && run.kind === 'install' && (
        <div className="assistant-setup-done">
          <p>{name} CLI installed. Sign in next to start chatting.</p>
          {installedNow && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onContinueLogin}>
              <LogIn size={13} />
              Sign in to {name}
            </button>
          )}
        </div>
      )}

      <div className="assistant-setup-footer">
        {run.phase === 'running' ? (
          <button type="button" className="btn btn-sm" onClick={onCancel}>
            <Square size={12} />
            Cancel
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-sm" onClick={onCancel}>
              Back
            </button>
            {run.phase === 'error' && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onRetry}>
                Try again
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function CliOptionRow({
  cli,
  confirming,
  onAskInstall,
  onConfirmInstall,
  onCancelConfirm,
  onLogin,
  onUse,
}: {
  cli: LocalCliStatus;
  confirming: boolean;
  onAskInstall: () => void;
  onConfirmInstall: () => void;
  onCancelConfirm: () => void;
  onLogin: () => void;
  onUse: () => void;
}) {
  const name = providerLabel(cli.provider);
  return (
    <div className="assistant-cli-row">
      <div className="assistant-cli-row-head">
        <ProviderIcon provider={cli.provider} />
        <div className="assistant-cli-meta">
          <strong>{name}</strong>
          <span>{cli.statusText}</span>
        </div>
        {cli.installed && cli.loggedIn ? (
          <button type="button" className="btn btn-primary btn-sm" onClick={onUse}>
            <Check size={13} />
            Use {name}
          </button>
        ) : cli.installed ? (
          <button type="button" className="btn btn-primary btn-sm" onClick={onLogin}>
            <LogIn size={13} />
            Sign in
          </button>
        ) : cli.install.supported ? (
          <button type="button" className="btn btn-sm" onClick={onAskInstall}>
            <Download size={13} />
            Install
          </button>
        ) : cli.install.externalUrl ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              if (cli.install.externalUrl) {
                void window.benri.openExternalUrl(cli.install.externalUrl);
              }
            }}
          >
            <ExternalLink size={13} />
            Install guide
          </button>
        ) : null}
      </div>

      {!cli.installed && cli.install.prereqError && (
        <p className="assistant-cli-hint">{cli.install.prereqError}</p>
      )}

      {confirming && cli.install.supported && (
        <div className="assistant-install-confirm">
          <p>Run the official {name} installer on this computer?</p>
          <code>{cli.install.commandLabel}</code>
          <div className="assistant-install-confirm-actions">
            <button type="button" className="btn btn-sm" onClick={onCancelConfirm}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={onConfirmInstall}>
              <Download size={13} />
              Install {name}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function BenriAssistantSetup({
  clis,
  loading,
  setupRun,
  onInstall,
  onLogin,
  onUseProvider,
  onSubmitCode,
  onCancelSetup,
  onRefresh,
  onOpenManual,
}: Props) {
  const [confirmProvider, setConfirmProvider] = useState<ProviderKind | null>(null);

  if (setupRun) {
    const cli = clis.find((item) => item.provider === setupRun.provider);
    return (
      <div className="assistant-setup">
        <ActiveSetupView
          run={setupRun}
          installedNow={Boolean(cli?.installed)}
          onSubmitCode={onSubmitCode}
          onCancel={onCancelSetup}
          onRetry={() => {
            onCancelSetup();
            if (setupRun.kind === 'install') onInstall(setupRun.provider);
            else onLogin(setupRun.provider);
          }}
          onContinueLogin={() => {
            onCancelSetup();
            onLogin(setupRun.provider);
          }}
        />
      </div>
    );
  }

  const anyInstalled = clis.some((cli) => cli.installed);

  return (
    <div className="assistant-setup">
      <div className="assistant-setup-intro">
        <h4>
          {anyInstalled
            ? 'Sign in to start Benri Assistant'
            : 'Set up a local CLI for Benri Assistant'}
        </h4>
        <p>
          {anyInstalled
            ? 'Benri Assistant uses your local agent CLI in read-only mode to answer questions and help configure projects. Sign in to one below:'
            : 'Benri Assistant runs locally using your own Claude, Codex, or Antigravity CLI. Install one below, then sign in:'}
        </p>
      </div>

      <div className="assistant-cli-list">
        {clis.map((cli) => (
          <CliOptionRow
            key={cli.provider}
            cli={cli}
            confirming={confirmProvider === cli.provider}
            onAskInstall={() => setConfirmProvider(cli.provider)}
            onCancelConfirm={() => setConfirmProvider(null)}
            onConfirmInstall={() => {
              setConfirmProvider(null);
              onInstall(cli.provider);
            }}
            onLogin={() => {
              setConfirmProvider(null);
              onLogin(cli.provider);
            }}
            onUse={() => {
              setConfirmProvider(null);
              onUseProvider(cli.provider);
            }}
          />
        ))}
      </div>

      <div className="assistant-setup-bottom">
        <button type="button" className="btn btn-sm" onClick={onRefresh} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          Check again
        </button>
        <button type="button" className="btn btn-sm" onClick={onOpenManual}>
          <BookOpen size={13} />
          Browse Manual without AI
        </button>
      </div>
    </div>
  );
}
