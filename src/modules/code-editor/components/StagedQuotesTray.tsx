import { memo, useEffect, useRef, useState } from 'react';
import { MessageSquareQuote, Send, Trash2 } from 'lucide-react';

import {
  clearStagedQuotes,
  formatQuoteLineBadge,
  removeStagedQuote,
  sendAllStagedQuotesToChat,
  sendStagedQuoteToChat,
  updateStagedQuoteNote,
  useStagedQuotes,
} from '@/modules/code-editor/utils/quoteToChat';
import { ImeInput, PixelCloseIcon, restoreFocusSafely, useOverlayLayer } from '@/shared/ui';

export type StagedQuotesTrayProps = {
  /** Compact floating pill mode used when `FileReadOnlyViewer` renders with `hideHeader={true}`. */
  floating?: boolean;
  /** Whether the owning viewer tab/pane is currently active; background keep-alive viewers must release `overlayStack`. */
  active?: boolean;
};

/**
 * Local unsent code/diff/markdown quote & annotation staging tray.
 * Persists across file switches so developers can collect multiple snippets + notes across files
 * and dispatch them cleanly into Group Chat via Contract D (`friday:quote-to-chat`).
 */
export const StagedQuotesTray = memo(function StagedQuotesTray({
  floating = false,
  active = true,
}: StagedQuotesTrayProps) {
  const stagedQuotes = useStagedQuotes();
  const [open, setOpen] = useState(false);
  const [prevActive, setPrevActive] = useState(active);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  if (prevActive !== active) {
    setPrevActive(active);
    if (!active && open) {
      setOpen(false);
    }
  }

  const isPopoverOpen = active && open && stagedQuotes.length > 0;

  const closePopoverAndRestoreFocus = () => {
    setOpen(false);
    restoreFocusSafely(triggerRef.current);
  };

  useOverlayLayer({
    kind: 'popover',
    open: isPopoverOpen,
    onClose: closePopoverAndRestoreFocus,
  });

  useEffect(() => {
    if (!isPopoverOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [isPopoverOpen]);

  if (stagedQuotes.length === 0) {
    return null;
  }

  return (
    <div
      ref={containerRef}
      data-testid="code-staged-quotes-tray"
      data-quote-ignore="true"
      className={
        floating
          ? 'fixed bottom-12 right-5 z-30'
          : 'relative shrink-0'
      }
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="code-staged-quotes-trigger"
        aria-expanded={isPopoverOpen}
        aria-haspopup="dialog"
        title="查看已暂存的代码批注（切换文件不丢失）"
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex h-7 items-center gap-1.5 px-2 text-xs font-medium transition-colors [clip-path:var(--gba-cut-sm)] ${
          isPopoverOpen
            ? 'bg-[color-mix(in_srgb,var(--gba-blue)_20%,transparent)] text-primary'
            : 'bg-[color-mix(in_srgb,var(--gba-blue)_12%,transparent)] text-primary hover:bg-[color-mix(in_srgb,var(--gba-blue)_18%,transparent)]'
        }`}
      >
        <MessageSquareQuote className="h-3.5 w-3.5 shrink-0" />
        <span>暂存批注</span>
        <span
          data-testid="code-staged-quotes-count"
          className="bg-[color-mix(in_srgb,var(--gba-blue)_18%,transparent)] px-1 py-0.5 font-mono text-[10.5px] tabular-nums leading-none"
        >
          {stagedQuotes.length}
        </span>
      </button>

      {isPopoverOpen && (
        <div
          role="dialog"
          aria-label="暂存的代码引用与批注"
          data-testid="code-staged-quotes-popover"
          className={`friday-gba-card absolute z-40 w-[340px] max-w-[calc(100vw-24px)] bg-[var(--surface-card)] p-2.5 text-xs shadow-xl ${
            floating ? 'bottom-full right-0 mb-2' : 'right-0 top-full mt-1.5'
          }`}
        >
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--surface-hairline)] pb-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <MessageSquareQuote className="h-3.5 w-3.5 shrink-0 text-primary" />
              <span className="font-semibold text-foreground">暂存批注 ({stagedQuotes.length})</span>
              <span className="truncate text-[10.5px] text-muted-foreground">切文件不丢失</span>
            </div>
            <button
              type="button"
              data-testid="code-staged-quotes-close-btn"
              aria-label="收起暂存批注"
              onClick={closePopoverAndRestoreFocus}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <PixelCloseIcon className="h-3 w-3" />
            </button>
          </div>

          <div className="max-h-[280px] space-y-2 overflow-y-auto pr-0.5">
            {stagedQuotes.map((item) => {
              const lineBadge = formatQuoteLineBadge(item.startLine, item.endLine);
              return (
                <div
                  key={item.id}
                  data-testid="code-staged-quote-item"
                  data-file-path={item.filePath}
                  className="border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-2 [clip-path:var(--gba-cut-sm)]"
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        title={item.filePath}
                        className="truncate font-mono text-[11px] font-semibold text-foreground"
                      >
                        {item.fileName}
                      </span>
                      {lineBadge && (
                        <span className="shrink-0 bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] px-1 py-0.5 font-mono text-[10px] tabular-nums text-primary">
                          {lineBadge}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        data-testid={`code-staged-quote-send-${item.id}`}
                        title="发送本条引用到群聊输入框"
                        onClick={() => {
                          sendStagedQuoteToChat(item.id);
                        }}
                        className="inline-flex h-5 items-center gap-1 px-1.5 text-[10.5px] font-medium text-primary hover:bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)]"
                      >
                        <Send className="h-3 w-3" />
                        <span>填入</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`code-staged-quote-remove-${item.id}`}
                        aria-label={`移除 ${item.fileName} 批注`}
                        title="移除"
                        onClick={() => removeStagedQuote(item.id)}
                        className="inline-flex h-5 w-5 items-center justify-center text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-destructive"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>

                  <pre className="mb-1.5 max-h-[64px] overflow-hidden whitespace-pre-wrap break-words border-l-2 border-l-primary bg-[var(--surface-chat)] px-2 py-1 font-mono text-[11px] leading-[1.45] text-muted-foreground">
                    {item.text}
                  </pre>

                  <ImeInput
                    value={item.note}
                    onChange={(event) => updateStagedQuoteNote(item.id, event.target.value)}
                    placeholder="可选批注说明（填入群聊时附带）…"
                    aria-label={`${item.fileName} 批注说明`}
                    data-testid={`code-staged-quote-note-${item.id}`}
                    className="h-7 w-full border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2 text-[11.5px] text-foreground placeholder:text-muted-foreground/70 focus:border-primary focus:outline-none"
                  />
                </div>
              );
            })}
          </div>

          <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--surface-hairline)] pt-2">
            <button
              type="button"
              data-testid="code-staged-quotes-clear-btn"
              onClick={() => {
                clearStagedQuotes();
                setOpen(false);
              }}
              className="inline-flex h-7 items-center gap-1 px-2 text-[11.5px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>清空</span>
            </button>

            <button
              type="button"
              data-testid="code-staged-quotes-send-all-btn"
              onClick={() => {
                sendAllStagedQuotesToChat();
                setOpen(false);
              }}
              className="friday-gba-btn-primary inline-flex h-7 items-center gap-1.5 px-3 text-[11.5px] font-medium"
            >
              <MessageSquareQuote className="h-3.5 w-3.5" />
              <span>全部引用到群聊 ({stagedQuotes.length})</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

export default StagedQuotesTray;
