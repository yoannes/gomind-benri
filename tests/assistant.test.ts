import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { listAssistantDocs, readAssistantDoc } from '../electron/services/assistant-docs';
import {
  buildAssistantTurnCommand,
  buildCliInstallSpec,
  buildCliLoginCommand,
} from '../electron/services/local-cli';
import {
  ASSISTANT_SETTINGS_SECTIONS,
  extractAuthHints,
  isSafeManualFile,
  parseAssistantReply,
  parseCliAuthStatus,
  parseLocalCliStreamLine,
  stripAnsiCodes,
} from '../src/shared/assistant';

describe('parseAssistantReply', () => {
  it('extracts valid clickable actions and strips fences from prose', () => {
    const reply = [
      'Here is how to add your project:',
      '',
      '~~~benri-action',
      JSON.stringify({
        kind: 'open_add_project',
        label: 'Open Add Project for devbox',
        draft: {
          name: 'Atlas',
          connectionType: 'ssh',
          serverAddress: 'devbox.example.test',
          sshUser: 'dev',
          sshPort: 2222,
          repositoryPath: '/srv/git/atlas',
          gomindMcpUrl: 'https://mcp.gominddb.com',
          gomindCollection: 'board',
        },
      }),
      '~~~',
      '',
      'You can also jump straight to providers or read the guide.',
      '~~~benri-action',
      JSON.stringify({
        kind: 'open_project_settings',
        label: 'Open AI providers',
        projectId: 'proj-1',
        section: 'providers',
      }),
      '~~~',
      '~~~benri-action',
      JSON.stringify({ kind: 'open_app_settings', label: 'Open App Settings' }),
      '~~~',
      '~~~benri-action',
      JSON.stringify({ kind: 'open_manual', label: 'Read GoMind guide', file: 'gomind.md' }),
      '~~~',
    ].join('\n');

    const parsed = parseAssistantReply(reply);
    expect(parsed.text).toBe(
      'Here is how to add your project:\n\nYou can also jump straight to providers or read the guide.'
    );
    expect(parsed.actions).toEqual([
      {
        kind: 'open_add_project',
        label: 'Open Add Project for devbox',
        draft: {
          name: 'Atlas',
          connectionType: 'ssh',
          serverAddress: 'devbox.example.test',
          sshUser: 'dev',
          sshPort: 2222,
          repositoryPath: '/srv/git/atlas',
          gomindMcpUrl: 'https://mcp.gominddb.com',
          gomindCollection: 'board',
        },
      },
      {
        kind: 'open_project_settings',
        label: 'Open AI providers',
        projectId: 'proj-1',
        section: 'providers',
      },
      { kind: 'open_app_settings', label: 'Open App Settings' },
      { kind: 'open_manual', label: 'Read GoMind guide', file: 'gomind.md' },
    ]);
  });

  it('drops invalid actions, unsafe draft fields, and path traversal manual targets', () => {
    const reply = [
      '~~~benri-action',
      JSON.stringify({ kind: 'run_shell', label: 'Bad', cmd: 'rm -rf /' }),
      '~~~',
      '~~~benri-action',
      JSON.stringify({ kind: 'open_manual', label: 'Traversal', file: '../README.md' }),
      '~~~',
      '~~~benri-action',
      JSON.stringify({ kind: 'open_project_settings', label: 'Bad section', section: 'shell' }),
      '~~~',
      '~~~benri-action',
      JSON.stringify({
        kind: 'open_add_project',
        label: 'Sanitized draft',
        draft: {
          name: 'Safe',
          repositoryPath: 'relative/path',
          gomindMcpUrl: 'javascript:alert(1)',
          sshPort: 99999,
        },
      }),
      '~~~',
    ].join('\n');

    const parsed = parseAssistantReply(reply);
    expect(parsed.actions).toEqual([
      { kind: 'open_add_project', label: 'Sanitized draft', draft: { name: 'Safe' } },
    ]);
  });
});

describe('local CLI stream & auth parsers', () => {
  it('parses claude, codex, and antigravity stream JSON lines', () => {
    expect(
      parseLocalCliStreamLine(
        'claude',
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', name: 'Read' },
              { type: 'text', text: 'Check Projects & Servers.' },
            ],
          },
        })
      )
    ).toEqual({ textSnapshot: 'Check Projects & Servers.', toolName: 'Read' });

    expect(
      parseLocalCliStreamLine(
        'claude',
        JSON.stringify({ type: 'result', is_error: true, result: 'Auth expired' })
      )
    ).toEqual({ error: 'Auth expired' });

    expect(
      parseLocalCliStreamLine(
        'codex',
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'agent_message', text: 'Open Project settings.' },
        })
      )
    ).toEqual({ textSnapshot: 'Open Project settings.' });

    expect(
      parseLocalCliStreamLine(
        'antigravity',
        JSON.stringify({ step_update: { text_delta: 'Hello from agy' } })
      )
    ).toEqual({ textDelta: 'Hello from agy' });

    expect(parseLocalCliStreamLine('claude', 'not json')).toBeNull();
  });

  it('parses CLI auth status across providers', () => {
    expect(
      parseCliAuthStatus(
        'claude',
        0,
        JSON.stringify({ loggedIn: true, email: 'dev@example.test', authMethod: 'claudeai' }),
        ''
      )
    ).toEqual({
      loggedIn: true,
      accountLabel: 'dev@example.test',
      statusText: 'Signed in as dev@example.test',
    });

    expect(parseCliAuthStatus('codex', 0, 'Logged in using ChatGPT', '')).toMatchObject({
      loggedIn: true,
    });
    expect(parseCliAuthStatus('codex', 1, 'Not logged in', '')).toMatchObject({ loggedIn: false });

    expect(
      parseCliAuthStatus('antigravity', 0, 'Signed in as dev@example.test (Google OAuth).', '')
    ).toEqual({
      loggedIn: true,
      accountLabel: 'dev@example.test',
      statusText: 'Signed in as dev@example.test',
    });
  });

  it('strips ANSI codes and extracts sign-in URL and device code hints', () => {
    const raw =
      '\u001b[36mOpen https://example.test/auth/device and enter code ABCD-1234. Paste code here.\u001b[0m';
    expect(stripAnsiCodes(raw)).toContain('ABCD-1234');
    expect(extractAuthHints('claude', raw)).toEqual({
      authUrl: 'https://example.test/auth/device',
      deviceCode: 'ABCD-1234',
      needsCodeInput: true,
    });
  });
});

describe('local CLI command safety & install specs', () => {
  it('builds strictly read-only commands without permission bypass flags', () => {
    for (const provider of ['claude', 'codex', 'antigravity'] as const) {
      const cmd = buildAssistantTurnCommand(provider, `/bin/${provider}`, '/app/docs', 'SYS', 'Hi');
      expect(cmd.cwd).toBe('/app/docs');
      expect(cmd.args).not.toContain('--dangerously-skip-permissions');
      expect(cmd.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    }

    const claude = buildAssistantTurnCommand('claude', '/bin/claude', '/app/docs', 'SYS', 'Hi');
    expect(claude.args).toContain('Read,Glob,Grep');
    expect(claude.args).toContain('--no-session-persistence');

    const codex = buildAssistantTurnCommand('codex', '/bin/codex', '/app/docs', 'SYS', 'Hi');
    expect(codex.args).toContain('read-only');
    expect(codex.args).toContain('--ephemeral');

    const agy = buildAssistantTurnCommand('antigravity', '/bin/agy', '/app/docs', 'SYS', 'Hi');
    expect(agy.args).toContain('--sandbox');
    expect(agy.args).toContain('plan');
  });

  it('selects appropriate install commands based on available local tools', () => {
    const claude = buildCliInstallSpec('claude', {
      hasCurl: true,
      hasBash: true,
      hasBrew: false,
      hasNpm: false,
    });
    expect(claude.plan.supported).toBe(true);
    expect(claude.exec?.bin).toBe('bash');

    const codexBrew = buildCliInstallSpec('codex', {
      hasCurl: true,
      hasBash: true,
      hasBrew: true,
      hasNpm: true,
    });
    expect(codexBrew.plan.commandLabel).toContain('brew');

    const codexNone = buildCliInstallSpec('codex', {
      hasCurl: true,
      hasBash: true,
      hasBrew: false,
      hasNpm: false,
    });
    expect(codexNone.plan.supported).toBe(false);
    expect(codexNone.exec).toBeNull();

    expect(buildCliLoginCommand('claude', '/bin/claude')).toEqual({
      bin: '/bin/claude',
      args: ['auth', 'login'],
    });
    expect(buildCliLoginCommand('codex', '/bin/codex')).toEqual({
      bin: '/bin/codex',
      args: ['login'],
    });
    expect(buildCliLoginCommand('antigravity', '/bin/agy')).toEqual({
      bin: '/bin/agy',
      args: ['login'],
    });
  });
});

describe('bundled manual docs security & drift', () => {
  it('blocks path traversal and symlink escapes when reading docs', () => {
    const root = mkdtempSync(join(tmpdir(), 'benri-docs-test-'));
    const docsDir = join(root, 'docs');
    const secretFile = join(root, 'secret.md');
    try {
      mkdirSync(docsDir);
      writeFileSync(join(docsDir, 'guide.md'), '# Guide\n\nSafe content.\n');
      writeFileSync(secretFile, '# Secret\n\nShould never be read.\n');
      symlinkSync(secretFile, join(docsDir, 'escape.md'));

      expect(isSafeManualFile('../secret.md')).toBe(false);
      expect(isSafeManualFile('/etc/passwd')).toBe(false);
      expect(isSafeManualFile('.hidden.md')).toBe(false);
      expect(readAssistantDoc(docsDir, '../secret.md')).toBeNull();
      expect(readAssistantDoc(docsDir, 'escape.md')).toBeNull();
      expect(readAssistantDoc(docsDir, 'guide.md')?.title).toBe('Guide');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps docs/INDEX.md links and settings sections in sync with the repo', () => {
    const docsDir = resolve(__dirname, '..', 'docs');
    const index = readAssistantDoc(docsDir, 'INDEX.md');
    expect(index).not.toBeNull();
    const docs = listAssistantDocs(docsDir);
    expect(docs.length).toBeGreaterThanOrEqual(8);

    const links = Array.from(index?.markdown.matchAll(/\]\(([A-Za-z0-9._-]+\.md)\)/g) ?? []).map(
      (match) => match[1]
    );
    expect(links.length).toBeGreaterThanOrEqual(8);
    for (const link of links) {
      expect(readAssistantDoc(docsDir, link)).not.toBeNull();
    }

    for (const section of ASSISTANT_SETTINGS_SECTIONS) {
      expect(index?.markdown).toContain(`\`${section}\``);
    }
  });
});
