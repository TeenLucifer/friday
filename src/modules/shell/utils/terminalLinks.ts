import type { IBuffer, IBufferRange, ILink, ILinkHandler, Terminal } from '@xterm/xterm';

/** Local file reference parsed from an OSC 8 `file://` URI or plain terminal text. */
export type TerminalFileLinkTarget = {
  path: string;
  line: number | null;
  column: number | null;
};

/** Normalized destination for any clickable link inside an xterm.js terminal. */
export type TerminalLinkTarget =
  | { kind: 'web'; url: string }
  | ({ kind: 'file' } & TerminalFileLinkTarget);

/** A single detected link match inside a logical (possibly soft-wrapped) terminal line. */
export type DetectedTerminalLink = {
  start: number;
  end: number;
  text: string;
  target: TerminalLinkTarget;
};

type CellSpan = {
  startX: number;
  endX: number;
  y: number;
};

type LogicalLineExtraction = {
  text: string;
  cellPositions: CellSpan[];
  startRow: number;
  endRow: number;
};

type HoveredLinkState = {
  target: TerminalLinkTarget;
  range: IBufferRange;
  link?: ILink;
  isOsc: boolean;
};

type PendingLinkClick = {
  target: TerminalLinkTarget;
  range: IBufferRange;
  key: string;
};

type TerminalLinkInternals = Terminal & {
  _core?: {
    _mouseService?: {
      getCoords?: (
        event: MouseEvent,
        element: HTMLElement,
        colCount: number,
        rowCount: number,
      ) => [number, number] | undefined;
    };
    linkifier?: {
      currentLink?: {
        link?: ILink;
      };
    };
  };
};

type CreateTerminalLinkControllerOptions = {
  onOpenWebUrl?: (url: string) => void;
  onOpenFile?: (target: TerminalFileLinkTarget) => void;
};

const MAX_WRAPPED_LINES = 24;
const MAX_WRAPPED_CHARS = 4096;

// Box-drawing characters (U+2500..U+257F), CJK/fullwidth punctuation (U+3000..U+303F, U+FF00..U+FFEF),
// smart quotes (U+2018..U+201F), and whitespace/quotes/brackets never belong to a raw URL or path.
const WEB_URL_REGEX = /\bhttps?:\/\/[^\s"'`<>|\u2018-\u201F\u2500-\u257F\u3000-\u303F\uFF00-\uFFEF]+/gi;
const FILE_URI_REGEX = /\bfile:\/\/[^\s"'`<>|\u2018-\u201F\u2500-\u257F\u3000-\u303F\uFF00-\uFFEF]+/gi;
const QUOTED_WINDOWS_PATH_REGEX = /(["'])([A-Za-z]:[\\/][^"'`<>\r\n\u2500-\u257F]+)\1/g;
const WINDOWS_PATH_REGEX = /(?:^|(?<=[\s(\[{'"`「（【《：:=,，；;]))([A-Za-z]:[\\/][^\s"'`<>|*?()\[\]{}\u2018-\u201F\u2500-\u257F\u3000-\u303F\uFF00-\uFFEF]+(?:\(\d+(?:,\d+)?\))?)/g;
const POSIX_PATH_REGEX = /(?:^|(?<=[\s(\[{'"`「（【《：:=,，；;]))(\/[^\s"'`<>|*?()\[\]{}\u2018-\u201F\u2500-\u257F\u3000-\u303F\uFF00-\uFFEF]+(?:\(\d+(?:,\d+)?\))?)/g;
const RELATIVE_PATH_REGEX = /(?:^|(?<=[\s(\[{'"`「（【《：:=,，；;]))((?:\.\.?[\\/])?[\w.@+-]+(?:[\\/][\w.@%+-]+)+[\\/]?(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?|#L\d+C\d+|\(\d+(?:,\d+)?\))?)/g;
const BARE_FILE_WITH_LINE_REGEX = /(?:^|(?<=[\s(\[{'"`「（【《：:=,，；;]))([\w.-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?|#L\d+C\d+|\(\d+(?:,\d+)?\)))/g;

const EXTENSIONLESS_FILENAMES = new Set([
  'makefile',
  'dockerfile',
  'readme',
  'license',
  'changelog',
  'agents',
  'gemfile',
  'procfile',
  'rakefile',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.npmrc',
  '.nvmrc',
  '.env',
  '.env.local',
  '.env.example',
]);

const KNOWN_BARE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'md', 'markdown', 'yaml', 'yml',
  'css', 'scss', 'less', 'html', 'htm', 'py', 'go', 'rs', 'java', 'kt', 'swift',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'sh', 'bash', 'zsh', 'ps1',
  'bat', 'cmd', 'sql', 'toml', 'ini', 'cfg', 'conf', 'xml', 'svg', 'txt', 'log',
  'vue', 'svelte', 'graphql', 'gql', 'proto', 'prisma', 'gradle', 'cmake',
]);

const TRAILING_STRIP_CHARS = new Set([
  '.', ',', ';', ':', '!', '?', '\'', '"', '`',
  '，', '。', '；', '：', '！', '？', '、', '）', '」', '】', '》', '”', '’',
]);

/** Returns true when Cmd (macOS) or Ctrl (Windows/Linux) is pressed without Alt. */
export function isTerminalLinkModifierPressed(event: {
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}): boolean {
  return Boolean((event.metaKey || event.ctrlKey) && !event.altKey);
}

function defaultOpenWebUrl(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

function countOccurrences(text: string, char: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === char) count += 1;
  }
  return count;
}

function trimTrailingLinkNoise(raw: string): string {
  let text = raw;
  while (text.length > 0) {
    const last = text[text.length - 1];
    if (TRAILING_STRIP_CHARS.has(last)) {
      text = text.slice(0, -1);
      continue;
    }
    if (last === ')' && countOccurrences(text, ')') > countOccurrences(text, '(')) {
      text = text.slice(0, -1);
      continue;
    }
    if (last === ']' && countOccurrences(text, ']') > countOccurrences(text, '[')) {
      text = text.slice(0, -1);
      continue;
    }
    if (last === '}' && countOccurrences(text, '}') > countOccurrences(text, '{')) {
      text = text.slice(0, -1);
      continue;
    }
    if (last === '>' && countOccurrences(text, '>') > countOccurrences(text, '<')) {
      text = text.slice(0, -1);
      continue;
    }
    break;
  }
  return text;
}

function parsePositiveInt(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseHashLocation(hash: string): { line: number | null; column: number | null } {
  const cleaned = hash.replace(/^#/, '');
  if (!cleaned) return { line: null, column: null };

  // Matches #L10, #L10-L20, #L10C4, #L10-20
  const lMatch = cleaned.match(/^L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i);
  if (lMatch) {
    return {
      line: parsePositiveInt(lMatch[1]),
      column: parsePositiveInt(lMatch[2]),
    };
  }

  // Matches #10 or #10:4
  const numMatch = cleaned.match(/^(\d+)(?::(\d+))?$/);
  if (numMatch) {
    return {
      line: parsePositiveInt(numMatch[1]),
      column: parsePositiveInt(numMatch[2]),
    };
  }

  return { line: null, column: null };
}

/** Splits an optional trailing `:line`, `:line:col`, `(line,col)`, or `#Lline` suffix off a file path. */
export function parseFilePathWithLocation(raw: string): TerminalFileLinkTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let pathPart = trimmed;
  let line: number | null = null;
  let column: number | null = null;

  // `#L10-L20`, `#L10C4`, `#L10`
  const hashMatch = pathPart.match(/^(.*)#(L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|\d+(?::\d+)?)$/i);
  if (hashMatch && hashMatch[1]) {
    pathPart = hashMatch[1];
    const loc = parseHashLocation(hashMatch[2]);
    line = loc.line;
    column = loc.column;
  } else {
    // `(line,col)` or `(line)` (MSBuild / tsc)
    const parenMatch = pathPart.match(/^(.*)\((\d+)(?:,(\d+))?\)$/);
    if (parenMatch && parenMatch[1]) {
      pathPart = parenMatch[1];
      line = parsePositiveInt(parenMatch[2]);
      column = parsePositiveInt(parenMatch[3]);
    } else {
      // `:line:col` or `:line` — match two-number suffix first and guard against stripping Windows drive colon `D:`.
      const colonMatch = pathPart.match(/^(.+?):(\d+):(\d+)$/) ?? pathPart.match(/^(.+):(\d+)$/);
      if (colonMatch && colonMatch[1] && !/^[A-Za-z]$/.test(colonMatch[1])) {
        pathPart = colonMatch[1];
        line = parsePositiveInt(colonMatch[2]);
        column = parsePositiveInt(colonMatch[3]);
      }
    }
  }

  const normalizedPath = pathPart.trim();
  if (!normalizedPath) return null;

  return {
    path: normalizedPath,
    line,
    column,
  };
}

/** Parses an OSC 8 or raw terminal URI (`http:`, `https:`, or `file:`) into a typed link target. */
export function parseTerminalUri(uri: string): TerminalLinkTarget | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (!parsed.host) return null;
    return { kind: 'web', url: trimmed };
  }

  if (parsed.protocol === 'file:') {
    let decodedPathname = parsed.pathname;
    try {
      decodedPathname = decodeURIComponent(parsed.pathname);
    } catch {
      // Keep raw pathname when percent-encoding is malformed.
    }

    let filePath = decodedPathname;
    if (parsed.host && parsed.host.toLowerCase() !== 'localhost') {
      // UNC path: file://server/share/file -> //server/share/file
      filePath = `//${parsed.host}${decodedPathname}`;
    } else if (/^\/[A-Za-z]:[\\/]/.test(decodedPathname)) {
      // Windows drive URI: file:///D:/workbench/... -> D:/workbench/...
      filePath = decodedPathname.slice(1);
    }

    const hashLoc = parseHashLocation(parsed.hash);
    const parsedPath = parseFilePathWithLocation(filePath);
    if (!parsedPath) return null;

    return {
      kind: 'file',
      path: parsedPath.path,
      line: hashLoc.line ?? parsedPath.line,
      column: hashLoc.column ?? parsedPath.column,
    };
  }

  return null;
}

function isPlausiblePosixPath(target: TerminalFileLinkTarget): boolean {
  const clean = target.path.replace(/\/+$/, '');
  const segments = clean.split('/').filter(Boolean);
  if (segments.length < 2) return false;
  if (target.line !== null) return true;
  const last = segments[segments.length - 1];
  if (EXTENSIONLESS_FILENAMES.has(last.toLowerCase())) return true;
  // Require a plausible file extension (not purely numeric like `/v1.2`).
  return /\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(last);
}

function isPlausibleRelativePath(target: TerminalFileLinkTarget): boolean {
  const normalized = target.path.replace(/\\/g, '/');
  // Reject URL-like fragments or dates such as `2026/12/03`.
  if (/^\d+\/\d+(\/\d+)?$/.test(normalized)) return false;
  if (target.line !== null) return true;
  if (normalized.startsWith('./') || normalized.startsWith('../')) return true;
  if (normalized.endsWith('/')) return false;

  const segments = normalized.split('/').filter(Boolean);
  if (segments.length < 2) return false;
  const last = segments[segments.length - 1];
  if (EXTENSIONLESS_FILENAMES.has(last.toLowerCase())) return true;
  return /\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(last);
}

function hasOverlap(occupied: Array<[number, number]>, start: number, end: number): boolean {
  for (const [occStart, occEnd] of occupied) {
    if (start < occEnd && end > occStart) {
      return true;
    }
  }
  return false;
}

/** Finds all non-overlapping web URLs, `file://` URIs, and local file paths in a single logical line. */
export function findTerminalLinksInText(text: string): DetectedTerminalLink[] {
  if (!text) return [];

  const matches: DetectedTerminalLink[] = [];
  const occupied: Array<[number, number]> = [];

  const recordMatch = (start: number, end: number, rawText: string, target: TerminalLinkTarget) => {
    if (end <= start || hasOverlap(occupied, start, end)) return;
    occupied.push([start, end]);
    matches.push({ start, end, text: rawText, target });
  };

  // 1. HTTP/HTTPS web URLs.
  WEB_URL_REGEX.lastIndex = 0;
  for (let match = WEB_URL_REGEX.exec(text); match !== null; match = WEB_URL_REGEX.exec(text)) {
    const cleaned = trimTrailingLinkNoise(match[0]);
    const target = parseTerminalUri(cleaned);
    if (target && target.kind === 'web') {
      recordMatch(match.index, match.index + cleaned.length, cleaned, target);
    }
  }

  // 2. Plain-text file:// URIs.
  FILE_URI_REGEX.lastIndex = 0;
  for (let match = FILE_URI_REGEX.exec(text); match !== null; match = FILE_URI_REGEX.exec(text)) {
    const cleaned = trimTrailingLinkNoise(match[0]);
    const target = parseTerminalUri(cleaned);
    if (target && target.kind === 'file') {
      recordMatch(match.index, match.index + cleaned.length, cleaned, target);
    }
  }

  // 3. Quoted Windows paths (may contain spaces, e.g. "C:\Program Files\foo.txt").
  QUOTED_WINDOWS_PATH_REGEX.lastIndex = 0;
  for (let match = QUOTED_WINDOWS_PATH_REGEX.exec(text); match !== null; match = QUOTED_WINDOWS_PATH_REGEX.exec(text)) {
    const inner = match[2];
    const innerStart = match.index + 1;
    const parsed = parseFilePathWithLocation(inner);
    if (parsed) {
      recordMatch(innerStart, innerStart + inner.length, inner, { kind: 'file', ...parsed });
    }
  }

  // 4. Unquoted Windows absolute paths (`D:\...` or `D:/...`).
  WINDOWS_PATH_REGEX.lastIndex = 0;
  for (let match = WINDOWS_PATH_REGEX.exec(text); match !== null; match = WINDOWS_PATH_REGEX.exec(text)) {
    const raw = match[1];
    const cleaned = trimTrailingLinkNoise(raw);
    if (cleaned.length < 4) continue;
    const parsed = parseFilePathWithLocation(cleaned);
    if (parsed) {
      recordMatch(match.index, match.index + cleaned.length, cleaned, { kind: 'file', ...parsed });
    }
  }

  // 5. POSIX absolute paths (`/Users/.../file.ts`, `/d/workbench/...`).
  POSIX_PATH_REGEX.lastIndex = 0;
  for (let match = POSIX_PATH_REGEX.exec(text); match !== null; match = POSIX_PATH_REGEX.exec(text)) {
    const raw = match[1];
    const cleaned = trimTrailingLinkNoise(raw);
    const parsed = parseFilePathWithLocation(cleaned);
    if (parsed && isPlausiblePosixPath(parsed)) {
      recordMatch(match.index, match.index + cleaned.length, cleaned, { kind: 'file', ...parsed });
    }
  }

  // 6. Relative paths containing at least one slash (`src/App.tsx:42`, `./AGENTS.md`).
  RELATIVE_PATH_REGEX.lastIndex = 0;
  for (let match = RELATIVE_PATH_REGEX.exec(text); match !== null; match = RELATIVE_PATH_REGEX.exec(text)) {
    const raw = match[1];
    const cleaned = trimTrailingLinkNoise(raw);
    const parsed = parseFilePathWithLocation(cleaned);
    if (parsed && isPlausibleRelativePath(parsed)) {
      recordMatch(match.index, match.index + cleaned.length, cleaned, { kind: 'file', ...parsed });
    }
  }

  // 7. Bare filenames with explicit line numbers (`useShellTerminal.ts:269`, `AGENTS.md#L10`).
  BARE_FILE_WITH_LINE_REGEX.lastIndex = 0;
  for (let match = BARE_FILE_WITH_LINE_REGEX.exec(text); match !== null; match = BARE_FILE_WITH_LINE_REGEX.exec(text)) {
    const raw = match[1];
    const cleaned = trimTrailingLinkNoise(raw);
    const parsed = parseFilePathWithLocation(cleaned);
    if (!parsed || parsed.line === null) continue;
    const ext = parsed.path.split('.').pop()?.toLowerCase() ?? '';
    if (!KNOWN_BARE_EXTENSIONS.has(ext)) continue;
    recordMatch(match.index, match.index + cleaned.length, cleaned, { kind: 'file', ...parsed });
  }

  return matches.sort((left, right) => left.start - right.start);
}

/**
 * Extracts the complete soft-wrapped logical line containing `bufferLineNumber` (1-based)
 * together with an exact UTF-16 index -> 1-based terminal cell coordinate table.
 */
export function extractLogicalLine(
  buffer: IBuffer,
  bufferLineNumber: number,
): LogicalLineExtraction | null {
  const targetRow = bufferLineNumber - 1;
  const targetLine = buffer.getLine(targetRow);
  if (!targetLine) return null;

  let startRow = targetRow;
  while (startRow > 0 && targetRow - startRow < MAX_WRAPPED_LINES) {
    const current = buffer.getLine(startRow);
    if (!current?.isWrapped) break;
    startRow -= 1;
  }

  let endRow = targetRow;
  while (endRow + 1 < buffer.length && endRow - startRow + 1 < MAX_WRAPPED_LINES) {
    const next = buffer.getLine(endRow + 1);
    if (!next?.isWrapped) break;
    endRow += 1;
  }

  const nullCell = buffer.getNullCell();
  const nextNullCell = buffer.getNullCell();
  const parts: string[] = [];
  const cellPositions: CellSpan[] = [];
  let totalChars = 0;

  for (let row = startRow; row <= endRow && totalChars < MAX_WRAPPED_CHARS; row += 1) {
    const line = buffer.getLine(row);
    if (!line) continue;

    // On the last visual row of a paragraph, trim trailing empty cells just like translateToString(true).
    let lastNonEmptyCol = line.length - 1;
    if (row === endRow) {
      while (lastNonEmptyCol >= 0) {
        const cell = line.getCell(lastNonEmptyCol, nullCell);
        if (!cell) {
          lastNonEmptyCol -= 1;
          continue;
        }
        const chars = cell.getChars();
        const width = cell.getWidth();
        if (width === 0 || chars === '' || chars === ' ') {
          lastNonEmptyCol -= 1;
          continue;
        }
        break;
      }
      // Include the trailing cell of a wide character if lastNonEmptyCol landed on its start cell.
      if (lastNonEmptyCol >= 0) {
        const cell = line.getCell(lastNonEmptyCol, nullCell);
        if (cell && cell.getWidth() > 1) {
          lastNonEmptyCol = Math.min(line.length - 1, lastNonEmptyCol + cell.getWidth() - 1);
        }
      }
    }

    const nextLine = row < endRow ? buffer.getLine(row + 1) : undefined;
    for (let col = 0; col <= lastNonEmptyCol && totalChars < MAX_WRAPPED_CHARS; col += 1) {
      const cell = line.getCell(col, nullCell);
      if (!cell) continue;
      const width = cell.getWidth();
      if (width === 0) continue;

      const chars = cell.getChars();
      // xterm inserts an empty 1-col pad cell at the right edge when a 2-col character wraps to the next line.
      if (chars === '' && col === line.length - 1 && nextLine?.isWrapped) {
        const nextFirst = nextLine.getCell(0, nextNullCell);
        if (nextFirst && nextFirst.getWidth() === 2) {
          continue;
        }
      }

      const textChunk = chars === '' ? ' ' : chars;
      parts.push(textChunk);
      const span: CellSpan = {
        startX: col + 1,
        endX: col + width,
        y: row + 1,
      };
      for (let i = 0; i < textChunk.length; i += 1) {
        cellPositions.push(span);
      }
      totalChars += textChunk.length;
    }
  }

  return {
    text: parts.join(''),
    cellPositions,
    startRow,
    endRow,
  };
}

function isCellInsideRange(range: IBufferRange, col: number, bufferY: number, cols: number): boolean {
  const start = range.start.y * cols + range.start.x;
  const end = range.end.y * cols + range.end.x;
  const pos = bufferY * cols + col;
  return start <= pos && pos <= end;
}

function targetKey(target: TerminalLinkTarget): string {
  if (target.kind === 'web') return `web:${target.url}`;
  return `file:${target.path}:${target.line ?? ''}:${target.column ?? ''}`;
}

function getBufferCellFromMouseEvent(
  terminal: Terminal,
  screenElement: HTMLElement,
  event: MouseEvent,
): { x: number; y: number } | null {
  const buffer = terminal.buffer?.active;
  if (!buffer || terminal.cols <= 0 || terminal.rows <= 0) return null;

  const internalMouseService = (terminal as TerminalLinkInternals)._core?._mouseService;
  const xtermCoords = internalMouseService?.getCoords?.(event, screenElement, terminal.cols, terminal.rows);
  if (xtermCoords && xtermCoords[0] >= 1 && xtermCoords[1] >= 1) {
    return {
      x: xtermCoords[0],
      y: xtermCoords[1] + buffer.viewportY,
    };
  }

  const rect = screenElement.getBoundingClientRect?.();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const relX = event.clientX - rect.left;
  const relY = event.clientY - rect.top;
  if (relX < 0 || relY < 0 || relX > rect.width || relY > rect.height) return null;

  const col = Math.min(terminal.cols, Math.max(1, Math.floor((relX / rect.width) * terminal.cols) + 1));
  const row = Math.min(terminal.rows, Math.max(1, Math.floor((relY / rect.height) * terminal.rows) + 1));
  return {
    x: col,
    y: row + buffer.viewportY,
  };
}

function buildLinksForLine(
  buffer: IBuffer,
  bufferLineNumber: number,
): Array<{ range: IBufferRange; text: string; target: TerminalLinkTarget }> {
  const extracted = extractLogicalLine(buffer, bufferLineNumber);
  if (!extracted || !extracted.text) return [];

  const detected = findTerminalLinksInText(extracted.text);
  const results: Array<{ range: IBufferRange; text: string; target: TerminalLinkTarget }> = [];

  for (const item of detected) {
    const startSpan = extracted.cellPositions[item.start];
    const endSpan = extracted.cellPositions[item.end - 1];
    if (!startSpan || !endSpan) continue;
    if (bufferLineNumber < startSpan.y || bufferLineNumber > endSpan.y) continue;

    results.push({
      range: {
        start: { x: startSpan.startX, y: startSpan.y },
        end: { x: endSpan.endX, y: endSpan.y },
      },
      text: item.text,
      target: item.target,
    });
  }

  return results;
}

/**
 * Creates a terminal link controller combining:
 * - OSC 8 `linkHandler` (`allowNonHttpProtocols: true` for `file:///` + `http(s)://`),
 * - unified wrapped-line text link provider (HTTP/HTTPS URLs, `file://` URIs, Windows/POSIX/relative paths with `:line`),
 * - `Cmd`/`Ctrl` modifier-gated hover underline + pointer cursor, and
 * - TUI mouse-reporting bypass so `Cmd/Ctrl + Left Click` opens links without leaking clicks into the PTY.
 */
export function createTerminalLinkController(options: CreateTerminalLinkControllerOptions) {
  const openWebUrl = options.onOpenWebUrl ?? defaultOpenWebUrl;
  const onOpenFile = options.onOpenFile;

  let terminalInstance: Terminal | null = null;
  let modifierPressed = false;
  let hoveredLink: HoveredLinkState | null = null;
  let pendingClick: PendingLinkClick | null = null;
  const handledMouseEvents = new WeakSet<MouseEvent>();

  const activateTarget = (target: TerminalLinkTarget): void => {
    if (target.kind === 'web') {
      openWebUrl(target.url);
      return;
    }
    onOpenFile?.({
      path: target.path,
      line: target.line,
      column: target.column,
    });
  };

  const syncHoveredDecorations = (active: boolean): void => {
    if (!hoveredLink) return;
    const targetLink = hoveredLink.isOsc
      ? (terminalInstance as TerminalLinkInternals | null)?._core?.linkifier?.currentLink?.link
      : hoveredLink.link;
    if (!targetLink?.decorations) return;
    targetLink.decorations.underline = active;
    targetLink.decorations.pointerCursor = active;
  };

  const setModifierPressed = (next: boolean): void => {
    if (modifierPressed === next) return;
    modifierPressed = next;
    syncHoveredDecorations(next);
  };

  const linkHandler: ILinkHandler = {
    allowNonHttpProtocols: true,
    activate: (event, uri) => {
      if (!isTerminalLinkModifierPressed(event) || event.button !== 0) return;
      if (handledMouseEvents.has(event)) return;
      const target = parseTerminalUri(uri);
      if (!target) return;
      handledMouseEvents.add(event);
      activateTarget(target);
    },
    hover: (event, uri, range) => {
      const target = parseTerminalUri(uri);
      if (!target) return;
      hoveredLink = { target, range, isOsc: true };
      const active = isTerminalLinkModifierPressed(event) || modifierPressed;
      modifierPressed = active;
      // xterm installs reactive decoration setters right after calling hover(), so sync on microtask.
      queueMicrotask(() => {
        if (hoveredLink?.isOsc) {
          syncHoveredDecorations(modifierPressed);
        }
      });
    },
    leave: () => {
      if (hoveredLink?.isOsc) {
        hoveredLink = null;
      }
    },
  };

  const resolveLinkAtMouseEvent = (
    terminal: Terminal,
    screenElement: HTMLElement,
    event: MouseEvent,
    resolveOptions?: {
      enableTextLinkProvider?: boolean;
      fallbackPending?: PendingLinkClick | null;
    },
  ): { target: TerminalLinkTarget; range: IBufferRange } | null => {
    const cell = getBufferCellFromMouseEvent(terminal, screenElement, event);
    if (!cell) return null;

    if (hoveredLink && isCellInsideRange(hoveredLink.range, cell.x, cell.y, terminal.cols)) {
      return { target: hoveredLink.target, range: hoveredLink.range };
    }

    const buffer = terminal.buffer?.active;
    if (buffer && (resolveOptions?.enableTextLinkProvider ?? true)) {
      const lineLinks = buildLinksForLine(buffer, cell.y);
      const matched = lineLinks.find((item) => isCellInsideRange(item.range, cell.x, cell.y, terminal.cols));
      if (matched) {
        return { target: matched.target, range: matched.range };
      }
    }

    // If a TUI repaint temporarily cleared Linkifier's OSC hover during click, preserve matching OSC range.
    const fallback = resolveOptions?.fallbackPending;
    if (fallback && isCellInsideRange(fallback.range, cell.x, cell.y, terminal.cols)) {
      return { target: fallback.target, range: fallback.range };
    }

    return null;
  };

  const attach = (
    terminal: Terminal,
    attachOptions?: { enableTextLinkProvider?: boolean },
  ): (() => void) => {
    terminalInstance = terminal;
    const enableTextLinkProvider = attachOptions?.enableTextLinkProvider ?? true;

    const providerDisposable = enableTextLinkProvider
      ? terminal.registerLinkProvider?.({
          provideLinks: (bufferLineNumber, callback) => {
            const buffer = terminal.buffer?.active;
            if (!buffer) {
              callback(undefined);
              return;
            }
            const detected = buildLinksForLine(buffer, bufferLineNumber);
            if (detected.length === 0) {
              callback(undefined);
              return;
            }

            const links: ILink[] = detected.map((item) => {
              const link: ILink = {
                range: item.range,
                text: item.text,
                decorations: {
                  underline: modifierPressed,
                  pointerCursor: modifierPressed,
                },
                activate: (event) => {
                  if (!isTerminalLinkModifierPressed(event) || event.button !== 0) return;
                  if (handledMouseEvents.has(event)) return;
                  handledMouseEvents.add(event);
                  activateTarget(item.target);
                },
                hover: (event) => {
                  hoveredLink = {
                    target: item.target,
                    range: item.range,
                    link,
                    isOsc: false,
                  };
                  const active = isTerminalLinkModifierPressed(event) || modifierPressed;
                  modifierPressed = active;
                  if (link.decorations) {
                    link.decorations.underline = active;
                    link.decorations.pointerCursor = active;
                  }
                  queueMicrotask(() => {
                    if (hoveredLink?.link === link) {
                      syncHoveredDecorations(modifierPressed);
                    }
                  });
                },
                leave: () => {
                  if (hoveredLink?.link === link) {
                    hoveredLink = null;
                  }
                },
              };
              return link;
            });

            callback(links);
          },
        })
      : undefined;

    const screenElement = terminal.element?.querySelector<HTMLElement>('.xterm-screen')
      ?? terminal.element
      ?? null;

    const handleKeyDown = (event: KeyboardEvent) => {
      setModifierPressed(isTerminalLinkModifierPressed(event));
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      setModifierPressed(isTerminalLinkModifierPressed(event));
    };
    const handleWindowBlur = () => {
      setModifierPressed(false);
      pendingClick = null;
    };
    const handleWindowMouseUp = () => {
      pendingClick = null;
    };

    const handleScreenMouseMove = (event: MouseEvent) => {
      setModifierPressed(isTerminalLinkModifierPressed(event));
    };

    // Registered on `.xterm-screen` (child of `.xterm`) in bubble phase AFTER xterm's Linkifier:
    // Linkifier records `_mouseDownLink` first, then we stop propagation before `.xterm`'s
    // `bindMouse()` (TUI mouse reporting) and `SelectionService` can hijack or swallow the click.
    const handleScreenMouseDown = (event: MouseEvent) => {
      const modActive = isTerminalLinkModifierPressed(event);
      setModifierPressed(modActive);
      if (!screenElement || event.button !== 0 || !modActive) {
        pendingClick = null;
        return;
      }

      const resolved = resolveLinkAtMouseEvent(terminal, screenElement, event, {
        enableTextLinkProvider,
      });
      if (!resolved) {
        pendingClick = null;
        return;
      }

      pendingClick = {
        target: resolved.target,
        range: resolved.range,
        key: targetKey(resolved.target),
      };
      event.preventDefault();
      event.stopPropagation();
    };

    const handleScreenMouseUp = (event: MouseEvent) => {
      const currentPending = pendingClick;
      pendingClick = null;
      if (!currentPending || !screenElement) return;

      event.preventDefault();
      event.stopPropagation();

      if (event.button !== 0 || !isTerminalLinkModifierPressed(event)) return;
      if (handledMouseEvents.has(event)) return;

      // Fallback activation when a TUI repaint invalidated Linkifier._mouseDownLink mid-click.
      const resolved = resolveLinkAtMouseEvent(terminal, screenElement, event, {
        enableTextLinkProvider,
        fallbackPending: currentPending,
      });
      if (resolved && targetKey(resolved.target) === currentPending.key) {
        handledMouseEvents.add(event);
        activateTarget(resolved.target);
      }
    };

    screenElement?.addEventListener('mousemove', handleScreenMouseMove);
    screenElement?.addEventListener('mousedown', handleScreenMouseDown);
    screenElement?.addEventListener('mouseup', handleScreenMouseUp);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('mouseup', handleWindowMouseUp);

    return () => {
      providerDisposable?.dispose?.();
      screenElement?.removeEventListener('mousemove', handleScreenMouseMove);
      screenElement?.removeEventListener('mousedown', handleScreenMouseDown);
      screenElement?.removeEventListener('mouseup', handleScreenMouseUp);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('mouseup', handleWindowMouseUp);
      hoveredLink = null;
      pendingClick = null;
      terminalInstance = null;
    };
  };

  return {
    linkHandler,
    attach,
  };
}
