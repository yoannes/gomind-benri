import { Plugin } from '@tiptap/pm/state';
import { type Editor, type JSONContent, Node, type NodeConfig } from '@tiptap/react';
import { MAX_CHAT_IMAGES } from '../../shared/chat-images';

export interface DraftImage {
  id: string;
  src: string;
  number: number;
}

// Only locally inserted atoms can contain an image. Clipboard HTML never
// imports image data or file paths, and copying a chip copies its label.
const imageConfig: NodeConfig = {
  name: 'chatImage',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => ({
    id: { default: '', rendered: false },
    number: { default: 0, rendered: false },
    src: { default: '', rendered: false },
  }),
  renderText: ({ node }) => `[Image #${node.attrs.number}]`,
  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, _prev, state) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          const tr = state.tr;
          let number = 0;
          state.doc.descendants((node, pos) => {
            if (node.type.name !== 'chatImage') return;
            number++;
            if (node.attrs.number !== number) tr.setNodeAttribute(pos, 'number', number);
          });
          return tr.docChanged ? tr : null;
        },
      }),
    ];
  },
};
imageConfig.renderHTML = ({ node }) => [
  'span',
  { class: 'chat-image-chip' },
  `Image #${node.attrs.number}`,
];

export const ChatImageNode = Node.create(imageConfig);

export function draftImages(doc?: JSONContent): DraftImage[] {
  const images: DraftImage[] = [];
  function visit(node: JSONContent) {
    if (node.type === 'chatImage' && node.attrs) {
      const { id, src, number } = node.attrs;
      images.push({ id, src, number });
    }
    node.content?.forEach(visit);
  }
  if (doc) visit(doc);
  return images;
}

export function insertImages(editor: Editor, sources: string[]) {
  const existing = draftImages(editor.getJSON());
  if (existing.length + sources.length > MAX_CHAT_IMAGES) return false;
  if (editor.isActive('codeBlock')) return false;
  const nodes = sources.map((src) => ({
    type: 'chatImage',
    attrs: { id: crypto.randomUUID(), src },
  }));
  // Picking files after inspecting a chip must not replace the selected image.
  return editor.chain().focus().insertContentAt(editor.state.selection.to, nodes).run();
}

export function updateImage(editor: Editor, id: string, src?: string) {
  const { tr, doc } = editor.state;
  doc.descendants((node, pos) => {
    if (node.type.name !== 'chatImage' || node.attrs.id !== id) return;
    if (src) tr.setNodeAttribute(pos, 'src', src);
    else tr.delete(pos, pos + node.nodeSize);
  });
  if (tr.docChanged) editor.view.dispatch(tr);
  editor.commands.focus();
}
