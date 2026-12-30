import { useSyncExternalStore } from 'react';

export const FRIDAY_QUOTE_TO_CHAT_EVENT = 'friday:quote-to-chat' as const;
export const FRIDAY_PENDING_QUOTE_QUEUE_KEY = '__FRIDAY_PENDING_QUOTE_TO_CHAT_QUEUE__' as const;
export const STAGED_QUOTES_STORAGE_KEY = 'friday:v361:staged-quotes' as const;
export const QUOTE_FLOAT_SHOW_DELAY_MS = 240;
export const QUOTE_DBLCLICK_SUPPRESS_MS = 450;
const MAX_PENDING_QUOTES = 20;
const MAX_STAGED_QUOTES = 30;
const MAX_QUOTE_LINES = 40;
const MAX_QUOTE_CHARS = 2400;

/**
 * Contract D event payload for `friday:quote-to-chat`.
 * Optional `note` carries a user-written annotation from the local staged tray without breaking
 * standard `{ text, filePath, startLine?, endLine? }` consumers.
 */
export type QuoteToChatDetail = {
  text: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  note?: string;
};

export type StagedQuoteItem = {
  id: string;
  filePath: string;
  fileName: string;
  startLine?: number;
  endLine?: number;
  text: string;
  note: string;
  createdAt: number;
};

export type ExtractedSelectionQuote = {
  text: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  anchorPosition: {
    top: number;
    left: number;
  };
};

type WindowWithPendingQuotes = Window & {
  [FRIDAY_PENDING_QUOTE_QUEUE_KEY]?: QuoteToChatDetail[];
};

function sanitizePositiveLine(value: number | undefined | null): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded > 0 ? rounded : undefined;
}

export function extractFileNameFromPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.split('/').pop() || filePath;
}

/** Formats a clean `path:start-end` location tag for a quoted snippet. */
export function formatQuoteLocation(
  filePath: string,
  startLine?: number,
  endLine?: number,
): string {
  const cleanPath = filePath.trim();
  const start = sanitizePositiveLine(startLine);
  const end = sanitizePositiveLine(endLine);
  if (start && end && end > start) {
    return `${cleanPath}:${start}-${end}`;
  }
  if (start) {
    return `${cleanPath}:${start}`;
  }
  return cleanPath;
}

/** Formats a compact line badge (`L12-L15` or `L8`) for floating bar & tray chips. */
export function formatQuoteLineBadge(startLine?: number, endLine?: number): string | null {
  const start = sanitizePositiveLine(startLine);
  const end = sanitizePositiveLine(endLine);
  if (start && end && end > start) {
    return `L${start}-L${end}`;
  }
  if (start) {
    return `L${start}`;
  }
  return null;
}

function normalizeExcerptText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  let first = 0;
  let last = rawLines.length - 1;
  while (first <= last && rawLines[first]!.trim().length === 0) {
    first += 1;
  }
  while (last >= first && rawLines[last]!.trim().length === 0) {
    last -= 1;
  }
  if (first > last) return '';
  let lines = rawLines.slice(first, last + 1);
  let truncated = false;
  if (lines.length > MAX_QUOTE_LINES) {
    lines = lines.slice(0, MAX_QUOTE_LINES);
    truncated = true;
  }
  let joined = lines.join('\n');
  if (joined.length > MAX_QUOTE_CHARS) {
    joined = joined.slice(0, MAX_QUOTE_CHARS).trimEnd();
    truncated = true;
  }
  return truncated ? `${joined}\n…` : joined;
}

/**
 * Formats a `QuoteToChatDetail` into a clean Markdown blockquote (`文件路径:起止行 + 摘录`),
 * optionally followed by the user's annotation note.
 */
export function formatQuoteToChatBlock(detail: QuoteToChatDetail): string {
  const excerpt = normalizeExcerptText(detail.text);
  const location = formatQuoteLocation(detail.filePath, detail.startLine, detail.endLine);
  const note = typeof detail.note === 'string' ? detail.note.trim() : '';

  const lines: string[] = [];
  if (location) {
    lines.push(`> \`${location}\``);
  }
  if (excerpt) {
    for (const excerptLine of excerpt.split('\n')) {
      lines.push(excerptLine.length > 0 ? `> ${excerptLine}` : '>');
    }
  }
  if (note) {
    lines.push(note);
  }
  return lines.join('\n');
}

function normalizeQuoteDetail(detail: QuoteToChatDetail): QuoteToChatDetail | null {
  const filePath = typeof detail.filePath === 'string' ? detail.filePath.trim() : '';
  const text = normalizeExcerptText(typeof detail.text === 'string' ? detail.text : '');
  if (!text) return null;
  const start = sanitizePositiveLine(detail.startLine);
  const rawEnd = sanitizePositiveLine(detail.endLine);
  const end = start && rawEnd ? Math.max(start, rawEnd) : rawEnd;
  const note = typeof detail.note === 'string' && detail.note.trim() ? detail.note.trim() : undefined;
  return {
    text,
    filePath,
    ...(start !== undefined ? { startLine: start } : {}),
    ...(end !== undefined ? { endLine: end } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

/**
 * Dispatches Contract D `friday:quote-to-chat` on `window`.
 * When no editable `GroupChatComposer` is currently mounted to consume the cancelable event,
 * buffers the payload in a bounded `window` queue so it drains immediately once Group Chat opens.
 */
export function dispatchQuoteToChat(rawDetail: QuoteToChatDetail): boolean {
  if (typeof window === 'undefined') return false;
  const normalized = normalizeQuoteDetail(rawDetail);
  if (!normalized) return false;

  const event = new CustomEvent<QuoteToChatDetail>(FRIDAY_QUOTE_TO_CHAT_EVENT, {
    detail: normalized,
    cancelable: true,
  });
  window.dispatchEvent(event);

  if (!event.defaultPrevented) {
    const win = window as WindowWithPendingQuotes;
    const queue = Array.isArray(win[FRIDAY_PENDING_QUOTE_QUEUE_KEY])
      ? win[FRIDAY_PENDING_QUOTE_QUEUE_KEY]!
      : [];
    queue.push(normalized);
    if (queue.length > MAX_PENDING_QUOTES) {
      queue.splice(0, queue.length - MAX_PENDING_QUOTES);
    }
    win[FRIDAY_PENDING_QUOTE_QUEUE_KEY] = queue;
  }
  return true;
}

/** Drains any quotes buffered while `GroupChatComposer` was unmounted. */
export function consumePendingQuotesToChat(): QuoteToChatDetail[] {
  if (typeof window === 'undefined') return [];
  const win = window as WindowWithPendingQuotes;
  const queue = win[FRIDAY_PENDING_QUOTE_QUEUE_KEY];
  if (!Array.isArray(queue) || queue.length === 0) return [];
  win[FRIDAY_PENDING_QUOTE_QUEUE_KEY] = [];
  return queue;
}

function isNodeInsideIgnoredQuoteUi(node: Node | null): boolean {
  if (!node) return false;
  const el = node instanceof HTMLElement ? node : node.parentElement;
  if (!el) return false;
  return Boolean(
    el.closest(
      '[data-quote-ignore="true"], input, textarea, select, [contenteditable="true"], .xterm',
    ),
  );
}

function readSourceLineBounds(
  node: Node | null,
  container: HTMLElement,
): { start: number; end: number } | null {
  if (!node) return null;
  let current: HTMLElement | null =
    node instanceof HTMLElement ? node : node.parentElement;
  while (current && current !== container) {
    const startRaw = current.getAttribute('data-source-line');
    if (startRaw) {
      const start = Number.parseInt(startRaw, 10);
      if (Number.isInteger(start) && start > 0) {
        const endRaw = current.getAttribute('data-source-end-line');
        const parsedEnd = endRaw ? Number.parseInt(endRaw, 10) : start;
        const end = Number.isInteger(parsedEnd) && parsedEnd >= start ? parsedEnd : start;
        return { start, end };
      }
    }
    current = current.parentElement;
  }
  return null;
}

function collectIntersectingLineRange(
  range: Range,
  container: HTMLElement,
): { startLine?: number; endLine?: number } {
  const startBounds = readSourceLineBounds(range.startContainer, container);
  const endBounds = readSourceLineBounds(range.endContainer, container);

  let minLine: number | undefined;
  let maxLine: number | undefined;

  const include = (bounds: { start: number; end: number } | null) => {
    if (!bounds) return;
    minLine = minLine === undefined ? bounds.start : Math.min(minLine, bounds.start);
    maxLine = maxLine === undefined ? bounds.end : Math.max(maxLine, bounds.end);
  };

  include(startBounds);
  include(endBounds);

  if (minLine === undefined || maxLine === undefined || range.startContainer === container || range.endContainer === container) {
    const lineEls = container.querySelectorAll<HTMLElement>('[data-source-line]');
    for (const el of lineEls) {
      let intersects = false;
      if (typeof range.intersectsNode === 'function') {
        try {
          intersects = range.intersectsNode(el);
        } catch {
          intersects = false;
        }
      }
      if (!intersects) continue;
      const start = Number.parseInt(el.getAttribute('data-source-line') || '', 10);
      if (!Number.isInteger(start) || start <= 0) continue;
      const endRaw = el.getAttribute('data-source-end-line');
      const parsedEnd = endRaw ? Number.parseInt(endRaw, 10) : start;
      const end = Number.isInteger(parsedEnd) && parsedEnd >= start ? parsedEnd : start;
      include({ start, end });
    }
  }

  return {
    ...(minLine !== undefined ? { startLine: minLine } : {}),
    ...(maxLine !== undefined ? { endLine: maxLine } : {}),
  };
}

/**
 * Inspects the current browser Selection inside `container` (Code / Diff / Markdown read-only body)
 * and extracts the selected text, resolved `startLine`/`endLine`, and container-relative floating bar coordinates.
 */
export function extractSelectionQuoteFromContainer(
  container: HTMLElement | null,
  filePath: string,
): ExtractedSelectionQuote | null {
  if (!container || typeof window === 'undefined') return null;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const range = selection.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null;
  }
  if (
    isNodeInsideIgnoredQuoteUi(range.startContainer)
    || isNodeInsideIgnoredQuoteUi(range.endContainer)
  ) {
    return null;
  }

  const text = normalizeExcerptText(selection.toString());
  if (!text) return null;

  const { startLine, endLine } = collectIntersectingLineRange(range, container);

  const containerRect = container.getBoundingClientRect();
  const rangeRect = range.getBoundingClientRect();
  const hasRealRect =
    rangeRect.width > 0
    || rangeRect.height > 0
    || rangeRect.top !== 0
    || rangeRect.left !== 0;

  let top = 12;
  let left = 16;
  if (hasRealRect) {
    const relativeTop = rangeRect.top - containerRect.top + container.scrollTop;
    const relativeLeft = rangeRect.left - containerRect.left + container.scrollLeft;
    top = Math.max(8, relativeTop - 40);
    const maxLeft = Math.max(12, container.clientWidth - 260);
    left = Math.max(12, Math.min(relativeLeft, maxLeft));
  }

  return {
    text,
    filePath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    anchorPosition: { top, left },
  };
}

// ---------------------------------------------------------------------------
// Local Staged Quote / Annotation Draft Store (persisted across file switches)
// ---------------------------------------------------------------------------

let stagedQuoteSeq = 0;
let stagedQuotesState: StagedQuoteItem[] = loadInitialStagedQuotes();
const stagedQuotesListeners = new Set<() => void>();

function loadInitialStagedQuotes(): StagedQuoteItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage?.getItem(STAGED_QUOTES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: StagedQuoteItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : '';
      const filePath = typeof rec.filePath === 'string' ? rec.filePath.trim() : '';
      const text = typeof rec.text === 'string' ? normalizeExcerptText(rec.text) : '';
      if (!id || !filePath || !text) continue;
      const startLine = sanitizePositiveLine(rec.startLine as number | undefined);
      const endLine = sanitizePositiveLine(rec.endLine as number | undefined);
      valid.push({
        id,
        filePath,
        fileName:
          typeof rec.fileName === 'string' && rec.fileName.trim()
            ? rec.fileName.trim()
            : extractFileNameFromPath(filePath),
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        text,
        note: typeof rec.note === 'string' ? rec.note : '',
        createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
      });
    }
    return valid.slice(-MAX_STAGED_QUOTES);
  } catch {
    return [];
  }
}

function persistStagedQuotes(items: readonly StagedQuoteItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    if (items.length === 0) {
      window.sessionStorage?.removeItem(STAGED_QUOTES_STORAGE_KEY);
    } else {
      window.sessionStorage?.setItem(STAGED_QUOTES_STORAGE_KEY, JSON.stringify(items));
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function emitStagedQuotesChange(): void {
  persistStagedQuotes(stagedQuotesState);
  for (const listener of stagedQuotesListeners) {
    listener();
  }
}

export function getStagedQuotesSnapshot(): readonly StagedQuoteItem[] {
  return stagedQuotesState;
}

export function subscribeStagedQuotes(listener: () => void): () => void {
  stagedQuotesListeners.add(listener);
  return () => {
    stagedQuotesListeners.delete(listener);
  };
}

export function useStagedQuotes(): readonly StagedQuoteItem[] {
  return useSyncExternalStore(
    subscribeStagedQuotes,
    getStagedQuotesSnapshot,
    getStagedQuotesSnapshot,
  );
}

export function addStagedQuote(input: QuoteToChatDetail): StagedQuoteItem | null {
  const normalized = normalizeQuoteDetail(input);
  if (!normalized || !normalized.filePath) return null;

  // Deduplicate exact identical quote (same file, line range, and excerpt) to keep tray clean.
  const existing = stagedQuotesState.find(
    (item) =>
      item.filePath === normalized.filePath
      && item.startLine === normalized.startLine
      && item.endLine === normalized.endLine
      && item.text === normalized.text,
  );
  if (existing) {
    if (normalized.note && normalized.note !== existing.note) {
      updateStagedQuoteNote(existing.id, normalized.note);
      return stagedQuotesState.find((item) => item.id === existing.id) ?? existing;
    }
    return existing;
  }

  stagedQuoteSeq += 1;
  const item: StagedQuoteItem = {
    id: `quote-${Date.now()}-${stagedQuoteSeq}`,
    filePath: normalized.filePath,
    fileName: extractFileNameFromPath(normalized.filePath),
    ...(normalized.startLine !== undefined ? { startLine: normalized.startLine } : {}),
    ...(normalized.endLine !== undefined ? { endLine: normalized.endLine } : {}),
    text: normalized.text,
    note: normalized.note ?? '',
    createdAt: Date.now(),
  };

  const next = [...stagedQuotesState, item];
  stagedQuotesState = next.length > MAX_STAGED_QUOTES ? next.slice(next.length - MAX_STAGED_QUOTES) : next;
  emitStagedQuotesChange();
  return item;
}

export function updateStagedQuoteNote(id: string, note: string): void {
  let changed = false;
  const next = stagedQuotesState.map((item) => {
    if (item.id !== id) return item;
    if (item.note === note) return item;
    changed = true;
    return { ...item, note };
  });
  if (!changed) return;
  stagedQuotesState = next;
  emitStagedQuotesChange();
}

export function removeStagedQuote(id: string): void {
  const next = stagedQuotesState.filter((item) => item.id !== id);
  if (next.length === stagedQuotesState.length) return;
  stagedQuotesState = next;
  emitStagedQuotesChange();
}

export function clearStagedQuotes(): void {
  if (stagedQuotesState.length === 0) return;
  stagedQuotesState = [];
  emitStagedQuotesChange();
}

/** Dispatches a single staged quote via Contract D and removes it from the local staging tray. */
export function sendStagedQuoteToChat(id: string): boolean {
  const target = stagedQuotesState.find((item) => item.id === id);
  if (!target) return false;
  const sent = dispatchQuoteToChat({
    filePath: target.filePath,
    text: target.text,
    ...(target.startLine !== undefined ? { startLine: target.startLine } : {}),
    ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
    ...(target.note.trim() ? { note: target.note.trim() } : {}),
  });
  if (sent) {
    removeStagedQuote(id);
  }
  return sent;
}

/** Dispatches all staged quotes in order via Contract D and clears the local staging tray. */
export function sendAllStagedQuotesToChat(): number {
  if (stagedQuotesState.length === 0) return 0;
  const snapshot = [...stagedQuotesState];
  let sentCount = 0;
  for (const item of snapshot) {
    const ok = dispatchQuoteToChat({
      filePath: item.filePath,
      text: item.text,
      ...(item.startLine !== undefined ? { startLine: item.startLine } : {}),
      ...(item.endLine !== undefined ? { endLine: item.endLine } : {}),
      ...(item.note.trim() ? { note: item.note.trim() } : {}),
    });
    if (ok) sentCount += 1;
  }
  if (sentCount > 0) {
    clearStagedQuotes();
  }
  return sentCount;
}

/** Test-only helper to reset staged quotes & pending queue cleanly between tests. */
export function __resetQuoteToChatStoreForTests(): void {
  stagedQuotesState = [];
  if (typeof window !== 'undefined') {
    const win = window as WindowWithPendingQuotes;
    win[FRIDAY_PENDING_QUOTE_QUEUE_KEY] = [];
    try {
      window.sessionStorage?.removeItem(STAGED_QUOTES_STORAGE_KEY);
    } catch {
      // Ignore storage errors in tests.
    }
  }
  for (const listener of stagedQuotesListeners) {
    listener();
  }
}
