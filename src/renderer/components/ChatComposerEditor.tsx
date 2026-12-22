import { Placeholder } from '@tiptap/extensions';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { type Editor, EditorContent, type JSONContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { type Ref, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { quoteTextToNode, serializeChatDoc, textToChatDoc } from './chat-markdown';

export interface ChatComposerHandle {
  focus: () => void;
  insertQuote: (text: string) => void;
}

interface Props {
  ref?: Ref<ChatComposerHandle>;
  value: string;
  doc?: JSONContent;
  placeholder: string;
  ariaLabel: string;
  readOnly: boolean;
  onChange: (text: string, doc: JSONContent) => void;
  onSubmit: () => void;
}

function insertQuoteBlock(editor: Editor, rawText: string) {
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

function handleShiftEnter(editor: Editor): boolean {
  if (editor.isActive('codeBlock')) return false;
  const emptyParent = editor.state.selection.$from.parent.textContent.length === 0;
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

function handleEditorKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  editor: Editor | null,
  onSubmit: () => void
): boolean {
  if (event.key !== 'Enter' || event.altKey) return false;
  if (event.isComposing || event.keyCode === 229 || view.composing) return false;
  if (event.metaKey || event.ctrlKey) return submitFromKey(event, onSubmit);
  if (event.shiftKey) {
    const handled = editor ? handleShiftEnter(editor) : false;
    if (handled) event.preventDefault();
    return handled;
  }
  if (editor?.isActive('codeBlock')) return false;
  return submitFromKey(event, onSubmit);
}

export function ChatComposerEditor({
  ref,
  value,
  doc,
  placeholder,
  ariaLabel,
  readOnly,
  onChange,
  onSubmit,
}: Props) {
  const placeholderRef = useRef(placeholder);
  placeholderRef.current = placeholder;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const editorRef = useRef<Editor | null>(null);
  const pendingFocusRef = useRef(false);
  const lastEmitted = useRef<{ text: string; doc?: JSONContent }>({ text: value, doc });

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: false,
        underline: false,
        trailingNode: false,
      }),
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
      immediatelyRender: typeof document !== 'undefined',
      editorProps: {
        attributes: {
          class: 'chat-editor-content',
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-label': ariaLabel,
          ...(readOnly ? { 'aria-readonly': 'true' } : {}),
        },
        handleKeyDown: (view, event) =>
          handleEditorKeyDown(view, event, editorRef.current, () => onSubmitRef.current()),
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
      focus: () => {
        if (editor && !editor.isDestroyed) {
          pendingFocusRef.current = false;
          editor.commands.focus();
        } else {
          pendingFocusRef.current = true;
        }
      },
      insertQuote: (text: string) => {
        if (editor && !editor.isDestroyed && editor.isEditable) insertQuoteBlock(editor, text);
      },
    }),
    [editor]
  );

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.setEditable(!readOnly, false);
    const dom = editor.view.dom;
    dom.setAttribute('aria-label', ariaLabel);
    if (readOnly) dom.setAttribute('aria-readonly', 'true');
    else dom.removeAttribute('aria-readonly');
    if (pendingFocusRef.current) {
      pendingFocusRef.current = false;
      editor.commands.focus();
    }
  }, [editor, readOnly, ariaLabel]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || !placeholder) return;
    // Re-evaluate Placeholder decoration when the prompt hint switches (e.g. queue vs message).
    editor.view.dispatch(editor.state.tr.setMeta('placeholder-refresh', true));
  }, [editor, placeholder]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (doc && doc === lastEmitted.current.doc) return;
    if (!doc && value === lastEmitted.current.text) return;
    const nextDoc = doc ?? textToChatDoc(value);
    lastEmitted.current = { text: value, doc };
    editor.commands.setContent(nextDoc, { emitUpdate: false });
  }, [editor, value, doc]);

  if (!editor || editor.isDestroyed) {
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

  return <EditorContent editor={editor} className="chat-editor" />;
}
