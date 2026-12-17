import { expect, it } from 'bun:test';
import { isVersionUpdate } from '../scripts/version-updates';

it('permits forward app and existing npm version bumps only', () => {
  const pkg = {
    version: '1.2.3',
    dependencies: { example: '^1.0.0' },
    devDependencies: { lint: '1.0.0' },
    scripts: { test: 'bun test' },
    build: { signing: true },
    trustedDependencies: ['example'],
  };
  const update = (changes: object) =>
    isVersionUpdate(
      'package.json',
      JSON.stringify(pkg),
      JSON.stringify({ ...pkg, version: '1.3.0', ...changes })
    );
  expect(update({ version: '1.3.0-rc.1' })).toBe(true);
  expect(update({ dependencies: { example: '^1.0.1' }, devDependencies: { lint: '1.0.1' } })).toBe(
    true
  );
  for (const change of [
    { version: '1.2.0' },
    { version: 'latest' },
    { version: '1.2.3' },
    { scripts: { test: 'true' } },
    { build: { signing: false } },
    { trustedDependencies: ['other'] },
    { dependencies: {} },
    { dependencies: { other: '^2.0.0' } },
    { overrides: { example: '2.0.0' } },
  ])
    expect(update(change)).toBe(false);
  for (const example of [
    '^0.9.0',
    '~1.0.1',
    '^2',
    'latest',
    '*',
    'file:other',
    'npm:other@1.0.2',
  ]) {
    expect(update({ dependencies: { example } })).toBe(false);
  }
});

it('keeps Cargo sources, features, profile and lint settings intact', () => {
  const before = `[package]
name = "demo"
version = "1.0.0"
[dependencies]
simple = "0.2"
other = { version = "1", features = ["derive"] }
[profile.release]
strip = true
[lints.clippy]
all = "deny"`;
  const next = before.replace('1.0.0', '1.0.1').replace('0.2', '0.3').replace('"1"', '"1.1"');
  const allowed = (after: string) => isVersionUpdate('relay/Cargo.toml', before, after);
  expect(allowed(next)).toBe(true);
  for (const edit of [
    next.replace('derive', 'other'),
    next.replace('true', 'false'),
    next.replace('deny', 'warn'),
    next.replace('version = "1.1"', 'path = "local"'),
    next.replace('0.3', '0.1'),
  ])
    expect(allowed(edit)).toBe(false);
});

it('allows lockfile upgrades while preserving registry sources and package identities', () => {
  const oldHash = `sha512-${'a'.repeat(86)}==`;
  const newHash = `sha512-${'b'.repeat(86)}==`;
  const lock = (pkg: unknown) => JSON.stringify({ packages: { example: pkg } });
  const before = lock(['example@1.0.0', '', {}, oldHash]);
  const allowed = (pkg: unknown) => isVersionUpdate('bun.lock', before, lock(pkg));
  expect(allowed(['example@1.0.1', '', {}, newHash])).toBe(true);
  for (const edit of [
    ['example@1.0.0', '', {}, newHash],
    ['example@1.0.1', '', {}, oldHash],
    ['other@1.0.1', '', {}, newHash],
    ['example@1.0.1', 'file:other', {}, newHash],
    ['example@1.0.1', '', { bin: 'other' }, newHash],
    ['example@1.0.1', '', {}, 'invalid'],
  ])
    expect(allowed(edit)).toBe(false);

  const cargo = `[[package]]
name = "example"
version = "1.0.0"
source = "registry"
checksum = "${'a'.repeat(64)}"`;
  const next = cargo.replace('1.0.0', '1.0.1').replace('a'.repeat(64), 'b'.repeat(64));
  expect(isVersionUpdate('relay/Cargo.lock', cargo, next)).toBe(true);
  expect(isVersionUpdate('relay/Cargo.lock', cargo, next.replace('registry', 'other'))).toBe(false);
  expect(isVersionUpdate('relay/Cargo.lock', cargo, next.replace('1.0.1', '1.0.0'))).toBe(false);
});
