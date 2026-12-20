import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import { type Ref, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import '@xterm/xterm/css/xterm.css';
import type { TerminalInput, TerminalInputResult } from '../../shared/types';
import './xterm-view.css';

export interface XtermViewHandle {
  write: (data: string, reset?: boolean) => void;
  clear: () => void;
  focus: () => void;
  sendInterrupt: () => void;
}

interface Props {
  ref?: Ref<XtermViewHandle>;
  subId: string | null;
  interactive: boolean;
  sendInput: (subId: string, input: TerminalInput) => Promise<TerminalInputResult>;
  onLink?: (url: string) => void;
  scrollback?: number;
  onError?: (message: string | null) => void;
}

const TERMINAL_THEME = {
  background: '#070a10',
  foreground: '#dbe6fa',
  cursor: '#679eff',
  cursorAccent: '#070a10',
  selectionBackground: 'rgba(103, 158, 255, 0.32)',
  black: '#1c2333',
  red: '#f87171',
  green: '#34d399',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#dbe6fa',
  brightBlack: '#64748b',
  brightRed: '#fca5a5',
  brightGreen: '#6ee7b7',
  brightYellow: '#fde68a',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#f8fafc',
};

const TERMINAL_FONT_FAMILY =
  '"MesloLGS NF", "JetBrainsMono Nerd Font", "Hack Nerd Font", "FiraCode Nerd Font", "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace';

export function XtermView({
  subId,
  interactive,
  sendInput,
  onLink,
  scrollback = 10000,
  onError,
  ref,
}: Props) {
  const hostRef = useRef<HTMLElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const pendingWritesRef = useRef<Array<{ data: string; reset: boolean }>>([]);
  const interceptOscLinks = !!onLink;

  // Keep latest props accessible inside xterm callbacks without recreating the terminal instance.
  const stateRef = useRef({ subId, interactive, sendInput, onLink, onError });
  stateRef.current = { subId, interactive, sendInput, onLink, onError };

  // Serialize outgoing keystrokes per live subscription so rapid typing/pasting never drops keys
  // or races against the single-flight guard in RelayManager.
  const inputQueueRef = useRef<{ subId: string | null; queue: TerminalInput[]; writing: boolean }>({
    subId: null,
    queue: [],
    writing: false,
  });
  const lastSentSizeRef = useRef<{ subId: string | null; cols: number; rows: number }>({
    subId: null,
    cols: 0,
    rows: 0,
  });

  const sendResize = useCallback((cols: number, rows: number) => {
    const { subId: sid, interactive: isLive, sendInput } = stateRef.current;
    if (!isLive || !sid) return;
    const clampedCols = Math.max(20, Math.min(400, Math.floor(cols)));
    const clampedRows = Math.max(5, Math.min(200, Math.floor(rows)));
    const prev = lastSentSizeRef.current;
    if (prev.subId === sid && prev.cols === clampedCols && prev.rows === clampedRows) return;
    lastSentSizeRef.current = { subId: sid, cols: clampedCols, rows: clampedRows };
    void sendInput(sid, { kind: 'resize', cols: clampedCols, rows: clampedRows });
  }, []);

  const enqueueInput = useCallback((input: TerminalInput) => {
    const { subId: sid, interactive: isLive } = stateRef.current;
    if (!isLive || !sid) return;
    if (inputQueueRef.current.subId !== sid) {
      inputQueueRef.current = { subId: sid, queue: [], writing: false };
    }
    const bucket = inputQueueRef.current;
    if (input.kind === 'interrupt') {
      bucket.queue.length = 0;
      bucket.queue.push(input);
    } else {
      const last = bucket.queue.at(-1);
      if (input.kind === 'keys' && last?.kind === 'keys') {
        last.text += input.text;
      } else {
        bucket.queue.push(input);
      }
    }
    if (bucket.writing) return;

    bucket.writing = true;
    const current = () =>
      inputQueueRef.current === bucket &&
      stateRef.current.subId === sid &&
      stateRef.current.interactive;
    const drainQueue = async () => {
      while (current()) {
        const next = bucket.queue.shift();
        if (!next) break;
        const res = await stateRef.current.sendInput(sid, next);
        if (!current()) return;
        if (!res.ok) {
          stateRef.current.onError?.(res.error);
          bucket.queue.length = 0;
          break;
        }
        stateRef.current.onError?.(null);
      }
    };
    void (async () => {
      try {
        await drainQueue();
      } catch {
        if (!current()) return;
        stateRef.current.onError?.(
          'Terminal input unconfirmed. Check the terminal before trying again.'
        );
        bucket.queue.length = 0;
      } finally {
        bucket.writing = false;
      }
    })();
  }, []);

  useImperativeHandle(ref, () => ({
    write(data: string, reset = false) {
      const term = termRef.current;
      if (!term) {
        if (reset) pendingWritesRef.current = [{ data, reset: true }];
        else pendingWritesRef.current.push({ data, reset: false });
        return;
      }
      if (reset) {
        term.reset();
      }
      if (data) {
        term.write(data);
      }
    },
    clear() {
      termRef.current?.clear();
    },
    focus() {
      termRef.current?.focus();
    },
    sendInterrupt() {
      enqueueInput({ kind: 'interrupt' });
      termRef.current?.focus();
    },
  }));

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const openLink = (event: MouseEvent, url: string) => {
      const action = stateRef.current.onLink;
      if (action) {
        event.preventDefault();
        action(url);
      } else {
        void window.benri.openExternalUrl(url);
      }
    };
    const term = new Terminal({
      cursorBlink: stateRef.current.interactive,
      cursorStyle: 'bar',
      scrollback,
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: 12.5,
      lineHeight: 1.32,
      allowProposedApi: false,
      theme: TERMINAL_THEME,
      macOptionIsMeta: true,
      linkHandler: interceptOscLinks ? { activate: openLink } : undefined,
    });

    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon(openLink);
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(container);

    termRef.current = term;
    fitRef.current = fitAddon;

    // Preserve native macOS Cmd+C (copy selection), Cmd+V (paste), and Cmd+K (clear).
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      if (ev.metaKey) {
        const lower = ev.key.toLowerCase();
        if (lower === 'k') {
          ev.preventDefault();
          term.clear();
          return false;
        }
        if (lower === 'c' && term.hasSelection()) {
          void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
          return false;
        }
        // Let Electron/browser handle Cmd+V paste and other OS shortcuts cleanly.
        return false;
      }
      return true;
    });

    const dataDisp = term.onData((data) => {
      if (!stateRef.current.interactive || !stateRef.current.subId) return;
      if (!data) return;
      if (data === '\x03') {
        enqueueInput({ kind: 'interrupt' });
        return;
      }
      const clean = data.replace(/\0/g, '');
      if (!clean) return;
      enqueueInput({ kind: 'keys', text: clean });
    });

    const flushPending = () => {
      if (pendingWritesRef.current.length === 0) return;
      const batch = pendingWritesRef.current.splice(0);
      for (const item of batch) {
        if (item.reset) term.reset();
        if (item.data) term.write(item.data);
      }
    };

    let resizeTimer: number | null = null;
    const scheduleFit = () => {
      if (!container.clientWidth || !container.clientHeight) return;
      try {
        fitAddon.fit();
      } catch {
        // Container may be temporarily hidden or zero-sized during transitions.
        return;
      }
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        if (termRef.current === term) {
          sendResize(term.cols, term.rows);
        }
      }, 80);
    };

    const observer = new ResizeObserver(() => scheduleFit());
    observer.observe(container);

    // Initial fit after layout settles, then flush any already-arrived bytes.
    const rafId = window.requestAnimationFrame(() => {
      scheduleFit();
      flushPending();
      if (stateRef.current.interactive) term.focus();
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      observer.disconnect();
      dataDisp.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      inputQueueRef.current = { subId: null, queue: [], writing: false };
    };
  }, [enqueueInput, interceptOscLinks, scrollback, sendResize]);

  // Update cursor blink and sync PTY dimensions whenever the subscription goes live or exits.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.cursorBlink = interactive;
    if (interactive && subId) {
      try {
        fitRef.current?.fit();
      } catch {
        // ignore
      }
      sendResize(term.cols, term.rows);
      term.focus();
    }
  }, [interactive, subId, sendResize]);

  return (
    <section
      className="xterm-host"
      ref={hostRef}
      onPointerDown={() => termRef.current?.focus()}
      aria-label="Interactive terminal"
    />
  );
}
