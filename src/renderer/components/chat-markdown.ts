import type { JSONContent } from '@tiptap/react';

type MarkEntry = NonNullable<JSONContent['marks']>[number];

export interface MessageSegment {
  type: 'quote' | 'text';
  text: string;
}

function wrapInlineCode(text: string): string {
  const runs = text.match(/`+/g);
  const longest = runs ? Math.max(...runs.map((run) => run.length)) : 0;
  const fence = '`'.repeat(longest + 1);
  const needsPadding =
    longest > 0 && (text.startsWith('`') || text.endsWith('`') || /^ | $/.test(text));
  return needsPadding ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function wrapEmphasis(text: string, delimiter: string): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!match?.[2]) return text;
  return `${match[1]}${delimiter}${match[2]}${delimiter}${match[3]}`;
}

function applyMarks(text: string, marks: MarkEntry[] | undefined): string {
  if (!marks?.length) return text;
  const hasCode = marks.some((mark) => mark.type === 'code');
  let out = hasCode ? wrapInlineCode(text) : text;
  for (const mark of marks) {
    if (mark.type === 'bold') out = wrapEmphasis(out, '**');
    else if (mark.type === 'italic') out = wrapEmphasis(out, '*');
    else if (mark.type === 'strike') out = wrapEmphasis(out, '~~');
  }
  return out;
}

function imageLabel(node: JSONContent, previous: string, next?: string) {
  const leading = previous && !/\s$/.test(previous) ? ' ' : '';
  const trailing = next && !/^[\s.,!?:;)]/.test(next) ? ' ' : '';
  return `${leading}[Image #${node.attrs?.number}]${trailing}`;
}

function serializeInline(nodes: JSONContent[] | undefined): string {
  if (!nodes?.length) return '';
  let out = '';
  for (const [index, node] of nodes.entries()) {
    if (node.type === 'hardBreak') out += '\n';
    else if (node.type === 'chatImage') {
      out += imageLabel(node, out, nodes[index + 1]?.text);
    } else if (node.type === 'text' && node.text) out += applyMarks(node.text, node.marks);
  }
  return out.replace(/[ \t]+(?=\n|$)/g, '').replace(/\n{3,}/g, '\n\n');
}

function serializeCodeBlock(node: JSONContent): string {
  const code = (node.content ?? []).map((child) => child.text ?? '').join('');
  const runs = code.match(/`+/g);
  const fenceLen = Math.max(3, runs ? Math.max(...runs.map((run) => run.length)) + 1 : 3);
  const fence = '`'.repeat(fenceLen);
  const lang = typeof node.attrs?.language === 'string' ? node.attrs.language.trim() : '';
  return `${fence}${lang}\n${code}\n${fence}`;
}

function prefixLines(text: string, firstPrefix: string, restPrefix: string): string {
  return text
    .split('\n')
    .map((line, index) => {
      const prefix = index === 0 ? firstPrefix : restPrefix;
      return line ? `${prefix}${line}` : prefix.trimEnd();
    })
    .join('\n');
}

function serializeList(node: JSONContent, ordered: boolean): string {
  const start =
    ordered && typeof node.attrs?.start === 'number' && node.attrs.start > 0
      ? Math.floor(node.attrs.start)
      : 1;
  const items = node.content ?? [];
  return items
    .map((item, index) => {
      const marker = ordered ? `${start + index}. ` : '- ';
      const body = serializeBlocks(item.content ?? []);
      return prefixLines(body, marker, ' '.repeat(marker.length));
    })
    .join('\n');
}

function serializeBlock(node: JSONContent): string {
  switch (node.type) {
    case 'paragraph':
      return serializeInline(node.content);
    case 'heading': {
      const rawLevel = typeof node.attrs?.level === 'number' ? node.attrs.level : 1;
      const level = Math.max(1, Math.min(6, Math.floor(rawLevel)));
      return `${'#'.repeat(level)} ${serializeInline(node.content)}`;
    }
    case 'codeBlock':
      return serializeCodeBlock(node);
    case 'horizontalRule':
      return '---';
    case 'blockquote':
      return prefixLines(serializeBlocks(node.content ?? [], '\n\n'), '> ', '> ');
    case 'bulletList':
      return serializeList(node, false);
    case 'orderedList':
      return serializeList(node, true);
    default:
      return node.content ? serializeBlocks(node.content) : (node.text ?? '');
  }
}

function serializeBlocks(nodes: JSONContent[], paragraphGap = '\n'): string {
  let out = '';
  let previousWasParagraph = false;
  for (const node of nodes) {
    const paragraph = node.type === 'paragraph';
    const block = serializeBlock(node);
    // Empty paragraphs share the same blank line as a Markdown block boundary.
    if (paragraph && !block.trim()) {
      previousWasParagraph = false;
      continue;
    }
    if (out) out += previousWasParagraph && paragraph ? paragraphGap : '\n\n';
    out += block;
    previousWasParagraph = paragraph;
  }
  return out;
}

/** Serialize a Tiptap/ProseMirror JSON document to Markdown suitable for sending to an agent. */
export function serializeChatDoc(doc: JSONContent | null | undefined): string {
  if (!doc?.content?.length) return '';
  return serializeBlocks(doc.content);
}

function linesToParagraphContent(lines: string[]): JSONContent[] {
  const content: JSONContent[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) content.push({ type: 'hardBreak' });
    if (lines[i]) content.push({ type: 'text', text: lines[i] });
  }
  return content;
}

/** Build a Tiptap blockquote node from selected plain text. */
export function quoteTextToNode(raw: string): JSONContent | null {
  const normalized = raw.replaceAll('\r\n', '\n').trim();
  if (!normalized) return null;
  const paragraphs = normalized.split(/\n{2,}/).map((chunk) => ({
    type: 'paragraph',
    content: linesToParagraphContent(chunk.split('\n')),
  }));
  return { type: 'blockquote', content: paragraphs };
}

function isQuoteLine(line: string): boolean {
  return line === '>' || line.startsWith('> ');
}

function readQuoteBlock(lines: string[], start: number): { text: string; next: number } {
  const quoteLines: string[] = [];
  let index = start;
  while (index < lines.length && isQuoteLine(lines[index])) {
    quoteLines.push(lines[index] === '>' ? '' : lines[index].slice(2));
    index++;
  }
  while (index < lines.length && lines[index] === '') index++;
  return { text: quoteLines.join('\n'), next: index };
}

function readTextBlock(lines: string[], start: number): { text: string; next: number } {
  const textLines: string[] = [];
  let index = start;
  while (index < lines.length && !isQuoteLine(lines[index])) {
    textLines.push(lines[index]);
    index++;
  }
  if (index < lines.length) {
    while (textLines.at(-1) === '') textLines.pop();
  }
  return { text: textLines.join('\n'), next: index };
}

/** Split Markdown quote blocks from plain text in a user message. */
export function splitMessageSegments(text: string): MessageSegment[] {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const segments: MessageSegment[] = [];
  let index = 0;
  while (index < lines.length) {
    if (isQuoteLine(lines[index])) {
      const block = readQuoteBlock(lines, index);
      segments.push({ type: 'quote', text: block.text });
      index = block.next;
    } else {
      const block = readTextBlock(lines, index);
      if (block.text || !segments.length) segments.push({ type: 'text', text: block.text });
      index = block.next;
    }
  }
  return segments;
}

function textLinesToParagraphs(text: string): JSONContent[] {
  return text.split('\n').map((line) => ({
    type: 'paragraph',
    ...(line ? { content: [{ type: 'text', text: line }] } : {}),
  }));
}

/** Convert a plain/quoted text draft into an initial Tiptap JSON document. */
export function textToChatDoc(text: string): JSONContent {
  if (!text) return { type: 'doc', content: [{ type: 'paragraph' }] };
  const segments = splitMessageSegments(text);
  const content: JSONContent[] = [];
  for (const segment of segments) {
    if (segment.type === 'quote') {
      const node = quoteTextToNode(segment.text);
      if (node) content.push(node);
    } else {
      content.push(...textLinesToParagraphs(segment.text));
    }
  }
  if (!content.length) content.push({ type: 'paragraph' });
  else if (content[content.length - 1].type === 'blockquote') content.push({ type: 'paragraph' });
  return { type: 'doc', content };
}
