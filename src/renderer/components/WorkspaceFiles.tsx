import {
  ChevronRight,
  ChevronsDownUp,
  Folder,
  FolderGit2,
  FolderOpen,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { type KeyboardEvent, type MouseEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  treeDestination,
  type WorkspaceFileTarget,
  type WorkspaceTreeEdit,
} from '../../shared/workspace-files';
import type { WorkspaceFileTabs } from './use-file-tabs';
import { useWorkspaceFileRead } from './use-workspace-file-read';
import { WorkspaceFileIcon } from './WorkspaceFileIcon';
import { type FileMenuTarget, WorkspaceFileMenu } from './WorkspaceFileMenu';
import { buildFileTree, parentFolders } from './workspace-file-tree';
import './workspace-files.css';

interface Props {
  id: string;
  target: WorkspaceFileTarget;
  name: string;
  root: string;
  tabs: Pick<WorkspaceFileTabs, 'active' | 'revision' | 'open' | 'editTree'>;
}

type Entries = ReturnType<typeof buildFileTree>['roots'];
const changes = { M: 'Modified', A: 'Added', '?': 'Untracked', U: 'Conflict' };
const searchLimit = 250;

function revealSelection(row: HTMLButtonElement | null) {
  row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function treeNavigation(event: KeyboardEvent<HTMLDivElement>) {
  const row = event.target;
  if (!(row instanceof HTMLButtonElement)) return;
  const rows = Array.from(event.currentTarget.querySelectorAll('button'));
  const index = rows.indexOf(row);
  const expanded = row.getAttribute('aria-expanded');
  const level = Number(row.ariaLevel);
  let next = index;
  switch (event.key) {
    case 'ArrowDown':
      next++;
      break;
    case 'ArrowUp':
      next--;
      break;
    case 'ArrowLeft':
      if (expanded === 'true') row.click();
      else if (level > 1) {
        while (next > 0 && Number(rows[next].ariaLevel) >= level) next--;
      }
      break;
    case 'ArrowRight':
      if (expanded === 'false') row.click();
      else if (expanded === 'true') next++;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = rows.length - 1;
      break;
    default:
      return;
  }
  event.preventDefault();
  rows[next]?.focus();
}

interface BranchProps {
  selected: string | null;
  onOpen: WorkspaceFileTabs['open'];
  menuPath?: string;
  entries: Entries;
  level: number;
  expanded: Set<string>;
  onToggle: (path: string) => void;
  tabStop: string;
  onFocus: (path: string) => void;
}

function Branch(props: BranchProps) {
  const { entries, level, expanded } = props;
  return entries.map((entry) => (
    <div className="file-branch" key={entry.path} role="none">
      <TreeRow {...props} entry={entry} />
      {'children' in entry && expanded.has(entry.path) && (
        <div className="file-children" role="none">
          <Branch {...props} entries={entry.children} level={level + 1} />
        </div>
      )}
    </div>
  ));
}

function TreeRow({
  entry,
  level,
  selected,
  onOpen,
  expanded,
  onToggle,
  tabStop,
  onFocus,
  menuPath,
}: BranchProps & { entry: Entries[number] }) {
  const { path, name } = entry;
  const folder = 'children' in entry;
  const open = folder && expanded.has(path);
  const FolderIcon = open ? FolderOpen : Folder;
  const change = folder ? null : entry.change;
  const label = change ? `${path} · ${changes[change]}` : path;
  return (
    <button
      type="button"
      role="treeitem"
      ref={path === selected ? revealSelection : undefined}
      className="file-row"
      title={label}
      aria-label={label}
      aria-level={level}
      aria-expanded={folder ? open : undefined}
      aria-selected={folder ? undefined : path === selected}
      aria-haspopup="menu"
      data-path={path}
      data-menu={menuPath === path}
      data-changed={folder ? entry.changed : !!change}
      data-change={change}
      tabIndex={tabStop === path ? 0 : -1}
      onFocus={() => onFocus(path)}
      onClick={() => (folder ? onToggle(path) : onOpen(path))}
      onDoubleClick={folder ? undefined : () => onOpen(path, true)}
    >
      {folder ? (
        <>
          <ChevronRight size={13} className="file-chevron" aria-hidden="true" />
          <FolderIcon size={15} className="file-folder" aria-hidden="true" />
        </>
      ) : (
        <WorkspaceFileIcon path={path} />
      )}
      <span className="file-name">{name}</span>
      {folder && <span className="file-count">{entry.count}</span>}
      {change && <span className="file-change">{change}</span>}
    </button>
  );
}

function FileRows({
  entries,
  selected,
  onOpen,
  expanded,
  onToggle,
  menuPath,
}: Omit<BranchProps, 'tabStop' | 'onFocus' | 'level'>) {
  const [focus, setFocus] = useState<string | null>(null);
  const visible = focus && [...parentFolders(focus)].every((path) => expanded.has(path));
  return (
    <Branch
      entries={entries}
      selected={selected}
      onOpen={onOpen}
      expanded={expanded}
      onToggle={onToggle}
      menuPath={menuPath}
      level={1}
      tabStop={visible ? focus : entries[0].path}
      onFocus={setFocus}
    />
  );
}

export function WorkspaceFiles({ id, target, name, root, tabs }: Props) {
  const { active: selected, open: onOpen, revision } = tabs;
  const [menu, setMenu] = useState<FileMenuTarget>();
  const [copyError, setCopyError] = useState(false);
  const tree = useRef<HTMLDivElement>(null);
  const focusAfterEdit = useRef<string | null>(null);
  const { result, refresh } = useWorkspaceFileRead(
    target,
    'tree',
    window.benri.listWorkspaceFiles,
    revision
  );
  const [opened, setOpened] = useState(() => parentFolders(selected));
  const [searchFolders, setSearchFolders] = useState<Set<string> | null>(null);
  const [query, setQuery] = useState('');
  const [changesOnly, setChangesOnly] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const filter = query.trim().toLowerCase();
  const files = result?.files;
  const changed = useMemo(() => files?.filter((file) => file.change) ?? [], [files]);
  const matches = useMemo(() => {
    const candidates = changesOnly ? changed : (files ?? []);
    return filter
      ? candidates.filter((file) => file.path.toLowerCase().includes(filter))
      : candidates;
  }, [changed, changesOnly, files, filter]);
  const { roots: entries, folders } = useMemo(
    () => buildFileTree(filter ? matches.slice(0, searchLimit) : matches),
    [matches, filter]
  );
  const showMatches = filter || (changesOnly && changed.length <= searchLimit);
  const expanded = showMatches ? (searchFolders ?? folders) : opened;
  const setExpanded = showMatches ? setSearchFolders : setOpened;

  useEffect(() => {
    const path = focusAfterEdit.current;
    if (path === null || result === undefined) return;
    focusAfterEdit.current = null;
    if (document.activeElement !== document.body && !tree.current?.contains(document.activeElement))
      return;
    const row = tree.current?.querySelector<HTMLButtonElement>(`[data-path="${CSS.escape(path)}"]`);
    (row ?? tree.current?.querySelector<HTMLButtonElement>('.file-row') ?? search.current)?.focus();
  }, [result]);

  function showMenu(event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) {
    if (!result || !(event.target instanceof Element)) return;
    const row = event.target.closest<HTMLButtonElement>('.file-row');
    if (!row && event.target.closest('input, button')) return;
    event.preventDefault();
    const opener = row ?? event.currentTarget;
    const rect = opener.getBoundingClientRect();
    setCopyError(false);
    setMenu({
      path: row?.dataset.path ?? '',
      folder: !row || row.hasAttribute('aria-expanded'),
      x: 'clientX' in event ? event.clientX : rect.left + 12,
      y: 'clientY' in event ? event.clientY : rect.bottom,
      opener,
    });
  }

  function changedTree(edit: WorkspaceTreeEdit) {
    const path = treeDestination(edit);
    focusAfterEdit.current = path ?? edit.path.slice(0, Math.max(0, edit.path.lastIndexOf('/')));
    setMenu(undefined);
    if (!path) return;
    updateSearch('');
    filterChanges(false);
    setOpened((prev) => new Set([...prev, ...parentFolders(path)]));
  }

  // A file can also be opened from the working tree in Overview.
  useEffect(() => {
    if (!selected) return;
    const parents = [...parentFolders(selected)];
    setOpened((prev) =>
      parents.every((path) => prev.has(path)) ? prev : new Set([...prev, ...parents])
    );
  }, [selected]);

  function toggle(path: string) {
    const next = new Set(expanded);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setExpanded(next);
  }

  function updateSearch(value: string) {
    setQuery(value);
    setSearchFolders(null);
  }

  function filterChanges(only: boolean) {
    setChangesOnly(only);
    setSearchFolders(null);
  }

  function emptyMessage() {
    if (result === undefined) return 'Loading files…';
    if (!result) return 'Couldn’t list files. Check the checkout and refresh.';
    if (filter) return 'No matching files.';
    return changesOnly ? 'No changed files.' : 'No files to show.';
  }

  return (
    <aside className="workspace-files" aria-label="Files" id={id}>
      <header className="file-bar">
        <FolderGit2 size={16} />
        <h2 title={name}>{name}</h2>
        <button
          type="button"
          title="Collapse all folders"
          aria-label="Collapse all folders"
          disabled={!expanded.size}
          onClick={() => setExpanded(new Set())}
        >
          <ChevronsDownUp size={15} />
        </button>
        <button
          type="button"
          title="Refresh file tree"
          aria-label="Refresh file tree"
          disabled={result === undefined}
          onClick={refresh}
        >
          <RefreshCw size={14} className={result === undefined ? 'spin' : ''} />
        </button>
      </header>
      <div className="file-search">
        <Search size={14} />
        <input
          ref={search}
          type="text"
          aria-label="Search files"
          placeholder="Search files"
          value={query}
          onChange={(event) => updateSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') updateSearch('');
          }}
        />
        {query && (
          <button
            type="button"
            aria-label="Clear file search"
            onClick={() => {
              updateSearch('');
              search.current?.focus();
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>
      <div className="file-filters">
        <button type="button" aria-pressed={!changesOnly} onClick={() => filterChanges(false)}>
          All files
        </button>
        <button type="button" aria-pressed={changesOnly} onClick={() => filterChanges(true)}>
          Changes {files && <span>{changed.length}</span>}
        </button>
      </div>
      {result?.partial && (
        <p className="file-hint">Showing the first {result.files.length.toLocaleString()} files.</p>
      )}
      {copyError && (
        <p className="file-hint file-action-error" role="alert">
          Couldn’t copy the path.
        </p>
      )}
      {menu && (
        <WorkspaceFileMenu
          entry={menu}
          root={root}
          editTree={tabs.editTree}
          onChanged={changedTree}
          onCopyError={() => setCopyError(true)}
          onClose={() => setMenu(undefined)}
        />
      )}
      {filter && matches.length > searchLimit && (
        <p className="file-hint" role="status">
          Showing {searchLimit} of {matches.length.toLocaleString()} matches. Narrow your search.
        </p>
      )}
      <div
        role="tree"
        className="file-rows"
        aria-label="Workspace files"
        ref={tree}
        tabIndex={entries.length ? -1 : 0}
        onContextMenu={showMenu}
        onKeyDown={(event) => {
          if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))
            showMenu(event);
          else treeNavigation(event);
        }}
      >
        {entries.length ? (
          <FileRows
            key={JSON.stringify([filter, changesOnly])}
            entries={entries}
            selected={selected}
            expanded={expanded}
            onToggle={toggle}
            menuPath={menu?.path}
            onOpen={onOpen}
          />
        ) : (
          <p className="file-hint" role="status">
            {emptyMessage()}
          </p>
        )}
      </div>
    </aside>
  );
}
