import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { electron } from '@e2e-dev/electron';
import type { E2EConfig } from 'e2e';
import { evidenceReporter } from './stack/evidence-reporter.ts';

const e2eDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.BENRI_REPO_ROOT ?? path.resolve(e2eDir, '..');

function resolveElectronBinary(root: string): string {
  if (process.env.BENRI_ELECTRON_BIN) return process.env.BENRI_ELECTRON_BIN;
  const electronDir = path.join(root, 'node_modules', 'electron');
  const relative = readFileSync(path.join(electronDir, 'path.txt'), 'utf8').trim();
  return path.join(electronDir, 'dist', relative);
}

export default {
  projectId: 'benri',
  retries: 0,
  video: 'on',
  trace: 'on',
  reporters: ['list', evidenceReporter()],
  targets: [
    { name: 'relay', platform: 'api' },
    {
      name: 'app',
      engine: electron({
        executablePath: resolveElectronBinary(repoRoot),
        env: {
          BENRI_MAC_DEV_BUNDLE: '1',
        },
      }),
      app: {
        appPath: repoRoot,
      },
    },
  ],
} satisfies E2EConfig;
