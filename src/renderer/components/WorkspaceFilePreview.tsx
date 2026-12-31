import { RefreshCw, Save } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { WorkspaceFileTarget } from '../../shared/workspace-files';
import { useTheme } from '../theme';
import { canSave, FileDraft } from './file-draft';
import type { createFileModel } from './monaco-viewer';
import type { WorkspaceFileTabs } from './use-file-tabs';
import { useWorkspaceFileRead } from './use-workspace-file-read';
import { WorkspaceFileIcon } from './WorkspaceFileIcon';

interface Props extends Pick<WorkspaceFileTabs, 'createDraft' | 'discard'> {
  target: WorkspaceFileTarget;
  file: WorkspaceFileTabs['items'][number];
  active: boolean;
}

type FileModel = ReturnType<typeof createFileModel>;

function Source({ draft, active }: { draft: FileDraft; active: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const { theme } = useTheme();
  const [model, setModel] = useState<FileModel | 'failed'>();

  // Read the palette after ThemeProvider applies it in its layout effect.
  // Detach the editor before disposing the tab's model on close.
  useEffect(() => {
    if (!active || !host.current || !model || model === 'failed') return;
    try {
      return model.mount(host.current, theme);
    } catch {
      setModel('failed');
    }
  }, [active, model, theme]);

  useEffect(() => {
    let cancelled = false;
    let source: FileModel | undefined;
    void import('./monaco-viewer')
      .then(({ createFileModel }) => {
        if (cancelled) return;
        source = createFileModel(draft.path, draft.text, draft.change);
        setModel(source);
      })
      .catch(() => {
        if (!cancelled) setModel('failed');
      });
    return () => {
      cancelled = true;
      source?.dispose();
    };
  }, [draft]);

  if (model === 'failed')
    return (
      <>
        <p className="file-hint" role="status">
          The editor couldn’t load. Showing plain text.
        </p>
        <pre className="file-plain mono">{draft.text}</pre>
      </>
    );
  return (
    <>
      {!model && (
        <p className="file-hint" role="status">
          Opening editor…
        </p>
      )}
      <div className="file-source" ref={host} />
    </>
  );
}

const errors = {
  conflict: 'The file changed on the server. Copy your edits before reloading the file.',
  unconfirmed: 'Save couldn’t be confirmed. Copy your edits and reload to check the server copy.',
  invalid: 'Use UTF-8 text up to 1 MiB without null characters.',
  unavailable: 'Couldn’t save. Check the workspace, file permissions and connection.',
};

function FileLocation({ path }: { path: string }) {
  const split = path.lastIndexOf('/') + 1;
  return (
    <>
      <WorkspaceFileIcon path={path} />
      <div className="file-location" title={path}>
        <span>{path.slice(0, split).replaceAll('/', ' / ')}</span>
        <strong>{path.slice(split)}</strong>
      </div>
    </>
  );
}

function Reload({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label="Reload file"
      title="Reload file"
      disabled={disabled}
      onClick={onClick}
    >
      <RefreshCw size={14} />
    </button>
  );
}

function Editor({
  draft,
  active,
  reload,
}: {
  draft: FileDraft;
  active: boolean;
  reload: () => void;
}) {
  const status = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const error =
    status === 'conflict' ||
    status === 'unconfirmed' ||
    status === 'invalid' ||
    status === 'unavailable'
      ? errors[status]
      : null;
  return (
    <div className="file-editor">
      <header className="file-bar">
        <FileLocation path={draft.path} />
        <span className="file-save-status" role="status">
          {status === 'saving'
            ? 'Saving…'
            : status === 'saved'
              ? 'Saved'
              : status === 'clean'
                ? ''
                : 'Unsaved'}
        </span>
        <button
          type="button"
          className="file-save"
          title="Save file (⌘S / Ctrl+S)"
          aria-keyshortcuts="Meta+S Control+S"
          disabled={!canSave(status)}
          onClick={() => draft.save()}
        >
          <Save size={14} /> Save
        </button>
        <Reload disabled={status === 'saving'} onClick={reload} />
      </header>
      {error && (
        <p className="file-save-error" role="alert">
          {error}
        </p>
      )}
      <Source draft={draft} active={active} />
    </div>
  );
}

export function WorkspaceFilePreview({ target, file, active, createDraft, discard }: Props) {
  const { path } = file;
  const [restored, setRestored] = useState(file.draft);
  const read = useCallback(
    async (view: WorkspaceFileTarget) => {
      const content = await window.benri.readWorkspaceFile(view, path);
      if (content?.kind !== 'text') return content;
      return createDraft(view, { path, text: content.text, version: content.version });
    },
    [path, createDraft]
  );
  const { result: loaded, refresh } = useWorkspaceFileRead(
    target,
    'preview',
    active && !restored ? read : null
  );
  const result = restored ?? loaded;
  function reload() {
    if (!discard(path)) return;
    setRestored(undefined);
    refresh();
  }
  return (
    <div className="file-preview" hidden={!active}>
      {result instanceof FileDraft ? (
        <Editor draft={result} active={active} reload={reload} />
      ) : (
        <>
          <header className="file-bar">
            <FileLocation path={path} />
            <Reload disabled={result === undefined} onClick={reload} />
          </header>
          <p className="file-hint" role="status">
            {result === undefined
              ? 'Loading file…'
              : !result
                ? 'Couldn’t open this file. Check that it still exists, is readable and isn’t a link.'
                : {
                    'too-large': 'This file exceeds the 1 MiB editor limit.',
                    binary: 'Only UTF-8 text files can be opened.',
                    'python-required': 'Install Python 3 on the project server to open files.',
                  }[result.kind]}
          </p>
        </>
      )}
    </div>
  );
}
