import {
  type CodeRule,
  isRulePath,
  parseRule,
  type RuleLibrary,
  type RuleMatches,
  type RuleResult,
  ruleDirectory,
} from '../../src/shared/code-rules';
import type { ProjectConfig } from '../../src/shared/types';
import { chooseWorkflowYaml } from '../../src/shared/workflow';
import { CodeRuleChat, validQuestion } from './code-rule-chat';
import {
  matchingFiles,
  type RuleIndex,
  type RulesTarget,
  readRuleFiles,
  ruleIndex,
  validMarkdown,
  withinRuleLimits,
  writeRuleFile,
} from './code-rule-files';
import type { RelayManager } from './relay-manager';
import type { TaskChatStore } from './task-chat-store';
import type { TaskWorkspaceService } from './task-workspace';
import { readHostWorkflow } from './workflow-file';

interface Services {
  getProject: (id: string) => ProjectConfig | undefined;
  owner: (project: ProjectConfig) => string | null;
  history: TaskChatStore;
  workspaces: Pick<TaskWorkspaceService, 'rulesCheckout'>;
  relay: Pick<RelayManager, 'listAccounts' | 'isConnected' | 'runAccountPrompt'>;
}

type Authorized = () => boolean;

interface View {
  id: string;
  project: ProjectConfig;
  owner: string | null;
  controller: AbortController;
  chat: CodeRuleChat;
  library?: { target: RulesTarget; stamp: string; files: CodeRule[]; index: RuleIndex };
  busy?: AbortController;
  preview?: symbol;
}

const changed = {
  ok: false,
  code: 'changed',
  error: 'The project, branch or account changed. Refresh Code Rules.',
} as const;
const unavailable = {
  ok: false,
  code: 'unavailable',
  error: 'Couldn’t open the Git checkout on the server. Check Workspaces and your connection.',
} as const;

function ruleInput(value: unknown): CodeRule | null {
  if (
    !value ||
    typeof value !== 'object' ||
    !('path' in value) ||
    !isRulePath(value.path) ||
    !('markdown' in value) ||
    !validMarkdown(value.markdown) ||
    parseRule(value.markdown).error
  )
    return null;
  return { path: value.path, markdown: value.markdown };
}

async function directoryFor(project: ProjectConfig, root: string, signal: AbortSignal) {
  const repo = project.workflowYaml?.trim()
    ? null
    : await readHostWorkflow(project, root, signal, true);
  if (repo && !repo.ok) throw new Error('unavailable');
  return ruleDirectory(chooseWorkflowYaml(project.workflowYaml, repo?.yaml)?.yaml ?? null);
}

// A single settings view owns the loaded originals, preview paths and assistant.
// The renderer cannot supply a checkout, rules directory, account ID or command.
export class CodeRulesService {
  private view?: View;
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  clear() {
    this.view?.controller.abort();
    this.view?.busy?.abort();
    this.view = undefined;
  }

  close(id: unknown) {
    if (this.view?.id === id) this.clear();
  }

  stop(id: unknown) {
    if (this.view?.id === id) this.view?.busy?.abort();
  }

  async clearChat(id: unknown, authorized: Authorized): Promise<RuleResult<null>> {
    const view = this.view;
    if (!view?.library || view.id !== id || view.busy || !this.current(view, authorized))
      return changed;
    view.busy = new AbortController();
    try {
      return await view.chat.clear(() => this.current(view, authorized));
    } finally {
      view.busy = undefined;
    }
  }

  private current(view: View, authorized: Authorized) {
    return (
      this.view === view &&
      authorized() &&
      this.services.getProject(view.project.id) === view.project &&
      this.services.owner(view.project) === view.owner
    );
  }

  private async verify(view: View, target: RulesTarget, signal: AbortSignal) {
    const checkout = await this.services.workspaces.rulesCheckout(view.project, signal);
    if (!checkout || checkout.root !== target.root || checkout.branch !== target.branch)
      return false;
    return (await directoryFor(view.project, target.root, signal)) === target.directory;
  }

  async open(
    id: unknown,
    revision: unknown,
    viewId: unknown,
    authorized: Authorized
  ): Promise<RuleResult<RuleLibrary>> {
    if (
      !authorized() ||
      typeof id !== 'string' ||
      id.length > 256 ||
      typeof viewId !== 'string' ||
      !/^[a-z0-9-]{1,64}$/i.test(viewId)
    )
      return changed;
    const project = this.services.getProject(id);
    if (!project || project.updatedAt !== revision) return changed;
    const owner = this.services.owner(project);
    if (project.sharedRelay && !owner) return unavailable;
    this.clear();
    const view: View = {
      id: viewId,
      project,
      owner,
      controller: new AbortController(),
      chat: new CodeRuleChat(this.services.history),
    };
    this.view = view;
    const { signal } = view.controller;
    try {
      const checkout = await this.services.workspaces.rulesCheckout(project, signal);
      if (!checkout || !this.current(view, authorized)) return unavailable;
      const directory = await directoryFor(project, checkout.root, signal).catch(() => null);
      if (!directory)
        return {
          ok: false,
          code: 'invalid',
          error: 'Check benri.yaml and use a relative folder in codeRules.directory.',
        };
      if (!this.current(view, authorized)) return changed;
      const target = { ...checkout, directory };
      const [loaded, index] = await Promise.all([
        readRuleFiles(project, target, signal),
        ruleIndex(project, target, signal).catch(() => null),
        view.chat.load(project, target, owner),
      ]);
      if (!this.current(view, authorized)) return changed;
      if (!loaded.ok) return loaded;
      const { files, stamp } = loaded.value;
      view.library = { target, stamp, files, index };
      return {
        ok: true,
        value: { directory, branch: target.branch, files, ...view.chat.snapshot },
      };
    } catch {
      return unavailable;
    }
  }

  async match(
    id: unknown,
    markdown: unknown,
    authorized: Authorized
  ): Promise<RuleResult<RuleMatches>> {
    const view = this.view;
    if (!view?.library || view.id !== id || !this.current(view, authorized)) return changed;
    const preview = Symbol('preview');
    view.preview = preview;
    try {
      const result = await matchingFiles(
        view.library.index,
        markdown,
        () => view.preview === preview && this.view === view
      );
      return this.current(view, authorized) ? result : changed;
    } catch {
      return { ok: false, code: 'invalid', error: 'Couldn’t match these globs.' };
    }
  }

  async save(
    id: unknown,
    input: unknown,
    original: unknown,
    authorized: Authorized
  ): Promise<RuleResult<CodeRule>> {
    const view = this.view;
    if (!view?.library || view.id !== id || view.busy || !this.current(view, authorized))
      return changed;
    const file = ruleInput(input);
    if (!file)
      return {
        ok: false,
        code: 'invalid',
        error: 'Check the Markdown file name, content and size (128 KiB maximum).',
      };
    const { target, stamp, files } = view.library;
    if (!withinRuleLimits(files, file))
      return {
        ok: false,
        code: 'invalid',
        error: 'This change would exceed 512 rules or 2 MiB of Markdown.',
      };
    const previous = files.find((entry) => entry.path === file.path);
    if ((previous?.markdown ?? null) !== original)
      return {
        ok: false,
        code: 'conflict',
        error: 'This file already exists or has changed. Select it to edit the current version.',
      };
    const busy = new AbortController();
    view.busy = busy;
    try {
      if (
        !(await this.verify(view, target, busy.signal)) ||
        !this.current(view, authorized) ||
        busy.signal.aborted
      )
        return changed;
      const result = await writeRuleFile(
        view.project,
        target,
        stamp,
        file,
        previous?.markdown ?? null
      );
      if (!this.current(view, authorized)) return changed;
      if (result.ok) view.library.files = [...files.filter((entry) => entry !== previous), file];
      return result;
    } catch {
      return {
        ok: false,
        code: 'unconfirmed',
        error: 'Save couldn’t be confirmed. Copy your draft and refresh before retrying.',
      };
    } finally {
      view.busy = undefined;
    }
  }

  async ask(
    id: unknown,
    question: unknown,
    authorized: Authorized
  ): Promise<RuleResult<Pick<RuleLibrary, 'turns' | 'historyWarning'>>> {
    const view = this.view;
    if (!view?.library || view.id !== id || view.busy || !this.current(view, authorized))
      return changed;
    if (
      !validQuestion(question) ||
      (question.selected !== null && !view.library.files.some((f) => f.path === question.selected))
    )
      return { ok: false, code: 'invalid', error: 'Check the question, selected rule and agent.' };
    const { target, index } = view.library;
    const busy = new AbortController();
    view.busy = busy;
    try {
      const result = await view.chat.answer({
        project: view.project,
        owner: view.owner,
        target,
        index,
        question,
        relay: this.services.relay,
        signal: busy.signal,
        current: () => this.current(view, authorized),
        checkTarget: () => this.verify(view, target, busy.signal),
      });
      if (busy.signal.aborted) return { ok: false, code: 'cancelled', error: 'Request stopped.' };
      return this.current(view, authorized) ? result : changed;
    } catch {
      return {
        ok: false,
        code: 'unavailable',
        error: 'Couldn’t reach the rule assistant. Check the project and selected account.',
      };
    } finally {
      view.busy = undefined;
    }
  }
}
