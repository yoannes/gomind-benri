import { useEffect, useEffectEvent, useState } from 'react';
import type { SharedConnection, SharedHost } from '../../shared/shared-relay';
import { TeammateInput } from './TeammateInput';
import type { TeammateDraft } from './teammate-draft';

interface Props {
  connection: SharedConnection;
  host: SharedHost;
  repository?: string;
  invitations: TeammateDraft;
  onChange: (value: TeammateDraft) => void;
  invalid: boolean;
}

function hint(repository: string | undefined, teammates: string[] | null | undefined) {
  if (!repository) return 'Add existing Linux users you trust.';
  if (teammates === undefined) return 'Loading teammates from this project…';
  if (teammates === null)
    return 'Could not load teammates. Click Refresh to try again. Existing access stays in place.';
  if (!teammates.length) return 'Only you have access. Add existing Linux users you trust.';
  const count = teammates.length === 1 ? '1 teammate has' : `${teammates.length} teammates have`;
  return `${count} access. To remove someone, save and reopen Team access.`;
}

export function SharedTeammates({
  connection,
  host,
  repository,
  invitations,
  onChange,
  invalid,
}: Props) {
  const [teammates, setTeammates] = useState<string[] | null>();
  const receive = useEffectEvent((existing: string[] | null) => {
    setTeammates(existing);
    if (!existing?.length) return;
    // A username added during the lookup may already have a grant.
    const names = invitations.names.filter((name) => !existing.includes(name));
    if (names.length !== invitations.names.length) onChange({ ...invitations, names });
  });

  useEffect(() => {
    if (!repository) return;
    const id = crypto.randomUUID();
    let pending = true;
    void window.benri
      .readSharedTeammates(id, connection, host, repository)
      .catch(() => null)
      .then((names) => {
        if (pending) receive(names);
        pending = false;
      });
    return () => {
      if (!pending) return;
      pending = false;
      window.benri.cancelSharedTeammates(id);
    };
  }, [connection, host, repository]);

  return (
    <div className="field">
      <label htmlFor="shared-members">Teammates</label>
      <TeammateInput
        login={host.login}
        existing={teammates ?? []}
        draft={invitations}
        onChange={onChange}
        errorId={invalid ? 'shared-error' : undefined}
      />
      <span className="field-hint" id="shared-members-hint" role="status">
        Hosted by <strong>{host.login}</strong>. {hint(repository, teammates)}
      </span>
    </div>
  );
}
