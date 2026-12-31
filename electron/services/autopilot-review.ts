import { createHash } from 'node:crypto';
import type {
  AutopilotCodeReviewStep,
  AutopilotDependencyTarget,
} from '../../src/shared/autopilot';
import type { AutopilotModelSettings } from '../../src/shared/autopilot-model';
import { parseRule, ruleDirectory } from '../../src/shared/code-rules';
import type { ProjectConfig, ProviderKind, WorkspaceInfo } from '../../src/shared/types';
import { readRuleFiles } from './code-rule-files';

export type PlanStep =
  | { stepType: 'depend_on'; skill: string; dependsOn: AutopilotDependencyTarget[] }
  | (AutopilotModelSettings & {
      stepType: 'skill';
      harness: ProviderKind;
      skill: string;
      arguments: string;
      expectedOutput?: string;
      evaluatorHarness: ProviderKind;
      evaluatorSettings?: AutopilotModelSettings;
    })
  | ({ stepType: 'code_review' } & Omit<AutopilotCodeReviewStep, 'type'>);

export interface ReviewScope {
  branch: string;
  taskId?: string;
  directory: string;
  rules: Array<{ path: string; digest: string; patterns: string[] | null }>;
}

export interface RecoveryPlan {
  harness: ProviderKind;
  settings?: AutopilotModelSettings;
  maxAttempts: number;
}

// Parse frontmatter with the same parser as Settings. The detached worker
// verifies the inventory and hashes against the commit it actually reviews.
export async function reviewScope(
  project: ProjectConfig,
  repoRoot: string,
  workspace: WorkspaceInfo,
  yaml: string | null
): Promise<ReviewScope> {
  if (!workspace.branch) throw new Error('Check out a branch to run Code review.');
  const directory = ruleDirectory(yaml);
  const result = await readRuleFiles(
    project,
    {
      root: workspace.path,
      repoRoot,
      branch: workspace.branch,
      directory,
    },
    new AbortController().signal
  );
  if (!result.ok) throw new Error(result.error);
  const rules = result.value.files.map(({ path, markdown }) => {
    const { patterns, error } = parseRule(markdown);
    if (error) throw new Error(`Check ${directory}/${path}. ${error}`);
    return { path, patterns, digest: createHash('sha256').update(markdown).digest('hex') };
  });
  if (!rules.length)
    throw new Error(
      `Add Markdown rules in ${directory}/ on the selected branch before running Code review.`
    );
  return { branch: workspace.branch, directory, rules };
}
