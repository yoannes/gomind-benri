import {
  BookOpenCheck,
  Check,
  ChevronDown,
  Copy,
  FileText,
  Loader2,
  Pencil,
  Save,
  Sparkles,
} from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { isRulePath, parseRule, type RuleMatches, type RuleResult } from '../../shared/code-rules';
import type { RulesState } from './use-code-rules';
import './agent-chat.css';

const ChatText = lazy(() => import('./ChatText').then((module) => ({ default: module.ChatText })));

export function RuleMarkdown({ text }: { text: string }) {
  return (
    <div className="chat-markdown rules-markdown">
      <Suspense fallback={<span role="status">Loading Markdown…</span>}>
        <ChatText text={text} markdown />
      </Suspense>
    </div>
  );
}

function Scope({
  markdown,
  viewId,
  patterns,
}: {
  markdown: string;
  viewId: string;
  patterns: string[] | null;
}) {
  const [result, setResult] = useState<RuleResult<RuleMatches> | null>(null);
  useEffect(() => {
    let current = true;
    setResult(null);
    const timer = setTimeout(() => {
      void window.benri
        .matchCodeRule(viewId, markdown)
        .catch(
          (): RuleResult<RuleMatches> => ({
            ok: false,
            code: 'unavailable',
            error: 'File preview unavailable.',
          })
        )
        .then((next) => {
          if (current) setResult(next);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      current = false;
    };
  }, [markdown, viewId]);
  const matches = result?.ok ? result.value : null;
  return (
    <div className="rule-scope">
      <div className="rule-patterns">
        <span className="field-hint">Applies to</span>
        {patterns?.length ? (
          [...new Set(patterns)].map((pattern) => <code key={pattern}>{pattern}</code>)
        ) : (
          <code>{patterns ? 'No files' : 'All files'}</code>
        )}
      </div>
      {matches ? (
        <details>
          <summary>
            {matches.count}
            {matches.partial ? '+' : ''} matching {matches.count === 1 ? 'file' : 'files'}
            <ChevronDown size={13} />
          </summary>
          <div className="rule-matches">
            {matches.paths.map((path) => (
              <code key={path}>{path}</code>
            ))}
            {!matches.count && <span>No matches in this checkout.</span>}
            {matches.count > matches.paths.length && (
              <span>Showing the first {matches.paths.length} matches.</span>
            )}
            {matches.partial && <span>Preview covers the first 20,000 paths.</span>}
          </div>
        </details>
      ) : (
        <span className="field-hint">
          {result && !result.ok ? result.error : 'Checking files…'}
        </span>
      )}
    </div>
  );
}

function CopyDraft({ markdown }: { markdown: string }) {
  const [label, setLabel] = useState('Copy');
  return (
    <button
      type="button"
      className="btn btn-sm"
      onClick={() =>
        void navigator.clipboard.writeText(markdown).then(
          () => setLabel('Copied'),
          () => setLabel('Copy failed')
        )
      }
    >
      <Copy size={13} />
      {label}
    </button>
  );
}

function RuleHeading({
  rules,
  file,
  preview,
  toggle,
}: {
  rules: RulesState;
  file: { path: string; markdown: string };
  preview: boolean;
  toggle: () => void;
}) {
  const { draft, busy } = rules;
  const creating = draft?.original === null;
  const path = file.path;
  const pathError =
    creating && path && !isRulePath(path)
      ? 'Enter a relative .md file name, such as backend/errors.md.'
      : '';
  return (
    <>
      <div className="rule-heading">
        {creating ? (
          <label className="field">
            File name
            <input
              type="text"
              aria-label="Rule file name"
              placeholder="backend/errors.md"
              value={path}
              disabled={!!busy}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.preventDefault();
              }}
              aria-invalid={!!pathError}
              aria-describedby={pathError ? 'rule-path-error' : undefined}
              onChange={(event) => rules.change({ path: event.target.value })}
            />
          </label>
        ) : (
          <span className="rules-location">
            <FileText size={15} />
            <code>{path}</code>
          </span>
        )}
        {draft ? (
          <button type="button" className="btn btn-sm" onClick={toggle}>
            {preview ? 'Edit Markdown' : 'Preview'}
          </button>
        ) : (
          <button className="btn btn-sm" type="button" onClick={() => rules.edit(file)}>
            <Pencil size={13} />
            Edit rule
          </button>
        )}
      </div>
      {pathError && (
        <div id="rule-path-error" className="rules-error" role="alert">
          {pathError}
        </div>
      )}
    </>
  );
}
function Document({
  rules,
  file,
}: {
  rules: RulesState;
  file: { path: string; markdown: string };
}) {
  const { draft, busy } = rules;
  const [preview, setPreview] = useState(!!draft?.suggested);
  const { path, markdown } = file;
  const scope = useMemo(() => parseRule(markdown), [markdown]);
  const creating = draft?.original === null;
  return (
    <div className="rules-document">
      <RuleHeading
        rules={rules}
        file={file}
        preview={preview}
        toggle={() => setPreview(!preview)}
      />
      {rules.notice && (
        <div className="rule-saved" role="status">
          <Check size={14} />
          {rules.notice}
        </div>
      )}
      {draft?.suggested && (
        <div className="rule-proposed">
          <Sparkles size={14} />
          Assistant draft · Check the scope and sources before saving.
        </div>
      )}
      {draft && (
        <details className="rule-original" hidden={creating}>
          <summary>Current repository version</summary>
          <pre>{draft.original}</pre>
        </details>
      )}
      {scope.error ? (
        <div className="rules-error" id="scope-error" role="alert">
          {scope.error}
        </div>
      ) : (
        <Scope markdown={markdown} viewId={rules.viewId} patterns={scope.patterns} />
      )}
      {draft && !preview ? (
        <textarea
          className="rule-source"
          aria-label="Rule Markdown"
          spellCheck={false}
          aria-invalid={!!scope.error}
          aria-describedby={scope.error ? 'scope-error' : undefined}
          value={markdown}
          readOnly={!!busy}
          onChange={(event) => rules.change({ markdown: event.target.value })}
        />
      ) : (
        <div className="rule-reading">
          <RuleMarkdown text={scope.body} />
        </div>
      )}
      {rules.error && (
        <span className="rules-error" role="alert">
          {rules.error}
        </span>
      )}
      {draft && (
        <div className="rule-footer">
          <CopyDraft markdown={markdown} />
          <div className="rules-actions">
            <button type="button" className="btn" onClick={rules.cancel} disabled={!!busy}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void rules.save()}
              disabled={!!busy || !rules.dirty || !!scope.error || !isRulePath(path)}
            >
              {busy ? <Loader2 size={14} className="spin" /> : <Save size={14} />}Save rule
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function CodeRuleEditor({ rules }: { rules: RulesState }) {
  const file = rules.draft ?? rules.selected;
  if (file) return <Document key={rules.draft ? 'draft' : file.path} rules={rules} file={file} />;
  return (
    <div className="rules-empty">
      <BookOpenCheck size={28} />
      <h2>Write your first rule</h2>
      <p>
        Start with a Markdown file or ask the assistant to inspect your stack and suggest rules from
        official documentation.
      </p>
      <button type="button" className="btn" onClick={rules.openChat}>
        <Sparkles size={15} />
        Ask the assistant
      </button>
    </div>
  );
}
