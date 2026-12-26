import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type {
  SharedConnection,
  SharedDiscovery,
  SharedSetupResult,
} from '../../shared/shared-relay';
import type { ProjectConfig, ProjectInput } from '../../shared/types';
import type { useProjectFields } from './project-settings-fields';
import { type TeammateDraft, teammateNames } from './teammate-draft';

type Fields = ReturnType<typeof useProjectFields>;
type Discovery = SharedDiscovery & { connection: SharedConnection };

export function useSharedOnboarding(
  initial: ProjectConfig | null,
  fields: Fields,
  connection: SharedConnection
) {
  const [sharedRelay, setSharedRelay] = useState(initial?.sharedRelay);
  const [invites, setInvites] = useState<{ scope: string; draft: TeammateDraft } | null>(null);
  const [discovery, setDiscovery] = useState<Discovery | null>(null);
  const [searching, setSearching] = useState(false);
  const [requested, setRequested] = useState(false);
  const [manual, setManual] = useState(false);
  const [failure, setFailure] = useState<Extract<SharedSetupResult, { ok: false }> | null>(null);
  const request = useRef(0);
  const connectionKey = JSON.stringify(connection);
  const enabled = !!sharedRelay;
  const { setRepositoryPath } = fields;
  const previous = useRef(connectionKey);

  useLayoutEffect(() => {
    request.current++;
    setDiscovery(null);
    setFailure(null);
    setSearching(false);
    setManual(false);
    setInvites(null);
    if (enabled && connectionKey !== previous.current) {
      setRepositoryPath('');
    }
    previous.current = connectionKey;
    return () => {
      request.current++;
    };
  }, [connectionKey, enabled, setRepositoryPath]);

  useEffect(() => {
    if (!enabled || initial?.sharedRelay) return;
    let canceled = false;
    void window.benri
      .localGitIdentity()
      .then((identity) => {
        if (!canceled && identity)
          setSharedRelay((profile) =>
            profile && !profile.gitName && !profile.gitEmail ? { ...profile, ...identity } : profile
          );
      })
      .catch(() => {
        /* The editable Git fields remain available. */
      });
    return () => {
      canceled = true;
    };
  }, [enabled, initial?.sharedRelay]);

  const search = useEffectEvent(async () => {
    if (!enabled || !connection.serverAddress) return;
    const id = ++request.current;
    setSearching(true);
    setFailure(null);
    try {
      const result = await window.benri.discoverSharedProjects(connection);
      if (request.current === id) setDiscovery({ ...result, connection });
    } catch {
      if (request.current === id)
        setDiscovery({
          ok: false,
          connection,
          error: 'Could not check this SSH server. Try again.',
        });
    } finally {
      if (request.current === id) setSearching(false);
    }
  });
  useEffect(() => {
    if (!requested) return;
    setRequested(false);
    void search();
  }, [requested]);

  const root = fields.repositoryPath.trim().replace(/\/+$/, '');
  const options = discovery?.ok ? discovery.repositories : [];
  const selected = options.find((option) => option.path === root);
  const joining = !!discovery?.ok && !discovery.canManage;
  const scope =
    discovery?.ok && discovery.canManage
      ? JSON.stringify([discovery.host.uid, discovery.host.login, root])
      : '';
  // Setup merges new invitations with the current grants on the server. Never replay a
  // previously displayed list, which could restore access revoked by another desktop.
  const teammates = invites?.scope === scope ? invites.draft : { names: [], text: '' };
  const noAccess = joining && !options.length;
  const showPath =
    !joining &&
    (manual || (!selected && (!!root || (!!discovery && !options.length) || !!failure)));

  function choose(path: string) {
    const repo = options.find((option) => option.path === path);
    if (
      repo &&
      (!fields.name.trim() ||
        fields.name === connection.serverAddress ||
        fields.name === selected?.name)
    )
      fields.setName(repo.name);
    setManual(!repo);
    setRepositoryPath(path);
    setInvites(null);
    setFailure(null);
  }

  function showList() {
    setManual(false);
    if (!selected) {
      setRepositoryPath('');
    }
  }

  function toggle(on: boolean) {
    setSharedRelay(
      on
        ? (initial?.sharedRelay ?? { gitName: '', gitEmail: '', editor: '', timezone: '' })
        : undefined
    );
    if (on && !initial?.sharedRelay) {
      setRequested(true);
    }
  }

  async function prepare(input: ProjectInput) {
    if (!input.sharedRelay) return null;
    setFailure(null);
    if (!discovery?.ok) {
      setFailure({ ok: false, error: 'Find projects to verify the host account before sharing.' });
      return null;
    }
    const profile = { ...input.sharedRelay, host: discovery.host };
    const result = await window.benri.prepareSharedProject({
      connection,
      profile,
      repository: input.repositoryPath || '',
      teammates: joining ? [] : teammateNames(teammates, discovery.host.login),
      action: joining ? 'join' : 'setup',
    });
    if (result.ok) return profile;
    setFailure(result);
    if (result.code !== 'members')
      requestAnimationFrame(() => document.getElementById('shared-error')?.focus());
    return null;
  }

  return {
    sharedRelay,
    setSharedRelay,
    teammates,
    setTeammates: (draft: TeammateDraft) => {
      setInvites({ scope, draft });
      setFailure(null);
    },
    discovery,
    options,
    selected,
    joining,
    searching,
    discover: () => setRequested(true),
    noAccess,
    canEnterPath: !joining,
    missingGrant: joining && !selected,
    showList,
    showPath,
    setManual,
    choose,
    toggle,
    prepare,
    failure,
    clearFailure: () => setFailure(null),
  };
}
