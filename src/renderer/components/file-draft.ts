import {
  type WorkspaceFileEdit,
  type WorkspaceFileSave,
  workspaceFileLimit,
} from '../../shared/workspace-files';

type Status = 'clean' | 'edited' | 'saving' | WorkspaceFileSave['kind'];
type Track = (draft: FileDraft | undefined) => void;
type Write = (edit: WorkspaceFileEdit) => Promise<WorkspaceFileSave>;

// Only dirty documents are retained across navigation. The editor owns its
// undo stack, and typing into it needn't re-render the whole dashboard.
export class FileDraft {
  private listeners = new Set<() => void>();
  private status: Status = 'clean';
  private saved: WorkspaceFileEdit;
  private write: Write;
  private track: Track;
  text: string;

  constructor(file: WorkspaceFileEdit, track: Track, write: Write) {
    this.write = write;
    this.saved = file;
    this.text = file.text;
    this.track = track;
  }

  get path() {
    return this.saved.path;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.status;

  private update(status: Status) {
    if (this.status === status) return;
    const dirty = (value: Status) => value !== 'clean' && value !== 'saved';
    if (dirty(this.status) !== dirty(status)) {
      this.track(dirty(status) ? this : undefined);
    }
    this.status = status;
    for (const listener of this.listeners) listener();
  }

  change = (text: string) => {
    this.text = text;
    if (this.status === 'saving') return;
    if (this.status === 'unconfirmed' || this.status === 'conflict') return;
    this.update(text === this.saved.text ? 'clean' : 'edited');
  };

  async save() {
    if (!canSave(this.status)) return;
    const edit = { ...this.saved, text: this.text };
    if (
      edit.text.length > workspaceFileLimit ||
      new TextEncoder().encode(edit.text).length > workspaceFileLimit
    ) {
      this.update('invalid');
      return;
    }
    this.update('saving');
    const result = await this.write(edit);
    if (result.kind !== 'saved') {
      const reverted = result.kind === 'unavailable' && this.text === this.saved.text;
      this.update(reverted ? 'clean' : result.kind);
      return;
    }
    this.saved = { ...edit, version: result.version };
    this.update(this.text === edit.text ? 'saved' : 'edited');
  }
}

export function canSave(status: Status) {
  return status === 'edited' || status === 'unavailable';
}
