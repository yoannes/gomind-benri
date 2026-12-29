import React from 'react';
import ReactDom from 'react-dom/client';
import { DEFAULT_THEME, findTheme } from '../shared/themes';
import type { BenriWindowApi } from '../shared/types';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { SetupTerminal } from './components/SetupTerminal';
import { ThemeProvider } from './components/ThemeProvider';
import { VoiceProvider } from './components/VoiceProvider';
import { applyTheme } from './theme';
import './themes.css';
import './styles.css';

function windowContent(api: BenriWindowApi) {
  if ('setupTerminal' in api) {
    // Setup uses an isolated, in-memory session with no access to dashboard preferences.
    applyTheme(findTheme(api.setupTerminal.themeId) ?? DEFAULT_THEME);
    return <SetupTerminal terminal={api.setupTerminal} />;
  }
  return (
    <ThemeProvider>
      <VoiceProvider>
        <App />
      </VoiceProvider>
    </ThemeProvider>
  );
}

const icon = new URL('../../docs/benri-icon.png', import.meta.url).href;
const root = document.getElementById('root');
if (!root) throw new Error('Missing React root element.');
ReactDom.createRoot(root).render(
  <React.StrictMode>
    <link rel="icon" type="image/png" href={icon} />
    <ErrorBoundary>{windowContent(window.benri)}</ErrorBoundary>
  </React.StrictMode>
);
