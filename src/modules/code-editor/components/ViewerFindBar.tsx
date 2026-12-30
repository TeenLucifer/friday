import { memo, useEffect, useRef } from 'react';
import { ChevronDown, ChevronUp, Search } from 'lucide-react';

import {
  focusIfNotComposing,
  ImeInput,
  PixelCloseIcon,
  useOverlayLayer,
} from '@/shared/ui';

export type ViewerFindBarProps = {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  matchCount: number;
  activeIndex: number;
  /** Monotonic counter incremented when Cmd/Ctrl+F requests re-focusing and selecting the find input. */
  focusToken: number;
  onQueryChange: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: (reason: 'escape' | 'button') => void;
};

/**
 * Used by FileReadOnlyViewer to provide a lightweight Cmd/Ctrl+F in-page find bar
 * integrated with Wave 1 `overlayStack` + `ImeInput` and native `CSS.highlights`.
 */
export const ViewerFindBar = memo(function ViewerFindBar({
  open,
  query,
  caseSensitive,
  matchCount,
  activeIndex,
  focusToken,
  onQueryChange,
  onToggleCaseSensitive,
  onNext,
  onPrev,
  onClose,
}: ViewerFindBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useOverlayLayer({
    open,
    kind: 'popover',
    closeOnEscape: true,
    onClose: () => onClose('escape'),
  });

  useEffect(() => {
    if (!open) return undefined;
    const timer = window.setTimeout(() => {
      if (focusIfNotComposing(inputRef.current, { preventScroll: true })) {
        inputRef.current?.select();
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [focusToken, open]);

  if (!open) return null;

  const hasQuery = query.length > 0;
  const counterLabel = !hasQuery
    ? ''
    : matchCount > 0 && activeIndex >= 0
      ? `${activeIndex + 1} / ${matchCount}`
      : '0 / 0';
  const noMatches = hasQuery && matchCount === 0;

  return (
    <div
      role="search"
      aria-label="页内查找"
      data-testid="file-viewer-find-bar"
      data-overlay-managed="true"
      data-overlay-kind="popover"
      data-search-highlight-ignore="true"
      data-quote-ignore="true"
      onMouseDown={(event) => event.stopPropagation()}
      className="friday-gba-menu friday-gba-step-enter absolute right-4 top-2.5 z-30 flex w-[min(360px,calc(100%-2rem))] items-center gap-1.5 px-2.5 py-1.5 text-xs text-foreground shadow-lg"
    >
      <div className="friday-gba-input relative flex h-7 min-w-0 flex-1 items-center">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/70"
        />
        <ImeInput
          ref={inputRef}
          type="text"
          data-testid="file-viewer-find-input"
          aria-label="页内查找关键词"
          value={query}
          onValueChange={onQueryChange}
          onEnter={(event) => {
            event.preventDefault();
            if (event.shiftKey) {
              onPrev();
            } else {
              onNext();
            }
          }}
          placeholder="页内查找…"
          className="h-full w-full bg-transparent pl-7 pr-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none"
        />
      </div>

      {hasQuery && (
        <span
          data-testid="file-viewer-find-count"
          aria-live="polite"
          className={`shrink-0 px-1 font-mono text-[11px] tabular-nums ${
            noMatches ? 'text-destructive' : 'text-muted-foreground'
          }`}
        >
          {counterLabel}
        </span>
      )}

      <button
        type="button"
        data-testid="file-viewer-find-case-btn"
        aria-label="区分大小写"
        aria-pressed={caseSensitive}
        title="区分大小写"
        onClick={onToggleCaseSensitive}
        className={`inline-flex h-6 shrink-0 items-center justify-center px-1.5 font-mono text-[11px] font-semibold transition-colors [clip-path:var(--gba-cut-sm)] ${
          caseSensitive
            ? 'bg-[color-mix(in_srgb,var(--gba-blue)_18%,transparent)] text-primary'
            : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
        }`}
      >
        Aa
      </button>

      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          data-testid="file-viewer-find-prev-btn"
          aria-label="上一个匹配"
          title="上一个匹配 (Shift+Enter)"
          disabled={matchCount === 0}
          onClick={onPrev}
          className="inline-flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronUp className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          data-testid="file-viewer-find-next-btn"
          aria-label="下一个匹配"
          title="下一个匹配 (Enter)"
          disabled={matchCount === 0}
          onClick={onNext}
          className="inline-flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      </div>

      <button
        type="button"
        data-testid="file-viewer-find-close-btn"
        aria-label="关闭页内查找"
        title="关闭 (Esc)"
        onClick={() => onClose('button')}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
      >
        <PixelCloseIcon className="h-3 w-3" />
      </button>
    </div>
  );
});

export default ViewerFindBar;
