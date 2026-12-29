import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAC_DEV_BUNDLE_ENV = 'BENRI_MAC_DEV_BUNDLE';

const APP_DISPLAY_NAME = 'Benri';
const DEV_BUNDLE_IDENTIFIER = 'com.gomind.benri.dev';
const BUNDLE_CACHE_DIR_NAME = 'benri-dev-bundle';
const BUNDLE_SCHEMA_VERSION = 'v1';
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function upsertPlistString(plistXml: string, key: string, value: string): string {
  const escapedValue = escapeXml(value);
  const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
  if (pattern.test(plistXml)) {
    return plistXml.replace(pattern, (_match, open: string, close: string) => {
      return `${open}${escapedValue}${close}`;
    });
  }
  const closeDictIndex = plistXml.lastIndexOf('</dict>');
  if (closeDictIndex === -1) return plistXml;
  const entry = `\t<key>${key}</key>\n\t<string>${escapedValue}</string>\n`;
  return `${plistXml.slice(0, closeDictIndex)}${entry}${plistXml.slice(closeDictIndex)}`;
}

const MIC_USAGE_DESCRIPTION = 'Benri uses your microphone for local speech-to-text dictation.';

export function patchMacInfoPlist(plistXml: string, appName: string, bundleId: string): string {
  let updated = upsertPlistString(plistXml, 'CFBundleDisplayName', appName);
  updated = upsertPlistString(updated, 'CFBundleName', appName);
  updated = upsertPlistString(updated, 'CFBundleIdentifier', bundleId);
  return upsertPlistString(updated, 'NSMicrophoneUsageDescription', MIC_USAGE_DESCRIPTION);
}

export function resolveElectronAppDir(execPath: string): string | null {
  const normalized = path.resolve(execPath);
  if (path.basename(normalized) !== 'Electron') return null;
  const macOsDir = path.dirname(normalized);
  if (path.basename(macOsDir) !== 'MacOS') return null;
  const contentsDir = path.dirname(macOsDir);
  if (path.basename(contentsDir) !== 'Contents') return null;
  const appDir = path.dirname(contentsDir);
  if (path.basename(appDir) !== 'Electron.app') return null;
  return appDir;
}

function copyBundleTree(sourceDir: string, destinationDir: string): void {
  const cloneResult = spawnSync('/bin/cp', ['-Rc', '--', sourceDir, destinationDir], {
    stdio: 'ignore',
  });
  if (cloneResult.status === 0) return;

  fs.rmSync(destinationDir, { recursive: true, force: true });
  const copyResult = spawnSync('/bin/cp', ['-R', '--', sourceDir, destinationDir], {
    stdio: 'ignore',
  });
  if (copyResult.status !== 0) {
    throw new Error(`Failed to copy Electron.app bundle (status ${String(copyResult.status)})`);
  }
}

function pruneStaleBundles(cacheRoot: string, activeHash: string): void {
  try {
    for (const entry of fs.readdirSync(cacheRoot)) {
      if (entry === activeHash) continue;
      fs.rmSync(path.join(cacheRoot, entry), { recursive: true, force: true });
    }
  } catch {
    // Best-effort cache pruning should never block startup.
  }
}

function isPreparedBundleValid(
  bundleDir: string,
  executablePath: string,
  expectedPlist: string
): boolean {
  const plistPath = path.join(bundleDir, 'Contents', 'Info.plist');
  if (!fs.existsSync(executablePath) || !fs.existsSync(plistPath)) return false;
  try {
    return fs.readFileSync(plistPath, 'utf8') === expectedPlist;
  } catch {
    return false;
  }
}

export function ensureMacDevBundle(
  electronAppDir: string,
  cacheBaseDir: string,
  copyTree: (sourceDir: string, destinationDir: string) => void = copyBundleTree
): string {
  const sourcePlistPath = path.join(electronAppDir, 'Contents', 'Info.plist');
  const sourcePlist = fs.readFileSync(sourcePlistPath, 'utf8');
  const patchedPlist = patchMacInfoPlist(sourcePlist, APP_DISPLAY_NAME, DEV_BUNDLE_IDENTIFIER);
  const hash = createHash('sha256')
    .update(BUNDLE_SCHEMA_VERSION)
    .update('\0')
    .update(electronAppDir)
    .update('\0')
    .update(patchedPlist)
    .digest('hex')
    .slice(0, 16);

  const cacheRoot = path.join(cacheBaseDir, BUNDLE_CACHE_DIR_NAME);
  const versionDir = path.join(cacheRoot, hash);
  const bundleDir = path.join(versionDir, `${APP_DISPLAY_NAME}.app`);
  const executablePath = path.join(bundleDir, 'Contents', 'MacOS', 'Electron');

  if (isPreparedBundleValid(bundleDir, executablePath, patchedPlist)) {
    return executablePath;
  }

  fs.mkdirSync(versionDir, { recursive: true });
  const stagingDir = path.join(versionDir, `${APP_DISPLAY_NAME}.app.tmp-${process.pid}`);
  fs.rmSync(stagingDir, { recursive: true, force: true });

  try {
    copyTree(electronAppDir, stagingDir);
    fs.writeFileSync(path.join(stagingDir, 'Contents', 'Info.plist'), patchedPlist, 'utf8');
    fs.rmSync(bundleDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, bundleDir);
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    if (!isPreparedBundleValid(bundleDir, executablePath, patchedPlist)) {
      throw error;
    }
  }

  pruneStaleBundles(cacheRoot, hash);
  return executablePath;
}

export interface MacDevRelaunchOptions {
  isPackaged: boolean;
  getCacheDir: () => string;
  hideDock: () => void;
  showDock: () => void;
  exit: (code: number) => void;
  onFallback: () => void;
  platform?: NodeJS.Platform;
  execPath?: string;
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  prepareBundle?: (electronAppDir: string, cacheBaseDir: string) => string;
  spawnChild?: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv
  ) => Pick<ChildProcess, 'on' | 'kill'>;
  registerSignal?: (signal: NodeJS.Signals, listener: () => void) => void;
  unregisterSignal?: (signal: NodeJS.Signals, listener: () => void) => void;
}

function defaultSpawnChild(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Pick<ChildProcess, 'on' | 'kill'> {
  return spawn(command, args, { stdio: 'inherit', env });
}

function watchRelaunchedChild(
  child: Pick<ChildProcess, 'on' | 'kill'>,
  options: Pick<
    MacDevRelaunchOptions,
    'showDock' | 'exit' | 'onFallback' | 'registerSignal' | 'unregisterSignal'
  >
): void {
  const register = options.registerSignal ?? ((sig, fn) => process.on(sig, fn));
  const unregister = options.unregisterSignal ?? ((sig, fn) => process.off(sig, fn));
  let settled = false;
  const listeners = new Map<NodeJS.Signals, () => void>();

  const cleanupSignals = (): void => {
    for (const [signal, listener] of listeners) {
      unregister(signal, listener);
    }
    listeners.clear();
  };

  for (const signal of FORWARDED_SIGNALS) {
    const forward = (): void => {
      try {
        child.kill(signal);
      } catch {
        // Child may already have exited.
      }
    };
    listeners.set(signal, forward);
    register(signal, forward);
  }

  child.on('error', () => {
    if (settled) return;
    settled = true;
    cleanupSignals();
    options.showDock();
    options.onFallback();
  });

  child.on('exit', (code, signal) => {
    if (settled) return;
    settled = true;
    cleanupSignals();
    if (typeof code === 'number') {
      options.exit(code);
      return;
    }
    options.exit(signal ? 1 : 0);
  });
}

export function relaunchMacDevBundle(options: MacDevRelaunchOptions): boolean {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== 'darwin' || options.isPackaged || env[MAC_DEV_BUNDLE_ENV] === '1') {
    return false;
  }

  const electronAppDir = resolveElectronAppDir(options.execPath ?? process.execPath);
  if (!electronAppDir) return false;

  let targetExecutable: string;
  try {
    const prepare = options.prepareBundle ?? ensureMacDevBundle;
    targetExecutable = prepare(electronAppDir, options.getCacheDir());
  } catch {
    return false;
  }

  options.hideDock();

  try {
    const args = (options.argv ?? process.argv).slice(1);
    const childEnv: NodeJS.ProcessEnv = { ...env, [MAC_DEV_BUNDLE_ENV]: '1' };
    const child = (options.spawnChild ?? defaultSpawnChild)(targetExecutable, args, childEnv);
    watchRelaunchedChild(child, options);
    return true;
  } catch {
    options.showDock();
    return false;
  }
}
