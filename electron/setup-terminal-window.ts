import path from 'node:path';
import { BrowserWindow } from 'electron';
import type { Theme } from '../src/shared/themes';
import type { OpenSetupTerminal } from './services/shared-terminal';

// Give each approval its own renderer, in-memory session and IPC listeners.
// The main dashboard never receives a password or access to this SSH stream.
export function setupTerminalWindow(
  parent: BrowserWindow,
  rendererUrl: string,
  themeId: Theme['id']
): OpenSetupTerminal {
  return (initial, answer, cancel) => {
    const popup = new BrowserWindow({
      parent,
      modal: true,
      show: false,
      width: 520,
      height: 302,
      useContentSize: true,
      resizable: false,
      autoHideMenuBar: true,
      title: 'Benri · Setup terminal',
      backgroundColor: '#0b0e14',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        additionalArguments: ['--benri-setup-terminal', `--benri-theme=${themeId}`],
        partition: `benri-setup-${crypto.randomUUID()}`,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        devTools: false,
      },
    });
    const contents = popup.webContents;
    const ipc = contents.ipc;
    let state = initial;
    let ready = false;
    const loading = setTimeout(cancel, 15000);
    const authorized = (event: Electron.IpcMainEvent) =>
      !popup.isDestroyed() &&
      event.senderFrame === contents.mainFrame &&
      event.senderFrame.url === rendererUrl;
    function send() {
      if (ready && !popup.isDestroyed() && contents.mainFrame.url === rendererUrl)
        contents.send('setup:status', state);
    }
    ipc.on('setup:ready', (event) => {
      if (!authorized(event)) return;
      clearTimeout(loading);
      ready = true;
      send();
      if (!popup.isVisible()) popup.show();
    });
    ipc.on('setup:answer', (event, attempt: unknown, password: unknown) => {
      if (ready && authorized(event)) answer(attempt, password);
    });
    ipc.on('setup:cancel', (event) => {
      if (authorized(event)) cancel();
    });
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('did-start-navigation', () => {
      if (ready) cancel();
    });
    contents.once('render-process-gone', cancel);
    popup.once('closed', cancel);
    parent.once('closed', cancel);
    parent.webContents.once('did-start-navigation', cancel);
    void popup.loadURL(rendererUrl).catch(cancel);

    return {
      update(next) {
        state = next;
        send();
      },
      close() {
        clearTimeout(loading);
        parent.off('closed', cancel);
        if (!parent.isDestroyed()) parent.webContents.off('did-start-navigation', cancel);
        if (!popup.isDestroyed()) popup.destroy();
      },
    };
  };
}
