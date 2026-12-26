import { useState } from 'react';
import { DEFAULT_POLL_INTERVAL_SEC, type ProjectConfig } from '../../shared/types';

function parsePollInterval(text: string) {
  const pollIntervalSec = text === '' ? DEFAULT_POLL_INTERVAL_SEC : Number(text);
  const pollError =
    Number.isInteger(pollIntervalSec) && pollIntervalSec >= 5 && pollIntervalSec <= 300
      ? ''
      : 'Enter a whole number from 5 to 300.';
  return { pollIntervalSec, pollError };
}

export function useProjectFields(initial: ProjectConfig | null) {
  const [name, setName] = useState(initial?.name ?? '');
  const [repositoryPath, setRepositoryPath] = useState(initial?.repositoryPath ?? '');
  const [pollIntervalText, setPollIntervalText] = useState(
    String(initial?.pollIntervalSec ?? DEFAULT_POLL_INTERVAL_SEC)
  );

  return {
    name,
    setName,
    ...parsePollInterval(pollIntervalText),
    pollIntervalText,
    setPollIntervalText,
    repositoryPath,
    setRepositoryPath,
  };
}
