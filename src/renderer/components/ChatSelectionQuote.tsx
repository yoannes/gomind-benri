import { MessageSquareQuote } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface SelectionPopover {
  text: string;
  left: number;
  top: number;
  above: boolean;
}

interface Props {
  containerRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  onQuote: (text: string) => void;
}

function selectedRange(container: HTMLElement): { text: string; rect: DOMRect } | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const inside =
    container.contains(range.commonAncestorContainer) &&
    container.contains(range.startContainer) &&
    container.contains(range.endContainer);
  if (!inside) return null;
  const text = selection.toString().trim();
  if (!text) return null;
  const primary = range.getBoundingClientRect();
  const rect = primary.width || primary.height ? primary : range.getClientRects()[0];
  return rect && (rect.width || rect.height) ? { text, rect } : null;
}

function readSelectionInContainer(container: HTMLElement): SelectionPopover | null {
  const selected = selectedRange(container);
  if (!selected) return null;
  const { text, rect } = selected;
  const bounds = container.getBoundingClientRect();
  if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return null;
  const visibleTop = Math.max(rect.top, bounds.top);
  const visibleBottom = Math.min(rect.bottom, bounds.bottom);
  const minLeft = Math.max(bounds.left, 12) + 72;
  const maxLeft = Math.min(bounds.right, window.innerWidth - 12) - 72;
  const center = rect.left + rect.width / 2;
  const left = minLeft <= maxLeft ? Math.max(minLeft, Math.min(center, maxLeft)) : center;
  const above = visibleTop - 44 >= Math.max(bounds.top, 8);
  return { text, left, top: above ? visibleTop - 8 : visibleBottom + 8, above };
}

export function ChatSelectionQuote({ containerRef, enabled, onQuote }: Props) {
  const [popover, setPopover] = useState<SelectionPopover | null>(null);
  const dragging = useRef(false);

  const sync = useCallback(() => {
    const container = containerRef.current;
    if (!enabled || !container) {
      setPopover(null);
      return;
    }
    setPopover(readSelectionInContainer(container));
  }, [containerRef, enabled]);

  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || !container) {
      setPopover(null);
      return;
    }
    let frame = 0;
    const onPointerDown = () => {
      dragging.current = true;
      setPopover(null);
    };
    const onPointerUp = () => {
      if (!dragging.current) return;
      dragging.current = false;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(sync);
    };
    const onSelectionChange = () => {
      if (!dragging.current) sync();
    };
    const onScroll = () => {
      if (!dragging.current) sync();
    };
    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('resize', sync);
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      dragging.current = false;
      cancelAnimationFrame(frame);
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('scroll', onScroll);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('resize', sync);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [containerRef, enabled, sync]);

  if (!enabled || !popover) return null;

  return createPortal(
    <button
      type="button"
      className={`chat-selection-quote${popover.above ? ' above' : ''}`}
      style={{ left: popover.left, top: popover.top }}
      onMouseDown={(event) => event.preventDefault()}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        onQuote(popover.text);
        window.getSelection()?.removeAllRanges();
        setPopover(null);
      }}
    >
      <MessageSquareQuote size={14} aria-hidden="true" />
      <span>Add to chat</span>
    </button>,
    document.body
  );
}
