import { hasControlCharacters } from '../../src/shared/control-characters';
import type { OrcaPendingChat, ProjectConfig } from '../../src/shared/types';
import { buildRemoteOrcaResolveSnippet } from './orca';
import { questionItems } from './orca-chat';
import { asArray, asRecord, asString } from './orca-values';
import { execLocal, execRemote, shellQuote } from './ssh';

// "agent read" flattens questions and omits the queue. Some installations
// ship the CLI's authenticated runtime client alongside the selected binary.
// Keep this optional read in a short-lived process on the CLI host. Never load
// another app's modules into Electron or forward a raw history page.
const readDetails = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [binary, environment, id, paneKey, worktreeId] = process.argv.slice(1);

function bundledClient() {
  const bin = path.isAbsolute(binary) ? binary : process.env.PATH.split(path.delimiter)
    .filter(dir => path.isAbsolute(dir) && path.basename(binary) === binary)
    .map(dir => path.join(dir, binary)).find(file => fs.existsSync(file));
  if (!bin) return;
  const file = fs.realpathSync(bin);
  if (!/\/bin\/orca(?:-ide)?$/.test(file)) return;
  const root = path.dirname(path.dirname(file));
  const app = path.basename(root).toLowerCase() === 'resources'
    ? path.join(root, 'app.asar.unpacked')
    : fs.existsSync(path.join(root, 'VERSION')) && root;
  if (!app || !fs.existsSync(path.join(app, 'out/cli/cli-main.js'))) return;
  const client = path.join(app, 'out/cli/runtime/client.js');
  if (fs.realpathSync(client) === client) return require(client).RuntimeClient;
}

async function read() {
  const RuntimeClient = bundledClient();
  if (!RuntimeClient) return;
  const client = new RuntimeClient(undefined, 3500, null, environment || null);
  const shown = await client.call('agent.show', { id });
  const chat = shown.result;
  if (!shown.ok || chat.kind !== 'chat' || chat.orcaSessionId !== id ||
      !chat.places.some(p => p.paneKey === paneKey && p.worktreeId === worktreeId)) return;
  const sessionId = paneKey.slice('structured-agent-session-'.length, paneKey.lastIndexOf(':'));
  const history = await client.call('agentSession.history', { sessionId, direction: 'tail', limit: 20 });
  const page = history.result?.page;
  if (!history.ok || !history.result.ok || page?.sessionId !== sessionId) return;
  const questions = page.items.flatMap(({ body }) =>
    body.kind === 'question' && body.resolution?.state === 'pending'
      ? (body.questions ?? [body]).map(q => ({
          question: q.question,
          options: (q.options ?? []).map(({ label, description }) => ({ label, description }))
        })) : []);
  if (!questions.length) return;
  const queued = (page.queuedMessages ?? []).slice(0, 100).map(({ body }) =>
    body.blocks.filter(b => b.type === 'text').map(b => b.text).join('\n'));
  const json = JSON.stringify({ questions, queued });
  if (json.length <= 512000) process.stdout.write(json);
}
read().catch(() => { process.exitCode = 1; });
`;

function fetchDetails(project: ProjectConfig, args: string[]) {
  const binary = project.orcaBinaryPath?.trim();
  if (project.orcaMode === 'local-environment') {
    const environment = project.orcaEnvironment?.trim();
    if (!environment || hasControlCharacters(environment)) return null;
    const bin = binary || (process.platform === 'linux' ? 'orca-ide' : 'orca');
    const selector = environment === 'local' ? '' : environment;
    return execLocal('node', ['-e', readDetails, '--', bin, selector, ...args], 9000);
  }
  const script = [
    buildRemoteOrcaResolveSnippet(binary),
    '[ -n "$ORCA_BIN" ] || exit 1',
    `node -e ${shellQuote(readDetails)} -- "$ORCA_BIN" '' ${args.map(shellQuote).join(' ')}`,
  ].join('\n');
  return execRemote(project, script, 9000);
}

export async function readPendingChat(
  project: ProjectConfig,
  sessionId: string,
  paneKey: string,
  worktreeId: string
): Promise<OrcaPendingChat | null> {
  const args = [sessionId.replace(/^orca_session_id:/, ''), paneKey, worktreeId];
  if (args.some((value) => !value.trim() || value.length > 2048 || hasControlCharacters(value))) {
    return null;
  }
  if (!/^structured-agent-session-.+:[a-f0-9-]{36}$/.test(paneKey)) return null;
  try {
    const result = await fetchDetails(project, args);
    if (!result?.ok || !result.stdout || result.stdout.length > 512000) return null;
    const data = asRecord(JSON.parse(result.stdout));
    const questions = questionItems(data?.questions);
    const queued = asArray(data?.queued)
      .slice(0, 100)
      .flatMap((item) => asString(item) ?? []);
    return questions.length ? { questions, queued } : null;
  } catch {
    // An unavailable or incompatible client leaves the normal CLI view intact.
    return null;
  }
}
