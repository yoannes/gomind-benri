import { expect, it } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appIconPath } from '../electron/app-icon';

it('resolves the Benri icon from the checkout or the packaged renderer assets', () => {
  const checkout = join(import.meta.dir, '..');
  const source = join(checkout, 'docs', 'benri-icon.png');
  expect(appIconPath(checkout, false)).toBe(source);

  const root = mkdtempSync(join(tmpdir(), 'benri-icon-'));
  try {
    const assets = join(root, 'dist', 'assets');
    mkdirSync(assets, { recursive: true });
    const built = join(assets, 'benri-icon-AbCd_123.png');
    writeFileSync(join(assets, 'unrelated.png'), '');

    expect(appIconPath(root, true)).toBeUndefined();
    copyFileSync(source, built);
    expect(appIconPath(root, true)).toBe(built);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
