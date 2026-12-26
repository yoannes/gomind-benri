export interface TeammateDraft {
  names: string[];
  text: string;
}

// Apply can run while the last username is still in the text box.
export function teammateNames(draft: TeammateDraft, login: string, existing: string[] = []) {
  const names = new Set([...draft.names, ...draft.text.split(/[,\s]+/)]);
  names.delete('');
  names.delete(login);
  for (const name of existing) names.delete(name);
  return [...names];
}
