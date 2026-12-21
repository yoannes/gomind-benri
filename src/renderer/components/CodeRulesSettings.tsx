import {
  BookOpenCheck,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react';
import { useState } from 'react';
import type { CodeRule, RuleLibrary } from '../../shared/code-rules';
import { CodeRuleAssistant } from './CodeRuleAssistant';
import { CodeRuleEditor } from './CodeRuleEditor';
import type { RulesState } from './use-code-rules';
import type { SettingsProps } from './use-project-settings';
import './code-rules.css';

function FileList({ rules, files }: { rules: RulesState; files: CodeRule[] }) {
  const [query, setQuery] = useState('');
  const groups = new Map<string, CodeRule[]>();
  const lookup = query.trim().toLowerCase();
  for (const file of files) {
    if (!file.path.toLowerCase().includes(lookup)) continue;
    const directory = file.path.slice(0, file.path.lastIndexOf('/') + 1);
    const group = groups.get(directory) ?? [];
    group.push(file);
    groups.set(directory, group);
  }
  const active = rules.draft
    ? rules.draft.original === null
      ? null
      : rules.draft.path
    : rules.selected?.path;
  return (
    <nav className="rules-list" aria-label="Rule files">
      <label className="rules-search">
        <Search size={14} />
        <input
          type="search"
          aria-label="Filter rule files"
          placeholder="Filter rules…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.preventDefault();
          }}
        />
      </label>
      <div className="rules-paths">
        {[...groups.entries()].map(([prefix, items]) => (
          <div key={prefix}>
            {prefix && (
              <div className="rules-folder">
                <Folder size={14} />
                {prefix.slice(0, -1)}
              </div>
            )}
            {items.map(({ path }) => (
              <button
                key={path}
                className="rules-file"
                type="button"
                title={path}
                aria-current={active === path ? 'true' : undefined}
                disabled={!!rules.busy}
                onClick={() => rules.show(path)}
              >
                <FileText size={14} />
                <span>{path.slice(prefix.length)}</span>
              </button>
            ))}
          </div>
        ))}
        {!groups.size && (
          <span className="field-hint">{files.length ? 'No matching rules' : 'No files yet'}</span>
        )}
      </div>
    </nav>
  );
}

function Toolbar({ library, rules }: { library: RuleLibrary; rules: RulesState }) {
  return (
    <div className="rules-toolbar">
      <span className="rules-location" title="Rules folder in the saved checkout">
        <FolderOpen size={16} />
        <code>{library.directory}/</code>
      </span>
      <span className="rules-branch">
        <GitBranch size={14} />
        {library.branch ?? 'Detached HEAD'}
      </span>
      <span className="field-hint">
        {library.files.length} {library.files.length === 1 ? 'file' : 'files'}
      </span>
      <div className="rules-actions">
        <button
          type="button"
          className="btn btn-icon"
          aria-label="Refresh rules"
          title="Refresh rules"
          onClick={rules.refresh}
          disabled={!!rules.busy}
        >
          <RefreshCw size={14} />
        </button>
        <button
          type="button"
          className="btn"
          onClick={rules.openChat}
          aria-pressed={rules.chat}
          disabled={!!rules.busy || rules.chat}
        >
          <Sparkles size={15} />
          Rule assistant
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => rules.edit()}
          disabled={!!rules.busy}
        >
          <Plus size={15} />
          New rule
        </button>
      </div>
    </div>
  );
}

function Library({ settings }: { settings: SettingsProps['settings'] }) {
  const { rules, initial, setSection } = settings;
  const { library, failure } = rules;
  if (!initial)
    return (
      <div className="settings-card">
        Save the project to discover Markdown rules in its checkout.
      </div>
    );
  if (failure)
    return (
      <div className="settings-card">
        <span role="alert">{failure}</span>
        <button className="btn" type="button" onClick={rules.refresh}>
          <RefreshCw size={14} />
          Retry
        </button>
      </div>
    );
  if (!library)
    return (
      <div className="rules-loading" role="status">
        <Loader2 size={16} className="spin" />
        Looking for repository rules…
      </div>
    );
  return (
    <>
      <Toolbar library={library} rules={rules} />
      <div className="rules-panel">
        <FileList rules={rules} files={library.files} />
        {rules.chat ? (
          <CodeRuleAssistant
            rules={rules}
            library={library}
            project={initial}
            manage={() => setSection('providers')}
          />
        ) : (
          <CodeRuleEditor rules={rules} />
        )}
      </div>
    </>
  );
}

export function CodeRulesSettings({ settings }: SettingsProps) {
  const { section, changed, showRelayNotice, initial } = settings;
  const stale =
    initial &&
    (showRelayNotice || changed('workspaces') || changed('workflow') || changed('providers'));
  return (
    <section data-section="codeRules" hidden={section !== 'codeRules'}>
      <p className="settings-intro">
        Markdown rules live in your repository. Each rule can target specific files with{' '}
        <code>applies-to</code> patterns.
      </p>
      {stale && (
        <p role="status" className="field-hint">
          Code Rules uses your last saved project settings.
        </p>
      )}
      <Library settings={settings} />
      {initial && (
        <details className="rules-help">
          <summary>
            <BookOpenCheck size={14} />
            Rules folder and format
          </summary>
          Benri reads <code>code-rules/</code> by default. Set <code>codeRules.directory</code> in{' '}
          <code>benri.yaml</code> for another repository folder. Patterns use paths relative to the
          repository root. Omit <code>applies-to</code> for all files or use <code>[]</code> to
          match none.
        </details>
      )}
    </section>
  );
}
