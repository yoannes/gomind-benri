import { Copy, FilePlus, Files, FolderPlus, Pencil, Trash2 } from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { isWorkspaceTreeEdit, type WorkspaceTreeEdit } from '../../shared/workspace-files';
import type { WorkspaceFileTabs } from './use-file-tabs';
import './workspace-file-menu.css';

export interface FileMenuTarget {
  path: string;
  folder: boolean;
  x: number;
  y: number;
  opener: HTMLElement;
}

interface Props {
  entry: FileMenuTarget;
  root: string;
  editTree: WorkspaceFileTabs['editTree'];
  onClose: () => void;
  onChanged: (edit: WorkspaceTreeEdit) => void;
  onCopyError: () => void;
}

type Action = WorkspaceTreeEdit['kind'];
const labels = {
  'new-file': 'New File',
  'new-folder': 'New Folder',
  rename: 'Rename',
  duplicate: 'Duplicate',
  delete: 'Delete',
};

const errors = {
  invalid: 'Choose a new name without slashes. Very long and reserved names aren’t allowed.',
  exists: 'That name is already in use. Choose another name.',
  dirty: 'Save or discard your edits to the affected files first.',
  unavailable:
    'Check permissions and refresh the tree. Ignored files, private files and links cannot be changed.',
  'python-required': 'Install Python 3 on the project server to change files.',
  unconfirmed:
    'The change couldn’t be confirmed. Check the refreshed file tree before trying again.',
};

function suggestedName(action: Action, { path, folder }: FileMenuTarget) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (action === 'rename') return name;
  if (action !== 'duplicate') return '';
  const dot = folder ? -1 : name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} copy${name.slice(dot)}` : `${name} copy`;
}

function parentPath({ path, folder }: FileMenuTarget) {
  return folder ? path : path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

function request(kind: Action, entry: FileMenuTarget, name: string): WorkspaceTreeEdit {
  const { path, folder } = entry;
  if (kind === 'delete') return { kind, path, folder };
  if (kind === 'rename' || kind === 'duplicate') return { kind, path, folder, name };
  const parent = parentPath(entry);
  return { kind, path: parent ? `${parent}/${name}` : name };
}

function DialogHeading({
  action,
  entry,
  id,
}: {
  action: Action;
  entry: FileMenuTarget;
  id: string;
}) {
  const deleting = action === 'delete';
  const creating = action === 'new-file' || action === 'new-folder';
  return (
    <header className="skill-picker-head">
      <div>
        <h2 id={id}>
          {labels[action]}
          {deleting ? (entry.folder ? ' folder?' : ' file?') : ''}
        </h2>
        <p id={`${id}-detail`}>
          {creating ? 'Create in ' : ''}
          <strong>{creating ? parentPath(entry) || 'workspace root' : entry.path}</strong>
          {deleting &&
            (entry.folder
              ? ' and all its contents will be permanently deleted.'
              : ' will be permanently deleted.')}
        </p>
      </div>
    </header>
  );
}

function FileDialog({
  action,
  entry,
  editTree,
  onClose,
  onChanged,
}: Pick<Props, 'entry' | 'editTree' | 'onClose' | 'onChanged'> & { action: Action }) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<keyof typeof errors>();
  const deleting = action === 'delete';
  const creating = action === 'new-file' || action === 'new-folder';
  const locked = pending || error === 'unconfirmed';

  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    input.current?.select();
    return () => el?.close();
  }, []);

  useLayoutEffect(() => {
    if (error && !locked) input.current?.focus();
  }, [error, locked]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (locked) return;
    const name = input.current?.value ?? '';
    const edit = request(action, entry, name);
    if (name.includes('/') || !isWorkspaceTreeEdit(edit)) {
      setError('invalid');
      return;
    }
    setPending(true);
    setError(undefined);
    const result = await editTree(edit);
    setPending(false);
    if (result === 'changed') onChanged(edit);
    else setError(result);
  }

  return (
    <dialog
      className="skill-picker file-dialog"
      ref={dialog}
      aria-labelledby={id}
      aria-describedby={`${id}-detail`}
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onClose();
      }}
    >
      <form onSubmit={submit}>
        <DialogHeading action={action} entry={entry} id={id} />
        {!deleting && (
          <div className="field">
            <label htmlFor={`${id}-name`}>Name</label>
            <input
              ref={input}
              id={`${id}-name`}
              type="text"
              spellCheck={false}
              autoComplete="off"
              disabled={locked}
              defaultValue={suggestedName(action, entry)}
              aria-invalid={error === 'invalid' || error === 'exists'}
              aria-describedby={error ? `${id}-error` : undefined}
              onChange={() => setError(undefined)}
            />
          </div>
        )}
        {error && (
          <p className="file-action-error" id={`${id}-error`} role="alert">
            {errors[error]}
          </p>
        )}
        <footer className="skill-picker-foot">
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            {error === 'unconfirmed' ? 'Close' : 'Cancel'}
          </button>
          <button
            type="submit"
            className={deleting ? 'btn btn-danger' : 'btn btn-primary'}
            disabled={locked}
          >
            {pending ? 'Working…' : creating ? 'Create' : labels[action]}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

function navigate(event: KeyboardEvent<HTMLDivElement>) {
  const menu = event.currentTarget;
  const items = Array.from(menu.querySelectorAll('button'));
  if (!(event.target instanceof HTMLButtonElement)) return;
  const index = items.indexOf(event.target);
  const last = items.length - 1;
  let next = index;
  switch (event.key) {
    case 'ArrowDown':
      next = index === last ? 0 : index + 1;
      break;
    case 'ArrowUp':
      next = index <= 0 ? last : index - 1;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = last;
      break;
    case 'Tab':
      menu.hidePopover();
      return;
    default:
      return;
  }
  event.preventDefault();
  items[next].focus();
}

function menuPosition(pointer: number, size: number, limit: number) {
  if (pointer + size <= limit - 6) return Math.max(6, pointer);
  return Math.max(6, pointer - size);
}

function Menu({
  entry,
  root,
  onClose,
  onCopyError,
  onAction,
}: Pick<Props, 'entry' | 'root' | 'onClose' | 'onCopyError'> & {
  onAction: (action: Action) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const { path, x, y, opener } = entry;
  useLayoutEffect(() => {
    const el = menu.current;
    if (!el) return;
    opener.focus({ preventScroll: true });
    el.showPopover();
    const place = () => {
      el.style.left = `${menuPosition(x, el.offsetWidth, window.innerWidth)}px`;
      el.style.top = `${menuPosition(y, el.offsetHeight, window.innerHeight)}px`;
    };
    place();
    el.querySelector('button')?.focus({ preventScroll: true });
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('resize', place);
      el.hidePopover();
    };
  }, [opener, x, y]);

  function copy(value: string) {
    onClose();
    void navigator.clipboard.writeText(value).catch(onCopyError);
  }

  return (
    <div
      ref={menu}
      className="file-menu"
      popover="auto"
      role="menu"
      aria-label={path || 'Workspace root'}
      onKeyDown={navigate}
      onToggle={(event) => {
        if (event.newState === 'closed') onClose();
      }}
    >
      <button type="button" role="menuitem" onClick={() => onAction('new-file')}>
        <FilePlus size={15} /> New File
      </button>
      <button type="button" role="menuitem" onClick={() => onAction('new-folder')}>
        <FolderPlus size={15} /> New Folder
      </button>
      <hr />
      <button
        type="button"
        role="menuitem"
        onClick={() => copy(path ? `${root.replace(/\/+$/, '')}/${path}` : root)}
      >
        <Copy size={15} /> Copy Path
      </button>
      <button type="button" role="menuitem" onClick={() => copy(path || '.')}>
        <Copy size={15} /> Copy Relative Path
      </button>
      {path && (
        <>
          <button type="button" role="menuitem" onClick={() => onAction('duplicate')}>
            <Files size={15} /> Duplicate
          </button>
          <hr />
          <button type="button" role="menuitem" onClick={() => onAction('rename')}>
            <Pencil size={15} /> Rename
          </button>
          <button
            type="button"
            role="menuitem"
            className="file-menu-delete"
            onClick={() => onAction('delete')}
          >
            <Trash2 size={15} /> Delete
          </button>
        </>
      )}
    </div>
  );
}

export function WorkspaceFileMenu(props: Props) {
  const [action, setAction] = useState<Action>();
  return createPortal(
    action ? <FileDialog {...props} action={action} /> : <Menu {...props} onAction={setAction} />,
    document.body
  );
}
