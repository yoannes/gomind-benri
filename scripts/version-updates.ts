import { isDeepStrictEqual } from 'node:util';
import { JSONC, semver, TOML } from 'bun';

type PairCheck = (before: unknown, after: unknown) => boolean;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A version update cannot add or remove keys. Every changed field must have
// an explicit rule, including fields inside dependency specifications.
function fields(
  before: unknown,
  after: unknown,
  allowed: (key: string, from: unknown, to: unknown) => boolean
): boolean {
  if (!record(before) || !record(after)) return false;
  if (Object.keys(before).length !== Object.keys(after).length) return false;
  return Object.entries(before).every(
    ([key, from]) =>
      Object.hasOwn(after, key) &&
      (isDeepStrictEqual(from, after[key]) || allowed(key, from, after[key]))
  );
}

const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.\d+)?$/;

function newer(from: unknown, to: unknown): boolean {
  return (
    typeof from === 'string' &&
    typeof to === 'string' &&
    version.test(from) &&
    version.test(to) &&
    semver.order(to, from) > 0
  );
}

// Preserve the range operator. Cargo also permits abbreviated versions like 0.2.
function dependency(from: unknown, to: unknown, cargo = false): boolean {
  if (typeof from !== 'string' || typeof to !== 'string') return false;
  const spec = /^([~^=]?)(\d+(?:\.\d+){0,2})$/;
  const previous = spec.exec(from);
  const next = spec.exec(to);
  if (!previous || !next || previous[1] !== next[1]) return false;
  if (!cargo) return newer(previous[2], next[2]);
  const full = (v: string) => [...v.split('.'), '0', '0'].slice(0, 3).join('.');
  return newer(full(previous[2]), full(next[2]));
}

function nodeField(key: string, from: unknown, to: unknown): boolean {
  if (key !== 'dependencies' && key !== 'devDependencies') return false;
  return fields(from, to, (_, a, b) => dependency(a, b));
}

function cargoField(key: string, from: unknown, to: unknown): boolean {
  if (key === 'package') return fields(from, to, (name, a, b) => name === 'version' && newer(a, b));
  if (key !== 'dependencies') return false;
  return fields(
    from,
    to,
    (_, a, b) =>
      dependency(a, b, true) ||
      fields(a, b, (name, old, next) => name === 'version' && dependency(old, next, true))
  );
}

function bunPackage(from: unknown, to: unknown) {
  if (!Array.isArray(from) || !Array.isArray(to) || from.length !== 4 || to.length !== 4)
    return false;
  const [oldId, oldSource, oldOptions, oldHash] = from;
  const [id, source, options, hash] = to;
  if (typeof id !== 'string' || typeof oldId !== 'string' || oldSource !== '' || source !== '')
    return false;
  const split = oldId.lastIndexOf('@') + 1;
  return (
    split > 1 &&
    id.startsWith(oldId.slice(0, split)) &&
    newer(oldId.slice(split), id.slice(split)) &&
    typeof hash === 'string' &&
    hash !== oldHash &&
    /^sha512-[A-Za-z0-9+/]{86}==$/.test(hash) &&
    fields(oldOptions, options, nodeField)
  );
}

function bunLockField(key: string, from: unknown, to: unknown) {
  if (key === 'workspaces')
    return fields(from, to, (name, a, b) => name === '' && fields(a, b, nodeField));
  return key === 'packages' && fields(from, to, (_, a, b) => bunPackage(a, b));
}

function cargoPackage(from: unknown, to: unknown): boolean {
  if (isDeepStrictEqual(from, to)) return true;
  if (!record(from) || !record(to) || !newer(from.version, to.version)) return false;
  if (
    from.source !== undefined &&
    (typeof to.checksum !== 'string' ||
      to.checksum === from.checksum ||
      !/^[0-9a-f]{64}$/.test(to.checksum))
  )
    return false;
  return fields(from, to, (key) => key === 'version' || key === 'checksum');
}

function cargoLockField(key: string, from: unknown, to: unknown) {
  return (
    key === 'package' &&
    Array.isArray(from) &&
    Array.isArray(to) &&
    from.length === to.length &&
    from.every((pkg, index) => cargoPackage(pkg, to[index]))
  );
}

// Parsing only. Never load a module, install packages or execute a script from the proposal.
export function isVersionUpdate(path: string, oldText: string, newText: string) {
  const check = (parse: (text: string) => unknown, compare: PairCheck) => {
    const before = parse(oldText);
    const after = parse(newText);
    return !isDeepStrictEqual(before, after) && compare(before, after);
  };
  switch (path) {
    case 'package.json':
      return check(JSON.parse, (a, b) =>
        fields(a, b, (key, from, to) =>
          key === 'version' ? newer(from, to) : nodeField(key, from, to)
        )
      );
    case 'relay/Cargo.toml':
      return check(TOML.parse, (a, b) => fields(a, b, cargoField));
    case 'bun.lock':
      return check(JSONC.parse, (a, b) => fields(a, b, bunLockField));
    case 'relay/Cargo.lock':
      return check(TOML.parse, (a, b) => fields(a, b, cargoLockField));
    default:
      return false;
  }
}
