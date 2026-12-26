import type { ITheme } from '@xterm/xterm';
import type { Theme } from '../shared/themes';

const dark = {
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

const light = {
  black: '#182537',
  red: '#b72537',
  green: '#087350',
  yellow: '#895200',
  blue: '#2355b3',
  magenta: '#853ab1',
  cyan: '#006f80',
  white: '#5f6979',
  brightBlack: '#657082',
  brightRed: '#c42c3c',
  brightGreen: '#008157',
  brightYellow: '#a15b00',
  brightBlue: '#2167cd',
  brightMagenta: '#a034a5',
  brightCyan: '#007786',
  brightWhite: '#3f4d60',
};

export function terminalTheme(theme: Theme): ITheme {
  const styles = getComputedStyle(document.documentElement);
  const color = (key: string) => styles.getPropertyValue(key).trim();
  const background = color('--terminal-bg');
  const cursor = color('--accent-hover');
  return {
    ...(theme.scheme === 'dark' ? dark : light),
    background,
    foreground: color('--terminal-fg'),
    cursor,
    cursorAccent: background,
    // Keep about 32% opacity for both short and long hex colors after CSS minification.
    selectionBackground: cursor.length === 4 ? `${cursor}5` : `${cursor}52`,
  };
}
