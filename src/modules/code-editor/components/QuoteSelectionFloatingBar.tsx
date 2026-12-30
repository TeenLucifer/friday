import { memo } from 'react';
import { BookmarkPlus, MessageSquareQuote } from 'lucide-react';

import {
  formatQuoteLineBadge,
  type QuoteToChatDetail,
} from '@/modules/code-editor/utils/quoteToChat';
import { PixelCloseIcon, useOverlayLayer } from '@/shared/ui';

export type QuoteSelectionFloatingBarProps = {
  quote: QuoteToChatDetail;
  position: { top: number; left: number };
  mode: 'selection' | 'lines';
  onSendToChat: () => void;
  onStageQuote: () => void;
  onDismiss: () => void;
};

/**
 * Light-pixel floating action bar shown after selecting text or code/diff lines in the read-only viewer.
 * Uses `onMouseDown={(e) => e.preventDefault()}` so clicking actions never collapses the active selection,
 * and registers with Wave 1 `overlayStack` so pressing `Escape` dismisses only the top floating bar.
 */
export const QuoteSelectionFloatingBar = memo(function QuoteSelectionFloatingBar({
  quote,
  position,
  mode,
  onSendToChat,
  onStageQuote,
  onDismiss,
}: QuoteSelectionFloatingBarProps) {
  useOverlayLayer({
    kind: 'popover',
    open: true,
    onClose: () => onDismiss(),
  });

  const lineBadge = formatQuoteLineBadge(quote.startLine, quote.endLine);

  return (
    <div
      role="toolbar"
      aria-label="代码引用工具条"
      data-testid="code-quote-floating-bar"
      data-quote-mode={mode}
      data-quote-ignore="true"
      style={{ top: `${position.top}px`, left: `${position.left}px` }}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      className="friday-gba-card absolute z-30 inline-flex items-center gap-1 bg-[var(--surface-card)] px-1.5 py-1 text-xs shadow-lg"
    >
      {lineBadge && (
        <span
          data-testid="code-quote-line-badge"
          className="bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-primary"
        >
          {lineBadge}
        </span>
      )}

      <button
        type="button"
        data-testid="code-quote-send-btn"
        onClick={onSendToChat}
        className="friday-gba-btn-primary inline-flex h-6 items-center gap-1 px-2 text-[11.5px] font-medium"
      >
        <MessageSquareQuote className="h-3.5 w-3.5 shrink-0" />
        <span>引用到群聊</span>
      </button>

      <button
        type="button"
        data-testid="code-quote-stage-btn"
        onClick={onStageQuote}
        title="暂存到本地批注条（切换文件不丢失）"
        className="friday-gba-btn-secondary inline-flex h-6 items-center gap-1 px-2 text-[11.5px] font-medium text-foreground"
      >
        <BookmarkPlus className="h-3.5 w-3.5 shrink-0" />
        <span>暂存批注</span>
      </button>

      <button
        type="button"
        data-testid="code-quote-dismiss-btn"
        aria-label="关闭引用浮条"
        title="关闭 (Esc)"
        onClick={onDismiss}
        className="inline-flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
      >
        <PixelCloseIcon className="h-3 w-3" />
      </button>
    </div>
  );
});

export default QuoteSelectionFloatingBar;
