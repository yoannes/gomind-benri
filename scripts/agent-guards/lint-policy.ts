import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { TOML } from 'bun';

export const policyReason =
  'Lint rules and their guards are read-only. Propose policy changes in chat.';

// Match alternate config names too. Adding a higher-priority config can change
// the effective rules without touching the checked-in file.
const configs = [
  /^biome\.jsonc?$/,
  /^\.?knip(?:\.config)?\.(?:jsonc?|[cm]?[jt]s)$/,
  /^\.?lefthook(?:-local)?\.(?:ya?ml|toml|json)$/,
  /^\.?(?:clippy|rustfmt)\.toml$/,
  /^tsconfig(?:\..+)?\.json$/,
  /^\.editorconfig$/,
  /^check-suppressions\.ts$/,
];

export function protection(filename: string) {
  const path = filename.replaceAll('\\', '/').toLowerCase();
  const name = path.split('/').at(-1) ?? '';
  if (configs.some((pattern) => pattern.test(name))) return 'config';
  if (/(^|\/)(?:code-review(?:\/|$)|\.cargo\/config(?:\.toml)?$)/.test(path)) return 'config';
  if (/(^|\/)e2e\/(?:e2e\.config\.ts|package\.json|run\.sh|readme\.md|stack(?:\/|$))/.test(path)) {
    return 'config';
  }
  if (name === 'package.json' || name === 'cargo.toml') return 'manifest';
  if (/(^|\/)(?:agent-guards(?:\/|$)|agent-guards\.test\.ts$)/.test(path)) return 'guard';
  if (
    /(^|\/)\.(?:codex\/(?:hooks\.json|config\.toml)|claude\/settings\.json|cursor\/(?:cli|hooks)\.json|omp\/hooks(?:\/.*)?)$/.test(
      path
    )
  ) {
    return 'guard';
  }
  // Agents may not turn off the guard or edit its instructions. Maintainers can
  // still update workflow action versions and ownership through normal review.
  if (
    /(^|\/)(?:agents\.md|claude\.md|\.(?:claude|codex|cursor|omp)|\.git\/hooks(?:\/.*)?|\.github\/(?:codeowners|workflows\/ci\.yml))$/.test(
      path
    )
  ) {
    return 'agent-only';
  }
  return undefined;
}

// Release versions and dependencies share these files with the lint policy.
function settings(path: string, source: string) {
  if (path.toLowerCase().endsWith('cargo.toml')) {
    const manifest = TOML.parse(source);
    return 'lints' in manifest ? manifest.lints : undefined;
  }
  const { knip, scripts } = JSON.parse(source);
  const checks = Object.entries(scripts ?? {}).filter(([key]) =>
    /^(?:pre|post)?(?:lint(?::.*)?|format|check|typecheck|test:e2e(?::.*)?|hooks:install|install)$/.test(
      key
    )
  );
  return { knip, scripts: Object.fromEntries(checks) };
}

function git(...args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8' });
}

function changedPolicy(path: string, base: string) {
  const kind = protection(path);
  if (kind === 'config' || kind === 'guard') return true;
  if (kind !== 'manifest') return false;
  const before = settings(path, git('show', `${base}:${path}`));
  const after = settings(path, git('show', `HEAD:${path}`));
  return !isDeepStrictEqual(before, after);
}

if (import.meta.main) {
  const base = process.argv[2];
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error('Expected a base commit SHA');
  // Treat moves as a deletion and an addition to inspect both endpoints.
  const paths = git('diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--');
  for (const path of paths.split('\0')) {
    if (!changedPolicy(path, base)) continue;
    console.error(`Read-only lint policy changed in ${JSON.stringify(path)}`);
    process.exitCode = 1;
  }
}
