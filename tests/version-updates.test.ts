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

it('allows lockfile upgrades and transitive graph changes while preserving registry sources and package identities', () => {
  const hash = (ch: string) => `sha512-${ch.repeat(86)}==`;
  const oldHash = hash('a');
  const newHash = hash('b');
  const thirdHash = hash('c');
  const lock = (packages: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      workspaces: { '': { dependencies: { example: '^1.0.0' } } },
      trustedDependencies: ['electron', 'esbuild'],
      packages,
      ...extra,
    });
  const before = lock({
    example: ['example@1.0.0', '', {}, oldHash],
    transitive: ['transitive@1.3.0', '', {}, thirdHash],
    obsolete: ['obsolete@2.0.0', '', {}, hash('f')],
  });
  const allowed = (packages: Record<string, unknown>, extra?: Record<string, unknown>) =>
    isVersionUpdate('bun.lock', before, lock(packages, extra));

  expect(
    allowed(
      {
        example: [
          'example@1.0.1',
          '',
          {
            optionalDependencies: { '@example/darwin-arm64': '1.0.1' },
            peerDependencies: { react: '^18.0.0 || ^19.0.0' },
            optionalPeers: ['supports-color'],
          },
          newHash,
        ],
        transitive: ['transitive@1.2.7', '', {}, hash('e')],
        '@example/darwin-arm64': [
          '@example/darwin-arm64@1.0.1',
          '',
          { os: 'darwin', cpu: 'arm64', bin: { example: 'bin/example' } },
          hash('d'),
        ],
      },
      { trustedDependencies: ['electron'] }
    )
  ).toBe(true);

  for (const edit of [
    ['example@1.0.0', '', {}, newHash],
    ['example@1.0.1', '', {}, oldHash],
    ['example@0.9.0', '', {}, newHash],
    ['other@1.0.1', '', {}, newHash],
    ['example@1.0.1', 'file:other', {}, newHash],
    ['example@1.0.1', '', { bin: 'other' }, newHash],
    ['example@1.0.1', '', { bin: { bad: '../evil.js' } }, newHash],
    ['example@1.0.1', '', { scripts: { postinstall: 'true' } }, newHash],
    ['example@1.0.1', '', {}, 'invalid'],
  ])
    expect(allowed({ example: edit, obsolete: ['obsolete@2.0.0', '', {}, hash('f')] })).toBe(false);

  expect(
    allowed({
      example: ['example@1.0.1', '', {}, newHash],
      injected: ['injected@1.0.0', 'https://evil.example/pkg.tgz', {}, hash('g')],
    })
  ).toBe(false);
  expect(
    allowed(
      { example: ['example@1.0.1', '', {}, newHash] },
      { trustedDependencies: ['electron', 'esbuild', 'example'] }
    )
  ).toBe(false);

  const cargo = `[[package]]
name = "benri-relay"
version = "1.0.0"
dependencies = ["example"]

[[package]]
name = "example"
version = "1.0.0"
source = "registry"
checksum = "${'a'.repeat(64)}"

[[package]]
name = "unused"
version = "0.5.0"
source = "registry"
checksum = "${'c'.repeat(64)}"`;
  const nextCargo = `[[package]]
name = "benri-relay"
version = "1.0.0"
dependencies = ["example", "transitive"]

[[package]]
name = "example"
version = "1.0.1"
source = "registry"
checksum = "${'b'.repeat(64)}"
dependencies = ["transitive"]

[[package]]
name = "transitive"
version = "0.2.0"
source = "registry"
checksum = "${'d'.repeat(64)}"`;
  expect(isVersionUpdate('relay/Cargo.lock', cargo, nextCargo)).toBe(true);

  const multiVersionCargo = `${cargo}

[[package]]
name = "example"
version = "0.9.0"
source = "registry"
checksum = "${'e'.repeat(64)}"`;
  expect(isVersionUpdate('relay/Cargo.lock', cargo, multiVersionCargo)).toBe(true);

  expect(
    isVersionUpdate('relay/Cargo.lock', cargo, nextCargo.replaceAll('registry', 'other'))
  ).toBe(false);
  expect(isVersionUpdate('relay/Cargo.lock', cargo, nextCargo.replace('1.0.1', '1.0.0'))).toBe(
    false
  );
  expect(
    isVersionUpdate('relay/Cargo.lock', cargo, nextCargo.replace('b'.repeat(64), 'a'.repeat(64)))
  ).toBe(false);
  expect(
    isVersionUpdate(
      'relay/Cargo.lock',
      cargo,
      nextCargo.replace('version = "1.0.0"', 'version = "0.9.0"')
    )
  ).toBe(false);
  expect(
    isVersionUpdate(
      'relay/Cargo.lock',
      cargo,
      `${nextCargo}

[[package]]
name = "local-injected"
version = "0.1.0"`
    )
  ).toBe(false);
});
