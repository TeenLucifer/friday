export type FrontmatterEntry = {
  key: string;
  value: string;
  isList?: boolean;
  items?: string[];
};

export type ParsedMarkdownFrontmatter = {
  entries: FrontmatterEntry[];
  /** Number of source lines consumed by the leading YAML frontmatter block (0 when none). */
  bodyLineOffset: number;
  /** Markdown content after stripping the leading frontmatter block. */
  bodyContent: string;
  /** Raw YAML lines between opening and closing delimiters (`null` when no valid frontmatter). */
  rawYaml: string | null;
};

export type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

export type CalloutMeta = {
  kind: CalloutKind;
  label: string;
  customTitle: string | null;
};

export type ParsedCalloutLead = {
  meta: CalloutMeta;
  /** Remaining body text after the marker line's first newline (null if none on the same text node). */
  remainderText: string | null;
};

export type CsvDelimiter = ',' | '\t';

export type ParsedCsvTable = {
  delimiter: CsvDelimiter;
  headers: string[];
  rows: string[][];
  totalRowCount: number;
  columnCount: number;
  truncated: boolean;
  maxRows: number;
};

export const DEFAULT_CSV_MAX_ROWS = 5_000;

export const CALLOUT_DEFAULT_LABELS: Readonly<Record<CalloutKind, string>> = {
  note: '备注',
  tip: '提示',
  important: '重要',
  warning: '注意',
  caution: '警告',
};

const CALLOUT_MARKER_RE =
  /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+([^\r\n]*))?(?:\r?\n([\s\S]*))?$/i;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function parseInlineYamlArray(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];

  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        current += ch + inner[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      const cleaned = unquoteYamlScalar(current);
      if (cleaned) items.push(cleaned);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = unquoteYamlScalar(current);
  if (tail) items.push(tail);
  return items;
}

function parseSimpleYamlEntries(yamlLines: readonly string[]): FrontmatterEntry[] {
  const entries: FrontmatterEntry[] = [];
  let idx = 0;

  while (idx < yamlLines.length) {
    const rawLine = yamlLines[idx] ?? '';
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      idx += 1;
      continue;
    }

    // YAML 1.2 requires whitespace or end-of-line immediately after `:` for mapping keys,
    // and any non-mapping top-level prose line invalidates the block as frontmatter so
    // prose/URLs between two `---` dividers are never swallowed.
    const keyMatch = /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*:(?:[ \t]+(.*)|[ \t]*)$/.exec(rawLine);
    if (!keyMatch) {
      return [];
    }

    const key = keyMatch[1]!.trim();
    const rest = (keyMatch[2] ?? '').trim();

    if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      const blockLines: string[] = [];
      let next = idx + 1;
      while (next < yamlLines.length) {
        const candidate = yamlLines[next] ?? '';
        if (candidate.trim() === '') {
          blockLines.push('');
          next += 1;
          continue;
        }
        if (/^[ \t]+/.test(candidate)) {
          blockLines.push(candidate.trim());
          next += 1;
          continue;
        }
        break;
      }
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
        blockLines.pop();
      }
      const joiner = rest.startsWith('>') ? ' ' : '\n';
      entries.push({ key, value: blockLines.join(joiner) });
      idx = next;
      continue;
    }

    if (rest === '') {
      const listItems: string[] = [];
      const nestedLines: string[] = [];
      let next = idx + 1;
      while (next < yamlLines.length) {
        const candidate = yamlLines[next] ?? '';
        const candidateTrimmed = candidate.trim();
        if (!candidateTrimmed || candidateTrimmed.startsWith('#')) {
          next += 1;
          continue;
        }
        if (!/^[ \t]+/.test(candidate)) {
          break;
        }
        const listMatch = /^[ \t]+-\s+(.*)$/.exec(candidate);
        if (listMatch) {
          const itemVal = unquoteYamlScalar(listMatch[1]!);
          if (itemVal) listItems.push(itemVal);
        } else {
          nestedLines.push(candidateTrimmed);
        }
        next += 1;
      }
      if (listItems.length > 0) {
        entries.push({
          key,
          value: listItems.join(', '),
          isList: true,
          items: listItems,
        });
      } else {
        entries.push({
          key,
          value: nestedLines.join('; '),
        });
      }
      idx = next;
      continue;
    }

    const inlineArray = parseInlineYamlArray(rest);
    if (inlineArray !== null) {
      entries.push({
        key,
        value: inlineArray.join(', '),
        isList: true,
        items: inlineArray,
      });
      idx += 1;
      continue;
    }

    entries.push({
      key,
      value: unquoteYamlScalar(rest),
    });
    idx += 1;
  }

  return entries;
}

/**
 * Extracts a leading YAML frontmatter block (`---\n...\n---`) from a Markdown document
 * while returning the exact `bodyLineOffset` so downstream `data-source-line` attributes
 * stay aligned with the original source file's 1-based line numbers.
 */
export function parseMarkdownFrontmatter(content: string): ParsedMarkdownFrontmatter {
  if (!content) {
    return { entries: [], bodyLineOffset: 0, bodyContent: content, rawYaml: null };
  }

  const withoutBom = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const rawLines = withoutBom.split(/(?<=\n)/);
  const firstLineText = (rawLines[0] ?? '').replace(/\r?\n$/, '');
  if (!/^---[ \t]*$/.test(firstLineText)) {
    return { entries: [], bodyLineOffset: 0, bodyContent: content, rawYaml: null };
  }

  let closingIdx = -1;
  for (let i = 1; i < rawLines.length; i += 1) {
    const lineText = (rawLines[i] ?? '').replace(/\r?\n$/, '');
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lineText)) {
      closingIdx = i;
      break;
    }
  }

  if (closingIdx <= 1) {
    return { entries: [], bodyLineOffset: 0, bodyContent: content, rawYaml: null };
  }

  const yamlLines = rawLines
    .slice(1, closingIdx)
    .map((line) => line.replace(/\r?\n$/, ''));
  const entries = parseSimpleYamlEntries(yamlLines);
  if (entries.length === 0) {
    return { entries: [], bodyLineOffset: 0, bodyContent: content, rawYaml: null };
  }

  const bodyLineOffset = closingIdx + 1;
  const bodyContent = rawLines.slice(bodyLineOffset).join('');
  return {
    entries,
    bodyLineOffset,
    bodyContent,
    rawYaml: yamlLines.join('\n'),
  };
}

/**
 * Parses a GitHub/Obsidian callout marker (`[!NOTE]` / `[!TIP]` / `[!IMPORTANT]` /
 * `[!WARNING]` / `[!CAUTION]`) from the leading text of a Markdown blockquote paragraph.
 */
export function parseCalloutLeadText(rawText: string): ParsedCalloutLead | null {
  const match = CALLOUT_MARKER_RE.exec(rawText);
  if (!match) return null;
  const kind = match[1]!.toLowerCase() as CalloutKind;
  const rawTitle = (match[2] ?? '').trim();
  const remainder = match[3] !== undefined ? match[3] : null;
  return {
    meta: {
      kind,
      label: CALLOUT_DEFAULT_LABELS[kind],
      customTitle: rawTitle.length > 0 ? rawTitle : null,
    },
    remainderText: remainder,
  };
}

/**
 * Detects whether delimited text uses comma (`,`) or tab (`\t`) separation by inspecting
 * the filename extension first and falling back to quote-aware delimiter counts on the first row.
 */
export function detectCsvDelimiter(content: string, fileName?: string): CsvDelimiter {
  if (fileName && /\.tsv$/i.test(fileName.trim())) {
    return '\t';
  }
  const clean = content.startsWith('\uFEFF') ? content.slice(1) : content;
  let commaCount = 0;
  let tabCount = 0;
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (commaCount > 0 || tabCount > 0) break;
      continue;
    }
    if (ch === ',') commaCount += 1;
    else if (ch === '\t') tabCount += 1;
  }

  return tabCount > 0 && tabCount > commaCount ? '\t' : ',';
}

/**
 * RFC-4180 compliant streaming CSV / TSV parser:
 * - Handles double-quoted fields, escaped `""`, embedded delimiters and embedded newlines;
 * - Auto-detects comma vs tab delimiters;
 * - Enforces `maxRows` cap (default 5,000) to protect memory on giant spreadsheets while
 *   still counting exact `totalRowCount`.
 */
export function parseDelimitedTable(
  content: string,
  options?: {
    fileName?: string;
    delimiter?: CsvDelimiter;
    maxRows?: number;
  },
): ParsedCsvTable {
  const maxRows = Math.max(1, Math.floor(options?.maxRows ?? DEFAULT_CSV_MAX_ROWS));
  const clean = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const delimiter = options?.delimiter ?? detectCsvDelimiter(clean, options?.fileName);

  if (clean.trim().length === 0) {
    return {
      delimiter,
      headers: [],
      rows: [],
      totalRowCount: 0,
      columnCount: 0,
      truncated: false,
      maxRows,
    };
  }

  let headers: string[] | null = null;
  const rows: string[][] = [];
  let totalRowCount = 0;
  let columnCount = 0;

  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let fieldJustClosedQuote = false;
  let collectingFields = true;
  let hasSkippedRowContent = false;

  const commitRow = () => {
    // Ignore a completely empty trailing row caused by a final newline.
    if (currentRow.length === 1 && currentRow[0] === '' && headers !== null) {
      currentRow = [];
      return;
    }
    if (headers === null) {
      if (currentRow.length === 1 && currentRow[0] === '') {
        currentRow = [];
        return;
      }
      headers = currentRow;
      columnCount = Math.max(columnCount, headers.length);
    } else {
      totalRowCount += 1;
      if (rows.length < maxRows) {
        rows.push(currentRow);
        columnCount = Math.max(columnCount, currentRow.length);
      } else {
        collectingFields = false;
        hasSkippedRowContent = false;
      }
    }
    currentRow = [];
  };

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;

    if (inQuotes) {
      if (!collectingFields) hasSkippedRowContent = true;
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          if (collectingFields) currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
          fieldJustClosedQuote = true;
        }
      } else if (collectingFields) {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"' && currentField.length === 0 && !fieldJustClosedQuote) {
      if (!collectingFields) hasSkippedRowContent = true;
      inQuotes = true;
      continue;
    }

    if (ch === delimiter) {
      if (collectingFields) {
        currentRow.push(currentField);
        currentField = '';
      } else {
        hasSkippedRowContent = true;
      }
      fieldJustClosedQuote = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') {
        i += 1;
      }
      if (collectingFields) {
        currentRow.push(currentField);
        currentField = '';
        fieldJustClosedQuote = false;
        commitRow();
      } else {
        fieldJustClosedQuote = false;
        if (hasSkippedRowContent) {
          totalRowCount += 1;
          hasSkippedRowContent = false;
        }
      }
      continue;
    }

    if (collectingFields) {
      currentField += ch;
    } else {
      hasSkippedRowContent = true;
    }
    fieldJustClosedQuote = false;
  }

  // Commit final record if EOF wasn't preceded by a newline.
  if (collectingFields) {
    if (currentField.length > 0 || currentRow.length > 0 || fieldJustClosedQuote) {
      currentRow.push(currentField);
      commitRow();
    }
  } else if (hasSkippedRowContent) {
    totalRowCount += 1;
  }

  const finalHeaders = headers ?? [];
  const normalizedHeaders = Array.from({ length: columnCount }, (_, idx) => finalHeaders[idx] ?? '');
  const normalizedRows = rows.map((row) =>
    row.length === columnCount
      ? row
      : Array.from({ length: columnCount }, (_, idx) => row[idx] ?? ''),
  );

  return {
    delimiter,
    headers: normalizedHeaders,
    rows: normalizedRows,
    totalRowCount,
    columnCount,
    truncated: totalRowCount > maxRows,
    maxRows,
  };
}

/** Numeric-aware comparator for CSV column sorting (empty cells always sort after non-empty cells). */
export function compareCsvCellValues(leftRaw: string, rightRaw: string): number {
  const left = leftRaw.trim();
  const right = rightRaw.trim();
  if (left === right) return 0;
  if (!left) return 1;
  if (!right) return -1;

  const leftNum = Number(left);
  const rightNum = Number(right);
  if (Number.isFinite(leftNum) && Number.isFinite(rightNum)) {
    return leftNum - rightNum;
  }

  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}
