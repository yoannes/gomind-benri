import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isSeq, parseDocument } from 'yaml';
import pkg from '../package.json' with { type: 'json' };

function loadYaml(path: string) {
  const document = parseDocument(readFileSync(path, 'utf8'));
  assert.equal(document.errors.length, 0, `Invalid YAML in ${basename(path)}`);
  return document;
}

const [, , zip, config] = process.argv;
const feed = loadYaml(config);
assert.equal(feed.get('provider'), 'github');
assert.equal(`github:${feed.get('owner')}/${feed.get('repo')}`, pkg.repository);
assert.ok(!feed.get('private') && !feed.get('token'), 'Updates must use the public GitHub feed');

// Stapling changes the DMG after packaging. Only the ZIP is an update payload.
const info = loadYaml(join(dirname(zip), 'latest-mac.yml'));
assert.equal(info.get('version'), pkg.version);
const files = info.get('files');
assert.ok(isSeq(files) && files.items.length === 1, 'Expected one ZIP in latest-mac.yml');
assert.equal(files.getIn([0, 'url']), basename(zip));
assert.equal(files.getIn([0, 'size']), statSync(zip).size);

const hash = createHash('sha512');
for await (const chunk of createReadStream(zip)) hash.update(chunk);
assert.equal(files.getIn([0, 'sha512']), hash.digest('base64'));
