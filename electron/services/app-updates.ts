import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app, dialog, Menu, MenuItem } from 'electron';
import { autoUpdater, type CancellationToken } from 'electron-updater';

async function confirmUpdate(message: string, detail: string, action: string): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: 'info',
    message,
    detail,
    buttons: [action, 'Later'],
    defaultId: 0,
    cancelId: 1,
  });
  return response === 0;
}

export function installAppUpdates(): void {
  if (!app.isPackaged || process.platform !== 'darwin' || process.arch !== 'arm64') return;
  // Only signed packages include the GitHub release feed.
  if (!existsSync(join(process.resourcesPath, 'app-update.yml'))) return;

  autoUpdater.logger = null;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;

  let downloaded: string | undefined;
  let download: CancellationToken | undefined;
  let installing = false;
  let quitting = false;
  const item = new MenuItem({
    label: 'Check for Updates…',
    click: () => {
      void check(true);
    },
  });

  async function offerDownload(manual: boolean): Promise<void> {
    const result = await autoUpdater.checkForUpdates();
    if (quitting || !result) return;
    if (!result.isUpdateAvailable) {
      if (manual) await dialog.showMessageBox({ message: 'Benri is up to date.' });
      return;
    }
    const version = result.updateInfo.version;
    const accepted = await confirmUpdate(
      `Benri ${version} is available`,
      'Download the update from GitHub? You can choose when to restart.',
      'Download'
    );
    if (!accepted || quitting) return;
    download = result.cancellationToken;
    await autoUpdater.downloadUpdate(download);
    downloaded = version;
  }

  function reportFailure(): void {
    downloaded = undefined;
    if (quitting) return;
    dialog.showErrorBox(
      'Benri could not complete the update',
      'Try again later or download the latest version from GitHub Releases.'
    );
  }

  async function offerInstall(version: string): Promise<void> {
    const accepted = await confirmUpdate(
      `Benri ${version} is ready to install`,
      'Save your work before restarting. You can return to this prompt from the Benri menu.',
      'Restart and Install'
    );
    if (!accepted || quitting) return;
    installing = true;
    autoUpdater.quitAndInstall();
  }

  async function check(manual: boolean): Promise<void> {
    if (quitting || !item.enabled) return;
    item.enabled = false;
    try {
      if (!downloaded) await offerDownload(manual);
      if (downloaded && !quitting) await offerInstall(downloaded);
    } catch {
      installing = false;
      if (manual || download || downloaded) reportFailure();
    } finally {
      download = undefined;
      item.enabled = !installing;
    }
  }

  // macOS can reject the update asynchronously after quitAndInstall returns.
  autoUpdater.on('error', () => {
    if (!installing) return;
    installing = false;
    item.enabled = true;
    reportFailure();
  });
  app.once('before-quit', () => {
    quitting = true;
    download?.cancel();
  });

  const menu = Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]);
  menu.items[0].submenu?.insert(1, item);
  Menu.setApplicationMenu(menu);
  void check(false);
}
