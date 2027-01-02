import { useState } from 'react';
import type { ProjectSettingsDraft } from '../../shared/assistant';
import { DEFAULT_POLL_INTERVAL_SEC, type ProjectConfig } from '../../shared/types';

function parsePollInterval(text: string) {
  const pollIntervalSec = text === '' ? DEFAULT_POLL_INTERVAL_SEC : Number(text);
  const pollError =
    Number.isInteger(pollIntervalSec) && pollIntervalSec >= 5 && pollIntervalSec <= 300
      ? ''
      : 'Enter a whole number from 5 to 300.';
  return { pollIntervalSec, pollError };
}

export function useProjectFields(initial: ProjectConfig | null, draft?: ProjectSettingsDraft) {
  const [name, setName] = useState({ value: initial?.name ?? draft?.name ?? '', suggested: false });
  const [repositoryPath, setRepositoryPath] = useState(
    initial?.repositoryPath ?? draft?.repositoryPath ?? ''
  );
  const [pollIntervalText, setPollIntervalText] = useState(
    String(initial?.pollIntervalSec ?? DEFAULT_POLL_INTERVAL_SEC)
  );
  const [promptSuggestions, setPromptSuggestions] = useState(initial?.promptSuggestions !== false);

  return {
    name: name.value,
    setName: (value: string) => setName({ value, suggested: false }),
    suggestName: (value: string) => {
      if (name.suggested || !name.value.trim()) setName({ value, suggested: true });
    },
    ...parsePollInterval(pollIntervalText),
    pollIntervalText,
    setPollIntervalText,
    promptSuggestions,
    setPromptSuggestions,
    repositoryPath,
    setRepositoryPath,
  };
}
