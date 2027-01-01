import { ChevronRight, FileCode2 } from 'lucide-react';
import type { SettingsProps } from './use-project-settings';

export function WorkspaceSettings({ settings }: SettingsProps) {
  const { section, setFormError, repositoryPath, setRepositoryPath, setSection } = settings;
  return (
    <section data-section="workspaces" hidden={section !== 'workspaces'}>
      <p className="settings-intro">
        Benri lists the Git worktrees for this repository on the project server.
      </p>
      <div className="settings-card">
        <div className="field">
          <label htmlFor="repository-path">Git repository on the server</label>
          <input
            id="repository-path"
            type="text"
            className="mono"
            value={repositoryPath}
            onChange={(e) => {
              setRepositoryPath(e.target.value);
              setFormError(null);
            }}
            placeholder="/home/you/git/project"
            spellCheck={false}
          />
          <span className="field-hint">
            Enter the absolute path to the checkout. Use Test connection to verify Git access.
          </span>
        </div>
      </div>
      <h2>Creating workspaces</h2>
      <div className="settings-card">
        <div className="field">
          <span>Each task workspace gets its own Git branch and worktree.</span>
          <span className="field-hint">
            Create workspaces in any task status. Set the worktree directory and branch names in
            your task workflow.
          </span>
        </div>
        <button type="button" className="settings-link" onClick={() => setSection('workflow')}>
          <FileCode2 size={15} /> Task workflow <ChevronRight size={14} />
        </button>
      </div>
    </section>
  );
}
