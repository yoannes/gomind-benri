import { editor, Uri } from 'monaco-editor';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker';
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker.js?worker';
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker.js?worker';
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker.js?worker';
import TypeScriptWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker.js?worker';
import type { Theme } from '../../shared/themes';

function getWorker(_workerId: string, label: string) {
  if (label === 'typescript' || label === 'javascript') return new TypeScriptWorker();
  if (label === 'json') return new JsonWorker();
  if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker();
  if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker();
  return new EditorWorker();
}

function createEditor(host: HTMLElement, model: editor.ITextModel, theme: Theme) {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string) => styles.getPropertyValue(name).trim();
  const palette = `workspace-${theme.id}`;
  editor.defineTheme(palette, {
    base: theme.scheme === 'dark' ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': token('--bg-canvas'),
      'editor.foreground': token('--text-primary'),
      'editorLineNumber.foreground': token('--text-muted'),
      'editorLineNumber.activeForeground': token('--text-primary'),
      'editor.lineHighlightBackground': token('--bg-card'),
      'editorWidget.background': token('--bg-surface'),
      'editorWidget.border': token('--border'),
      focusBorder: token('--accent'),
    },
  });
  return editor.create(host, {
    model,
    theme: palette,
    ariaLabel: `Edit ${model.uri.path.slice(1)}`,
    automaticLayout: true,
    fontFamily: token('--font-mono'),
    fontSize: 13,
    lineHeight: 21,
    wordWrap: 'on',
    wrappingIndent: 'indent',
    padding: { top: 12, bottom: 12 },
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderValidationDecorations: 'off',
    links: false,
    stickyScroll: { enabled: false },
    overviewRulerLanes: 0,
    lineNumbersMinChars: 3,
  });
}

export function createFileModel(path: string, text: string, onChange: (value: string) => void) {
  globalThis.MonacoEnvironment = { getWorker };
  // Each tab owns its undo history. Only the visible tab needs a DOM editor.
  const model = editor.createModel(
    text,
    undefined,
    Uri.from({ scheme: 'inmemory', path: `/${path}` })
  );
  let state: editor.ICodeEditorViewState | null = null;
  // Keep the file's BOM and the model's line endings on round trips.
  const changes = model.onDidChangeContent(() =>
    onChange(model.getValue(editor.EndOfLinePreference.TextDefined, true))
  );
  return {
    mount(host: HTMLElement, theme: Theme) {
      const view = createEditor(host, model, theme);
      if (state) view.restoreViewState(state);
      return () => {
        state = view.saveViewState();
        view.dispose();
      };
    },
    dispose() {
      changes.dispose();
      model.dispose();
    },
  };
}
