import { useMemo } from 'react';

import type { FileReadOnlyDiffInfo } from '@/modules/code-editor/types';
import { computeSimpleLineDiff } from '@/modules/code-editor/utils/fileReader';

export type DiffReadOnlyBodyProps = {
  filePath: string;
  diffInfo: FileReadOnlyDiffInfo;
  fallbackContent?: string;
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
  onOpenInTerminal,
}: DiffReadOnlyBodyProps) {
  const diffLines = useMemo(() => {
    const oldText = diffInfo.oldContent ?? diffInfo.old_string ?? fallbackContent;
    const newText = diffInfo.newContent ?? diffInfo.new_string ?? fallbackContent;
    return computeSimpleLineDiff(oldText, newText);
  }, [diffInfo, fallbackContent]);

  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const line of diffLines) {
      if (line.kind === 'add') added += 1;
      else if (line.kind === 'remove') removed += 1;
    }
    return { added, removed };
  }, [diffLines]);

  return (
    <div
      data-testid="file-viewer-diff-body"
      className="min-h-full w-full overflow-x-auto bg-[var(--surface-chat)] font-mono text-[13px] leading-[1.6] text-foreground"
    >
      <div className="flex items-center gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-4 py-1.5 text-[11px] text-muted-foreground">
        <span>只读变更对比</span>
        <span className="font-semibold text-[var(--gba-green)]">+{stats.added}</span>
        <span className="font-semibold text-destructive">-{stats.removed}</span>
      </div>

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
    </div>
  );
}
