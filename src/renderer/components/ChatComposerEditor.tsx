import { Placeholder } from '@tiptap/extensions';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { type Editor, EditorContent, type JSONContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { type Ref, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { ChatImageNode, insertImages, updateImage } from './chat-image-node';
import { quoteTextToNode, serializeChatDoc, textToChatDoc } from './chat-markdown';

interface FocusOptions {
  ifUnclaimed?: boolean;
}

export interface ChatComposerHandle {
  focus: (options?: FocusOptions) => void;
  insertQuote: (text: string) => void;
  insertText: (text: string) => void;
  insertImages: (sources: string[]) => boolean;
  updateImage: (id: string, src?: string) => void;
}

interface Props {
  ref?: Ref<ChatComposerHandle>;
  value: string;
  doc?: JSONContent;
  placeholder: string;
  suggestion?: string;
  ariaLabel: string;
  readOnly: boolean;
  onChange: (text: string, doc: JSONContent) => void;
  onSubmit: () => void;
  onPreviewImage: (id: string) => void;
}

function liveEditor(editor: Editor | null): Editor | null {
  return editor && !editor.isDestroyed ? editor : null;
}

function mountedDom(editor: Editor): HTMLElement | null {
  try {
    return editor.view.dom;
  } catch {
    return null;
  }
}

function canRestoreFocus(dom: HTMLElement): boolean {
  if (!dom.isConnected) return false;
  const focused = document.activeElement;
  const focusElsewhere =
    focused &&
    focused !== document.body &&
    focused !== document.documentElement &&
    !dom.contains(focused);
  if (focusElsewhere) return false;
  const selection = document.getSelection();
  const hasExternalSelection =
    selection &&
    !selection.isCollapsed &&
    selection.anchorNode &&
    !dom.contains(selection.anchorNode);
  return !hasExternalSelection;
}

function focusEditor(editor: Editor, options?: FocusOptions): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const dom = mountedDom(editor);
  if (options?.ifUnclaimed && (!dom || !canRestoreFocus(dom))) return false;
  if (dom?.isConnected) {
    editor.view.focus();
    editor.commands.scrollIntoView();
    return true;
  }
  editor.commands.focus();
  return true;
}

function editorAttributes(
  ariaLabel: string,
  readOnly: boolean,
  suggestion?: string
): Record<string, string> {
  return {
    class: 'chat-editor-content',
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-label': ariaLabel,
    ...(suggestion && {
      'aria-description': `Suggested prompt. ${suggestion} Press Tab to accept.`,
    }),
    ...(readOnly ? { 'aria-readonly': 'true' } : {}),
  };
}

function insertQuoteBlock(editor: Editor, rawText: string) {
  if (editor.isDestroyed) return;
  const quoteJson = quoteTextToNode(rawText);
  if (!quoteJson) return;
  const { state } = editor;
  const { doc, schema } = state;
  const quoteNode = schema.nodeFromJSON(quoteJson);
  const trailingParagraph = schema.nodes.paragraph.create();
  const isEmpty =
    doc.childCount === 1 &&
    doc.firstChild?.type.name === 'paragraph' &&
    doc.firstChild.content.size === 0;
  const lastChild = doc.lastChild;
  const endsWithEmptyParagraph =
    !isEmpty && lastChild?.type.name === 'paragraph' && lastChild.content.size === 0;

  let insertFrom = doc.content.size;
  if (isEmpty) insertFrom = 0;
  else if (endsWithEmptyParagraph && lastChild) insertFrom = doc.content.size - lastChild.nodeSize;

  const tr = state.tr.replaceWith(insertFrom, doc.content.size, [quoteNode, trailingParagraph]);
  const cursorPos = insertFrom + quoteNode.nodeSize + 1;
  tr.setSelection(TextSelection.create(tr.doc, cursorPos)).scrollIntoView();
  editor.view.dispatch(tr);
  editor.commands.focus();
}

function insertPlainText(editor: Editor, rawText: string) {
  if (editor.isDestroyed) return;
  const text = rawText.trim();
  if (!text) return;
  const { state } = editor;
  const { $from } = state.selection;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\uFFFC');
  const needsSpace = before.length > 0 && !/\s$/.test(before);
  editor
    .chain()
    .focus()
    .insertContent(needsSpace ? ` ${text}` : text)
    .run();
}

function handleShiftEnter(editor: Editor): boolean {
  if (editor.isActive('codeBlock')) return false;
  const emptyParent = editor.state.selection.$from.parent.content.size === 0;
  if (editor.isActive('listItem')) {
    return emptyParent
      ? editor.commands.liftListItem('listItem')
      : editor.commands.splitListItem('listItem');
  }
  if (editor.isActive('blockquote') && emptyParent) {
    return editor.commands.lift('blockquote');
  }
  return editor.commands.splitBlock();
}

function submitFromKey(event: KeyboardEvent, onSubmit: () => void): boolean {
  event.preventDefault();
  if (!event.repeat) onSubmit();
  return true;
}

// The Markdown serializer omits whitespace and empty paragraphs. Those still
// count as edits, so only offer a prediction in the initial empty paragraph.
function emptyDocument(doc?: JSONContent) {
  if (!doc) return true;
  const first = doc.content?.[0];
  return doc.content?.length === 1 && first?.type === 'paragraph' && !first.content?.length;
}

function acceptSuggestion(view: EditorView, suggestion: string | undefined) {
  const { doc, tr } = view.state;
  if (
    !suggestion ||
    !view.editable ||
    view.composing ||
    doc.childCount !== 1 ||
    doc.firstChild?.type.name !== 'paragraph' ||
    doc.firstChild.content.size !== 0
  )
    return false;
  view.focus();
  view.dispatch(tr.insertText(suggestion, 1).scrollIntoView());
  return true;
}

function suggestionKey(event: KeyboardEvent) {
  return (
    (event.key === 'Tab' || event.key === 'ArrowRight') &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.repeat
  );
}

function handleEditorKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  editor: Editor | null,
  suggestion: string | undefined,
  onSubmit: () => void
): boolean {
  if (event.altKey) return false;
  if (event.isComposing || event.keyCode === 229 || view.composing) return false;
  if (suggestionKey(event)) return acceptSuggestion(view, suggestion);
  if (event.key !== 'Enter') return false;
  if (event.metaKey || event.ctrlKey) return submitFromKey(event, onSubmit);
  const active = liveEditor(editor);
  if (event.shiftKey) {
    const handled = active ? handleShiftEnter(active) : false;
    if (handled) event.preventDefault();
    return handled;
  }
  if (active?.isActive('codeBlock')) return false;
  return submitFromKey(event, onSubmit);
}

function syncEditorContent(
  editor: Editor,
  value: string,
  doc: JSONContent | undefined,
  lastEmitted: { current: { text: string; doc?: JSONContent } }
) {
  if (doc && doc === lastEmitted.current.doc) return;
  if (!doc && value === lastEmitted.current.text) return;
  const nextDoc = doc ?? textToChatDoc(value);
  lastEmitted.current = { text: value, doc };
  editor.commands.setContent(nextDoc, { emitUpdate: false });
}

export function ChatComposerEditor({
  ref,
  value,
  doc,
  placeholder,
  suggestion: predicted,
  ariaLabel,
  readOnly,
  onChange,
  onSubmit,
  onPreviewImage,
}: Props) {
  const suggestion = emptyDocument(doc) ? predicted : undefined;
  const suggestionRef = useRef(suggestion);
  suggestionRef.current = suggestion;
  const placeholderRef = useRef(placeholder);
  placeholderRef.current = placeholder;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const previewRef = useRef(onPreviewImage);
  previewRef.current = onPreviewImage;
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const editorRef = useRef<Editor | null>(null);
  const pendingFocusRef = useRef<FocusOptions | null>(null);
  const lastEmitted = useRef<{ text: string; doc?: JSONContent }>({ text: value, doc });

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: false,
        underline: false,
        trailingNode: false,
      }),
      ChatImageNode,
      Placeholder.configure({
        placeholder: () => placeholderRef.current,
      }),
    ],
    []
  );

  const editor = useEditor(
    {
      extensions,
      content: doc ?? textToChatDoc(value),
      editable: !readOnly,
      // Avoid Tiptap's render-phase 1ms destroy timer racing ahead of mount effects.
      immediatelyRender: false,
      editorProps: {
        attributes: editorAttributes(ariaLabel, readOnly, suggestion),
        handleClickOn: (view, _pos, node, nodePos) => {
          if (node.type.name !== 'chatImage') return false;
          const cursor = TextSelection.create(view.state.doc, nodePos + node.nodeSize);
          view.dispatch(view.state.tr.setSelection(cursor));
          previewRef.current(node.attrs.id);
          return true;
        },
        handleKeyDown: (view, event) =>
          handleEditorKeyDown(view, event, editorRef.current, suggestionRef.current, () =>
            onSubmitRef.current()
          ),
      },
      onUpdate: ({ editor: current }) => {
        const nextDoc = current.getJSON();
        const nextText = serializeChatDoc(nextDoc);
        lastEmitted.current = { text: nextText, doc: nextDoc };
        onChangeRef.current(nextText, nextDoc);
      },
    },
    [extensions]
  );

  editorRef.current = editor;

  useImperativeHandle(
    ref,
    () => ({
      focus: (options?: FocusOptions) => {
        const active = liveEditor(editor);
        if (active) {
          pendingFocusRef.current = null;
          focusEditor(active, options);
        } else {
          pendingFocusRef.current = options ?? {};
        }
      },
      insertQuote: (text: string) => {
        const active = liveEditor(editor);
        if (active?.isEditable) insertQuoteBlock(active, text);
      },
      insertImages: (sources) => {
        const active = liveEditor(editor);
        return !!active?.isEditable && insertImages(active, sources);
      },
      updateImage: (id, src) => {
        const active = liveEditor(editor);
        if (active?.isEditable) updateImage(active, id, src);
      },
      insertText: (text: string) => {
        const active = liveEditor(editor);
        if (active?.isEditable) insertPlainText(active, text);
      },
    }),
    [editor]
  );

  useEffect(() => {
    const active = liveEditor(editor);
    if (!active) return;
    active.setOptions({
      editable: !readOnly,
      editorProps: {
        ...active.options.editorProps,
        attributes: editorAttributes(ariaLabel, readOnly, suggestion),
      },
    });
  }, [editor, readOnly, ariaLabel, suggestion]);

  useEffect(() => {
    const active = liveEditor(editor);
    if (!active || !placeholder) return;
    // Re-evaluate Placeholder decoration when the prompt hint switches (e.g. queue vs message).
    active.view.dispatch(active.state.tr.setMeta('placeholder-refresh', true));
  }, [editor, placeholder]);

  useEffect(() => {
    const active = liveEditor(editor);
    if (!active) return;
    syncEditorContent(active, value, doc, lastEmitted);
  }, [editor, value, doc]);

  useEffect(() => {
    const active = liveEditor(editor);
    const pending = pendingFocusRef.current;
    if (!active || !pending) return;
    pendingFocusRef.current = null;
    // Defer past React StrictMode's child unmount/remount of EditorContent, which detaches and blurs the DOM.
    const frame = requestAnimationFrame(() => {
      focusEditor(active, pending);
    });
    return () => cancelAnimationFrame(frame);
  }, [editor]);

  const activeEditor = liveEditor(editor);
  if (!activeEditor) {
    return (
      <div className="chat-editor">
        <textarea
          className="chat-editor-content"
          rows={1}
          aria-label={ariaLabel}
          placeholder={placeholder}
          readOnly
          value={value}
        />
      </div>
    );
  }

  return (
    <div className="chat-editor">
      <EditorContent editor={activeEditor} />
      {suggestion && (
        <div className="chat-suggestion">
          {suggestion}{' '}
          <button
            type="button"
            tabIndex={-1}
            className="chat-suggestion-key"
            title="Accept suggestion"
            aria-label="Accept suggestion"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => acceptSuggestion(activeEditor.view, suggestion)}
          >
            <kbd>Tab</kbd>
          </button>
        </div>
      )}
    </div>
  );
}
