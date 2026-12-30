import { ArrowLeft, BookOpen, FileText, LoaderCircle, Search } from 'lucide-react';
import { useState } from 'react';
import {
  type AssistantManualContent,
  type AssistantManualDoc,
  isSafeManualFile,
} from '../../shared/assistant';
import { ChatText } from './ChatText';

interface Props {
  docs: AssistantManualDoc[];
  activeDoc: AssistantManualContent | null;
  loading: boolean;
  onSelectDoc: (file: string) => void;
}

export function BenriAssistantManual({ docs, activeDoc, loading, onSelectDoc }: Props) {
  const [query, setQuery] = useState('');
  const [listing, setListing] = useState(!activeDoc);
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? docs.filter(
        (doc) =>
          doc.title.toLowerCase().includes(needle) ||
          doc.summary.toLowerCase().includes(needle) ||
          doc.file.toLowerCase().includes(needle)
      )
    : docs;

  if (docs.length === 0) {
    return (
      <div className="assistant-manual-empty">
        <BookOpen size={24} />
        <p>The Benri manual files could not be loaded in this build.</p>
      </div>
    );
  }

  if (listing || !activeDoc) {
    return (
      <div className="assistant-manual">
        <div className="assistant-manual-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter manual topics…"
            aria-label="Filter manual topics"
          />
        </div>
        <ul className="assistant-manual-list" aria-label="Benri manual topics">
          {filtered.map((doc) => (
            <li key={doc.file}>
              <button
                type="button"
                className={`assistant-manual-item ${activeDoc?.file === doc.file ? 'active' : ''}`}
                onClick={() => {
                  onSelectDoc(doc.file);
                  setListing(false);
                }}
              >
                <FileText size={14} aria-hidden="true" />
                <span className="assistant-manual-item-text">
                  <strong>{doc.title}</strong>
                  {doc.summary && <span>{doc.summary}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="assistant-manual">
      <div className="assistant-manual-bar">
        <button type="button" className="btn btn-sm" onClick={() => setListing(true)}>
          <ArrowLeft size={13} />
          All topics ({docs.length})
        </button>
        <span className="assistant-manual-file">{activeDoc.file}</span>
      </div>
      <div className="assistant-manual-body">
        {loading ? (
          <div className="assistant-manual-empty">
            <LoaderCircle size={18} className="spin" />
            <span>Loading guide…</span>
          </div>
        ) : (
          <div className="chat-md assistant-manual-md">
            <ChatText
              text={activeDoc.markdown}
              markdown
              onLocalLink={(href) => {
                const target = href.split('#')[0];
                if (isSafeManualFile(target)) onSelectDoc(target);
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
