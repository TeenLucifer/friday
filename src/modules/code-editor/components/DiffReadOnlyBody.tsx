import { useMemo, useRef, useState } from 'react';

import type { CodeLineSelectionQuote } from '@/modules/code-editor/components/CodeReadOnlyBody';
import type { FileReadOnlyDiffInfo } from '@/modules/code-editor/types';
import { computeLineDiffResult } from '@/modules/code-editor/utils/fileReader';

export type DiffReadOnlyBodyProps = {
  filePath: string;
  diffInfo: FileReadOnlyDiffInfo;
  fallbackContent?: string;
  /** Authoritative Git line stats shown when client-side diff exceeds safe compute budget. */
  gitStats?: { additions: number; deletions: number } | null;
  clearLineSelectionNonce?: number;
  onLineSelectionQuote?: (payload: CodeLineSelectionQuote | null) => void;
  onOpenInTerminal?: (target: {
    filePath: string;
    line: number;
    source: 'button' | 'dblclick' | 'line-number';
  }) => void;
};

/** Pure read-only unified diff viewer for code/text diff payloads. */
export function DiffReadOnlyBody({
  filePath,
  diffInfo,
  fallbackContent = '',
  gitStats = null,
  clearLineSelectionNonce = 0,
  onLineSelectionQuote,
  onOpenInTerminal,
}: DiffReadOnlyBodyProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [selectedRowRangeState, setSelectedRowRangeState] = useState<{
    nonce: number;
    anchor: number;
    startIdx: number;
    endIdx: number;
  } | null>(null);
  const selectedRowRange =
    selectedRowRangeState && selectedRowRangeState.nonce === clearLineSelectionNonce
      ? selectedRowRangeState
      : null;
  const diffResult = useMemo(() => {
    const oldText = diffInfo.oldContent ?? diffInfo.old_string ?? fallbackContent;
    const newText = diffInfo.newContent ?? diffInfo.new_string ?? fallbackContent;
    return computeLineDiffResult(oldText, newText);
  }, [diffInfo, fallbackContent]);

  const diffLines = diffResult.lines;

  const handleToggleDiffRowQuote = (
    rowIndex: number,
    shiftKey: boolean,
    anchorElement: HTMLElement | null,
  ) => {
    if (!onLineSelectionQuote || rowIndex < 0 || rowIndex >= diffLines.length) return;
    if (
      !shiftKey
      && selectedRowRange
      && selectedRowRange.startIdx === rowIndex
      && selectedRowRange.endIdx === rowIndex
    ) {
      setSelectedRowRangeState(null);
      onLineSelectionQuote(null);
      return;
    }

    const nextRange =
      shiftKey && selectedRowRange
        ? {
            nonce: clearLineSelectionNonce,
            anchor: selectedRowRange.anchor,
            startIdx: Math.min(selectedRowRange.anchor, rowIndex),
            endIdx: Math.max(selectedRowRange.anchor, rowIndex),
          }
        : {
            nonce: clearLineSelectionNonce,
            anchor: rowIndex,
            startIdx: rowIndex,
            endIdx: rowIndex,
          };
    setSelectedRowRangeState(nextRange);

    const chosen = diffLines.slice(nextRange.startIdx, nextRange.endIdx + 1);
    let minLine = Number.POSITIVE_INFINITY;
    let maxLine = 0;
    const formattedLines: string[] = [];
    for (const row of chosen) {
      const lineNum = row.newLine ?? row.oldLine ?? 1;
      if (lineNum < minLine) minLine = lineNum;
      if (lineNum > maxLine) maxLine = lineNum;
      const prefix = row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' ';
      formattedLines.push(`${prefix}${row.text}`);
    }
    const startLine = Number.isFinite(minLine) ? minLine : 1;
    const endLine = maxLine >= startLine ? maxLine : startLine;
    const resolvedAnchor =
      containerRef.current?.querySelector<HTMLElement>(`[data-diff-row-index="${nextRange.startIdx}"]`)
      ?? anchorElement;
    onLineSelectionQuote({
      filePath,
      startLine,
      endLine,
      text: formattedLines.join('\n'),
      anchorElement: resolvedAnchor,
    });
  };

  const stats = useMemo(() => {
    if (diffResult.truncated && gitStats) {
      return { added: gitStats.additions, removed: gitStats.deletions };
    }
    let added = 0;
    let removed = 0;
    for (const line of diffLines) {
      if (line.kind === 'add') added += 1;
      else if (line.kind === 'remove') removed += 1;
    }
    return { added, removed };
  }, [diffLines, diffResult.truncated, gitStats]);

  return (
    <div
      ref={containerRef}
      data-testid="file-viewer-diff-body"
      data-diff-truncated={diffResult.truncated ? 'true' : 'false'}
      className="min-h-full w-full overflow-x-auto bg-[var(--surface-chat)] font-mono text-[13px] leading-[1.6] text-foreground"
    >
      <div className="flex items-center gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-4 py-1.5 text-[11px] text-muted-foreground">
        <span>只读变更对比</span>
        {(!diffResult.truncated || gitStats) && (
          <>
            <span className="font-semibold text-[var(--gba-green)]">+{stats.added}</span>
            <span className="font-semibold text-destructive">-{stats.removed}</span>
          </>
        )}
        {diffResult.truncated && (
          <span className="text-[11px] text-muted-foreground">· 变更过大，已跳过前端逐行比对</span>
        )}
      </div>

      {diffResult.truncated ? (
        <div
          data-testid="file-viewer-diff-truncated"
          className="flex flex-col items-center justify-center gap-2.5 px-6 py-12 text-center font-sans"
        >
          <p className="text-sm font-medium text-foreground">
            变更规模超出浏览器逐行对比预算，已停止展开以避免误标未改动行
          </p>
          <p className="max-w-md text-xs text-muted-foreground">
            {gitStats
              ? `真实 Git 统计：+${gitStats.additions} / -${gitStats.deletions}。请在终端中使用 git diff 查看完整变更。`
              : '请在终端中使用 git diff 查看完整变更。'}
          </p>
          {onOpenInTerminal && (
            <button
              type="button"
              onClick={() => onOpenInTerminal({ filePath, line: 1, source: 'button' })}
              className="friday-gba-btn-secondary mt-1 inline-flex h-8 items-center px-3 text-xs font-medium"
            >
              在终端中打开
            </button>
          )}
        </div>
      ) : (
      <table className="w-full border-collapse py-2">
        <tbody>
          {diffLines.map((line, index) => {
            const targetLine = line.newLine ?? line.oldLine ?? 1;
            const isQuoteSelected = Boolean(
              selectedRowRange
                && index >= selectedRowRange.startIdx
                && index <= selectedRowRange.endIdx,
            );
            const rowClass = isQuoteSelected
              ? 'group/diff-line bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] text-foreground shadow-[inset_3px_0_0_var(--gba-blue)]'
              : line.kind === 'add'
                ? 'group/diff-line bg-emerald-500/10 text-foreground dark:bg-emerald-500/15'
                : line.kind === 'remove'
                  ? 'group/diff-line bg-rose-500/10 text-foreground dark:bg-rose-500/15'
                  : 'group/diff-line';
            const sign = line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' ';
            const signColor =
              line.kind === 'add'
                ? 'text-[var(--gba-green)]'
                : line.kind === 'remove'
                  ? 'text-destructive'
                  : 'text-muted-foreground/45';

            return (
              <tr
                key={`${line.kind}-${line.oldLine ?? 'x'}-${line.newLine ?? 'y'}-${index}`}
                data-diff-kind={line.kind}
                data-diff-row-index={index}
                data-source-line={targetLine}
                data-quote-selected={isQuoteSelected ? 'true' : undefined}
                className={rowClass}
              >
                <td className="relative w-11 select-none border-r border-[var(--surface-hairline)] px-2 text-right tabular-nums text-muted-foreground/60">
                  {onLineSelectionQuote && (
                    <button
                      type="button"
                      data-testid={`diff-line-select-${index}`}
                      data-quote-ignore="true"
                      aria-label={`选择第 ${targetLine} 行变更用于引用（按住 Shift 多选）`}
                      aria-pressed={isQuoteSelected}
                      title="选行引用（Shift+点击可扩展多行）"
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleToggleDiffRowQuote(
                          index,
                          event.shiftKey,
                          event.currentTarget.closest('tr'),
                        );
                      }}
                      className={`absolute left-0.5 top-0.5 inline-flex h-4 w-4 items-center justify-center font-mono text-[11px] leading-none transition-opacity ${
                        isQuoteSelected
                          ? 'bg-[color-mix(in_srgb,var(--gba-blue)_20%,transparent)] font-bold text-primary opacity-100'
                          : 'text-muted-foreground opacity-0 hover:bg-[var(--surface-hover)] hover:text-primary focus:opacity-100 group-hover/diff-line:opacity-100'
                      }`}
                    >
                      +
                    </button>
                  )}
                  {line.oldLine ?? ''}
                </td>
                <td className="w-11 select-none border-r border-[var(--surface-hairline)] px-2 text-right tabular-nums text-muted-foreground/60">
                  {onOpenInTerminal && line.newLine !== null ? (
                    <button
                      type="button"
                      data-testid={`diff-line-number-${line.newLine}`}
                      onClick={(event) => {
                        if (event.shiftKey && onLineSelectionQuote) {
                          event.preventDefault();
                          handleToggleDiffRowQuote(
                            index,
                            true,
                            event.currentTarget.closest('tr'),
                          );
                          return;
                        }
                        onOpenInTerminal({
                          filePath,
                          line: line.newLine!,
                          source: 'line-number',
                        });
                      }}
                      className="w-full cursor-pointer text-right hover:text-primary"
                    >
                      {line.newLine}
                    </button>
                  ) : (
                    line.newLine ?? ''
                  )}
                </td>
                <td className={`w-6 select-none text-center font-semibold ${signColor}`}>{sign}</td>
                <td
                  onDoubleClick={() => {
                    if (!onOpenInTerminal) return;
                    onOpenInTerminal({
                      filePath,
                      line: targetLine,
                      source: 'dblclick',
                    });
                  }}
                  className="whitespace-pre pr-6"
                >
                  {line.text || ' '}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      )}
    </div>
  );
}
