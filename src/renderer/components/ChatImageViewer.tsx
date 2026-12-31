import { Check, Copy, Download, Maximize, PencilLine, Undo2, X, ZoomIn } from 'lucide-react';
import { type PointerEvent, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { encodeImage } from './chat-image-data';
import type { DraftImage } from './chat-image-node';

interface Point {
  x: number;
  y: number;
}

interface Mark {
  start: Point;
  end: Point;
}

function point(event: PointerEvent<HTMLCanvasElement>) {
  const canvas = event.currentTarget;
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) * canvas.width) / rect.width,
    y: ((event.clientY - rect.top) * canvas.height) / rect.height,
  };
}

function draw(canvas: HTMLCanvasElement, image: HTMLImageElement, marks: Mark[]) {
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(image, 0, 0);
  ctx.strokeStyle = '#f12d24';
  ctx.lineWidth = Math.max(2, Math.round(Math.max(canvas.width, canvas.height) / 480));
  for (const { start, end } of marks) {
    ctx.strokeRect(start.x, start.y, end.x - start.x, end.y - start.y);
  }
}

export function ChatImageViewer({
  image,
  onSave,
  onClose,
}: {
  image: DraftImage;
  onSave: (src: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [source, setSource] = useState<HTMLImageElement>();
  const [zoom, setZoom] = useState(false);
  const [annotating, setAnnotating] = useState(false);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [drawing, setDrawing] = useState<Mark>();
  const [notice, setNotice] = useState('');
  const label = `Image #${image.number}`;

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => modal?.close();
  }, []);

  useEffect(() => {
    const original = new Image();
    original.onload = () => setSource(original);
    original.onerror = () => setNotice('Unable to open this image.');
    original.src = image.src;
    return () => {
      original.onload = null;
      original.onerror = null;
    };
  }, [image.src]);

  useEffect(() => {
    if (canvas.current && source) {
      draw(canvas.current, source, drawing ? [...marks, drawing] : marks);
    }
  }, [source, marks, drawing]);

  function start(event: PointerEvent<HTMLCanvasElement>) {
    if (!annotating || event.button !== 0 || !event.isPrimary) return;
    const start = point(event);
    event.currentTarget.setPointerCapture(event.pointerId);
    setNotice('');
    setDrawing({ start, end: start });
  }

  function finish(event: PointerEvent<HTMLCanvasElement>) {
    if (!drawing || !event.isPrimary) return;
    const end = point(event);
    const { start } = drawing;
    if (Math.abs(end.x - start.x) > 2 && Math.abs(end.y - start.y) > 2) {
      setMarks([...marks, { start, end }]);
    }
    setDrawing(undefined);
  }

  function save() {
    if (!canvas.current) return;
    try {
      onSave(encodeImage(canvas.current));
    } catch {
      setNotice('The edited image is too large. Try removing a mark.');
    }
  }

  async function copy() {
    const target = canvas.current;
    if (!target) return;
    try {
      const png = new Promise<Blob>((resolve, reject) =>
        target.toBlob((blob) => (blob ? resolve(blob) : reject()))
      );
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      setNotice('Copied image');
    } catch {
      setNotice('Could not copy the image.');
    }
  }

  function download() {
    if (!canvas.current) return;
    const link = document.createElement('a');
    link.download = `image-${image.number}.png`;
    link.href = canvas.current.toDataURL();
    link.click();
  }

  return createPortal(
    <dialog
      ref={dialog}
      className="chat-image-viewer"
      aria-label={label}
      onCancel={onClose}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key.toLowerCase() === 'c' && !event.metaKey && !event.ctrlKey) {
          setAnnotating(!annotating);
        }
      }}
    >
      <header>
        <strong>{label}</strong>
        {source && (
          <span>
            {source.naturalWidth} × {source.naturalHeight}
          </span>
        )}
        <button type="button" aria-label="Close preview" onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <div className="chat-image-stage" data-zoom={zoom}>
        <canvas
          ref={canvas}
          aria-label={label}
          data-annotating={annotating}
          onPointerDown={start}
          onPointerMove={(event) => {
            if (drawing && event.isPrimary) setDrawing({ ...drawing, end: point(event) });
          }}
          onPointerUp={finish}
          onPointerCancel={() => setDrawing(undefined)}
        />
      </div>
      <div className="chat-image-tools">
        <output>
          {notice || (annotating && 'Drag to highlight a region. Apply to update the attachment.')}
        </output>
        <div>
          <button type="button" onClick={() => setZoom(!zoom)}>
            {zoom ? <Maximize size={16} /> : <ZoomIn size={16} />}
            {zoom ? 'Fit' : '100%'}
          </button>
          <button
            type="button"
            aria-pressed={annotating}
            onClick={() => setAnnotating(!annotating)}
          >
            <PencilLine size={15} /> Annotate
          </button>
          {marks.length > 0 && (
            <>
              <button
                type="button"
                aria-label="Undo highlight"
                onClick={() => setMarks(marks.slice(0, -1))}
              >
                <Undo2 size={16} />
              </button>
              <button type="button" className="chat-image-apply" onClick={save}>
                <Check size={16} /> Apply
              </button>
            </>
          )}
          <button
            type="button"
            disabled={!source}
            aria-label="Copy image"
            title="Copy image"
            onClick={() => void copy()}
          >
            <Copy size={16} />
          </button>
          <button
            type="button"
            disabled={!source}
            aria-label="Download image"
            title="Download image"
            onClick={download}
          >
            <Download size={16} />
          </button>
        </div>
      </div>
    </dialog>,
    document.body
  );
}
