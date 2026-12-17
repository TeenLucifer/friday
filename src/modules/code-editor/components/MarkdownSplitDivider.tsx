import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import { GripHorizontal, GripVertical } from 'lucide-react';

const DIVIDER_SIZE = 8;

function readRatio(key: string) {
  try {
    const value = Number(window.localStorage.getItem(key));
    if (value > 0 && value < 1) return value;
  } catch {
    // Browsers may disallow storage. Resizing still works within this view.
  }
  return 0.5;
}

/** The code-editor viewer uses this handle to resize the existing shell beside or above Markdown. */
export function MarkdownSplitDivider({ columns }: { columns: boolean }) {
  const storageKey = columns ? 'friday.md.split.columns' : 'friday.md.split.rows';
  const divider = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; offset: number; start: number } | null>(null);
  // Measure the actual file panel, not the viewport, so resizing the sidebar also clamps the panes.
  const [available, setAvailable] = useState(0);
  // Keep the preferred ratio even when the current window is too small to honor it.
  const [ratio, setRatio] = useState(() => readRatio(storageKey));
  const minimum = available > 0 ? Math.min(0.5, (columns ? 240 : 120) / available) : 0;
  const clamp = (value: number) => Math.max(minimum, Math.min(1 - minimum, value));
  const effective = clamp(ratio);

  const cancelDrag = useCallback(() => {
    if (drag.current) setRatio(drag.current.start);
    drag.current = null;
  }, []);

  useLayoutEffect(() => {
    const container = divider.current!.parentElement!;
    const measure = () => {
      setAvailable(Math.max(0, (columns ? container.clientWidth : container.clientHeight) - DIVIDER_SIZE));
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(container);

    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drag.current) {
        event.preventDefault();
        event.stopPropagation();
        cancelDrag();
      }
    };
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('keydown', escape, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener('blur', cancelDrag);
      window.removeEventListener('keydown', escape, true);
      container.style.removeProperty('--editor-size');
    };
  }, [cancelDrag, columns]);

  // Update only the flex basis. The Markdown tree and terminal need no React render per pixel.
  useLayoutEffect(() => {
    divider.current!.parentElement!.style.setProperty(
      '--editor-size', `calc(${effective * 100}% - ${effective * DIVIDER_SIZE}px)`,
    );
  }, [effective]);

  const commit = (value: number) => {
    const next = clamp(value);
    setRatio(next);
    try {
      window.localStorage.setItem(storageKey, String(next));
    } catch {
      // Private mode or quota exceeded.
    }
  };
  // Pointerup can be delivered before React commits the last move (or without one).
  const pointerRatio = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current || event.pointerId !== drag.current.id || !available) return null;
    const rect = event.currentTarget.parentElement!.getBoundingClientRect();
    const position = columns ? event.clientX - rect.left : event.clientY - rect.top;
    return clamp((position - drag.current.offset) / available);
  };

  const Grip = columns ? GripVertical : GripHorizontal;
  return (
    <div
      ref={divider}
      role="separator"
      tabIndex={0}
      aria-label={columns ? '调整编辑和预览宽度' : '调整编辑和预览高度'}
      aria-orientation={columns ? 'vertical' : 'horizontal'}
      aria-valuemin={Math.round(minimum * 100)}
      aria-valuemax={Math.round((1 - minimum) * 100)}
      aria-valuenow={Math.round(effective * 100)}
      title="拖动调整分屏，双击均分"
      className={`flex shrink-0 touch-none select-none items-center justify-center bg-[var(--surface-divider)] text-muted-foreground hover:bg-primary/20 hover:text-primary focus-visible:outline-primary active:bg-primary/30 ${columns ? 'cursor-col-resize' : 'cursor-row-resize'}`}
      // The grip's intrinsic 16px must not expand the flex item beyond the measured gutter.
      style={{ flex: `0 0 ${DIVIDER_SIZE}px`, minWidth: 0, minHeight: 0, overflow: 'hidden' }}
      onDoubleClick={() => commit(0.5)}
      onKeyDown={(event) => {
        const decrease = columns ? 'ArrowLeft' : 'ArrowUp';
        const increase = columns ? 'ArrowRight' : 'ArrowDown';
        if (![decrease, increase, 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        commit(event.key === 'Home' ? minimum : event.key === 'End' ? 1 - minimum
          : effective + (event.key === decrease ? -0.05 : 0.05));
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current || !available) return;
        event.preventDefault();
        const rect = event.currentTarget.parentElement!.getBoundingClientRect();
        const position = columns ? event.clientX - rect.left : event.clientY - rect.top;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, start: ratio, offset: position - effective * available };
      }}
      onPointerMove={(event) => {
        const next = pointerRatio(event);
        if (next !== null) setRatio(next);
      }}
      onPointerUp={(event) => {
        const next = pointerRatio(event);
        if (next === null) return;
        drag.current = null;
        commit(next);
      }}
      onPointerCancel={cancelDrag}
      onLostPointerCapture={cancelDrag}
    >
      <Grip className="pointer-events-none h-4 w-4 shrink-0" />
    </div>
  );
}
