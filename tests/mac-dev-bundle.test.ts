import { afterEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureMacDevBundle,
  MAC_DEV_BUNDLE_ENV,
  patchMacInfoPlist,
  relaunchMacDevBundle,
  resolveElectronAppDir,
} from '../electron/services/mac-dev-bundle';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const SAMPLE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
\t<key>CFBundleDisplayName</key>
\t<string>Electron</string>
\t<key>CFBundleExecutable</key>
\t<string>Electron</string>
\t<key>CFBundleIdentifier</key>
\t<string>com.github.Electron</string>
\t<key>CFBundleName</key>
\t<string>Electron</string>
\t<key>CFBundleShortVersionString</key>
\t<string>45.7.0</string>
</dict>
</plist>
`;

function createFakeElectronApp(root: string, plist = SAMPLE_PLIST): string {
  const appDir = path.join(root, 'Electron.app');
  const macOsDir = path.join(appDir, 'Contents', 'MacOS');
  fs.mkdirSync(macOsDir, { recursive: true });
  fs.writeFileSync(path.join(macOsDir, 'Electron'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(appDir, 'Contents', 'Info.plist'), plist, 'utf8');
  return appDir;
}

function copyFakeBundle(sourceDir: string, destinationDir: string): void {
  fs.cpSync(sourceDir, destinationDir, { recursive: true });
}

class FakeChildProcess extends EventEmitter {
  killedSignals: NodeJS.Signals[] = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    if (typeof signal === 'string') {
      this.killedSignals.push(signal);
    }
    return true;
  }
}

describe('macOS dev bundle launcher', () => {
  it('resolves Electron.app only from the standard macOS Electron executable path', () => {
    expect(
      resolveElectronAppDir('/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
    ).toBe('/repo/node_modules/electron/dist/Electron.app');

    expect(resolveElectronAppDir('/Applications/Benri.app/Contents/MacOS/Benri')).toBeNull();
    expect(resolveElectronAppDir('/tmp/Benri.app/Contents/MacOS/Electron')).toBeNull();
    expect(resolveElectronAppDir('/usr/local/bin/Electron')).toBeNull();
  });

  it('patches Info.plist display name, bundle name and bundle identifier while preserving CFBundleExecutable', () => {
    const patched = patchMacInfoPlist(SAMPLE_PLIST, 'Benri', 'com.gomind.benri.dev');
    expect(patched).toContain('<key>CFBundleDisplayName</key>\n\t<string>Benri</string>');
    expect(patched).toContain('<key>CFBundleName</key>\n\t<string>Benri</string>');
    expect(patched).toContain(
      '<key>CFBundleIdentifier</key>\n\t<string>com.gomind.benri.dev</string>'
    );
    expect(patched).toContain('<key>CFBundleExecutable</key>\n\t<string>Electron</string>');
  });

  it('inserts missing plist keys and escapes XML characters', () => {
    const minimal =
      '<plist><dict>\n\t<key>CFBundleExecutable</key>\n\t<string>Electron</string>\n</dict></plist>';
    const patched = patchMacInfoPlist(minimal, 'Benri & Co', 'com.gomind.benri.dev');
    expect(patched).toContain('<key>CFBundleDisplayName</key>\n\t<string>Benri &amp; Co</string>');
    expect(patched).toContain('<key>CFBundleName</key>\n\t<string>Benri &amp; Co</string>');
    expect(patched).toContain(
      '<key>CFBundleIdentifier</key>\n\t<string>com.gomind.benri.dev</string>'
    );
  });

  it('creates, reuses, and refreshes a cached Benri.app dev bundle', () => {
    const root = makeTempDir('benri-dev-bundle-');
    const cacheDir = path.join(root, 'cache');
    const electronAppDir = createFakeElectronApp(root);

    let copyCount = 0;
    const countingCopy = (src: string, dst: string): void => {
      copyCount += 1;
      copyFakeBundle(src, dst);
    };

    const firstExec = ensureMacDevBundle(electronAppDir, cacheDir, countingCopy);
    expect(copyCount).toBe(1);
    expect(firstExec.endsWith('/Benri.app/Contents/MacOS/Electron')).toBe(true);
    expect(fs.existsSync(firstExec)).toBe(true);
    const firstPlist = fs.readFileSync(path.resolve(firstExec, '..', '..', 'Info.plist'), 'utf8');
    expect(firstPlist).toContain('<key>CFBundleDisplayName</key>\n\t<string>Benri</string>');

    const secondExec = ensureMacDevBundle(electronAppDir, cacheDir, countingCopy);
    expect(secondExec).toBe(firstExec);
    expect(copyCount).toBe(1);

    // Updating the source Info.plist (e.g. Electron upgrade) creates a new hash and prunes the old one.
    fs.writeFileSync(
      path.join(electronAppDir, 'Contents', 'Info.plist'),
      SAMPLE_PLIST.replace('45.7.0', '46.0.0'),
      'utf8'
    );
    const upgradedExec = ensureMacDevBundle(electronAppDir, cacheDir, countingCopy);
    expect(upgradedExec).not.toBe(firstExec);
    expect(copyCount).toBe(2);
    expect(fs.existsSync(firstExec)).toBe(false);
    expect(fs.existsSync(upgradedExec)).toBe(true);
  });

  it('cleans up the staging directory when copying fails', () => {
    const root = makeTempDir('benri-dev-bundle-fail-');
    const cacheDir = path.join(root, 'cache');
    const electronAppDir = createFakeElectronApp(root);

    expect(() =>
      ensureMacDevBundle(electronAppDir, cacheDir, (_src, dst) => {
        fs.mkdirSync(dst, { recursive: true });
        throw new Error('disk full');
      })
    ).toThrow('disk full');

    const bundleRoot = path.join(cacheDir, 'benri-dev-bundle');
    const [hashDir] = fs.readdirSync(bundleRoot);
    expect(fs.readdirSync(path.join(bundleRoot, hashDir))).toEqual([]);
  });

  it('skips relaunch outside macOS dev Electron.app runs', () => {
    const baseOptions = {
      isPackaged: false,
      getCacheDir: () => '/tmp/unused',
      hideDock: () => {
        throw new Error('should not hide dock');
      },
      showDock: () => {},
      exit: () => {},
      onFallback: () => {},
      execPath: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      env: {},
    };

    expect(relaunchMacDevBundle({ ...baseOptions, platform: 'linux' })).toBe(false);
    expect(relaunchMacDevBundle({ ...baseOptions, platform: 'darwin', isPackaged: true })).toBe(
      false
    );
    expect(
      relaunchMacDevBundle({
        ...baseOptions,
        platform: 'darwin',
        env: { [MAC_DEV_BUNDLE_ENV]: '1' },
      })
    ).toBe(false);
    expect(
      relaunchMacDevBundle({
        ...baseOptions,
        platform: 'darwin',
        execPath: '/Applications/Benri.app/Contents/MacOS/Benri',
      })
    ).toBe(false);
  });

  it('hides the parent dock, spawns Benri.app, forwards signals and exits with child status', () => {
    const fakeChild = new FakeChildProcess();
    const signalMap = new Map<NodeJS.Signals, () => void>();
    let dockHidden = 0;
    let exitCode: number | null = null;
    let spawnedCommand = '';
    let spawnedArgs: string[] = [];
    let spawnedEnv: NodeJS.ProcessEnv = {};

    const relaunched = relaunchMacDevBundle({
      platform: 'darwin',
      isPackaged: false,
      execPath: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      argv: ['Electron', '.', '--inspect'],
      env: { BENRI_DEV: '1' },
      getCacheDir: () => '/tmp/cache',
      prepareBundle: () => '/tmp/cache/benri-dev-bundle/abc/Benri.app/Contents/MacOS/Electron',
      hideDock: () => {
        dockHidden += 1;
      },
      showDock: () => {},
      exit: (code) => {
        exitCode = code;
      },
      onFallback: () => {
        throw new Error('should not fall back');
      },
      spawnChild: (command, args, env) => {
        spawnedCommand = command;
        spawnedArgs = args;
        spawnedEnv = env;
        return fakeChild;
      },
      registerSignal: (sig, fn) => {
        signalMap.set(sig, fn);
      },
      unregisterSignal: (sig, fn) => {
        if (signalMap.get(sig) === fn) signalMap.delete(sig);
      },
    });

    expect(relaunched).toBe(true);
    expect(dockHidden).toBe(1);
    expect(spawnedCommand).toBe(
      '/tmp/cache/benri-dev-bundle/abc/Benri.app/Contents/MacOS/Electron'
    );
    expect(spawnedArgs).toEqual(['.', '--inspect']);
    expect(spawnedEnv.BENRI_DEV).toBe('1');
    expect(spawnedEnv[MAC_DEV_BUNDLE_ENV]).toBe('1');

    signalMap.get('SIGTERM')?.();
    expect(fakeChild.killedSignals).toEqual(['SIGTERM']);

    fakeChild.emit('exit', 0, null);
    expect(exitCode).toBe(0);
    expect(signalMap.size).toBe(0);
  });

  it('falls back cleanly when preparation or spawn fails', () => {
    let dockShown = 0;
    let fallbackCalls = 0;

    // Preparation error returns false before touching the dock.
    expect(
      relaunchMacDevBundle({
        platform: 'darwin',
        isPackaged: false,
        execPath: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
        env: {},
        getCacheDir: () => '/tmp/cache',
        prepareBundle: () => {
          throw new Error('read-only cache');
        },
        hideDock: () => {
          throw new Error('should not hide dock');
        },
        showDock: () => {},
        exit: () => {},
        onFallback: () => {},
      })
    ).toBe(false);

    // Async child error restores dock and invokes onFallback once.
    const fakeChild = new FakeChildProcess();
    const relaunched = relaunchMacDevBundle({
      platform: 'darwin',
      isPackaged: false,
      execPath: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      argv: ['Electron', '.'],
      env: {},
      getCacheDir: () => '/tmp/cache',
      prepareBundle: () => '/tmp/cache/Benri.app/Contents/MacOS/Electron',
      hideDock: () => {},
      showDock: () => {
        dockShown += 1;
      },
      exit: () => {
        throw new Error('should not exit after fallback');
      },
      onFallback: () => {
        fallbackCalls += 1;
      },
      spawnChild: () => fakeChild,
      registerSignal: () => {},
      unregisterSignal: () => {},
    });

    expect(relaunched).toBe(true);
    fakeChild.emit('error', new Error('ENOENT'));
    fakeChild.emit('exit', 1, null);
    expect(dockShown).toBe(1);
    expect(fallbackCalls).toBe(1);
  });
});
