import { randomBytes } from 'node:crypto';
import {
  type GitHubPublish,
  type GitHubResult,
  type GitHubStatus,
  githubOperations,
  githubStatus,
  validGitHubRepository,
  validPublish,
} from '../../src/shared/github';
import type { ProjectConfig } from '../../src/shared/types';
import { GitHubCallback, setupLinks } from './github-auth';
import type { RelayManager } from './relay-manager';

const failures = new Map<string, string>([
  ['unavailable', 'GitHub access was removed or suspended. Check the App installation.'],
  ['denied', 'This SSH member or GitHub connection cannot perform that operation.'],
  ['disconnected', 'Connect GitHub in Project settings.'],
  ['origin', 'Use a GitHub origin in the shared checkout with a standard HTTPS or SSH URL.'],
  ['stale', 'The checkout, agent turn or connection changed. Refresh and review it again.'],
  ['storage', 'Check the relay’s private GitHub storage and file permissions.'],
  ['busy', 'Another relay operation is in progress. Refresh when it finishes.'],
  ['setup', 'GitHub setup expired or was rejected. Start a new connection.'],
  ['admin', 'Check that you administer this repository and that the App is installed on it.'],
  ['not_configured', 'The GitHub App is unavailable on the token service.'],
  ['broker', 'The token service could not complete the request. Check the connection.'],
  ['limited', 'GitHub has rate limited this request. Wait before trying again.'],
  ['revoked', 'The relay grant was revoked. Reconnect GitHub.'],
  ['invalid_credential', 'This relay grant is invalid. Reconnect GitHub.'],
  ['revoking', 'Local use is blocked. Retry Disconnect to finish revocation.'],
  ['checkout', 'Check the selected Git worktree and its permissions.'],
  ['hook', 'The pre-push hook failed. Run project checks before publishing.'],
  ['branch', 'Choose a named Git branch with a commit and a supported branch name.'],
  ['tool', 'Check that Git and curl are installed in /usr/bin on the shared host.'],
  ['transport', 'Could not confirm the operation. Check GitHub and refresh before trying again.'],
  ['push_unknown', 'Push outcome unknown. Check the GitHub branch before trying again.'],
  [
    'push_failed',
    'The branch was not at the requested commit. Check branch protections and fetch before retrying.',
  ],
  ['push_first', 'Push this commit before opening a pull request.'],
  ['pr_unknown', 'Check for a new pull request on GitHub before trying again.'],
  [
    'pr_rejected',
    'GitHub rejected the pull request. Check the base branch and existing pull requests.',
  ],
  ['request', 'Check the selected branch, operation and input fields.'],
  ['invalid_response', 'The service returned an unexpected response. Check the connection.'],
  ['canceled', 'GitHub operation canceled or timed out.'],
  ['ports', 'Both callback ports are busy. Free port 32145 or 32146 and try again.'],
  ['update', 'This shared relay needs the GitHub App update. Ask the server administrator.'],
]);
function failure(code: unknown) {
  const safe = typeof code === 'string' && failures.has(code) ? code : 'transport';
  return { ok: false, code: safe, error: failures.get(safe) ?? 'Operation failed.' } as const;
}

function record(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}

export interface GitHubTarget {
  project: ProjectConfig;
  workspace?: string;
  current: () => boolean;
  confirm: (
    message: string,
    detail: string,
    button: string,
    alternative?: string
  ) => Promise<number>;
  open: (url: string) => Promise<void>;
}

function publicationText(request: GitHubPublish) {
  switch (request.action) {
    case 'approve':
      return [
        'Approve push',
        'If this agent turn finishes successfully with new commits, publish the branch once. This includes teammates’ commits and works while the desktop is offline.',
      ];
    case 'withdraw':
      return ['Withdraw approval', 'Leave the agent running without publishing this turn.'];
    case 'push':
      return [
        'Push branch',
        'Publish the committed changes, including any commits made by teammates.',
      ];
    case 'pull':
      return ['Open pull request', `Base branch  ${request.base}\n${request.title}`];
  }
}

export class GitHubService {
  private readonly attempts = new Map<string, GitHubCallback>();
  private readonly relay: RelayManager;
  constructor(relay: RelayManager) {
    this.relay = relay;
  }

  cancel(id: string) {
    this.attempts.get(id)?.close();
  }

  stop() {
    for (const attempt of this.attempts.values()) attempt.close();
  }

  private async call(
    target: GitHubTarget,
    request: Record<string, unknown>,
    timeout = 60_000
  ): Promise<GitHubResult<Record<string, unknown>>> {
    if (!target.current()) return failure('stale');
    const response = await this.relay.github(target.project, request, timeout).catch(() => null);
    if (!record(response)) return failure('transport');
    if (response.ok !== true) return failure(response.code);
    if (!target.current()) return failure('transport');
    if (!record(response.data)) return failure('invalid_response');
    return { ok: true, data: response.data };
  }

  async status(target: GitHubTarget): Promise<GitHubResult<GitHubStatus>> {
    const result = await this.call(
      target,
      { action: 'status', workspace: target.workspace },
      30_000
    );
    if (!result.ok) return result;
    const data = githubStatus(result.data, !!target.workspace);
    return data ? { ok: true, data } : failure('invalid_response');
  }

  private async prepare(
    target: GitHubTarget,
    repository: string,
    level: number,
    prior: string,
    listener: GitHubCallback
  ): Promise<GitHubResult<{ redirect: string; choice: number }>> {
    const status = await this.status(target);
    if (!status.ok) return status;
    const data = status.data;
    if (
      !data.admin ||
      data.repository !== repository ||
      data.id !== prior ||
      !['connected', 'disconnected'].includes(data.state)
    )
      return failure('stale');
    const detail = [
      target.project.serverAddress,
      repository,
      githubOperations.slice(0, level).join(', '),
      'All project members can use these permissions. Only connect a trusted shared host.',
      prior
        ? 'Reconnecting revokes the old grant first.'
        : 'If the App is already installed, continue to authorization.',
    ].join('\n\n');
    const choice = await target.confirm(
      'Connect GitHub?',
      detail,
      'Authorize',
      'Install App first'
    );
    if (!choice || !listener.active()) return failure('canceled');
    const redirect = await listener.listen();
    if (!redirect) return failure('ports');
    if (prior) {
      const removed = await this.call(target, { action: 'disconnect', attempt: prior });
      if (!removed.ok) return removed;
    }
    if (!listener.active()) return failure('canceled');
    return { ok: true, data: { redirect, choice } };
  }

  private async authorize(
    target: GitHubTarget,
    listener: GitHubCallback,
    setup: { repository: string; redirect: string; choice: number; attempt: string },
    linksData: Record<string, unknown>
  ): Promise<GitHubResult> {
    const { repository, redirect, choice, attempt } = setup;
    const links = setupLinks(linksData, redirect);
    if (!links) return failure('invalid_response');
    if (choice === 2 && listener.active()) {
      await target.open(links.install);
      if (
        !(await target.confirm(
          'Finish installing the GitHub App',
          `Return here after granting access to ${repository}.`,
          'Continue to authorization'
        ))
      )
        return failure('canceled');
    }
    if (!target.current() || !listener.active()) return failure('canceled');
    const waiting = listener.wait(links.state);
    await target.open(links.authorize);
    const callback = await waiting;
    if (!callback || listener.wasCanceled()) return failure('canceled');
    const complete = await this.call(target, { action: 'complete', attempt, ...callback });
    if (listener.wasCanceled()) {
      // A late acknowledgement can race Cancel. Revoke only this attempt,
      // even if the callback already activated it.
      const revoked = await this.call(target, { action: 'disconnect', attempt });
      return revoked.ok ? failure('canceled') : revoked;
    }
    if (!complete.ok) return complete;
    return { ok: true, data: {} };
  }

  async connect(
    target: GitHubTarget,
    repository: unknown,
    level: unknown,
    prior: unknown
  ): Promise<GitHubResult> {
    const id = target.project.id;
    if (this.attempts.has(id)) return failure('busy');
    if (
      !validGitHubRepository(repository) ||
      typeof prior !== 'string' ||
      prior.length > 32 ||
      (level !== 1 && level !== 2 && level !== 3)
    )
      return failure('request');
    const listener = new GitHubCallback();
    this.attempts.set(id, listener);
    const attempt = randomBytes(16).toString('hex');
    let started = false;
    try {
      const prepared = await this.prepare(target, repository, level, prior, listener);
      if (!prepared.ok) return prepared;
      const { redirect, choice } = prepared.data;
      started = true;
      const result = await this.call(target, {
        action: 'start',
        repository,
        level,
        redirect,
        attempt,
      });
      if (!result.ok) return result;
      const completed = await this.authorize(
        target,
        listener,
        { repository, redirect, choice, attempt },
        result.data
      );
      if (!completed.ok) return completed;
      started = false;
      return { ok: true, data: {} };
    } catch {
      return failure('transport');
    } finally {
      listener.close();
      if (started) await this.call(target, { action: 'cancel', attempt });
      this.attempts.delete(id);
    }
  }

  async operation(
    target: GitHubTarget,
    action: 'disconnect' | 'fetch',
    attempt: unknown
  ): Promise<GitHubResult> {
    const status = await this.status(target);
    if (!status.ok) return status;
    const data = status.data;
    if (!data.id || data.id !== attempt) return failure('stale');
    if (action === 'disconnect') {
      if (!data.admin) return failure('denied');
      const ok = await target.confirm(
        'Disconnect GitHub for everyone?',
        data.repository +
          '\n\nThis blocks new tokens. Previously issued tokens may work until expiry.',
        'Disconnect'
      );
      if (!ok) return failure('canceled');
    }
    const result = await this.call(
      target,
      { action, attempt },
      action === 'fetch' ? 380_000 : 60_000
    );
    return result.ok ? { ok: true, data: {} } : result;
  }

  async publish(target: GitHubTarget, request: unknown): Promise<GitHubResult> {
    if (!target.workspace || !validPublish(request)) return failure('request');
    const status = await this.status(target);
    if (!status.ok) return status;
    const { id, branch, commit, repository, agents, state } = status.data;
    if (
      state !== 'connected' ||
      id !== request.id ||
      branch !== request.branch ||
      commit !== request.commit
    )
      return failure('stale');
    if (
      'session' in request &&
      !agents.some((a) => a.session === request.session && a.turn === request.turn)
    )
      return failure('stale');
    const [button, note] = publicationText(request);
    const detail = [
      repository,
      `${branch} · ${commit.slice(0, 12)}`,
      'session' in request ? request.session : '',
      note,
    ]
      .filter(Boolean)
      .join('\n\n');
    if (!(await target.confirm(`${button}?`, detail, button))) return failure('canceled');
    const extra =
      request.action === 'pull'
        ? { base: request.base, title: request.title }
        : 'session' in request
          ? { session: request.session, turn: request.turn }
          : {};
    const result = await this.call(
      target,
      {
        action: request.action,
        workspace: target.workspace,
        branch,
        commit,
        attempt: id,
        ...extra,
      },
      600_000
    );
    if (!result.ok) return result;
    if (request.action !== 'pull') return { ok: true, data: {} };
    return pullResult(result.data);
  }
}
function pullResult(data: Record<string, unknown>): GitHubResult {
  const number = data.number;
  return typeof number === 'number' && Number.isSafeInteger(number) && number > 0
    ? { ok: true, data: { number } }
    : failure('pr_unknown');
}
