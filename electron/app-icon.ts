import { globSync } from 'node:fs';
import { join } from 'node:path';

export function appIconPath(appRoot: string, packaged: boolean): string | undefined {
  // Vite adds a content hash to the renderer's icon in the packaged app.
  const pattern = packaged ? 'dist/assets/benri-icon-*.png' : 'docs/benri-icon.png';
  const [icon] = globSync(pattern, { cwd: appRoot });
  return icon ? join(appRoot, icon) : undefined;
}
