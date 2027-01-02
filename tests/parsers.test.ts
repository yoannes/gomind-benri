import { describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { which } from 'bun';
import { parseSshConfigAliases, parseSshConfigOutput } from '../electron/services/discovery';
import {
  buildRemoteContainerAndHostScript,
  parseContainerAndHostProbe,
  resolveProjectDiskPath,
} from '../electron/services/docker';
import { setupLinks } from '../electron/services/github-auth';
import {
  generatePkcePair,
  normalizeMcpUrl,
  parseClientDocumentId,
  parseMcpResponseBody,
} from '../electron/services/gomind-auth';
import { computeOverallHealth } from '../electron/services/monitor';
import { parsePersonalRelay } from '../electron/services/personal-relay';
import { relayStreamEvent } from '../electron/services/relay-events';
import { relayJobs, relayProgress } from '../electron/services/relay-jobs';
import {
  getRelayServerKey,
  loadRelayBinary,
  mapRemotePlatformToArtifact,
} from '../electron/services/relay-manager';
import {
  checkoutParents,
  parseBlockedParent,
  traversalError,
  traversalProbe,
} from '../electron/services/shared-checkout';
import { checkoutAcl } from '../electron/services/shared-checkout-acl';
import {
  describeSharedDiscoveryFailure,
  parseSharedRegistry,
  parseSharedTeammates,
  sharedConnection,
} from '../electron/services/shared-discovery';
import { sharedRelayCommand, sharedRelayFailure } from '../electron/services/shared-relay-start';
import { parseSetupFailure } from '../electron/services/shared-setup';
import { SetupTerminal } from '../electron/services/shared-terminal';
import { buildSshInvocation, getAugmentedEnv, sharedBridge } from '../electron/services/ssh';
import {
  formatTailscaleOutputError,
  parseTailscaleStatusJson,
} from '../electron/services/tailscale';
import {
  correlateContainersToWorkspaces,
  resolveProjectContainerIds,
} from '../electron/services/workspace-containers';
import {
  findMatchingTailscalePeer,
  isTailscaleAddress,
  matchesTailscalePeer,
  tailscaleSshDefaults,
} from '../src/renderer/components/tailscale-matching';
import { teammateNames } from '../src/renderer/components/teammate-draft';
import { githubStatus, validPublish } from '../src/shared/github';
import { validSharedProfile } from '../src/shared/shared-relay';

describe('Claude usage limit events', () => {
  const hitAt = Date.parse('2026-12-20T13:45:00Z') / 1000;
  const id = 'a'.repeat(32);
  const read = (limit: Record<string, unknown>) =>
    relayStreamEvent({ type: 'benri_agent_state', rateLimit: { hitAt, id, ...limit } })
      ?.claudeUsageLimit;

  it('uses the provider timestamp even when a legacy reset message is present', () => {
    const resetAt = hitAt + 120;
    expect(read({ resetAt, retryAt: resetAt, message: 'resets 3am (UTC)' })).toEqual({
      id,
      error: null,
      resetAtMs: resetAt * 1000,
      retryAtMs: resetAt * 1000,
    });
  });

  it('resolves legacy reset times relative to the failure in the provider time zone', () => {
    for (const [clock, expected] of [
      ['11:50pm (Asia/Tokyo)', '2026-12-20T14:50:00Z'],
      ['12:10am (Asia/Tokyo)', '2026-12-20T15:10:00Z'],
      ['Dec 21, 2am (Asia/Tokyo)', '2026-12-20T17:00:00Z'],
      ['Mon 2am (Asia/Tokyo)', '2026-12-20T17:00:00Z'],
    ]) {
      const message = `You've hit your 5-hour limit · resets ${clock} · out of usage credits`;
      expect(read({ message })?.resetAtMs).toBe(Date.parse(expected));
    }
    expect(read({ message: 'limit · resets 12:70am (UTC)' })?.resetAtMs).toBeNull();
    expect(read({ message: 'limit · resets 1am (Unknown/Zone)' })?.resetAtMs).toBeNull();
    expect(read({ id: 'another-session' })).toBeNull();
  });
});

describe('shared setup boundaries', () => {
  const input = { connectionType: 'ssh', serverAddress: 'demo.invalid', sshUser: 'member' };
  it('only accepts a personal SSH target and discards execution overrides', () => {
    const target = sharedConnection({
      ...input,
      orcaMode: 'local-environment',
      orcaBinaryPath: 'fake',
      sharedRelay: {},
      repositoryPath: '/ignored',
    });
    expect(target).toMatchObject(input);
    for (const key of ['orcaBinaryPath', 'orcaMode', 'sharedRelay', 'repositoryPath'])
      expect(target).not.toHaveProperty(key);
    for (const invalid of [
      { sshPort: -1 },
      { sshPort: 1.1 },
      { sshPort: 65536 },
      { sshUser: 'root' },
      { sshUser: 'benri' },
      { sshUser: '-F' },
      { serverAddress: '-oProxyCommand=bad' },
      { serverAddress: 'host\nsecond' },
      { sshIdentityFile: '../unexpected' },
    ]) {
      expect(sharedConnection({ ...input, ...invalid })).toBeNull();
    }
  });
  const host = { login: 'owner', uid: 1001 };
  const identity = {
    gitEmail: 'member@example.invalid',
    gitName: 'Member',
    editor: '',
    timezone: '',
  };

  it('pins a validated host separately from the member profile and bridge payload', () => {
    const profile = { ...identity, host };
    expect(validSharedProfile(identity)).toBe(true);
    expect(validSharedProfile(profile)).toBe(true);
    for (const invalid of [
      null,
      {},
      { ...host, uid: 0 },
      { ...host, uid: '123' },
      { ...host, uid: 1.5 },
      { ...host, login: 'root' },
      { ...host, login: 'user;echo' },
      { ...host, path: '/run/private' },
    ]) {
      expect(validSharedProfile({ ...identity, host: invalid })).toBe(false);
    }
    const project = {
      ...input,
      connectionType: 'ssh' as const,
      repositoryPath: "/team's repo",
      sharedRelay: profile,
    };
    const script = sharedBridge(project);
    expect(script).toContain('--host-bridge @benri-host-v1 1001 ');
    expect(script).toContain('"gitName":"Member"');
    expect(script).not.toContain('"host"');
    expect(sharedBridge({ ...project, sharedRelay: identity })).toContain(
      '--bridge /run/benri-shared.sock'
    );
    expect(getRelayServerKey(project)).not.toEqual(
      getRelayServerKey({ ...project, sharedRelay: identity })
    );
  });

  it('keeps the authenticated shared bridge behind the resume check on the same shell', () => {
    const project = {
      ...input,
      name: 'Demo',
      pollIntervalSec: 10,
      connectionType: 'tailscale' as const,
      repositoryPath: "/team's repo",
      sharedRelay: { ...identity, host },
    };
    const command = sharedRelayCommand(project);
    expect(command).toContain('"resume":true');
    expect(command.endsWith(`) </dev/null || exit $?\n${sharedBridge(project)}`)).toBe(true);
    execFileSync('/bin/sh', ['-n', '-c', command]);
    const privateText = 'Could not resolve hostname hidden.example.test';
    for (const [code, expected] of [
      [76, 'access'],
      [77, 'access'],
      [79, 'relay'],
      [125, 'relay'],
      [255, 'ssh'],
    ] as const) {
      const result = sharedRelayFailure(project, code, privateText);
      expect(result.sharedFailure).toBe(expected);
      expect(result.error).not.toContain('hidden.example.test');
    }
  });

  it('requires a complete registry with verified identities and unambiguous absolute paths', () => {
    const record = {
      login: 'member',
      host,
      paths: ["/srv/a team's project"],
      ready: true,
      arch: 'x86_64',
      members: [],
      requested: [],
    };
    expect(parseSharedRegistry(JSON.stringify(record))).toEqual({ ...record, canManage: false });
    expect(parseSharedRegistry(JSON.stringify({ ...record, login: 'owner' }))?.canManage).toBe(
      true
    );
    expect(parseSharedRegistry('{')).toBeNull();
    for (const invalid of [
      { paths: ['/../srv'] },
      { paths: ['relative'] },
      { paths: ['/srv\n/other'] },
      { login: 'root' },
      { login: 'benri' },
      { host: { uid: 0, login: 'root' } },
      { host: null },
      { ready: 1 },
      { members: ['1001 guest extra'] },
      { requested: ['0 root'] },
      { members: ['1002 user\n1001 owner'] },
    ])
      expect(parseSharedRegistry(JSON.stringify({ ...record, ...invalid }))).toBeNull();
  });
  it('combines badges and pending usernames without inviting the host or existing grants', () => {
    const draft = { names: ['alice', 'bob'], text: 'bob, owner, carol\tdave  alice,' };
    expect(teammateNames(draft, 'owner')).toEqual(['alice', 'bob', 'carol', 'dave']);
    expect(teammateNames(draft, 'owner', ['bob', 'dave'])).toEqual(['alice', 'carol']);
    expect(teammateNames({ names: [], text: ' , ' }, 'owner')).toEqual([]);
    expect(teammateNames({ names: [], text: 'bad!' }, 'owner')).toEqual(['bad!']);
  });

  it('only returns teammates from a verified host grant for the selected repository', () => {
    const path = "/srv/a team's project";
    const record = {
      login: host.login,
      host,
      paths: [path],
      ready: true,
      arch: 'x86_64',
      members: ['1001 owner', '1002 teammate', '1003 reviewer'],
      requested: [],
    };
    const read = (changes: Partial<typeof record>) =>
      parseSharedTeammates(JSON.stringify({ ...record, ...changes }), host, path);
    expect(read({})).toEqual(['teammate', 'reviewer']);
    expect(read({ ready: false, members: ['1001 owner'] })).toEqual([]);
    expect(read({ members: ['1001 owner', '1002 teammate', '1002 teammate'] })).toEqual([
      'teammate',
    ]);
    for (const mismatch of [
      { login: 'teammate' },
      { host: { ...host, uid: 2001 }, members: ['2001 owner', '1002 teammate'] },
      { host: { ...host, login: 'other' }, login: 'other', members: ['1001 other'] },
      { paths: [`${path}-other`] },
      { members: ['1002 teammate'] },
      { members: ['1001 owner', '0 root'] },
      { members: ['1001 owner', '1002 invalid name'] },
    ])
      expect(read(mismatch)).toBeNull();
  });

  it('accepts one answer per complete sudo prompt and ignores late replies', () => {
    const terminal = new SetupTerminal('member@demo.invalid', 'BENRI_SUDO_nonce');
    terminal.receive('[sudo] Password:\r\nBENRI_SUDO_other\nBENRI_SU');
    expect(terminal.answer(1, 'first')).toBe(false);
    terminal.receive('DO_nonce\r\n');
    expect(terminal.status).toEqual({
      target: 'member@demo.invalid',
      stage: 'password',
      attempt: 1,
    });
    for (const value of [null, 1, '', 'x'.repeat(1025), 'one\ntwo', 'one\rtwo', 'x\x03']) {
      expect(terminal.answer(1, value)).toBe(false);
    }
    expect(terminal.answer(1, 'first')).toBe(true);
    expect(terminal.answer(1, 'duplicate')).toBe(false);
    terminal.receive('private-output\r\nBENRI_SUDO_nonce\r\n');
    expect(terminal.answer(1, 'stale')).toBe(false);
    expect(terminal.answer(2, 'second')).toBe(true);
    terminal.receive('BENRI_SETUP=lock\r\nBENRI_SETUP=acc');
    expect(terminal.status.stage).toBe('lock');
    terminal.receive('ount\r\r\nBENRI_SETUP=unknown\r\nBENRI_SUDO_nonce\n');
    expect(terminal.status).toEqual({
      target: 'member@demo.invalid',
      stage: 'account',
      attempt: 2,
    });
    expect(terminal.answer(3, 'late')).toBe(false);
  });

  it('never accepts a password after the installer starts without a prompt', () => {
    const terminal = new SetupTerminal('member@demo.invalid', 'prompt');
    terminal.receive('BENRI_SETUP=lock\nBENRI_SETUP=systemd\nprompt\n');
    expect(terminal.status.stage).toBe('systemd');
    expect(terminal.answer(1, 'late')).toBe(false);
  });
});

describe('shared checkout ACLs', () => {
  function check(script: string) {
    execFileSync('python3', ['-I', '-c', `${checkoutAcl}\n${script}`], { timeout: 5000 });
  }

  it('preserves other effective permissions under every mask and only adds traversal on parents', () => {
    check(`
for mask in range(8):
    for raw in range(8):
        others = {"group:": raw, "user:12": raw, "group:34": raw}
        before = {"user:": 6, "other:": 0, "mask:": mask, **others}
        for requested in (1, 6, 7):
            after = {**before, **grant_entries(before, "user:34", requested)}
            assert after["user:34"] & after["mask:"] == requested
            assert after["user:"] == 6 and after["other:"] == 0
            for key in others:
                assert after[key] & after["mask:"] == raw & mask
            assert not grant_entries(after, "user:34", requested)
parent = {"user:": 7, "group:": 7, "other:": 0, "user:34": 7, "mask:": 0}
changes = checkout_changes((parent, parent), "user:34", "parent")
assert set(changes.splitlines()) == {"group::rw-", "mask::--x"}
`);
  });

  it('handles independent access and default masks, mixed files and malformed ACLs', () => {
    check(String.raw`
base = "user::rw-\ngroup::rwx\nmask::r--\nother::---\n"
inherited = "default:user::rwx\ndefault:user:12:rw-\ndefault:group::rwx\ndefault:mask::--x\ndefault:other::---\n"
records = "# file: a\n" + base + "\n# file: b\n" + base + inherited
entries = parse_acls(records, ["a", "b"])
changes = checkout_changes(entries["a"], "user:34", "file")
assert set(changes.splitlines()) == {"user:34:rw-", "mask::rw-", "group::r-x"}
changes = checkout_changes(entries["b"], "user:34", "directory")
assert set(changes.splitlines()) == {"user:34:rwx", "mask::rwx", "group::r--",
    "default:user:34:rwx", "default:mask::rwx", "default:user:12:---", "default:group::--x"}
assert "default:group::r--" in checkout_changes(entries["a"], "user:34", "directory")
assert "user:34:rwx" in checkout_changes(({"user:": 7, "group:": 0, "other:": 0}, {}), "user:34", "file")
for bad in ("", records + records, records + "invalid", records.replace("mask::r--", "user:1:r--"),
            records.replace("file: a", "file: c"), records.replace("r--", "rrr"), records + "group::rwx"):
    try:
        parsed = parse_acls(bad, ["a", "b"])
        checkout_changes(parsed["a"], "user:34", "file")
    except ValueError:
        continue
    raise AssertionError("invalid ACL accepted")
`);
  });

  if (process.platform === 'linux' && which('getfacl') && which('setfacl')) {
    it('applies and reapplies masked ACLs on Linux and preserves inherited rights', () => {
      check(`
import tempfile
with tempfile.TemporaryDirectory() as root:
    subprocess.run(["setfacl", "-m", "u:50101:rwx,m::r-x,d:u:50101:rwx,d:m::r--", root], check=True)
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for _ in range(2):
            apply_acls([fd], "user:50102", "directory")
    finally:
        os.close(fd)
    child = os.path.join(root, "child")
    open(child, "w").close()
    output = subprocess.check_output(["getfacl", "-pnE", "--", root, child]).decode("ascii")
    result = parse_acls(output, [root, child])
    for acl, expected, shared in ((result[root][0], 5, 7), (result[root][1], 4, 7), (result[child][0], 4, 6)):
        assert acl["user:50101"] & acl["mask:"] == expected
        assert acl["user:50102"] & acl["mask:"] == shared
`);
    });
  }
});

describe('shared checkout traversal', () => {
  it('lists every parent of the checkout from the filesystem root down', () => {
    expect(checkoutParents('/srv/git/demo/app')).toEqual([
      '/',
      '/srv',
      '/srv/git',
      '/srv/git/demo',
    ]);
    expect(checkoutParents('/repo')).toEqual(['/']);
  });

  it('accepts only an exact probe result for a known parent', () => {
    const parents = checkoutParents('/srv/git/repo');
    expect(parseBlockedParent('1 manual\n', parents)).toEqual({
      path: '/srv',
      repairable: false,
    });
    expect(parseBlockedParent('2 repair', parents)).toEqual({
      path: '/srv/git',
      repairable: true,
    });
    for (const output of ['none', '', '3 manual', '1 other', '1 manual\n2 repair', '-1 manual'])
      expect(parseBlockedParent(output, parents)).toBeNull();
  });

  it('names the blocked parent and quotes it in the suggested command', () => {
    expect(traversalError('/srv').error).toContain('run sudo setfacl -m u:benri:x /srv to');
    expect(traversalError("/srv/team's repos").error).toContain(
      `u:benri:x '/srv/team'\\''s repos' to`
    );
  });

  if (process.platform === 'linux' && process.getuid?.() !== 0) {
    it('finds the first parent benri cannot search and whether the ACL grant covers it', () => {
      const base = mkdtempSync(join(tmpdir(), 'benri-traversal-'));
      const locked = join(base, 'locked');
      const parents = checkoutParents(join(locked, 'repo'));
      const admin = join(base, 'admin');
      mkdirSync(join(locked, 'repo'), { recursive: true });
      const probe = (uid: string, mode: number) => {
        writeFileSync(admin, `${uid}\n`);
        chmodSync(locked, mode);
        const script = traversalProbe(parents).replace('/etc/benri-shared/admin', admin);
        return execFileSync('sh', ['-c', script], { encoding: 'utf8' }).trim();
      };
      try {
        const owner = String(process.getuid?.());
        const index = parents.indexOf(locked);
        expect(probe(owner, 0o755)).toBe('none');
        expect(probe(owner, 0o600)).toBe(`${index} repair`);
        // Others can search, so the grant skips it, but the owner class still lacks search.
        expect(probe(owner, 0o601)).toBe(`${index} manual`);
        expect(probe('0', 0o600)).toBe(`${index} manual`);
      } finally {
        chmodSync(locked, 0o755);
        rmSync(base, { recursive: true, force: true });
      }
    });
  }
});

describe('shared relay setup failures', () => {
  const start = 'BENRI_SETUP=sudo\r\n';

  it('distinguishes rejected sudo from a later failure with the same exit code', () => {
    const denied = parseSetupFailure(1, start);
    expect(denied.error).toContain('sudo');
    expect(denied).not.toHaveProperty('code');
    const failed = parseSetupFailure(1, `${start}BENRI_SETUP=systemd\nprivate-output`);
    expect(failed.error).toContain('systemd');
    expect(failed.error).not.toContain('private-output');
    expect(failed.code).toBe('recheck');
  });

  it('requires a fresh check after loss of contact and keeps unknown output private', () => {
    for (const status of [null, 255]) {
      const lost = parseSetupFailure(status, start);
      expect(lost.code).toBe('recheck');
      expect(lost.error).toContain('SSH');
    }
    const unknown = parseSetupFailure(1, 'BENRI_SETUP=private-output');
    expect(unknown.error).not.toContain('private-output');
    expect(unknown.code).toBe('recheck');
  });
});

describe('personal relay cleanup probe', () => {
  const digest = 'a'.repeat(64);
  const idle = `PERSONAL=idle:1001:tester:${digest}`;

  it('only identifies one idle installation for a specific SSH user and binary', () => {
    expect(parsePersonalRelay(['ready', idle])).toEqual({
      state: 'idle',
      uid: '1001',
      login: 'tester',
      digest,
    });
    expect(parsePersonalRelay(['PERSONAL=active'])).toEqual({ state: 'active' });
    expect(parsePersonalRelay(['PERSONAL=absent'])).toEqual({ state: 'absent' });
  });

  it('refuses missing, ambiguous, reserved or malformed removal targets', () => {
    for (const records of [
      [],
      [idle, 'PERSONAL=active'],
      [idle.replace('1001', '0')],
      [idle.replace('tester', 'benri')],
      [idle.replace('tester', 'root')],
      [idle.replace('tester', 'a;echo')],
      [idle.slice(0, -1)],
      [`${idle} extra`],
    ]) {
      expect(parsePersonalRelay(records)).toEqual({ state: 'unverified' });
    }
  });
});

describe('buildSshInvocation', () => {
  it('builds standard ssh invocation with multiplexing and custom port/key', () => {
    const inv = buildSshInvocation(
      {
        connectionType: 'ssh',
        serverAddress: 'factory.example.test',
        sshUser: 'ops',
        sshPort: 2222,
        sshIdentityFile: '~/.ssh/factory_ed25519',
      },
      'echo hi'
    );
    expect(inv.bin).toBe('ssh');
    expect(inv.args).toContain('-p');
    expect(inv.args).toContain('2222');
    expect(inv.args).toContain('-i');
    expect(inv.args).toContain('~/.ssh/factory_ed25519');
    expect(inv.args).toContain('ops@factory.example.test');
  });

  it('uses tailscale ssh when enabled', () => {
    const inv = buildSshInvocation(
      {
        connectionType: 'tailscale',
        serverAddress: 'build-box.tailnet.ts.net',
        sshUser: 'alex',
        useTailscaleSsh: true,
      },
      'hostname'
    );
    expect(inv.bin).toBe('tailscale');
    expect(inv.args[0]).toBe('ssh');
    expect(inv.args[1]).toBe('alex@build-box.tailnet.ts.net');
  });
});

describe('parseTailscaleStatusJson', () => {
  it('parses online peers before offline peers and puts self last', () => {
    const raw = JSON.stringify({
      BackendState: 'Running',
      Self: {
        ID: 'self-1',
        HostName: 'macbook',
        DNSName: 'macbook.tail.ts.net.',
        TailscaleIPs: ['100.64.0.2'],
        OS: 'macOS',
        Online: true,
      },
      Peer: {
        p1: {
          ID: 'p1',
          HostName: 'worker-b',
          DNSName: 'worker-b.tail.ts.net.',
          TailscaleIPs: ['100.64.0.4'],
          OS: 'linux',
          Online: false,
        },
        p2: {
          ID: 'p2',
          HostName: 'factory-a',
          DNSName: 'factory-a.tail.ts.net.',
          TailscaleIPs: ['100.64.0.3'],
          OS: 'linux',
          Online: true,
        },
      },
    });
    const parsed = parseTailscaleStatusJson(raw);
    expect(parsed.backendState).toBe('Running');
    expect(parsed.peers.map((p) => p.hostName)).toEqual(['factory-a', 'worker-b', 'macbook']);
    expect(parsed.peers[0].dnsName).toBe('factory-a.tail.ts.net');
  });

  it('captures Stopped BackendState and marks self offline when peers are null', () => {
    const raw = JSON.stringify({
      BackendState: 'Stopped',
      Health: ['Tailscale is stopped.'],
      Self: {
        ID: 'self-1',
        HostName: 'SAMPLE-MAC',
        DNSName: 'sample-mac.tail.ts.net.',
        TailscaleIPs: ['100.64.0.2'],
        OS: 'macOS',
        Online: false,
      },
      Peer: null,
    });
    const parsed = parseTailscaleStatusJson(raw);
    expect(parsed.backendState).toBe('Stopped');
    expect(parsed.healthWarnings).toEqual(['Tailscale is stopped.']);
    expect(parsed.peers).toHaveLength(1);
    expect(parsed.peers[0].isSelf).toBe(true);
    expect(parsed.peers[0].online).toBe(false);
  });

  it('sets TAILSCALE_BE_CLI=1 in getAugmentedEnv so macOS Tailscale.app stays in CLI mode', () => {
    const env = getAugmentedEnv();
    expect(env.TAILSCALE_BE_CLI).toBe('1');
  });

  it('surfaces plain-text Tailscale CLI errors instead of raw JSON parse failures', () => {
    const plain =
      'The Tailscale GUI failed to start: The operation couldn’t be completed. (Tailscale.CLIError error 3.)\n\n';
    expect(formatTailscaleOutputError(plain, new SyntaxError('Unexpected token T'))).toBe(
      'The Tailscale GUI failed to start: The operation couldn’t be completed. (Tailscale.CLIError error 3.)'
    );

    expect(
      formatTailscaleOutputError(
        '{"BackendState":',
        new SyntaxError('Unexpected end of JSON input')
      )
    ).toBe('Failed to parse tailscale status: Unexpected end of JSON input');
  });

  it('only inherits a custom SSH port when the matched config targets the Tailscale peer', () => {
    const peer = {
      id: 'p1',
      hostName: 'box-home',
      dnsName: 'box-home.tail.ts.net',
      ips: ['100.64.0.10'],
      os: 'linux',
      online: true,
      active: false,
      isSelf: false,
    };

    const wanMatch = tailscaleSshDefaults(peer, {
      alias: 'home',
      hostName: 'home.example.test',
      user: 'alex',
      port: 3456,
      identityFile: '~/.ssh/home_ed25519',
    });
    expect(wanMatch).toEqual({
      user: 'alex',
      port: '',
      identityFile: '~/.ssh/home_ed25519',
      note: 'Auto-filled SSH settings from ~/.ssh/config "home" (alex)',
    });

    const tailscaleIpMatch = tailscaleSshDefaults(peer, {
      alias: 'home-ts',
      hostName: '100.64.0.10',
      user: 'alex',
      port: 2222,
      identityFile: '~/.ssh/home_ed25519',
    });
    expect(tailscaleIpMatch).toEqual({
      user: 'alex',
      port: '2222',
      identityFile: '~/.ssh/home_ed25519',
      note: 'Auto-filled SSH settings from ~/.ssh/config "home-ts" (alex, port 2222)',
    });

    const magicDnsMatch = tailscaleSshDefaults(peer, {
      alias: 'home-dns',
      hostName: 'box-home.tail.ts.net.',
      user: null,
      port: 2222,
      identityFile: null,
    });
    expect(magicDnsMatch.port).toBe('2222');
    expect(magicDnsMatch.note).toBe(
      'Auto-filled SSH settings from ~/.ssh/config "home-dns" (default user, port 2222)'
    );
  });

  it('resolves an SSH alias only to a unique remote machine with a matching name or address', () => {
    const host = {
      alias: 'studio',
      hostName: 'gateway.example.test',
      user: 'alex',
      port: 4567,
      identityFile: null,
    };
    const peer = {
      id: 'one',
      hostName: 'lab-studio',
      dnsName: 'lab-studio.tail.ts.net',
      ips: ['100.64.0.10'],
      os: 'linux',
      online: true,
      active: false,
      isSelf: false,
    };
    const other = {
      ...peer,
      id: 'two',
      hostName: 'dev-studio',
      dnsName: 'dev-studio.tail.ts.net',
      ips: ['100.64.0.11'],
      online: false,
    };
    const match = (peers: (typeof peer)[], target = host.hostName) =>
      findMatchingTailscalePeer(' Studio ', [{ ...host, hostName: target }], peers);

    expect(match([peer, { ...other, isSelf: true }])).toEqual({ peer, host });
    expect(match([peer, other])).toBeNull();
    expect(match([other, peer], 'LAB-STUDIO.tail.ts.net.')?.peer).toEqual(peer);
    expect(match([peer, other], '100.64.0.11')?.peer).toEqual(other);
    expect(match([peer], '100.64.0.12')).toBeNull();
    expect(match([{ ...peer, hostName: 'studious' }])).toBeNull();
    expect(match([{ ...peer, isSelf: true }])).toBeNull();
    expect(findMatchingTailscalePeer('studio', [], [peer])).toBeNull();
    expect(findMatchingTailscalePeer('lab-studio', [], [peer])?.peer).toEqual(peer);
    expect(findMatchingTailscalePeer('', [host], [peer])).toBeNull();
  });

  it('distinguishes Tailscale addresses and peers from plain SSH aliases or external hosts', () => {
    const peers = [
      {
        id: 'p1',
        hostName: 'box-home',
        dnsName: 'box-home.tail.ts.net',
        ips: ['100.64.0.10', 'fd7a:115c:a1e0::10'],
        os: 'linux',
        online: true,
        active: false,
        isSelf: false,
      },
    ];

    expect(isTailscaleAddress('box-home.tail.ts.net', [])).toBe(true);
    expect(isTailscaleAddress('100.64.0.10', [])).toBe(true);
    expect(isTailscaleAddress('100.127.255.1', [])).toBe(true);
    expect(isTailscaleAddress('fd7a:115c:a1e0::10', [])).toBe(true);
    expect(isTailscaleAddress('box-home', peers)).toBe(true);

    expect(isTailscaleAddress('', peers)).toBe(false);
    expect(isTailscaleAddress('home', peers)).toBe(false);
    expect(isTailscaleAddress('100.63.0.1', peers)).toBe(false);
    expect(isTailscaleAddress('100.128.0.1', peers)).toBe(false);
    expect(isTailscaleAddress('192.168.1.20', peers)).toBe(false);

    expect(matchesTailscalePeer(peers[0], 'box-home.tail.ts.net.')).toBe(true);
    expect(matchesTailscalePeer(peers[0], '100.64.0.10')).toBe(true);
    expect(matchesTailscalePeer(peers[0], 'box-home')).toBe(true);
    expect(matchesTailscalePeer(peers[0], 'home')).toBe(false);
  });

  it('translates shared discovery SSH failures into safe, actionable messages', () => {
    const base = { ok: false, exitCode: 255, stderr: '', error: null };
    const cases = [
      {
        result: { ...base, exitCode: 64 },
        project: { connectionType: 'ssh' as const },
        expected: 'Choose a Linux server with Python 3 installed.',
      },
      {
        result: { ...base, exitCode: 77 },
        project: { connectionType: 'ssh' as const },
        expected: 'Use your personal SSH login.',
      },
      {
        result: {
          ...base,
          stderr: 'ssh: connect to host secret-host.ts.net port 3456: Connection refused',
        },
        project: { connectionType: 'tailscale' as const, sshPort: 3456 },
        expected:
          'SSH connection was refused on port 3456. Check the port or clear it to use port 22.',
      },
      {
        result: { ...base, stderr: 'ssh: connect to host box.ts.net port 22: Connection refused' },
        project: { connectionType: 'tailscale' as const },
        expected:
          'SSH connection was refused. Check that SSH is running on the server and the port is correct.',
      },
      {
        result: { ...base, error: 'Command timed out after 10000ms' },
        project: { connectionType: 'ssh' as const },
        expected: 'SSH connection timed out. Check the server address, port and network.',
      },
      {
        result: { ...base, stderr: 'ssh: Could not resolve hostname secret-box.ts.net' },
        project: { connectionType: 'tailscale' as const },
        expected:
          'Could not resolve the Tailscale address. Check that Tailscale is connected or try the Tailscale IP.',
      },
      {
        result: { ...base, stderr: 'Permission denied (publickey).' },
        project: { connectionType: 'ssh' as const },
        expected: 'SSH authentication failed. Check your username, identity key and SSH agent.',
      },
      {
        result: { ...base, stderr: 'Host key verification failed.' },
        project: { connectionType: 'ssh' as const },
        expected: 'SSH host key verification failed. Check ~/.ssh/known_hosts for this server.',
      },
      {
        result: { ...base, stderr: 'tailscale ssh failed' },
        project: { connectionType: 'tailscale' as const, useTailscaleSsh: true },
        expected:
          'Tailscale SSH failed. Check that Tailscale is connected and tailscale set --ssh is enabled on the server, or turn off Use Tailscale SSH.',
      },
      {
        result: { ok: true, exitCode: 0, stderr: '', error: null },
        project: { connectionType: 'ssh' as const },
        expected: 'Could not read shared projects. Check your SSH connection and server setup.',
      },
    ];

    for (const c of cases) {
      const message = describeSharedDiscoveryFailure(c.result, c.project);
      expect(message).toBe(c.expected);
      expect(message).not.toContain('secret-host');
      expect(message).not.toContain('secret-box');
    }
  });
});

describe('SSH config discovery', () => {
  it('parses ~/.ssh/config aliases and skips wildcards', () => {
    const cfg = `
      Include config.d/*
      Host home lab-box
        HostName 100.64.0.81
        User alex
      Host *.example.test !bastion
        User ops
      Host *
        ServerAliveInterval 60
    `;
    const res = parseSshConfigAliases(cfg);
    expect(res.aliases).toEqual(['home', 'lab-box']);
    expect(res.includes).toEqual(['config.d/*']);
  });

  it('parses ssh -G output and picks the first existing identity file', () => {
    const sshG = [
      'hostname 100.64.0.81',
      'user alex',
      'port 2222',
      'identityfile ~/.ssh/id_rsa',
      'identityfile ~/.ssh/id_ed25519',
    ].join('\n');
    const host = parseSshConfigOutput('home', sshG, (p) => p.endsWith('id_ed25519'));
    expect(host).toEqual({
      alias: 'home',
      hostName: '100.64.0.81',
      user: 'alex',
      port: 2222,
      identityFile: '~/.ssh/id_ed25519',
    });
  });
});

describe('parseContainerAndHostProbe', () => {
  it('passes the project directory as one literal argument to df over SSH', () => {
    const folder = "/Volumes/Team Data/Sam's repo $(whoami)";
    const probe = `
command() { return 1; }
df() {
  [ "$#" -eq 2 ] && [ "$1" = "-Pk" ] && [ "$2" = "$FOLDER" ] || return 1
  echo "server:/team disk 104857600 41943040 60000000 42% /Volumes/Team Data"
}
${buildRemoteContainerAndHostScript(folder)}
`;
    const output = execFileSync('/bin/sh', ['-c', probe], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', FOLDER: folder },
    });
    expect(parseContainerAndHostProbe(output, folder).host).toMatchObject({
      diskPath: folder,
      diskDevice: 'server:/team disk',
      diskMount: '/Volumes/Team Data',
      diskUsedPercent: 42,
      diskSummary: '40.0 / 100.0 GB',
    });
  });

  it('uses / only for a server-wide view and follows changes to the selected folder', async () => {
    const project = {
      id: 'disk-test',
      name: 'Test',
      serverAddress: 'host',
      connectionType: 'ssh',
      pollIntervalSec: 10,
      createdAt: '',
      updatedAt: '',
    } as const;
    expect(await resolveProjectDiskPath(project)).toBe('/');
    expect(await resolveProjectDiskPath({ ...project, repositoryPath: '/data/app' })).toBe(
      '/data/app'
    );
    expect(await resolveProjectDiskPath({ ...project, repositoryPath: '/new/app' })).toBe(
      '/new/app'
    );
    expect(await resolveProjectDiskPath({ ...project, repositoryPath: 'invalid' })).toBeNull();
    const { host } = parseContainerAndHostProbe(
      '___BENRI_HOST___\nHOSTNAME=box\nDISK=',
      '/missing'
    );
    expect(host).toMatchObject({
      diskPath: '/missing',
      diskMount: null,
      diskUsedPercent: null,
      diskSummary: '—',
    });
  });

  it('parses host stats, docker ps, inspect health, and stats sorted with unhealthy first', () => {
    const sample = [
      '___BENRI_HOST___',
      'HOSTNAME=factory-01',
      'OS=Linux',
      'UPTIME= 20:10:00 up 14 days,  3:22,  1 user,  load average: 1.25, 0.90, 0.72',
      'MemTotal: 16384000',
      'MemAvailable: 8192000',
      'DISK=/dev/nvme0n1p1 104857600 41943040 62914560 40% /',
      '___BENRI_RUNTIME___',
      'docker',
      '___BENRI_PS___',
      JSON.stringify({
        ID: 'aaaa111122223333',
        Names: 'api-prod',
        Image: 'myorg/api:latest',
        State: 'running',
        Status: 'Up 3 hours (healthy)',
        RunningFor: '3 hours ago',
        Ports: '0.0.0.0:8080->8080/tcp',
        Labels: 'com.docker.compose.project=factory',
        Mounts: '/srv/worktrees/feat-auth',
      }),
      JSON.stringify({
        ID: 'bbbb444455556666',
        Names: 'worker-queue',
        Image: 'myorg/worker:latest',
        State: 'running',
        Status: 'Up 12 minutes (unhealthy)',
        RunningFor: '12 minutes ago',
        Ports: '',
        Labels: '',
        Mounts: '',
      }),
      '___BENRI_INSPECT___',
      JSON.stringify({
        Id: 'aaaa111122223333',
        RestartCount: 0,
        State: { Status: 'running', OOMKilled: false, Health: { Status: 'healthy' } },
        Mounts: [{ Source: '/srv/worktrees/feat-auth', Destination: '/app' }],
      }),
      JSON.stringify({
        Id: 'bbbb444455556666',
        RestartCount: 4,
        State: { Status: 'running', OOMKilled: true, Health: { Status: 'unhealthy' } },
        Mounts: [],
      }),
      '___BENRI_STATS___',
      JSON.stringify({
        ID: 'aaaa111122223333',
        CPUPerc: '4.25%',
        MemUsage: '256MiB / 16GiB',
        MemPerc: '1.56%',
        NetIO: '12MB / 8MB',
        BlockIO: '0B / 0B',
        PIDs: '18',
      }),
    ].join('\n');

    const res = parseContainerAndHostProbe(sample);
    expect(res.host?.hostname).toBe('factory-01');
    expect(res.host?.memPercent).toBe(50);
    expect(res.host?.diskUsedPercent).toBe(40);
    expect(res.containerRuntime).toEqual({ available: true, runtime: 'docker', error: null });
    expect(res.containers).toHaveLength(2);
    // Unhealthy container sorted first
    expect(res.containers[0].name).toBe('worker-queue');
    expect(res.containers[0].health).toBe('unhealthy');
    expect(res.containers[0].oomKilled).toBe(true);
    expect(res.containers[0].restartCount).toBe(4);
    expect(res.containers[1].name).toBe('api-prod');
    expect(res.containers[1].health).toBe('healthy');
    expect(res.containers[1].cpuPercent).toBeCloseTo(4.25);
  });

  it('uses an explicit field-only JSON template for docker ps without requesting Size', () => {
    const script = buildRemoteContainerAndHostScript(null);
    const probe = `
command() { [ "$1" = "-v" ] && [ "$2" = "docker" ]; }
docker() {
  if [ "$1" = "ps" ] && [ "$2" = "-a" ]; then
    printf 'ARGS=%s\\n' "$*" >&2
    for arg in "$@"; do
      case "$arg" in
        *'.Size'*|'{{json .}}') echo "UNEXPECTED_SIZE_FORMAT:$arg"; return 1 ;;
      esac
    done
    printf '{"ID":"c1","Names":"app","Image":"img","State":"running","Status":"Up","RunningFor":"1m","Ports":"","Mounts":"","Labels":""}\\n'
    return 0
  fi
  return 0
}
${script}
`;
    const output = execFileSync('/bin/sh', ['-c', probe], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
    const parsed = parseContainerAndHostProbe(output, null);
    expect(parsed.containerRuntime).toEqual({ available: true, runtime: 'docker', error: null });
    expect(parsed.containers).toHaveLength(1);
    expect(parsed.containers[0].name).toBe('app');
  });
});

describe('Project health and relay parsers', () => {
  it('checks Git availability when computing project health', () => {
    const containers = parseContainerAndHostProbe(
      [
        '___BENRI_HOST___',
        'HOSTNAME=box',
        '___BENRI_RUNTIME___',
        'docker',
        '___BENRI_PS___',
        JSON.stringify({
          ID: 'c11111111111',
          Names: 'feat-auth-dev',
          Image: 'node:22',
          State: 'running',
          Status: 'Up 1 hour (healthy)',
        }),
        '___BENRI_INSPECT___',
        JSON.stringify({
          Id: 'c11111111111',
          State: { Status: 'running', Health: { Status: 'healthy' } },
          Mounts: [{ Source: '/srv/worktrees/feat-auth', Destination: '/workspace' }],
        }),
        '___BENRI_STATS___',
      ].join('\n')
    ).containers;

    const overall = computeOverallHealth({
      connected: true,
      containers,
      containerRuntimeAvailable: true,
      gitWorktrees: { error: null },
    });
    expect(overall).toBe('healthy');
  });

  it('scopes containers to a Git project via compose working_dir and repo path', () => {
    const containers = parseContainerAndHostProbe(
      [
        '___BENRI_HOST___',
        'HOSTNAME=lab-box',
        '___BENRI_RUNTIME___',
        'docker',
        '___BENRI_PS___',
        JSON.stringify({
          ID: 'c-ex89-api',
          Names: 'ex-89-atlas-api-1',
          Image: 'atlas/api',
          State: 'running',
          Status: 'Up 1h (healthy)',
          Labels:
            'com.docker.compose.project=ex-89,com.docker.compose.project.working_dir=/srv/git/atlas/ex-89',
        }),
        JSON.stringify({
          ID: 'c-ex85-old',
          Names: 'ex-85-atlas-api-1',
          Image: 'atlas/api',
          State: 'exited',
          Status: 'Exited (0)',
          Labels:
            'com.docker.compose.project=ex-85,com.docker.compose.project.working_dir=/srv/git/atlas/ex-85',
        }),
        JSON.stringify({
          ID: 'c-demo',
          Names: 'demo-api-v2',
          Image: 'demo/api',
          State: 'running',
          Status: 'Up 1h (unhealthy)',
          Labels:
            'com.docker.compose.project=demo,com.docker.compose.project.working_dir=/srv/git/demo',
        }),
        '___BENRI_INSPECT___',
        '___BENRI_STATS___',
      ].join('\n')
    ).containers;

    const workspaces = [
      {
        id: 'repo-atlas::/srv/git/atlas/ex-89',
        name: 'ex-89',
        kind: 'worktree' as const,
        repoId: 'repo-atlas',
        repoName: 'Atlas',
        branch: 'ex-89',
        path: '/srv/git/atlas/ex-89',
        host: 'local',
        workspaceStatus: 'in-progress',
        comment: null,
        unread: false,
        prNumber: null,
        issueRef: null,
        isActive: false,
        terminals: [],
        agents: [],
        ports: [],
        linkedContainerIds: [],
      },
    ];

    correlateContainersToWorkspaces(workspaces, containers);
    expect(workspaces[0].linkedContainerIds).toEqual(['c-ex89-api']);

    const ids = resolveProjectContainerIds(
      {
        repositoryPath: '/srv/git/atlas/atlas',
      },
      workspaces,
      containers
    );
    expect(ids).not.toBeNull();
    expect(new Set(ids)).toEqual(new Set(['c-ex89-api', 'c-ex85-old']));
    expect(ids).not.toContain('c-demo');
  });

  it('maps remote platforms and loads compiled Rust benri-relay binary with valid SHA-256', () => {
    expect(mapRemotePlatformToArtifact('Linux', 'x86_64')).toBe('benri-relay-linux-x86_64');
    expect(mapRemotePlatformToArtifact('Linux', 'aarch64')).toBe('benri-relay-linux-aarch64');
    expect(mapRemotePlatformToArtifact('Darwin', 'arm64')).toBe('benri-relay-darwin-arm64');
    expect(mapRemotePlatformToArtifact('Windows', 'x86_64')).toBeNull();

    const bin = loadRelayBinary('benri-relay-linux-x86_64');
    expect(bin.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(bin.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(bin.buffer.length).toBeGreaterThan(100_000);

    const k1 = getRelayServerKey({
      connectionType: 'tailscale',
      serverAddress: 'lab-box.tail.ts.net',
      sshUser: 'alex',
    });
    const k2 = getRelayServerKey({
      connectionType: 'tailscale',
      serverAddress: 'LAB-BOX.tail.ts.net ',
      sshUser: 'alex',
      sshPort: 22,
    });
    const k3 = getRelayServerKey({
      connectionType: 'tailscale',
      serverAddress: 'lab-box.tail.ts.net',
      sshUser: 'other',
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it('generates valid PKCE S256 pair and parses both JSON and SSE MCP responses', () => {
    const { codeVerifier, codeChallenge } = generatePkcePair();
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(codeChallenge.length).toBeGreaterThanOrEqual(43);
    expect(codeVerifier).not.toBe(codeChallenge);

    expect(normalizeMcpUrl('  https://mcp.gominddb.com/  ')).toBe('https://mcp.gominddb.com');
    expect(normalizeMcpUrl('')).toBe('https://mcp.gominddb.com');

    const jsonRes = parseMcpResponseBody(
      '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"gomind","version":"1.2"}}}',
      'application/json'
    ) as { result: { serverInfo: { name: string } } };
    expect(jsonRes.result.serverInfo.name).toBe('gomind');

    const sseRes = parseMcpResponseBody(
      'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"remember"},{"name":"recall"}]}}\n\n',
      'text/event-stream'
    ) as { result: { tools: Array<{ name: string }> } };
    expect(sseRes.result.tools.map((t) => t.name)).toEqual(['remember', 'recall']);
  });

  it('accepts only an http(s) URL as the client ID of an untrusted client document', () => {
    for (const clientId of [
      'https://api.example.test/oauth/clients/benri.json',
      'http://127.0.0.1:8081/oauth/clients/benri.json',
    ]) {
      expect(
        parseClientDocumentId(JSON.stringify({ client_id: clientId, client_secret: 'x' }))
      ).toBe(clientId);
    }

    for (const body of [
      '',
      '<html></html>',
      'null',
      '"https://api.example.test"',
      '[]',
      '{}',
      '{"client_id":null}',
    ]) {
      expect(parseClientDocumentId(body)).toBeNull();
    }
    for (const clientId of [
      '',
      '   ',
      'benri',
      'https://',
      ' https://api.example.test/benri.json',
      'https://api.example.test/benri .json',
      'javascript:alert(1)',
      'file:///etc/passwd',
      ['https://api.example.test/benri.json'],
    ]) {
      expect(parseClientDocumentId(JSON.stringify({ client_id: clientId }))).toBeNull();
    }
  });
});

describe('shared GitHub boundaries', () => {
  const redirect = 'http://127.0.0.1:32145/github/callback';
  const state = 'x'.repeat(43);
  const install = 'https://github.com/apps/fixture/installations/new';
  const query = new URLSearchParams();
  for (const [key, val] of [
    ['client_id', 'fixture'],
    ['redirect_uri', redirect],
    ['code_challenge', 'z'.repeat(43)],
    ['code_challenge_method', 'S256'],
    ['state', state],
  ])
    query.set(key, val);
  const authorize = `https://github.com/login/oauth/authorize?${query}`;
  const ref = { branch: 'ui/timeout', commit: '1'.repeat(40), id: '2'.repeat(32) };
  it('opens only GitHub setup URLs bound to the current desktop listener', () => {
    expect(setupLinks({ install, authorize }, redirect)?.state).toBe(state);
    expect(setupLinks({ install, authorize }, redirect.replace('32145', '32146'))).toBeNull();
    for (const bad of [
      authorize.replace('github.com', 'github.com.example.org'),
      authorize.replace('S256', 'plain'),
      `${authorize}&state=other`,
      `${authorize}&redirect_uri=extra`,
    ]) {
      expect(setupLinks({ install, authorize: bad }, redirect)).toBeNull();
    }
    expect(
      setupLinks({ install: install.replace('github.com', 'evil.test'), authorize }, redirect)
    ).toBeNull();
  });
  it('projects only approved fields and rejects malformed grants and refs', () => {
    const status = {
      ...ref,
      state: 'connected',
      repository: 'team/app',
      admin: false,
      operations: ['fetch', 'push'],
      agents: [],
    };
    expect(githubStatus({ ...status, secret: 'fixture', token: 'fixture' }, true)).toEqual(status);
    expect(githubStatus({ ...status, operations: ['push'] }, true)).toBeNull();
    expect(githubStatus({ ...status, repository: 'team/..' }, true)).toBeNull();
    expect(validPublish({ ...ref, action: 'push' })).toBe(true);
    for (const branch of ['-f', 'a:main', 'x.lock', 'a..b', 'x/*', 'HEAD', 'a\nb']) {
      expect(validPublish({ ...ref, action: 'push', branch })).toBe(false);
    }
    expect(validPublish({ ...ref, action: 'pull', title: 'Title', base: ref.branch })).toBe(false);
    expect(validPublish({ ...ref, action: 'approve', session: '../other', turn: 'x' })).toBe(false);
  });
});

describe('managed jobs and Autopilot progress', () => {
  it('rejects mismatched sessions and keeps only public job fields', () => {
    const session = 'benri-agent-first';
    const job = {
      jobId: `benri-job-${'a'.repeat(32)}`,
      sessionId: session,
      title: 'Review',
      status: 'running',
      worktreePath: '/workspace',
      startedAt: 1,
      internal: 'ignored',
    };
    expect(relayJobs([job], 'benri-agent-other')).toBeNull();
    expect(relayJobs([{ ...job, jobId: '../invalid' }], session)).toBeNull();
    expect(relayJobs([job], session)?.[0]?.title).toBe('Review');
    expect(relayJobs([job], session)?.[0]).not.toHaveProperty('internal');
  });

  it('keeps queue positions and numeric host readings scoped to a valid job', () => {
    const session = 'benri-agent-first';
    const job = {
      jobId: `benri-job-${'a'.repeat(32)}`,
      sessionId: session,
      title: 'Browser checks',
      status: 'queued',
      worktreePath: '/workspace',
      startedAt: 1,
    };
    const playwright = {
      position: 1,
      limit: 2,
      waitMs: 0,
      runMs: null,
      peakLoad1: null,
      cpuCount: 16,
      peakCpuPercent: null,
      peakIoWaitPercent: null,
      minAvailableMib: null,
      logIncomplete: false,
    };
    const queued = { ...job, playwright: { ...playwright, extra: 'private' } };
    expect(relayJobs([queued], session)?.[0]?.playwright).toEqual(playwright);
    expect(relayJobs([queued], 'benri-agent-other')).toBeNull();
    expect(relayJobs([job], session)).toBeNull();
    const running = {
      ...playwright,
      position: null,
      runMs: 5432,
      waitMs: 456,
      peakLoad1: 12.25,
      peakCpuPercent: 96,
      peakIoWaitPercent: 10,
      minAvailableMib: 1024,
    };
    expect(
      relayJobs([{ ...job, status: 'running', playwright: running }], session)?.[0]?.playwright
    ).toEqual(running);
    for (const patch of [
      { position: 0 },
      { position: 129 },
      { limit: 0 },
      { waitMs: -1 },
      { runMs: 2 },
      { peakCpuPercent: 101 },
      { peakLoad1: Infinity },
      { logIncomplete: 'true' },
    ]) {
      expect(relayJobs([{ ...job, playwright: { ...playwright, ...patch } }], session)).toBeNull();
    }
  });

  it('rejects malformed stage counts and unbounded snapshots', () => {
    const stage = {
      sequence: 1,
      updatedAt: 1,
      stage: 'Tests',
      completed: 2,
      total: 3,
      message: '',
    };
    expect(relayProgress([stage])).toEqual([stage]);
    expect(relayProgress([{ ...stage, completed: 4 }])).toBeNull();
    expect(relayProgress([{ ...stage, completed: -1 }])).toBeNull();
    expect(relayProgress([{ ...stage, total: 0 }])).toBeNull();
    expect(relayProgress(new Array(33).fill(stage))).toBeNull();
  });
});
