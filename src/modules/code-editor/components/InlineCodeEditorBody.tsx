import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Check, RotateCcw, Save } from 'lucide-react';

import { isImeComposingEvent, PixelBusyMatrix } from '@/shared/ui';

export type InlineCodeEditorBodyProps = {
  fileName: string;
  value: string;
  isDirty: boolean;
  saving: boolean;
  justSaved: boolean;
  saveError: string;
  onChange: (nextValue: string) => void;
  onSave: () => void | Promise<void>;
  onDiscard: () => void;
};

type SelectionRange = {
  start: number;
  end: number;
};

function applyTabIndent(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): { nextValue: string; nextStart: number; nextEnd: number } {
  const selectedText = value.slice(selectionStart, selectionEnd);
  if (selectionStart === selectionEnd || !selectedText.includes('\n')) {
    const nextValue = `${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`;
    const caret = selectionStart + 2;
    return { nextValue, nextStart: caret, nextEnd: caret };
  }
  const blockStart = selectionStart === 0 ? 0 : value.lastIndexOf('\n', selectionStart - 1) + 1;
  const effectiveEnd =
    selectionEnd > selectionStart && value[selectionEnd - 1] === '\n'
      ? selectionEnd - 1
      : selectionEnd;
  const nextNewline = value.indexOf('\n', effectiveEnd);
  const blockEnd = nextNewline === -1 ? value.length : nextNewline;
  const lines = value.slice(blockStart, blockEnd).split('\n');
  const indented = lines.map((line) => `  ${line}`).join('\n');
  const nextValue = `${value.slice(0, blockStart)}${indented}${value.slice(blockEnd)}`;
  return {
    nextValue,
    nextStart: selectionStart + 2,
    nextEnd: selectionEnd + lines.length * 2,
  };
}

function applyShiftTabUnindent(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): { nextValue: string; nextStart: number; nextEnd: number; changed: boolean } {
  const blockStart = selectionStart === 0 ? 0 : value.lastIndexOf('\n', selectionStart - 1) + 1;
  const effectiveEnd =
    selectionEnd > selectionStart && value[selectionEnd - 1] === '\n'
      ? selectionEnd - 1
      : selectionEnd;
  const nextNewline = value.indexOf('\n', effectiveEnd);
  const blockEnd = nextNewline === -1 ? value.length : nextNewline;
  const lines = value.slice(blockStart, blockEnd).split('\n');

  let totalRemoved = 0;
  let firstLineRemoved = 0;
  const nextLines = lines.map((line, index) => {
    let removed = 0;
    if (line.startsWith('  ')) {
      removed = 2;
    } else if (line.startsWith(' ') || line.startsWith('\t')) {
      removed = 1;
    }
    if (index === 0) firstLineRemoved = removed;
    totalRemoved += removed;
    return line.slice(removed);
  });

  if (totalRemoved === 0) {
    return { nextValue: value, nextStart: selectionStart, nextEnd: selectionEnd, changed: false };
  }

  const nextValue = `${value.slice(0, blockStart)}${nextLines.join('\n')}${value.slice(blockEnd)}`;
  const startOffsetInFirstLine = selectionStart - blockStart;
  const nextStart = blockStart + Math.max(0, startOffsetInFirstLine - firstLineRemoved);
  const nextEnd = Math.max(nextStart, selectionEnd - totalRemoved);
  return { nextValue, nextStart, nextEnd, changed: true };
}

/** Used by FileReadOnlyViewer for graphical inline editing and Markdown live split mode. */
export function InlineCodeEditorBody({
  fileName,
  value,
  isDirty,
  saving,
  justSaved,
  saveError,
  onChange,
  onSave,
  onDiscard,
}: InlineCodeEditorBodyProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const pendingSelectionRef = useRef<SelectionRange | null>(null);

  const lineCount = useMemo(() => {
    if (!value) return 1;
    let count = 1;
    for (let i = 0; i < value.length; i += 1) {
      if (value.charCodeAt(i) === 10) count += 1;
    }
    return count;
  }, [value]);

  const lineNumbers = useMemo(
    () => Array.from({ length: lineCount }, (_, index) => index + 1),
    [lineCount],
  );

  // Restore caret/selection synchronously after Tab / Shift+Tab controlled updates.
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    const textarea = textareaRef.current;
    if (!pending || !textarea) return;
    pendingSelectionRef.current = null;
    try {
      textarea.setSelectionRange(pending.start, pending.end);
    } catch {
      // Ignore selection range errors on detached or unsupported inputs.
    }
  }, [value]);

  const handleScroll = useCallback(() => {
    if (gutterRef.current && textareaRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop;
    }
  }, []);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposingEvent(event.nativeEvent)) return;

      if ((event.metaKey || event.ctrlKey) && !event.altKey && (event.key === 's' || event.key === 'S')) {
        event.preventDefault();
        event.stopPropagation();
        if (isDirty && !saving) {
          void onSave();
        }
        return;
      }

      if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        const textarea = event.currentTarget;
        const start = textarea.selectionStart ?? 0;
        const end = textarea.selectionEnd ?? start;
        if (event.shiftKey) {
          const result = applyShiftTabUnindent(value, start, end);
          if (!result.changed) return;
          pendingSelectionRef.current = { start: result.nextStart, end: result.nextEnd };
          onChange(result.nextValue);
          return;
        }
        const result = applyTabIndent(value, start, end);
        pendingSelectionRef.current = { start: result.nextStart, end: result.nextEnd };
        onChange(result.nextValue);
      }
    },
    [isDirty, onChange, onSave, saving, value],
  );

  return (
    <div
      data-testid="inline-code-editor-body"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--surface-chat)] text-foreground"
    >
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-3 text-xs">
        <div
          role="status"
          data-testid="inline-editor-status"
          data-dirty={isDirty ? 'true' : 'false'}
          data-saving={saving ? 'true' : 'false'}
          className="flex min-w-0 items-center gap-1.5 truncate"
        >
          {saveError ? (
            <span className="truncate font-medium text-destructive" title={saveError}>
              保存失败：{saveError}
            </span>
          ) : saving ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <PixelBusyMatrix className="h-2.5 w-2.5" />
              <span>保存中…</span>
            </span>
          ) : isDirty ? (
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--gba-gold-text)]">
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-[var(--gba-gold-fill)]"
              />
              <span>未保存 · ⌘S 保存</span>
            </span>
          ) : (
            <span
              className={`inline-flex items-center gap-1 ${
                justSaved ? 'font-medium text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'
              }`}
            >
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>已保存</span>
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="inline-editor-discard-btn"
            disabled={!isDirty || saving}
            onClick={onDiscard}
            className="inline-flex h-6 items-center gap-1 px-2 text-[11.5px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
          >
            <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>放弃修改</span>
          </button>
          <button
            type="button"
            data-testid="inline-editor-save-btn"
            disabled={!isDirty || saving}
            onClick={() => void onSave()}
            className="friday-gba-btn-primary inline-flex h-6 items-center gap-1 px-2.5 text-[11.5px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Save className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>保存</span>
          </button>
        </div>
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div
          ref={gutterRef}
          aria-hidden="true"
          data-testid="inline-code-editor-gutter"
          className="w-[54px] shrink-0 select-none overflow-hidden border-r border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] py-4 pl-2 pr-3 text-right font-mono text-[13px] tabular-nums leading-[1.65] text-muted-foreground/65"
        >
          {lineNumbers.map((lineNumber) => (
            <div key={lineNumber}>{lineNumber}</div>
          ))}
        </div>

        <textarea
          ref={textareaRef}
          data-testid="inline-code-editor-textarea"
          aria-label={`编辑 ${fileName}`}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onScroll={handleScroll}
          wrap="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          className="h-full min-h-0 min-w-0 flex-1 resize-none overflow-auto whitespace-pre bg-[var(--surface-chat)] px-4 py-4 font-mono text-[13px] leading-[1.65] text-foreground outline-none"
        />
      </div>
    </div>
  );
}
