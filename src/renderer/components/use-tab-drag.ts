import { type DragEvent, type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';

const tabType = 'application/x-benri-tab';

function dropIndex(event: DragEvent, from: number) {
  const tabs = event.currentTarget.children;
  for (let index = 0; index < tabs.length; index++) {
    const { left, width } = tabs[index].getBoundingClientRect();
    // Dropping on a label takes its position. The edges target the adjacent gaps.
    if (event.clientX < left + width / 4) return index > from ? index - 1 : index;
    if (event.clientX < left + (3 * width) / 4) return index;
  }
  return tabs.length - 1;
}

export function useTabDrag(keys: string[], setOrder: (keys: string[]) => void) {
  const [drag, setDrag] = useState<{ key: string; to: number } | null>(null);
  const focus = useRef<HTMLButtonElement | null>(null);
  const from = drag ? keys.indexOf(drag.key) : -1;

  useLayoutEffect(() => {
    if (drag && from < 0) setDrag(null);
    if (focus.current) {
      focus.current.focus();
      focus.current.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      focus.current = null;
    }
  });

  function move(index: number, to: number, button: HTMLButtonElement | null = null) {
    if (index === to || to < 0 || to >= keys.length) return;
    focus.current = button;
    const next = [...keys];
    next.splice(index, 1);
    next.splice(to, 0, keys[index]);
    setOrder(next);
  }

  function target(event: DragEvent) {
    if (from < 0 || !event.dataTransfer.types.includes(tabType)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    return dropIndex(event, from);
  }

  const strip = {
    onDragOver(event: DragEvent) {
      const to = target(event);
      if (drag && to !== undefined && to !== drag.to) setDrag({ ...drag, to });
    },
    onDragLeave(event: DragEvent) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
        return;
      if (drag) setDrag({ ...drag, to: from });
    },
    onDrop(event: DragEvent) {
      const to = target(event);
      if (to !== undefined) move(from, to);
      setDrag(null);
    },
  };

  function handle(index: number) {
    return {
      draggable: keys.length > 1,
      'aria-keyshortcuts': 'Alt+ArrowLeft Alt+ArrowRight',
      onDragStart(event: DragEvent<HTMLButtonElement>) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(tabType, 'move');
        setDrag({ key: keys[index], to: index });
      },
      onDragEnd: () => setDrag(null),
      onKeyDownCapture(event: KeyboardEvent<HTMLButtonElement>) {
        if (!event.altKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
        event.stopPropagation();
        event.preventDefault();
        move(index, index + (event.key === 'ArrowLeft' ? -1 : 1), event.currentTarget);
      },
    };
  }

  function marker(index: number) {
    if (index === from) return 'source';
    if (drag?.to === index) return index < from ? 'before' : 'after';
  }
  return { strip, handle, marker };
}
