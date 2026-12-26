import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import type { SharedDiscovery } from '../../shared/shared-relay';

interface Props {
  result: 'pending' | SharedDiscovery;
  disabled: boolean;
  onReview: (discovery: Extract<SharedDiscovery, { ok: true }>, path: string) => void;
}

export function SharedProjectInvitations({ result, disabled, onReview }: Props) {
  const [selection, setSelection] = useState('');
  if (result === 'pending')
    return <span className="field-hint">Checking for shared projects…</span>;
  if (!result.ok)
    return <span className="field-hint">Shared projects unavailable. {result.error}</span>;
  if (result.canManage) return null;

  const projects = result.repositories.filter((repo) => repo.source === 'shared');
  if (!projects.length)
    return (
      <span className="field-hint">
        No projects shared with this SSH login. Ask the host to add your username, then test again.
      </span>
    );
  const single = projects.length === 1 ? projects[0] : null;
  const path = single?.path ?? selection;
  return (
    <div className="project-invitations">
      <div className="field">
        <span>
          <strong>
            {single ? '1 shared project' : `${projects.length} shared projects`} available
          </strong>
          {' · '}Hosted by {result.host.login}
        </span>
        {single ? (
          <span>
            {single.name} · {single.path}
          </span>
        ) : (
          <select
            aria-label="Available shared projects"
            value={selection}
            onChange={(event) => setSelection(event.target.value)}
            disabled={disabled}
          >
            <option value="" disabled>
              Select a project
            </option>
            {projects.map((repo) => (
              <option key={repo.path} value={repo.path}>
                {repo.name} · {repo.path}
              </option>
            ))}
          </select>
        )}
      </div>
      <button
        type="button"
        className="btn btn-sm"
        disabled={disabled || !path}
        onClick={() => onReview(result, path)}
      >
        Review &amp; join <ChevronRight size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
