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
const lockVersion =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const bunPackageName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;
const bunHash = /^sha512-[A-Za-z0-9+/]{86}==$/;
const cargoCrateName = /^[A-Za-z][A-Za-z0-9_-]*$/;
const cargoChecksum = /^[0-9a-f]{64}$/;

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

function subsetStrings(before: unknown, after: unknown): boolean {
  if (!stringList(before) || !stringList(after)) return false;
  const allowed = new Set(before);
  return after.every((item) => allowed.has(item));
}

function stringRecord(value: unknown): boolean {
  return record(value) && Object.values(value).every((item) => typeof item === 'string');
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function stringOrList(value: unknown): boolean {
  return typeof value === 'string' || stringList(value);
}

function safeRelativePath(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/^(?:[\\/]|[A-Za-z]:)/.test(value) &&
    !/(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)
  );
}

function bunBinOption(value: unknown): boolean {
  return record(value) && Object.values(value).every(safeRelativePath);
}

const bunOptionValidators: Record<string, (value: unknown) => boolean> = {
  dependencies: stringRecord,
  devDependencies: stringRecord,
  optionalDependencies: stringRecord,
  peerDependencies: stringRecord,
  optionalPeers: stringList,
  os: stringOrList,
  cpu: stringOrList,
  libc: stringOrList,
  bin: bunBinOption,
  binDir: safeRelativePath,
  bundled: (value) => typeof value === 'boolean',
};

function validBunOptions(value: unknown): value is Record<string, unknown> {
  if (!record(value)) return false;
  return Object.entries(value).every(([key, item]) => bunOptionValidators[key]?.(item) ?? false);
}

type BunPackage = {
  id: string;
  name: string;
  ver: string;
  options: Record<string, unknown>;
  hash: string;
};

function parseBunPackage(entry: unknown): BunPackage | undefined {
  if (!Array.isArray(entry) || entry.length !== 4) return undefined;
  const [id, source, options, hash] = entry;
  if (typeof id !== 'string' || source !== '' || !validBunOptions(options)) return undefined;
  if (typeof hash !== 'string' || !bunHash.test(hash)) return undefined;
  const split = id.lastIndexOf('@');
  if (split <= 0) return undefined;
  const name = id.slice(0, split);
  const ver = id.slice(split + 1);
  if (!bunPackageName.test(name) || !lockVersion.test(ver)) return undefined;
  return { id, name, ver, options, hash };
}

function indexBunPackages(packages: Record<string, unknown>) {
  const hashes = new Map<string, string>();
  for (const entry of Object.values(packages)) {
    const parsed = parseBunPackage(entry);
    if (!parsed) return undefined;
    const existing = hashes.get(parsed.id);
    if (existing !== undefined && existing !== parsed.hash) return undefined;
    hashes.set(parsed.id, parsed.hash);
  }
  return hashes;
}

function bunDirectDeps(lock: unknown): Set<string> {
  const names = new Set<string>();
  if (!record(lock) || !record(lock.workspaces)) return names;
  const root = lock.workspaces[''];
  if (!record(root)) return names;
  for (const section of ['dependencies', 'devDependencies']) {
    const deps = root[section];
    if (!record(deps)) continue;
    for (const name of Object.keys(deps)) names.add(name);
  }
  return names;
}

function validBunPackageChange(
  key: string,
  oldEntry: unknown,
  next: BunPackage,
  directDeps: Set<string>
): boolean {
  const previous = parseBunPackage(oldEntry);
  if (!previous || previous.name !== next.name) return false;
  if (next.id === previous.id) {
    return (
      next.hash === previous.hash &&
      isDeepStrictEqual(previous.options.bin, next.options.bin) &&
      previous.options.binDir === next.options.binDir
    );
  }
  if (next.hash === previous.hash) return false;
  return !directDeps.has(key) || semver.order(next.ver, previous.ver) > 0;
}

function bunPackages(before: unknown, after: unknown, directDeps: Set<string>): boolean {
  if (!record(before) || !record(after)) return false;
  const beforeHashes = indexBunPackages(before);
  if (!beforeHashes) return false;
  for (const [key, entry] of Object.entries(after)) {
    if (Object.hasOwn(before, key) && isDeepStrictEqual(before[key], entry)) continue;
    const parsed = parseBunPackage(entry);
    if (!parsed) return false;
    const knownHash = beforeHashes.get(parsed.id);
    if (knownHash !== undefined && knownHash !== parsed.hash) return false;
    if (Object.hasOwn(before, key) && !validBunPackageChange(key, before[key], parsed, directDeps))
      return false;
  }
  return true;
}

function bunLock(before: unknown, after: unknown) {
  const directDeps = bunDirectDeps(before);
  return fields(before, after, (key, from, to) => {
    if (key === 'workspaces')
      return fields(from, to, (name, a, b) => name === '' && fields(a, b, nodeField));
    if (key === 'trustedDependencies') return subsetStrings(from, to);
    return key === 'packages' && bunPackages(from, to, directDeps);
  });
}

type CargoPackage = {
  name: string;
  version: string;
  source?: string;
  checksum?: string;
};

const cargoPackageKeys = new Set(['name', 'version', 'source', 'checksum', 'dependencies']);

function parseCargoPackage(entry: unknown): CargoPackage | undefined {
  if (!record(entry)) return undefined;
  if (!Object.keys(entry).every((key) => cargoPackageKeys.has(key))) return undefined;
  const { name, version: ver, source, checksum, dependencies } = entry;
  if (typeof name !== 'string' || !cargoCrateName.test(name)) return undefined;
  if (typeof ver !== 'string' || !lockVersion.test(ver)) return undefined;
  if (dependencies !== undefined && !stringList(dependencies)) return undefined;
  if (source === undefined) return checksum === undefined ? { name, version: ver } : undefined;
  if (typeof source !== 'string' || typeof checksum !== 'string' || !cargoChecksum.test(checksum))
    return undefined;
  return { name, version: ver, source, checksum };
}

function indexCargoPackages(list: unknown[]) {
  const localVersions = new Map<string, string>();
  const allowedSources = new Set<string>();
  const registryChecksums = new Map<string, string>();
  const checksumsByName = new Map<string, Set<string>>();
  for (const entry of list) {
    const pkg = parseCargoPackage(entry);
    if (!pkg) return undefined;
    if (pkg.source === undefined) {
      if (localVersions.has(pkg.name)) return undefined;
      localVersions.set(pkg.name, pkg.version);
      continue;
    }
    const checksum = pkg.checksum;
    if (checksum === undefined) return undefined;
    allowedSources.add(pkg.source);
    registryChecksums.set(`${pkg.name}\0${pkg.version}\0${pkg.source}`, checksum);
    let known = checksumsByName.get(pkg.name);
    if (!known) {
      known = new Set();
      checksumsByName.set(pkg.name, known);
    }
    known.add(checksum);
  }
  return { localVersions, allowedSources, registryChecksums, checksumsByName };
}

type CargoBaseline = NonNullable<ReturnType<typeof indexCargoPackages>>;

function validCargoRegistryPackage(pkg: CargoPackage, baseline: CargoBaseline): boolean {
  if (pkg.source === undefined || pkg.checksum === undefined) return false;
  if (!baseline.allowedSources.has(pkg.source)) return false;
  const id = `${pkg.name}\0${pkg.version}\0${pkg.source}`;
  const knownChecksum = baseline.registryChecksums.get(id);
  if (knownChecksum !== undefined) return pkg.checksum === knownChecksum;
  return !baseline.checksumsByName.get(pkg.name)?.has(pkg.checksum);
}

function validCargoLocalPackage(
  pkg: CargoPackage,
  baseline: CargoBaseline,
  seenLocal: Set<string>
): boolean {
  const oldVer = baseline.localVersions.get(pkg.name);
  if (oldVer === undefined || seenLocal.has(pkg.name)) return false;
  if (pkg.version !== oldVer && semver.order(pkg.version, oldVer) <= 0) return false;
  seenLocal.add(pkg.name);
  return true;
}

function cargoLockField(key: string, from: unknown, to: unknown) {
  if (key !== 'package' || !Array.isArray(from) || !Array.isArray(to)) return false;
  const baseline = indexCargoPackages(from);
  if (!baseline) return false;
  const seenLocal = new Set<string>();
  for (const entry of to) {
    const pkg = parseCargoPackage(entry);
    if (!pkg) return false;
    if (pkg.source === undefined) {
      if (!validCargoLocalPackage(pkg, baseline, seenLocal)) return false;
      continue;
    }
    if (!validCargoRegistryPackage(pkg, baseline)) return false;
  }
  return seenLocal.size === baseline.localVersions.size;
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
      return check(JSONC.parse, bunLock);
    case 'relay/Cargo.lock':
      return check(TOML.parse, (a, b) => fields(a, b, cargoLockField));
    default:
      return false;
  }
}
