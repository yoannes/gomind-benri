import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { hasControlCharacters } from '../../src/shared/control-characters';
import type { ProjectInput, SetupTerminalState } from '../../src/shared/types';
import {
  buildPersistentSshInvocation,
  execRemote,
  execRemoteWithStdin,
  getAugmentedEnv,
  shellQuote,
} from './ssh';

export type OpenSetupTerminal = (
  initial: SetupTerminalState,
  answer: (attempt: unknown, password: unknown) => void,
  cancel: () => void
) => {
  update: (state: SetupTerminalState) => void;
  close: () => void;
};

type Stage = SetupTerminalState['stage'];
type Exit = { exitCode: number | null; stage: Stage };

function installationStage(line: string) {
  if (!line.startsWith('BENRI_SETUP=')) return null;
  const step = line.slice('BENRI_SETUP='.length);
  switch (step) {
    case 'lock':
    case 'account':
    case 'binary':
    case 'systemd':
    case 'access':
      return step;
    default:
      return null;
  }
}

// Only the marker supplied to sudo -p can open a password prompt. Never
// forward terminal bytes (including unexpected echo or escape codes) to UI.
export class SetupTerminal {
  private pending = '';
  private readonly prompt: string;
  private state: SetupTerminalState;

  constructor(target: string, prompt: string) {
    this.prompt = prompt;
    this.state = { target, attempt: 0, stage: 'connecting' };
  }

  get status() {
    return this.state;
  }

  receive(chunk: string) {
    const lines = (this.pending + chunk).split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) {
      const marker = line.trim();
      const { stage, attempt } = this.state;
      if (marker === this.prompt && (stage === 'connecting' || stage === 'verifying')) {
        this.state = { ...this.state, attempt: attempt + 1, stage: 'password' };
      } else {
        const step = installationStage(marker);
        if (step) this.state = { ...this.state, stage: step };
      }
    }
  }

  answer(attempt: unknown, password: unknown): password is string {
    if (
      this.state.stage !== 'password' ||
      this.state.attempt !== attempt ||
      typeof password !== 'string' ||
      !password.length ||
      password.length > 1024 ||
      hasControlCharacters(password)
    )
      return false;
    this.state = { ...this.state, stage: 'verifying' };
    return true;
  }
}

function terminalStatus(
  invocation: { bin: string; args: string[] },
  terminal: SetupTerminal,
  open: OpenSetupTerminal,
  current: () => boolean
): Promise<Exit> {
  const start = () =>
    spawn(invocation.bin, invocation.args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: getAugmentedEnv(),
    });
  return new Promise((resolve) => {
    let done = false;
    const popup = open(terminal.status, answer, () => finish(130));
    let child: ReturnType<typeof start>;
    try {
      child = start();
    } catch (cause) {
      done = true;
      popup.close();
      throw cause;
    }
    const timeout = setTimeout(() => finish(124), 150000);
    const check = setInterval(() => {
      if (!current()) finish(null);
    }, 300);

    function finish(exitCode: number | null) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      clearInterval(check);
      child.stdin.destroy();
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      popup.close();
      resolve({ exitCode, stage: terminal.status.stage });
    }

    function answer(attempt: unknown, password: unknown) {
      if (done || !current() || !terminal.answer(attempt, password)) return;
      popup.update(terminal.status);
      child.stdin.write(`${password}\n`);
    }

    let bytes = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > 64 * 1024 || !current()) return finish(null);
      const previous = terminal.status;
      terminal.receive(chunk.toString('latin1'));
      if (previous !== terminal.status) popup.update(terminal.status);
    });
    child.stdin.on('error', () => finish(null));
    child.once('error', () => finish(null));
    child.once('close', (code) => finish(current() ? code : null));
  });
}

// The SSH login opens and unlinks the binary before sudo reads from /dev/tty.
// Only the installer consumes fd 3 as stdin and verifies the binary digest.
export async function interactiveSetup(
  project: ProjectInput,
  login: string,
  script: string,
  bytes: Buffer | string,
  current: () => boolean,
  open: OpenSetupTerminal
) {
  const dir = `/tmp/benri-setup-${randomBytes(18).toString('hex')}`;
  const clean = `rm -f -- ${dir}/relay && rmdir -- ${dir}`;
  const prompt = `BENRI_SUDO_${randomBytes(18).toString('hex')}`;
  const command = `set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
test -t 0 || exit 80
stty -echo
exec 3<${dir}/relay
${clean}
exec timeout --foreground 120 sudo -p ${shellQuote(`\n${prompt}\n`)} -- /bin/sh -c ${shellQuote(script)} <&3`;
  const invocation = await buildPersistentSshInvocation(project, command);
  // Force a remote PTY even with piped input and disable local SSH escapes.
  if (invocation.bin === 'ssh') invocation.args.unshift('-tt', '-e', 'none');
  if (!current()) return null;
  try {
    const staged = await execRemoteWithStdin(
      project,
      `umask 077
mkdir -- ${dir} && cat > ${dir}/relay`,
      bytes,
      60000
    );
    if (!staged.ok || !current()) return null;
    const terminal = new SetupTerminal(`${login}@${project.serverAddress}`, prompt);
    return await terminalStatus(invocation, terminal, open, current);
  } finally {
    await execRemote(project, `if [ -d ${dir} ]; then ${clean}; fi`, 7000).catch(() => null);
  }
}
