import { LoaderCircle, Plus, X } from 'lucide-react';
import {
  type ClipboardEvent,
  type DragEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { MAX_CHAT_IMAGES } from '../../shared/chat-images';
import type { ChatComposerHandle } from './ChatComposerEditor';
import { ChatImageViewer } from './ChatImageViewer';
import { ACCEPTED_IMAGES, prepareImage } from './chat-image-data';
import type { DraftImage } from './chat-image-node';
import './chat-images.css';

async function readBatch(files: File[], signal: AbortSignal) {
  const sources: string[] = [];
  for (const file of files) {
    sources.push(await prepareImage(file));
    if (signal.aborted) return;
  }
  return sources;
}

export function useChatImages(
  input: RefObject<ChatComposerHandle | null>,
  images: DraftImage[],
  enabled: boolean,
  active: boolean,
  sending: boolean
) {
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [reading, setReading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');
  const [previewId, setPreviewId] = useState<string>();
  const preview = images.find((image) => image.id === previewId);

  useLayoutEffect(() => {
    if (!active || !enabled || sending) {
      setReading(false);
      setDragging(false);
      setPreviewId(undefined);
      setError('');
    }
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [enabled, active, sending]);

  function insert(sources: string[] | undefined, signal: AbortSignal) {
    if (signal.aborted || !sources) return;
    if (!input.current?.insertImages(sources)) {
      setError('Place the cursor in a paragraph outside a code block and try again.');
    }
  }

  const canAttach = active && enabled && !sending;
  async function attach(files: File[]) {
    if (!canAttach || pending.current || !files.length) return;
    if (files.length + images.length > MAX_CHAT_IMAGES) {
      setError(`Attach up to ${MAX_CHAT_IMAGES} images per message.`);
      return;
    }
    const request = new AbortController();
    pending.current = request;
    setReading(true);
    setError('');
    try {
      const sources = await readBatch(files, request.signal);
      insert(sources, request.signal);
    } catch (err) {
      if (!request.signal.aborted) setError(String(err).replace(/^Error: /, ''));
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setReading(false);
      }
    }
  }

  const events = {
    onPasteCapture(event: ClipboardEvent<HTMLFormElement>) {
      const files = Array.from(event.clipboardData.files);
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      void attach(files);
    },
    onDragOverCapture(event: DragEvent<HTMLFormElement>) {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = canAttach ? 'copy' : 'none';
      setDragging(canAttach);
    },
    onDragLeave(event: DragEvent<HTMLFormElement>) {
      if (
        !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
      ) {
        setDragging(false);
      }
    },
    onDropCapture(event: DragEvent<HTMLFormElement>) {
      setDragging(false);
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      event.stopPropagation();
      void attach(Array.from(event.dataTransfer.files));
    },
  };

  const controls = enabled && (
    <>
      <input
        ref={picker}
        type="file"
        hidden
        multiple
        accept={ACCEPTED_IMAGES.join(',')}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void attach(files);
        }}
      />
      <button
        type="button"
        className="chat-image-add"
        aria-label="Attach images"
        title="Attach images or paste a screenshot"
        disabled={sending || reading || images.length >= MAX_CHAT_IMAGES}
        onClick={() => picker.current?.click()}
      >
        {reading ? <LoaderCircle size={16} className="spin" /> : <Plus size={18} />}
      </button>
    </>
  );

  const tray = !!images.length && (
    <div className="chat-image-tray">
      {images.map(({ id, src, number }) => (
        <div key={id} className="chat-image-tile">
          <button
            type="button"
            className="chat-image-thumb"
            aria-label={`Preview image #${number}`}
            onClick={() => setPreviewId(id)}
          >
            <img alt="" src={src} draggable={false} />
            <span>#{number}</span>
          </button>
          <button
            type="button"
            className="chat-image-remove"
            aria-label={`Remove image #${number}`}
            onClick={() => {
              setError('');
              input.current?.updateImage(id);
            }}
          >
            <X size={13} />
          </button>
        </div>
      ))}
      {active && preview && (
        <ChatImageViewer
          key={preview.id}
          image={preview}
          onClose={() => setPreviewId(undefined)}
          onSave={(src) => {
            input.current?.updateImage(preview.id, src);
            setPreviewId(undefined);
          }}
        />
      )}
    </div>
  );
  const ready = !reading && (enabled || !images.length);
  return {
    controls,
    tray,
    events,
    dragging,
    ready,
    error,
    openPreview: setPreviewId,
    clearError: () => setError(''),
  };
}
