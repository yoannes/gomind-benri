import type { WorkspaceFile } from '../../shared/workspace-files';

interface Folder {
  path: string;
  name: string;
  count: number;
  changed: boolean;
  children: Entry[];
}

type Entry = Folder | (WorkspaceFile & { name: string });

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function sortEntries(entries: Entry[]) {
  entries.sort((a, b) => {
    const byKind = Number('children' in b) - Number('children' in a);
    return byKind || names.compare(a.name, b.name);
  });
  for (const item of entries) {
    if ('children' in item) sortEntries(item.children);
  }
}

export function buildFileTree(files: WorkspaceFile[]) {
  const roots: Entry[] = [];
  const folders = new Map<string, Folder>();
  for (const file of files) {
    const parts = file.path.split('/');
    const name = file.emptyFolder ? '' : parts.pop();
    const count = Number(!file.emptyFolder);
    let children = roots;
    let path = '';
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      let folder = folders.get(path);
      if (!folder) {
        folder = { path, name: part, count: 0, changed: false, children: [] };
        folders.set(path, folder);
        children.push(folder);
      }
      folder.count += count;
      folder.changed ||= !!file.change;
      children = folder.children;
    }
    if (name) children.push({ ...file, name });
  }
  sortEntries(roots);
  return { roots, folders: new Set(folders.keys()) };
}

export function parentFolders(path: string | null) {
  const parents = new Set<string>();
  if (!path) return parents;
  let index = path.indexOf('/');
  while (index >= 0) {
    parents.add(path.slice(0, index));
    index = path.indexOf('/', index + 1);
  }
  return parents;
}
