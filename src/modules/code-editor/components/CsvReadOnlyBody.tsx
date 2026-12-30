import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Code2,
  Search,
  Table2,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { JSX } from 'react';

import {
  compareCsvCellValues,
  DEFAULT_CSV_MAX_ROWS,
  parseDelimitedTable,
} from '@/modules/code-editor/utils/markdownEnhancements';

export type CsvReadOnlyBodyProps = {
  filePath: string;
  fileName: string;
  content: string;
  onSwitchToRaw?: () => void;
};

type SortDirection = 'asc' | 'desc';
type SortState = {
  columnIndex: number;
  direction: SortDirection;
} | null;

type IndexedRow = {
  /** 1-based data row number in the source table. */
  rowNumber: number;
  cells: string[];
};

function CsvReadOnlyBodyInner({
  fileName,
  content,
  onSwitchToRaw,
}: CsvReadOnlyBodyProps): JSX.Element {
  const [searchQuery, setSearchQuery] = useState('');
  const [sortState, setSortState] = useState<SortState>(null);

  const parsed = useMemo(
    () => parseDelimitedTable(content, { fileName, maxRows: DEFAULT_CSV_MAX_ROWS }),
    [content, fileName],
  );

  const indexedRows = useMemo<IndexedRow[]>(
    () => parsed.rows.map((cells, idx) => ({ rowNumber: idx + 1, cells })),
    [parsed.rows],
  );

  const filteredAndSortedRows = useMemo<IndexedRow[]>(() => {
    const query = searchQuery.trim().toLowerCase();
    const filtered = query
      ? indexedRows.filter((row) =>
          row.cells.some((cell) => cell.toLowerCase().includes(query)),
        )
      : indexedRows;

    if (!sortState) return filtered;
    const { columnIndex, direction } = sortState;
    const factor = direction === 'asc' ? 1 : -1;
    return [...filtered].sort((left, right) => {
      const cmp = compareCsvCellValues(
        left.cells[columnIndex] ?? '',
        right.cells[columnIndex] ?? '',
      );
      if (cmp !== 0) return cmp * factor;
      return left.rowNumber - right.rowNumber;
    });
  }, [indexedRows, searchQuery, sortState]);

  const handleToggleSort = (columnIndex: number) => {
    setSortState((prev) => {
      if (!prev || prev.columnIndex !== columnIndex) {
        return { columnIndex, direction: 'asc' };
      }
      if (prev.direction === 'asc') {
        return { columnIndex, direction: 'desc' };
      }
      return null;
    });
  };

  const formatLabel = parsed.delimiter === '\t' ? 'TSV' : 'CSV';
  const hasFilter = searchQuery.trim().length > 0;

  return (
    <div
      data-testid="file-viewer-csv-body"
      className="flex h-full min-h-0 w-full flex-col bg-[var(--surface-card)] text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-divider)] bg-[var(--surface-sidebar)] px-4 py-2 text-xs">
        <div className="flex items-center gap-2 text-muted-foreground">
          <span className="inline-flex items-center gap-1 rounded bg-[var(--surface-card)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--gba-blue)] ring-1 ring-inset ring-[var(--surface-hairline)]">
            <Table2 className="h-3 w-3" />
            <span>{formatLabel}</span>
          </span>
          <span data-testid="csv-summary-counts" className="tabular-nums">
            {hasFilter
              ? `匹配 ${filteredAndSortedRows.length} / ${parsed.rows.length} 行 · ${parsed.columnCount} 列`
              : `共 ${parsed.totalRowCount} 行 · ${parsed.columnCount} 列`}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <input
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="筛选表格内容…"
              aria-label="筛选表格内容"
              data-testid="csv-search-input"
              className="h-7 w-44 rounded-md border border-[var(--surface-hairline)] bg-[var(--surface-card)] pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground focus:border-[var(--gba-brand)] focus:outline-none sm:w-56"
            />
            {hasFilter && (
              <button
                type="button"
                aria-label="清空筛选"
                data-testid="csv-search-clear-btn"
                onClick={() => setSearchQuery('')}
                className="absolute right-1.5 inline-flex h-4 w-4 items-center justify-center rounded text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {onSwitchToRaw && (
            <button
              type="button"
              data-testid="csv-switch-raw-btn"
              onClick={onSwitchToRaw}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
            >
              <Code2 className="h-3.5 w-3.5 text-muted-foreground" />
              <span>查看源码</span>
            </button>
          )}
        </div>
      </div>

      {parsed.truncated && (
        <div
          role="status"
          data-testid="csv-truncated-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-divider)] bg-[var(--gba-warm)] px-4 py-2 text-xs text-[var(--gba-gold)] dark:bg-[var(--surface-hover)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>
              文件共 {parsed.totalRowCount.toLocaleString()} 行，预览已安全截断至前{' '}
              {parsed.maxRows.toLocaleString()} 行；如需完整内容请切换至源码视图。
            </span>
          </span>
          {onSwitchToRaw && (
            <button
              type="button"
              onClick={onSwitchToRaw}
              className="rounded border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-[var(--surface-hover)]"
            >
              切换源码
            </button>
          )}
        </div>
      )}

      {parsed.columnCount === 0 ? (
        <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
          空表格文件
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <table
            data-testid="csv-table"
            className="w-full border-collapse text-left text-[13px]"
          >
            <thead className="sticky top-0 z-10 bg-[var(--surface-sidebar)] text-xs font-semibold text-muted-foreground shadow-[0_1px_0_var(--surface-hairline)]">
              <tr>
                <th
                  scope="col"
                  className="w-12 select-none border-r border-[var(--surface-divider)] px-3 py-2 text-right font-mono text-[11px] font-medium"
                >
                  #
                </th>
                {parsed.headers.map((header, colIdx) => {
                  const isSorted = sortState?.columnIndex === colIdx;
                  const ariaSort = isSorted
                    ? sortState.direction === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : 'none';
                  const label = header.trim() || `列 ${colIdx + 1}`;
                  return (
                    <th
                      key={`col-${colIdx}`}
                      scope="col"
                      aria-sort={ariaSort}
                      className="min-w-[100px] border-r border-[var(--surface-divider)] p-0 last:border-r-0"
                    >
                      <button
                        type="button"
                        data-testid={`csv-sort-col-${colIdx}`}
                        onClick={() => handleToggleSort(colIdx)}
                        className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-xs font-semibold text-foreground transition-colors hover:bg-[var(--surface-hover)]"
                        title={`按「${label}」排序`}
                      >
                        <span className="truncate">{label}</span>
                        {isSorted ? (
                          sortState.direction === 'asc' ? (
                            <ArrowUp className="h-3.5 w-3.5 shrink-0 text-[var(--gba-brand)]" />
                          ) : (
                            <ArrowDown className="h-3.5 w-3.5 shrink-0 text-[var(--gba-brand)]" />
                          )
                        ) : (
                          <ArrowUpDown className="h-3 w-3 shrink-0 opacity-45" />
                        )}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {filteredAndSortedRows.length > 0 ? (
                filteredAndSortedRows.map((row, displayIdx) => (
                  <tr
                    key={row.rowNumber}
                    data-testid={`csv-row-${row.rowNumber}`}
                    className={`border-b border-[var(--surface-divider)] transition-colors hover:bg-[var(--surface-hover)] ${
                      displayIdx % 2 === 1 ? 'bg-[var(--surface-sidebar)]' : 'bg-[var(--surface-card)]'
                    }`}
                  >
                    <td className="select-none border-r border-[var(--surface-divider)] px-3 py-1.5 text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                      {row.rowNumber}
                    </td>
                    {row.cells.map((cell, colIdx) => (
                      <td
                        key={`${row.rowNumber}-${colIdx}`}
                        title={cell}
                        className="max-w-[360px] whitespace-pre-wrap break-words border-r border-[var(--surface-divider)] px-3.5 py-1.5 align-top text-foreground last:border-r-0"
                      >
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))
              ) : (
                <tr>
                  <td
                    colSpan={parsed.columnCount + 1}
                    className="px-4 py-10 text-center text-xs text-muted-foreground"
                  >
                    {hasFilter ? `未找到匹配「${searchQuery.trim()}」的数据行` : '暂无数据行'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Structured RFC-4180 CSV / TSV table viewer with sticky header, row numbers,
 * column sorting (asc / desc / original), keyword search, large-file truncation safety,
 * and quick switch-to-raw callback.
 */
export function CsvReadOnlyBody(props: CsvReadOnlyBodyProps): JSX.Element {
  return <CsvReadOnlyBodyInner key={props.filePath} {...props} />;
}
