import { describe, expect, it } from 'bun:test';
import {
  parseSkillChoice,
  projectTargetChanged,
  skillChoiceKey,
} from '../src/renderer/workspace-preferences';
import { parseSkillListing, parseSkillMarkdown, skillExcludeEntry } from '../src/shared/skills';

describe('root worktree skills', () => {
  it('reads the skill name and description from frontmatter', () => {
    const skill = parseSkillMarkdown(
      `---
name: review
description: Coordinate test-coverage, code-review, scoped verification and release when the user invokes review to ship a task.
---
# Review
`,
      'folder'
    );
    expect(skill.name).toBe('review');
    expect(skill.summary).toContain('Coordinate test-coverage');
  });

  it('joins a folded description and keeps the directory name', () => {
    const raw = `<<<SKILL code-review>>>
---
name: other-name
description: >
  Review the branch and commit fixes.
  Stops before push.
---
<<<END>>>
<<<SKILL nope name>>>
---
name: bad
---
<<<END>>>
`;
    const skills = parseSkillListing(raw);
    expect(skills.map((skill) => skill.name)).toEqual(['code-review']);
    expect(skills[0]?.summary).toBe('Review the branch and commit fixes. Stops before push.');
  });

  it('excludes a copied skill without naming a path that git would commit', () => {
    expect(skillExcludeEntry('review')).toBe('.agents/skills/review/');
    expect(skillExcludeEntry('../review')).toBeNull();
  });
});

describe('saved skill choices', () => {
  const project = {
    id: 'p',
    name: 'Example',
    connectionType: 'ssh' as const,
    serverAddress: 'demo.test',
    repositoryPath: '/demo',
    pollIntervalSec: 10,
    createdAt: 'v1',
    updatedAt: 'v1',
    codexAccountId: 'example',
  };
  const catalog = {
    ok: true,
    root: '/demo',
    provider: 'orca' as const,
    skills: [{ name: 'review', summary: '' }],
    agents: ['codex', 'claude', 'custom'],
    error: null,
  };
  const choice = { name: 'review', agent: 'codex', runtime: 'benri', accountId: 'example' };

  it('isolates projects, connections, collections and users while allowing a rename', () => {
    const key = skillChoiceKey(project, 'tasks', 'one');
    const renamed = { ...project, name: 'Renamed', updatedAt: 'v2' };
    expect(skillChoiceKey(renamed, 'tasks', 'one')).toBe(key);
    expect(skillChoiceKey({ ...project, id: 'other' }, 'tasks', 'one')).not.toBe(key);
    expect(skillChoiceKey(project, 'other', 'one')).not.toBe(key);
    expect(skillChoiceKey(project, 'tasks', 'two')).not.toBe(key);
    expect(projectTargetChanged(project, renamed)).toBe(false);
    expect(projectTargetChanged(project, { ...project, sshUser: 'other' })).toBe(true);
    expect(projectTargetChanged(project, { ...project, serverAddress: 'other.test' })).toBe(true);
    expect(projectTargetChanged(project, { ...project, repositoryPath: '/other' })).toBe(true);
  });

  it('only restores available choices and discards task-specific data', () => {
    expect(parseSkillChoice({ ...choice, arguments: 'OLD-1' }, project, catalog)).toEqual(choice);
    for (const invalid of [
      null,
      {},
      { ...choice, name: 'removed' },
      { ...choice, agent: 'removed' },
      { ...choice, runtime: 'unknown' },
      { ...choice, accountId: 'another-account' },
      { ...choice, agent: 'claude' },
      { ...choice, runtime: 'orca' },
    ]) {
      expect(parseSkillChoice(invalid, project, catalog)).toBeNull();
    }
  });

  it('only restores Orca agents in an Orca workspace', () => {
    const orca = { name: 'review', agent: 'custom', runtime: 'orca' };
    expect(parseSkillChoice(orca, project, catalog)).toEqual(orca);
    expect(parseSkillChoice(orca, project, { ...catalog, provider: 'git' })).toBeNull();
    expect(parseSkillChoice({ ...orca, runtime: 'benri' }, project, catalog)).toBeNull();
  });
});
