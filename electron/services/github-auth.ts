import { LoopbackCallback } from './loopback-auth';

const callback = '/github/callback';
const ports = [32145, 32146];

export function setupLinks(links: Record<string, unknown>, redirect: string) {
  if (
    typeof links.authorize !== 'string' ||
    typeof links.install !== 'string' ||
    links.authorize.length > 2048 ||
    links.install.length > 256
  )
    return null;
  if (!/^https:\/\/github\.com\/apps\/[a-zA-Z0-9-]+\/installations\/new$/.test(links.install))
    return null;
  if (!links.authorize.startsWith('https://github.com/login/oauth/authorize?')) return null;
  const url = new URL(links.authorize);
  const query = url.searchParams;
  const state = query.get('state');
  const fields = ['client_id', 'state', 'redirect_uri', 'code_challenge', 'code_challenge_method'];
  if (
    url.hash ||
    query.size !== fields.length ||
    !fields.every((k) => query.getAll(k).length === 1)
  )
    return null;
  if (
    !state ||
    !/^[a-zA-Z0-9_-]{43}$/.test(state) ||
    query.get('redirect_uri') !== redirect ||
    !/^[a-zA-Z0-9_-]{43}$/.test(query.get('code_challenge') ?? '') ||
    query.get('code_challenge_method') !== 'S256' ||
    !/^[a-zA-Z0-9._-]{1,128}$/.test(query.get('client_id') ?? '')
  )
    return null;
  return { state, authorize: url.href, install: links.install };
}

export class GitHubCallback extends LoopbackCallback {
  constructor() {
    super('127.0.0.1', ports, callback);
  }
}
