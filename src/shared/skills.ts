import { hasControlCharacters } from './control-characters';
import type { SkillSelection } from './types';

export interface RepoSkill {
  /** Directory name under `.agents/skills`. */
  name: string;
  summary: string;
}

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isSkillName(value: string): boolean {
  return typeof value === 'string' && value.length <= 255 && SKILL_NAME.test(value);
}

export function validSkillArguments(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !hasControlCharacters(value);
}

export function skillPrompt(skill: Pick<SkillSelection, 'name' | 'arguments'>): string {
  const invocation = [skill.name, skill.arguments.trim()].filter(Boolean).join(' ');
  return `Follow .agents/skills/${skill.name}/SKILL.md in this workspace.\n\n${invocation}`;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function inlineDescription(value: string): string {
  const rest = value.trim();
  return ['>', '|', '>-', '|-'].includes(rest) ? '' : unquote(rest);
}

/** Name and description from a skill's SKILL.md. The directory name wins when frontmatter has no name. */
export function parseSkillMarkdown(markdown: string, fallbackName: string): RepoSkill {
  const front = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const body = front?.[1] ?? '';
  let name = fallbackName;
  const description: string[] = [];
  let readingDescription = false;
  for (const line of body.split(/\r?\n/)) {
    const named = line.match(/^name:\s*(.*)$/);
    if (named && !readingDescription) {
      name = unquote(named[1]) || fallbackName;
      continue;
    }
    const described = line.match(/^description:\s*(.*)$/);
    if (described) {
      readingDescription = true;
      description.push(inlineDescription(described[1]));
      continue;
    }
    readingDescription = readingDescription && /^\s+\S/.test(line);
    if (readingDescription) description.push(line.trim());
  }
  const skillName = isSkillName(name) ? name : fallbackName;
  return {
    name: skillName,
    summary: description.join(' ').replace(/\s+/g, ' ').trim(),
  };
}

/** Parse the `<<<SKILL name>>>` blocks produced by the root-worktree listing. */
export function parseSkillListing(raw: string): RepoSkill[] {
  const skills: RepoSkill[] = [];
  const pattern = /<<<SKILL ([^>\n]+)>>>\n([\s\S]*?)<<<END>>>/g;
  for (const match of raw.matchAll(pattern)) {
    const folder = match[1].trim();
    if (!isSkillName(folder)) continue;
    const block = match[2].trim();
    const markdown = block.startsWith('---')
      ? block.endsWith('---')
        ? `${block}\n`
        : `${block}\n---\n`
      : `---\n${block}\n---\n`;
    const skill = parseSkillMarkdown(markdown, folder);
    skills.push({ name: folder, summary: skill.summary });
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return skills;
}

/** Local git exclude entry so a copied skill stays untracked and is not pushed. */
export function skillExcludeEntry(name: string): string | null {
  if (!isSkillName(name)) return null;
  return `.agents/skills/${name}/`;
}
