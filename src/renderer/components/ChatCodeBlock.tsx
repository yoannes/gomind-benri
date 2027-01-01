import { ListOrdered } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { CopyButton } from './CopyButton';
import { codeLanguage } from './chat-code-language';
import './chat-code-block.css';

const grammarOverrides = new Map([
  ['bash', { id: 'shell', label: 'Bash' }],
  ['zsh', { id: 'shell', label: 'Zsh' }],
  ['jsx', { id: 'javascript', label: 'JSX' }],
  ['tsx', { id: 'typescript', label: 'TSX' }],
  // Monaco's JSON provider needs a live editor model. Use the standalone JS grammar.
  ['json', { id: 'javascript', label: 'JSON' }],
  ['jsonc', { id: 'javascript', label: 'JSONC' }],
]);

async function loadLanguage(tag: string) {
  const { editor, languages } = await import('monaco-editor');
  const name = tag.toLowerCase();
  const language =
    grammarOverrides.get(name) ??
    languages
      .getLanguages()
      .find(
        ({ id, aliases, extensions }) =>
          id === name ||
          aliases?.some((alias) => alias.toLowerCase() === name) ||
          extensions?.includes(`.${name}`)
      );
  if (!language) return;
  const label = 'label' in language ? language.label : (language.aliases?.[0] ?? language.id);
  // tokenize is synchronous and returns plain text until the lazy grammar is ready.
  await editor.colorize('', language.id, {});
  return { tag, label, tokenize: (text: string) => editor.tokenize(text, language.id) };
}

type Language = Awaited<ReturnType<typeof loadLanguage>>;

function tokenKind(type: string, line: string, end: number) {
  const kind = type.split('.')[0];
  if (kind === 'string' && /^\s*:/.test(line.slice(end))) return 'type';
  if (type.startsWith('attribute.value')) return 'string';
  if (kind === 'identifier' && /^\s*\(/.test(line.slice(end))) return 'function';
  return kind;
}

function highlightedCode(text: string, language: Language) {
  // Keep large pastes and minified output readable without creating thousands of spans.
  if (!language || text.length > 32_768) return text;
  const lines = text.split('\n');
  if (lines.some((line) => line.length > 2048)) return text;

  try {
    const content: ReactNode[] = [];
    let offset = 0;
    let cursor = 0;
    for (const [index, tokens] of language.tokenize(text).entries()) {
      const line = lines[index];
      for (const [i, token] of tokens.entries()) {
        const end = tokens[i + 1]?.offset ?? line.length;
        const kind = tokenKind(token.type, line, end);
        if (!kind || ['white', 'identifier', 'delimiter', 'operators'].includes(kind)) continue;
        const start = offset + token.offset;
        if (cursor < start) content.push(text.slice(cursor, start));
        cursor = offset + end;
        content.push(
          <span key={start} data-token={kind}>
            {text.slice(start, cursor)}
          </span>
        );
      }
      offset += line.length + 1;
    }
    content.push(text.slice(cursor));
    return content;
  } catch {
    return text;
  }
}

export function ChatCodeBlock({ text, className }: { text: string; className?: string }) {
  const tag = codeLanguage(className, text);
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [loaded, setLoaded] = useState<Language>();
  const language = loaded?.tag === tag ? loaded : undefined;
  const content = useMemo(() => highlightedCode(text, language), [text, language]);

  useEffect(() => {
    if (!tag) return;
    let active = true;
    void loadLanguage(tag)
      .then((result) => {
        if (active) setLoaded(result);
      })
      .catch(() => {
        if (active) setLoaded(undefined);
      });
    return () => {
      active = false;
    };
  }, [tag]);

  return (
    <div className="chat-code-block">
      <div className="chat-code-bar">
        <span>{language?.label ?? (tag || 'Plain text')}</span>
        <button
          type="button"
          className="chat-icon"
          aria-label="Line numbers"
          aria-pressed={showLineNumbers}
          title={showLineNumbers ? 'Hide line numbers' : 'Show line numbers'}
          disabled={!text}
          onClick={() => setShowLineNumbers((visible) => !visible)}
        >
          <ListOrdered size={16} />
        </button>
        <CopyButton text={text} label="Copy code" />
      </div>
      <div className="chat-code-body">
        {showLineNumbers && (
          <span className="chat-code-lines" aria-hidden="true">
            {text
              .split('\n')
              .map((_, index) => index + 1)
              .join('\n')}
          </span>
        )}
        <pre>
          <code className={className}>{content}</code>
        </pre>
      </div>
    </div>
  );
}
