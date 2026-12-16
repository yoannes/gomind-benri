import { hasControlCharacters } from '../../src/shared/control-characters';
import { parseSkillListing, type RepoSkill, skillExcludeEntry } from '../../src/shared/skills';
import type { ProjectConfig } from '../../src/shared/types';
import { listOrcaRepos } from './orca';
import { execRemote, shellQuote } from './ssh';

const rootCache = new Map<
  string,
  { at: number; updatedAt: string; path: Promise<string | null> }
>();

export async function resolveProjectRoot(project: ProjectConfig): Promise<string | null> {
  const explicit = project.repositoryPath?.trim() || project.orcaRepoPath?.trim();
  if (explicit) return explicit;
  if (!project.orcaRepoId && !project.orcaRepoName) return null;

  // Startup can request the same folder for the relay, SSH probe and workflow at once.
  const cached = rootCache.get(project.id);
  if (cached && cached.updatedAt === project.updatedAt && Date.now() - cached.at < 60_000)
    return cached.path;
  const path = listOrcaRepos(project).then(({ repos }) => {
    const match =
      repos.find((repo) => repo.id === project.orcaRepoId) ??
      repos.find((repo) => repo.displayName === project.orcaRepoName);
    return match?.path?.trim() || null;
  });
  rootCache.set(project.id, { at: Date.now(), updatedAt: project.updatedAt, path });
  return path;
}

// Skill discovery and copying must use the same host as the checkout, even
// if a path with the same name happens to exist on the desktop.
export async function listProjectSkills(
  project: ProjectConfig,
  root: string
): Promise<RepoSkill[]> {
  const script = `
set -eu
cd -P ${shellQuote(root)}
for dir in .agents/skills/*; do
  [ -d "$dir" ] && [ -f "$dir/SKILL.md" ] || continue
  name=$(basename "$dir")
  printf '<<<SKILL %s>>>\\n' "$name"
  awk 'NR==1 && $0 !~ /^---\r?$/ {exit} {print} /^---\r?$/ {c++; if (c==2) exit} NR>=150 {exit}' "$dir/SKILL.md"
  printf '\\n<<<END>>>\\n'
done
`.trim();
  const res = await execRemote(project, script, 20000);
  if (!res.ok) throw new Error(res.error || 'Could not read skills from the root worktree.');
  return parseSkillListing(res.stdout);
}

export function checkoutGuard(root: string, workspace: string, branch: string | null): string {
  if ([root, workspace].some((dir) => !dir.startsWith('/') || hasControlCharacters(dir))) {
    throw new Error('The repository or workspace path is invalid.');
  }
  return `set -eu
root=${shellQuote(root)}
workspace=${shellQuote(workspace)}
common_dir() {
  cd -P "$1" && { [ -d .git ] || [ -f .git ]; } &&
    common=$(git rev-parse --git-common-dir) && cd -P "$common" && pwd -P
}
primary=$(common_dir "$root")
current=$(common_dir "$workspace")
cd -P "$workspace"
if [ "$primary" != "$current" ] || [ "$(git branch --show-current)" != ${shellQuote(branch || '')} ]; then
  echo "The workspace repository or branch changed. Refresh and try again." >&2
  exit 1
fi`;
}

/** Keep tracked skills intact. Only exclude a skill that needs copying. */
export async function copySkillIntoWorkspace(
  project: ProjectConfig,
  root: string,
  workspace: string,
  branch: string | null,
  name: string
): Promise<void> {
  const excludeEntry = skillExcludeEntry(name);
  if (!excludeEntry) throw new Error('Invalid skill name.');
  const script = `${checkoutGuard(root, workspace, branch)}
name=${shellQuote(name)}
entry=${shellQuote(excludeEntry)}
src="$root/.agents/skills/$name"
dest=".agents/skills/$name"
if [ ! -f "$src/SKILL.md" ]; then
  echo "Skill $name is missing from the root worktree." >&2
  exit 1
fi
if [ -f "$dest/SKILL.md" ]; then exit 0; fi
if [ -L .agents ] || [ -L .agents/skills ] || [ -e "$dest" ] || [ -L "$dest" ] || [ -L "$src" ]; then
  echo "Cannot safely copy $name. Check the skill directory and its links." >&2
  exit 1
fi
exclude=$(git rev-parse --git-path info/exclude)
mkdir -p "$(dirname "$exclude")"
if ! grep -Fxq "$entry" "$exclude" 2>/dev/null; then
  printf '\\n%s\\n' "$entry" >> "$exclude"
fi
mkdir -p .agents/skills
mkdir "$dest"
cp -R "$src/." "$dest"
test -f "$dest/SKILL.md"`;
  const res = await execRemote(project, script, 20000);
  if (!res.ok)
    throw new Error(res.error || 'Could not prepare the skill in the selected workspace.');
}
