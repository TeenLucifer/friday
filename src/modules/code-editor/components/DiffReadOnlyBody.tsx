import { useMemo } from 'react';

import type { FileReadOnlyDiffInfo } from '@/modules/code-editor/types';
import { computeLineDiffResult } from '@/modules/code-editor/utils/fileReader';

export type DiffReadOnlyBodyProps = {
  filePath: string;
  diffInfo: FileReadOnlyDiffInfo;
  fallbackContent?: string;
  /** Authoritative Git line stats shown when client-side diff exceeds safe compute budget. */
  gitStats?: { additions: number; deletions: number } | null;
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
  onOpenInTerminal,
}: DiffReadOnlyBodyProps) {
  const diffResult = useMemo(() => {
    const oldText = diffInfo.oldContent ?? diffInfo.old_string ?? fallbackContent;
    const newText = diffInfo.newContent ?? diffInfo.new_string ?? fallbackContent;
    return computeLineDiffResult(oldText, newText);
  }, [diffInfo, fallbackContent]);

  const diffLines = diffResult.lines;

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
            const rowClass =
              line.kind === 'add'
                ? 'bg-emerald-500/10 text-foreground dark:bg-emerald-500/15'
                : line.kind === 'remove'
                  ? 'bg-rose-500/10 text-foreground dark:bg-rose-500/15'
                  : '';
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
                data-source-line={targetLine}
                className={rowClass}
              >
                <td className="w-11 select-none border-r border-[var(--surface-hairline)] px-2 text-right tabular-nums text-muted-foreground/60">
                  {line.oldLine ?? ''}
                </td>
                <td className="w-11 select-none border-r border-[var(--surface-hairline)] px-2 text-right tabular-nums text-muted-foreground/60">
                  {onOpenInTerminal && line.newLine !== null ? (
                    <button
                      type="button"
                      data-testid={`diff-line-number-${line.newLine}`}
                      onClick={() =>
                        onOpenInTerminal({
                          filePath,
                          line: line.newLine!,
                          source: 'line-number',
                        })
                      }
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
