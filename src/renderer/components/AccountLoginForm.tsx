import { Check, Copy, ExternalLink, Loader2, X } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  type AccountLoginEvent,
  type ClaudeAuthMode,
  type ProviderKind,
  providerLabel,
  type RelayAccountInfo,
} from '../../shared/types';

export interface AccountLoginTarget {
  id: string;
  label: string;
  authMode?: string;
}

interface Props {
  projectId: string;
  provider: ProviderKind;
  existingAccount?: AccountLoginTarget;
  autoStart?: boolean;
  onClose: (refresh: boolean) => void;
  onSuccess: (account: RelayAccountInfo) => void;
}

export function AccountLoginForm({
  projectId,
  provider,
  existingAccount,
  autoStart = false,
  onClose,
  onSuccess,
}: Props) {
  const name = providerLabel(provider);
  const article = /^[aeiou]/i.test(name) ? 'an' : 'a';
  const [authMode, setAuthMode] = useState<ClaudeAuthMode>(
    existingAccount?.authMode === 'console' ? 'console' : 'claudeai'
  );
  const [phase, setPhase] = useState<'setup' | 'running' | 'error'>('setup');
  const [authUrl, setAuthUrl] = useState('');
  const [deviceCode, setDeviceCode] = useState('');
  const [needsCodeInput, setNeedsCodeInput] = useState(false);
  const [pasteCode, setPasteCode] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);
  const [outputLog, setOutputLog] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<'link' | 'code' | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const loginId = useRef<string | null>(null);
  // The relay allocates an account before sign-in finishes. Reuse it on retry.
  const accountId = useRef(existingAccount?.id);

  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    el.querySelector<HTMLElement>('.account-setup select, .account-setup button')?.focus();
    const observer = new ResizeObserver(() => el.scrollIntoView({ block: 'nearest' }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const signedIn = useEffectEvent(onSuccess);
  const cancelled = useEffectEvent(() => onClose(true));

  useEffect(() => {
    function applyLoginProgress(ev: AccountLoginEvent) {
      if (ev.accountId) accountId.current = ev.accountId;
      if (ev.chunk) setOutputLog((prev) => (prev + ev.chunk).slice(-12000));
      if (ev.authUrl) setAuthUrl(ev.authUrl);
      if (ev.deviceCode) setDeviceCode(ev.deviceCode);
      if (ev.needsCodeInput) setNeedsCodeInput(true);
    }

    const unsub = window.benri.onAccountLoginEvent((ev) => {
      if (ev.projectId !== projectId || ev.loginId !== loginId.current) return;
      applyLoginProgress(ev);

      if (ev.event === 'completed' && ev.account) {
        loginId.current = null;
        signedIn(ev.account);
      } else if (ev.event === 'error') {
        loginId.current = null;
        setError(ev.error || 'Sign-in failed.');
        setPhase('error');
      } else if (ev.event === 'cancelled') {
        loginId.current = null;
        cancelled();
      }
    });
    return () => {
      unsub();
      const activeLogin = loginId.current;
      loginId.current = null;
      if (activeLogin) void window.benri.cancelRelayAccountLogin(projectId, activeLogin);
    };
  }, [projectId]);

  const start = async () => {
    if (loginId.current) return;
    setPhase('running');
    setError('');
    setAuthUrl('');
    setDeviceCode('');
    setNeedsCodeInput(false);
    setOutputLog('');
    setPasteCode('');
    setSubmittingCode(false);
    setCopied(null);

    const id = crypto.randomUUID();
    loginId.current = id;
    try {
      const result = await window.benri.startRelayAccountLogin({
        loginId: id,
        projectId,
        provider,
        accountId: accountId.current,
        authMode: provider === 'claude' ? authMode : undefined,
      });
      if (result.error) throw new Error(result.error);
    } catch (err) {
      if (loginId.current !== id) return;
      loginId.current = null;
      setError(err instanceof Error ? err.message : String(err));
      setPhase('error');
    }
  };

  const autoStartLogin = useEffectEvent(() => {
    void start();
  });

  useEffect(() => {
    if (autoStart && provider !== 'claude') {
      autoStartLogin();
    }
  }, [autoStart, provider]);

  const sendCode = async () => {
    if (!loginId.current || submittingCode || !pasteCode.trim()) return;
    setSubmittingCode(true);
    setError('');
    try {
      const result = await window.benri.sendRelayAccountLoginInput(
        projectId,
        loginId.current,
        pasteCode.trim()
      );
      if (!result.ok) throw new Error('Could not send the code to the relay. Try again.');
      setPasteCode('');
    } catch (err) {
      setSubmittingCode(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const copy = async (what: 'link' | 'code') => {
    try {
      await navigator.clipboard.writeText(what === 'link' ? authUrl : deviceCode);
      setCopied(what);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      setError('Could not copy. Select the text and copy it manually.');
    }
  };

  const open = async () => {
    try {
      const result = await window.benri.openExternalUrl(authUrl);
      if (result.ok) return;
    } catch {
      // The link is also available for manual sign-in.
    }
    setError('Could not open your browser. Copy the link and open it on this device.');
  };

  function loginTitle() {
    if (phase === 'setup')
      return existingAccount
        ? `Sign in to ${existingAccount.label}`
        : `Add ${article} ${name} account`;
    if (phase === 'error') return 'Sign-in failed';
    return authUrl ? 'Open the link and sign in on this device.' : 'Starting sign-in on the relay…';
  }

  function renderSignInControls() {
    return (
      <>
        {phase === 'running' && authUrl && (
          <div className="login-controls">
            <input
              type="text"
              readOnly
              value={authUrl}
              aria-label="Sign-in link"
              onFocus={(e) => e.target.select()}
            />
            <button type="button" className="btn btn-sm" onClick={() => copy('link')}>
              {copied === 'link' ? (
                <>
                  <Check size={12} />
                  Copied
                </>
              ) : (
                <>
                  <Copy size={12} />
                  Copy link
                </>
              )}
            </button>
            <button type="button" className="btn btn-sm" onClick={open}>
              <ExternalLink size={12} />
              Open
            </button>
          </div>
        )}

        {phase === 'running' && provider === 'codex' && deviceCode && (
          <>
            <p>Enter this one-time code in the browser to finish signing in.</p>
            <div className="login-controls">
              <code>{deviceCode}</code>
              <button type="button" className="btn btn-sm" onClick={() => copy('code')}>
                {copied === 'code' ? (
                  <>
                    <Check size={12} />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy size={12} />
                    Copy code
                  </>
                )}
              </button>
            </div>
          </>
        )}

        {phase === 'running' && provider !== 'codex' && (authUrl || needsCodeInput) && (
          <>
            <label htmlFor={`${provider}-login-code`}>
              {provider === 'antigravity'
                ? 'Paste the authorization code from the browser.'
                : 'Paste the code Claude gives you after sign-in.'}
            </label>
            <div className="login-controls">
              <input
                id={`${provider}-login-code`}
                type="text"
                value={pasteCode}
                autoComplete="off"
                spellCheck={false}
                disabled={submittingCode}
                onChange={(e) => setPasteCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void sendCode();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-primary"
                onClick={sendCode}
                disabled={!pasteCode.trim() || submittingCode}
              >
                {submittingCode ? (
                  <>
                    <Loader2 size={13} className="spin" />
                    Verifying…
                  </>
                ) : (
                  'Continue'
                )}
              </button>
            </div>
          </>
        )}
      </>
    );
  }

  return (
    <div className="account-login" ref={panel} data-phase={phase}>
      <div className="provider-heading">
        <strong role="status">{loginTitle()}</strong>
        <button className="btn btn-sm" type="button" onClick={() => onClose(phase !== 'setup')}>
          <X size={12} />
          Cancel
        </button>
      </div>

      {phase === 'setup' && (
        <div className="account-setup">
          {provider === 'claude' ? (
            <label className="field">
              Billing
              <select
                value={authMode}
                onChange={(e) => setAuthMode(e.target.value as ClaudeAuthMode)}
              >
                <option value="claudeai">Claude subscription</option>
                <option value="console">Anthropic Console</option>
              </select>
            </label>
          ) : provider === 'antigravity' ? (
            <p>Sign in with Google. agy prints a link and waits for the authorization code.</p>
          ) : (
            <p>Sign in with ChatGPT to use your account email.</p>
          )}
          <button type="button" className="btn btn-primary" onClick={start}>
            Start sign-in
          </button>
        </div>
      )}

      {renderSignInControls()}

      {error && (
        <div className="login-error" role="alert">
          {error}
        </div>
      )}
      {phase === 'error' && (
        <button type="button" className="btn btn-sm" onClick={start}>
          Try again
        </button>
      )}
      {outputLog && (
        <details>
          <summary>CLI output</summary>
          <pre className="login-output-log">{outputLog}</pre>
        </details>
      )}
    </div>
  );
}
