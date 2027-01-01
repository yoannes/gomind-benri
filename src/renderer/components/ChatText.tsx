// Adapted from Bruno Delorence's Chat Panel (MIT, see THIRD_PARTY_NOTICES.md).

import { createContext, type MouseEvent, type ReactNode, useContext, useState } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { hasControlCharacters } from '../../shared/control-characters';
import { ChatCodeBlock } from './ChatCodeBlock';

function isWebUrl(value: string) {
  return (
    /^https?:\/\/[^\s/?#\\][^\s\\]*$/i.test(value) &&
    !hasControlCharacters(value) &&
    URL.canParse(value)
  );
}

function ChatLink({ href, children }: { href: string; children: ReactNode }) {
  const [failed, setFailed] = useState(false);

  async function open(event: MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    try {
      const result = await window.benri.openExternalUrl(href);
      setFailed(!result.ok);
    } catch {
      setFailed(true);
    }
  }

  return (
    <>
      <a
        href={href}
        title={href}
        onClick={open}
        onAuxClick={(event) => {
          if (event.button === 1) void open(event);
        }}
      >
        {children}
      </a>
      {failed && (
        <span className="chat-failed" role="alert">
          {' '}
          Could not open link.
        </span>
      )}
    </>
  );
}

// GFM skips inline code. Keep code literal inside blocks and existing links,
// including when a link label contains nested formatting.
const CodeContext = createContext<'inline' | 'link' | 'block'>('inline');

const LocalLinkHandler = createContext<((href: string) => void) | null>(null);

function LocalDocLink({
  href,
  children,
  onOpen,
}: {
  href: string;
  children: ReactNode;
  onOpen: (href: string) => void;
}) {
  return (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        onOpen(href);
      }}
    >
      {children}
    </a>
  );
}

// Transcript content comes from the remote host. Keep rendering inert and avoid remote media.
const markdownComponents: Components = {
  img: ({ alt }) => <span>{alt || '[Image]'}</span>,
  a: function Anchor({ href, children }) {
    const onLocalLink = useContext(LocalLinkHandler);
    return (
      <CodeContext value="link">
        {href && isWebUrl(href) ? (
          <ChatLink href={href}>{children}</ChatLink>
        ) : href && onLocalLink ? (
          <LocalDocLink href={href} onOpen={onLocalLink}>
            {children}
          </LocalDocLink>
        ) : (
          <span>{children}</span>
        )}
      </CodeContext>
    );
  },
  pre: ({ children }) => <CodeContext value="block">{children}</CodeContext>,
  code: function Code({ children, className }) {
    const context = useContext(CodeContext);
    if (context === 'block') {
      // Markdown adds one newline after nonempty blocks. Keep any intentional blank lines.
      const text = typeof children === 'string' ? children.replace(/\n$/, '') : '';
      return <ChatCodeBlock text={text} className={className} />;
    }
    return (
      <code className={className}>
        {context === 'inline' && typeof children === 'string' && isWebUrl(children) ? (
          <ChatLink href={children}>{children}</ChatLink>
        ) : (
          children
        )}
      </code>
    );
  },
  table: ({ children }) => (
    <div className="chat-table">
      <table>{children}</table>
    </div>
  ),
};

const openingBracket: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

// Keep balanced delimiters in URLs such as /wiki/Name_(topic) and IPv6 hosts.
function proseUrl(token: string) {
  let end = token.length;
  while (end && '.,!?;:'.includes(token[end - 1])) end--;
  const url = token.slice(0, end);
  const close = url[end - 1];
  const open = openingBracket[close];
  if (!open) return url;
  return url.split(close).length > url.split(open).length ? url.slice(0, -1) : url;
}

// User messages keep their literal formatting, including Markdown punctuation.
function plainText(text: string) {
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/gi)) {
    const url = proseUrl(match[0]);
    if (!isWebUrl(url)) continue;
    parts.push(
      text.slice(offset, match.index),
      <ChatLink key={match.index} href={url}>
        {url}
      </ChatLink>
    );
    offset = match.index + url.length;
  }
  parts.push(text.slice(offset));
  return parts;
}

export function ChatText({
  text,
  markdown,
  onLocalLink,
}: {
  text: string;
  markdown?: boolean;
  onLocalLink?: (href: string) => void;
}) {
  if (!markdown) return plainText(text);
  return (
    <LocalLinkHandler value={onLocalLink ?? null}>
      <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents} skipHtml>
        {text}
      </Markdown>
    </LocalLinkHandler>
  );
}
