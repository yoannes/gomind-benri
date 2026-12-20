import { Bot, ChevronRight, FileCode2, FolderGit2, Network, RefreshCw, Server } from 'lucide-react';
import type { SettingsProps } from './use-project-settings';

function OrcaModeFields({ settings }: SettingsProps) {
  const {
    orcaMode,
    setOrcaMode,
    orcaBinaryPath,
    setOrcaBinaryPath,
    loadOrcaEnvironments,
    orcaEnvsLoading,
    orcaEnvironment,
    setOrcaEnvironment,
    orcaEnvs,
    setFormError,
    orcaEnvsError,
  } = settings;
  return (
    <div className="settings-card">
      <fieldset className="segmented" aria-label="Orca CLI mode">
        <button
          type="button"
          aria-pressed={orcaMode === 'remote-ssh'}
          onClick={() => setOrcaMode('remote-ssh')}
        >
          <Server size={16} /> Remote over SSH
        </button>
        <button
          type="button"
          disabled={!!settings.sharedRelay}
          aria-pressed={orcaMode === 'local-environment'}
          onClick={() => setOrcaMode('local-environment')}
        >
          <Network size={16} /> Local paired environment
        </button>
      </fieldset>
      {orcaMode === 'remote-ssh' ? (
        <div className="field">
          <label htmlFor="orca-binary">Remote Orca CLI path</label>
          <input
            id="orca-binary"
            type="text"
            value={orcaBinaryPath}
            onChange={(e) => setOrcaBinaryPath(e.target.value)}
            placeholder="Auto-detect"
          />
          <span className="field-hint">
            Benri looks for <code>orca-ide</code> on Linux and <code>orca</code> on macOS.
          </span>
        </div>
      ) : (
        <div className="field">
          <div className="field-heading">
            <label htmlFor="orca-environment">Environment name</label>
            <button
              type="button"
              className="btn btn-sm"
              onClick={loadOrcaEnvironments}
              disabled={orcaEnvsLoading}
            >
              <RefreshCw size={12} className={orcaEnvsLoading ? 'spin' : ''} />
              Detect environments
            </button>
          </div>
          <input
            id="orca-environment"
            type="text"
            value={orcaEnvironment}
            onChange={(e) => setOrcaEnvironment(e.target.value)}
            placeholder="Name from orca environment list"
            required
            pattern=".*\S.*"
          />
          {orcaEnvs.length > 0 && (
            <div className="peer-list" style={{ marginTop: 4 }}>
              {orcaEnvs.map((env) => (
                <button
                  key={env.id}
                  type="button"
                  className="peer-btn"
                  aria-pressed={env.name === orcaEnvironment}
                  onClick={() => {
                    setOrcaEnvironment(env.name);
                    setFormError(null);
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600 }}>{env.name}</div>
                    {env.address && <div className="cell-sub">{env.address}</div>}
                  </div>
                  <span className="badge badge-purple">{env.id}</span>
                </button>
              ))}
            </div>
          )}
          {orcaEnvsError && (
            <span className="field-hint" style={{ color: 'var(--amber)' }}>
              {orcaEnvsError}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function SharedOrcaRoot({ settings }: SettingsProps) {
  return (
    <>
      <label htmlFor="shared-orca-root">Shared repository path</label>
      <input
        type="text"
        id="shared-orca-root"
        value={settings.orcaRepoPath}
        placeholder={settings.repositoryPath}
        onChange={(e) => {
          settings.setOrcaRepoId('');
          settings.setOrcaRepoName('');
          settings.setOrcaRepoPath(e.target.value);
        }}
      />
      <span className="field-hint">
        Set up the shared server using Repository path first. Load the project registered for the
        relay account at that same path.
      </span>
    </>
  );
}

function visibleRepos({
  orcaRepos,
  sharedRelay,
  orcaRepoPath,
  repositoryPath,
}: SettingsProps['settings']) {
  if (!sharedRelay) return orcaRepos;
  const root = (orcaRepoPath || repositoryPath).trim().replace(/\/+$/, '');
  return orcaRepos.filter((repo) => repo.path.replace(/\/+$/, '') === root);
}

function RepoFields({ settings }: SettingsProps) {
  const {
    loadOrcaRepos,
    orcaReposLoading,
    orcaRepoId,
    setOrcaRepoId,
    setOrcaRepoName,
    setOrcaRepoPath,
    name,
    setName,
    orcaRepoName,
    orcaReposError,
  } = settings;
  const availableRepos = visibleRepos(settings);
  return (
    <div className="settings-card">
      <div className="field">
        <div className="field-heading">
          <label htmlFor="orca-project">Orca project</label>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void loadOrcaRepos()}
            disabled={orcaReposLoading}
          >
            <RefreshCw size={11} className={orcaReposLoading ? 'spin' : ''} />
            Load projects
          </button>
        </div>
        {settings.sharedRelay && <SharedOrcaRoot settings={settings} />}
        <select
          id="orca-project"
          value={orcaRepoId}
          onChange={(e) => {
            const id = e.target.value;
            setOrcaRepoId(id);
            const found = availableRepos.find((r) => r.id === id);
            setOrcaRepoName(found?.displayName ?? '');
            setOrcaRepoPath(found?.path ?? '');
            if (found && !name.trim()) setName(found.displayName);
          }}
        >
          <option value="">
            {settings.sharedRelay
              ? 'Select the shared repository'
              : 'All Orca projects on this environment'}
          </option>
          {orcaRepoId && !availableRepos.some((r) => r.id === orcaRepoId) && (
            <option value={orcaRepoId}>{orcaRepoName || orcaRepoId}</option>
          )}
          {availableRepos.map((repo) => (
            <option key={repo.id} value={repo.id}>
              {repo.displayName} ({repo.path})
            </option>
          ))}
        </select>
        {orcaReposError ? (
          <span className="field-hint" style={{ color: 'var(--amber)' }}>
            {orcaReposError}
          </span>
        ) : (
          <span className="field-hint">
            {orcaReposLoading
              ? 'Loading registered projects from Orca…'
              : availableRepos.length > 0
                ? `Found ${availableRepos.length} Orca project${availableRepos.length === 1 ? '' : 's'}.`
                : 'Load projects to limit the dashboard to a single repository.'}
          </span>
        )}
      </div>
    </div>
  );
}

export function WorkspaceSettings({ settings }: SettingsProps) {
  const {
    section,
    direct,
    setDirect,
    setFormError,
    repositoryPath,
    setRepositoryPath,
    setSection,
  } = settings;
  return (
    <section data-section="workspaces" hidden={section !== 'workspaces'}>
      <p className="settings-intro">Choose how Benri finds workspaces on the project server.</p>
      <div className="settings-card">
        <fieldset className="segmented" aria-label="Workspace discovery">
          <button
            type="button"
            aria-pressed={direct}
            onClick={() => {
              setDirect(true);
              setFormError(null);
            }}
          >
            <FolderGit2 size={16} /> Repository path
          </button>
          <button
            type="button"
            aria-pressed={!direct}
            onClick={() => {
              setDirect(false);
              setFormError(null);
            }}
          >
            <Bot size={16} /> Orca projects
          </button>
        </fieldset>
        {direct && (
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
              Enter the absolute path to the checkout. Test connection checks the path and lists Git
              worktrees.
            </span>
          </div>
        )}
      </div>
      {direct ? (
        <>
          <h2>Creating workspaces</h2>
          <div className="settings-card">
            <p>
              The task workflow determines which tasks offer workspace creation. By default, if the
              checkout contains <code>orca.yaml</code>, Benri uses the Orca CLI on the server.
              Otherwise it uses Git.
            </p>
            <span className="field-hint">
              Set the provider, worktree directory and branch patterns in <code>benri.yaml</code>.
              Choose Orca projects above to monitor Orca terminals and agents.
            </span>
            <button type="button" className="settings-link" onClick={() => setSection('workflow')}>
              <FileCode2 size={15} /> Task workflow <ChevronRight size={14} />
            </button>
          </div>
        </>
      ) : (
        <>
          <h2>Orca environment</h2>
          <OrcaModeFields settings={settings} />
          <h2>Project filter</h2>
          <RepoFields settings={settings} />
        </>
      )}
    </section>
  );
}
