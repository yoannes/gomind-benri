import YAML from 'yaml';
import { hasControlCharacters } from './control-characters';
import type { TaskChatTurn } from './task-chat';
import type { ProviderKind } from './types';

const defaultRuleDirectory = 'code-rules';
export const maxRuleBytes = 128 * 1024;

export interface CodeRule {
  path: string;
  markdown: string;
}

export interface RuleLibrary {
  directory: string;
  branch: string | null;
  files: CodeRule[];
  turns: TaskChatTurn[];
  historyWarning?: string;
}

export interface RuleQuestion {
  provider: ProviderKind;
  message: string;
  selected: string | null;
}

export type RuleResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'invalid' | 'changed' | 'conflict' | 'unconfirmed' | 'unavailable' | 'cancelled';
      error: string;
    };

export interface RuleMatches {
  paths: string[];
  count: number;
  partial: boolean;
}

// Paths are always relative to a verified checkout. Exclude hidden directories
// (especially .git) and agent instructions even inside a custom rules tree.
function validPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512 || hasControlCharacters(value)) return false;
  const parts = value.split('/');
  return (
    parts.length <= 16 &&
    parts.every(
      (part) =>
        /^[\p{L}\p{N}_][\p{L}\p{N}\p{M} ._+@()'-]{0,179}$/u.test(part) &&
        !/[. ]$/.test(part) &&
        !/^(?:AGENTS|CLAUDE|GEMINI)\.md$/i.test(part)
    )
  );
}

export function isRulePath(value: unknown): value is string {
  return validPath(value) && value.endsWith('.md');
}

// Independent of the optional GoMind task mapping.
export function ruleDirectory(yaml: string | null): string {
  if (!yaml?.trim()) return defaultRuleDirectory;
  const root: unknown = YAML.parse(yaml, { maxAliasCount: 0 });
  if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('Invalid YAML');
  if ('version' in root && Number(root.version) !== 1) throw new Error('Unsupported version');
  if (!('codeRules' in root)) return defaultRuleDirectory;
  const section = root.codeRules;
  if (!section || typeof section !== 'object' || Array.isArray(section))
    throw new Error('Invalid codeRules');
  if (!('directory' in section)) return defaultRuleDirectory;
  const directory =
    typeof section.directory === 'string'
      ? section.directory.replace(/^\.\//, '').replace(/\/$/, '')
      : null;
  if (!validPath(directory)) throw new Error('Invalid rules directory');
  return directory;
}

function validGlob(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 320 ||
    hasControlCharacters(value)
  )
    return false;
  if (
    value.includes('\\') ||
    value.split('/').some((part) => !part || part === '..' || part === '.')
  )
    return false;
  // Bound brace expansion and reject unclosed alternatives and character sets.
  const plain = value.replace(/\[[^\]\n]+\]/g, '').replace(/\{[^{}]*,[^{}]*\}/g, '');
  return (
    !/[[\]{}]/.test(plain) &&
    !/[?*+@!]\(/.test(value) &&
    value.split('{').length <= 3 &&
    value.split(',').length <= 16
  );
}

export interface RuleScope {
  /** Absent scope covers every path. An explicit empty list covers none. */
  patterns: string[] | null;
  body: string;
  error: string | null;
}

export function parseRule(input: string): RuleScope {
  const markdown = input.replace(/^\uFEFF/, '');
  const invalid = (error: string) => ({ patterns: null, body: markdown, error });
  if (!markdown.trim() || markdown.includes('\0')) return invalid('Enter a Markdown rule.');
  if (!/^---[ \t]*\r?\n/.test(markdown)) return { patterns: null, body: markdown, error: null };
  const match = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$(?:\n|$)/m.exec(markdown);
  if (!match) return invalid('Close the YAML frontmatter with a second --- line.');
  const body = markdown.slice(match[0].length);
  if (!body.trim()) return invalid('Add the rule below the YAML frontmatter.');
  try {
    const data: unknown = YAML.parse(match[1], { maxAliasCount: 0 });
    if (!data || typeof data !== 'object' || Array.isArray(data))
      return invalid('Use a YAML mapping in the frontmatter.');
    if (!('applies-to' in data)) return { patterns: null, body, error: null };
    const patterns = data['applies-to'];
    if (!Array.isArray(patterns) || patterns.length > 128 || !patterns.every(validGlob))
      return invalid(
        'Use a list of repository-relative globs in applies-to, or [] for no matches.'
      );
    return { patterns, body, error: null };
  } catch {
    return invalid('Check the YAML frontmatter. Quote globs that start with *.');
  }
}

type RuleProposal = CodeRule & { error: string | null };

// A separate fence lets examples inside Markdown use normal triple backticks.
// Parse on display so older conversations never authorize a file write.
export function ruleProposals(reply: string) {
  const proposals: RuleProposal[] = [];
  const summary = reply.replace(
    /^~~~rule[ \t]+([^\r\n]+)\r?\n([\s\S]*?)^~~~[ \t]*\r?$/gm,
    (_, name: string, markdown: string) => {
      const path = name.trim();
      const { patterns, body, error } = parseRule(markdown);
      let issue = error;
      if (!isRulePath(path)) issue = 'Use a relative Markdown path inside the rules folder.';
      else if (!issue && !patterns?.length)
        issue = 'Ask the assistant for explicit applies-to globs.';
      else if (!issue && !/https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/|[)\s]|$)/i.test(body))
        issue = 'Ask the assistant to include official documentation links in this rule.';
      proposals.push({ path, markdown, error: issue });
      return '';
    }
  );
  return { summary: summary.trim(), proposals };
}
