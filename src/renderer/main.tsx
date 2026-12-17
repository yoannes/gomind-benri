import React from 'react';
import ReactDom from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles.css';

const icon = new URL('../../docs/benri-icon.png', import.meta.url).href;
const root = document.getElementById('root');
if (!root) throw new Error('Missing React root element.');
ReactDom.createRoot(root).render(
  <React.StrictMode>
    <link rel="icon" type="image/png" href={icon} />
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
