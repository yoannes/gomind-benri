import { describe, expect, it } from 'bun:test';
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
