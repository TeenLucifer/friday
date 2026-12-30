/**
 * Zero-DOM-mutation text search highlighting backed by the browser-native CSS Custom Highlight API
 * (`CSS.highlights` + `Highlight`).
 *
 * Used by `GroupChatSearchPanel` and `FileReadOnlyViewer` (`ViewerFindBar`) so search highlights
 * never inject `<mark>` wrappers or disturb syntax-highlighted DOM trees / quote line-number offsets.
 */

export const DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME = 'friday-search-match';
export const DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME = 'friday-search-active';
export const DEFAULT_MAX_SEARCH_MATCHES = 2000;

export type CollectTextSearchMatchesOptions = {
  /** Whether matching is case-sensitive (default `false`). */
  caseSensitive?: boolean;
  /** Upper bound on collected DOM `Range` objects to keep large files responsive (default `2000`). */
  maxMatches?: number;
  /** Optional predicate to skip non-content subtrees (e.g. line-number gutters or TOC outlines). */
  shouldSkipElement?: (element: Element) => boolean;
};

export type ApplyTextSearchHighlightsOptions = {
  /** Stable owner identifier so concurrent components never clobber each other's highlights. */
  ownerId: string;
  /** All matched DOM ranges in document order. */
  ranges: readonly Range[];
  /** Optional 0-based active match index highlighted with `activeName` instead of `matchName`. */
  activeIndex?: number;
  /** CSS `::highlight(<name>)` name for standard matches (default `'friday-search-match'`). */
  matchName?: string;
  /** CSS `::highlight(<name>)` name for the active match (default `'friday-search-active'`). */
  activeName?: string;
};

export type ApplyTextSearchHighlightsResult = {
  /** True when the runtime supports `CSS.highlights` + `Highlight` and ranges were registered. */
  supported: boolean;
  /** Total valid ranges supplied. */
  total: number;
  /** Resolved active index (`-1` when no active match is selected or `total === 0`). */
  activeIndex: number;
};

export type ClearTextSearchHighlightsOptions = {
  /** CSS `::highlight(<name>)` name for standard matches. */
  matchName?: string;
  /** CSS `::highlight(<name>)` name for the active match. */
  activeName?: string;
};

type HighlightRegistryLike = {
  get?: (name: string) => unknown;
  set: (name: string, value: unknown) => unknown;
  delete: (name: string) => boolean;
};

type HighlightConstructorLike = new (...ranges: Range[]) => unknown;

type TextSegment = {
  node: Text;
  start: number;
  end: number;
};

const SKIPPED_ELEMENT_TAGS = new Set([
  'AUDIO',
  'CANVAS',
  'IFRAME',
  'INPUT',
  'MATH',
  'NOSCRIPT',
  'OPTION',
  'SCRIPT',
  'SELECT',
  'STYLE',
  'SVG',
  'TEMPLATE',
  'TEXTAREA',
  'VIDEO',
]);

const BLOCK_BOUNDARY_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIALOG',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL',
]);

const NON_ASCII_RE = /[^\u0000-\u007f]/;
const COMBINING_MARK_RE = /^\p{M}$/u;

// Per-highlight-name owner registry: Map<highlightName, Map<ownerId, Range[]>>
const rangesByHighlightName = new Map<string, Map<string, Range[]>>();

function getHighlightGlobals(): {
  highlights: HighlightRegistryLike;
  HighlightCtor: HighlightConstructorLike;
} | null {
  const scope = globalThis as unknown as {
    CSS?: { highlights?: HighlightRegistryLike };
    Highlight?: HighlightConstructorLike;
  };
  const highlights = scope.CSS?.highlights;
  const HighlightCtor = scope.Highlight;
  if (
    !highlights
    || typeof highlights.set !== 'function'
    || typeof highlights.delete !== 'function'
    || typeof HighlightCtor !== 'function'
  ) {
    return null;
  }
  return { highlights, HighlightCtor };
}

/** Returns `true` when the current browser supports the CSS Custom Highlight API. */
export function isCssCustomHighlightSupported(): boolean {
  return getHighlightGlobals() !== null;
}

function isConnectedNonEmptyRange(range: Range): boolean {
  try {
    return Boolean(
      range
      && range.startContainer?.isConnected
      && range.endContainer?.isConnected
      && !range.collapsed,
    );
  } catch {
    return false;
  }
}

function syncHighlightRegistryName(highlightName: string): boolean {
  const globals = getHighlightGlobals();
  const ownerMap = rangesByHighlightName.get(highlightName);

  const combined: Range[] = [];
  if (ownerMap) {
    for (const [ownerId, ownerRanges] of Array.from(ownerMap.entries())) {
      const liveRanges = ownerRanges.filter(isConnectedNonEmptyRange);
      if (liveRanges.length === 0) {
        ownerMap.delete(ownerId);
      } else {
        if (liveRanges.length !== ownerRanges.length) {
          ownerMap.set(ownerId, liveRanges);
        }
        combined.push(...liveRanges);
      }
    }
    if (ownerMap.size === 0) {
      rangesByHighlightName.delete(highlightName);
    }
  }

  if (!globals) {
    return false;
  }

  try {
    if (combined.length === 0) {
      globals.highlights.delete(highlightName);
    } else {
      globals.highlights.set(highlightName, new globals.HighlightCtor(...combined));
    }
    return true;
  } catch {
    return false;
  }
}

function shouldSkipByDefault(element: Element): boolean {
  const tag = element.tagName.toUpperCase();
  if (SKIPPED_ELEMENT_TAGS.has(tag)) return true;
  if (element.hasAttribute('hidden')) return true;
  if (element.getAttribute('aria-hidden') === 'true') return true;
  if (element.getAttribute('data-search-highlight-ignore') === 'true') return true;
  return false;
}

function collectInlineTextRuns(
  container: HTMLElement,
  shouldSkipElement?: (element: Element) => boolean,
): Text[][] {
  const runs: Text[][] = [];
  let currentRun: Text[] = [];

  const flushRun = () => {
    if (currentRun.length > 0) {
      runs.push(currentRun);
      currentRun = [];
    }
  };

  const visit = (node: Node, isRoot: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      if (textNode.data.length > 0) {
        currentRun.push(textNode);
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }

    const element = node as Element;
    if (!isRoot && (shouldSkipByDefault(element) || shouldSkipElement?.(element))) {
      flushRun();
      return;
    }

    const tag = element.tagName.toUpperCase();
    if (tag === 'BR' || tag === 'HR') {
      flushRun();
      return;
    }

    const isBlockBoundary = !isRoot && BLOCK_BOUNDARY_TAGS.has(tag);
    if (isBlockBoundary) {
      flushRun();
    }

    for (let child = element.firstChild; child !== null; child = child.nextSibling) {
      visit(child, false);
    }

    if (isBlockBoundary) {
      flushRun();
    }
  };

  visit(container, true);
  flushRun();
  return runs;
}

function isNfcContinuationCodePoint(codePoint: number, charStr: string): boolean {
  if (codePoint >= 0x1160 && codePoint <= 0x11ff) {
    return true;
  }
  return COMBINING_MARK_RE.test(charStr);
}

function buildNormalizedRun(
  rawRun: string,
  caseSensitive: boolean,
): {
  normalized: string;
  normStartToRaw: number[] | null;
  normEndToRaw: number[] | null;
} {
  // Pure ASCII strings are already NFC and preserve 1:1 UTF-16 offsets across `toLowerCase()`.
  if (!NON_ASCII_RE.test(rawRun)) {
    return {
      normalized: caseSensitive ? rawRun : rawRun.toLowerCase(),
      normStartToRaw: null,
      normEndToRaw: null,
    };
  }

  const normalizedChunks: string[] = [];
  const normStartToRaw: number[] = [];
  const normEndToRaw: number[] = [];

  let i = 0;
  while (i < rawRun.length) {
    const clusterStart = i;
    const firstCp = rawRun.codePointAt(i);
    if (firstCp === undefined) break;
    i += firstCp > 0xffff ? 2 : 1;

    while (i < rawRun.length) {
      const nextCp = rawRun.codePointAt(i);
      if (nextCp === undefined) break;
      const step = nextCp > 0xffff ? 2 : 1;
      const charStr = rawRun.slice(i, i + step);
      if (!isNfcContinuationCodePoint(nextCp, charStr)) {
        break;
      }
      i += step;
    }

    const clusterEnd = i;
    const clusterRaw = rawRun.slice(clusterStart, clusterEnd);
    const nfc = clusterRaw.normalize('NFC');
    const normalizedCluster = caseSensitive ? nfc : nfc.toLowerCase();
    normalizedChunks.push(normalizedCluster);
    for (let j = 0; j < normalizedCluster.length; j += 1) {
      normStartToRaw.push(clusterStart);
      normEndToRaw.push(clusterEnd);
    }
  }

  return {
    normalized: normalizedChunks.join(''),
    normStartToRaw,
    normEndToRaw,
  };
}

function findSegmentIndex(segments: readonly TextSegment[], offset: number, isEnd: boolean): number {
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const seg = segments[mid]!;
    if (isEnd) {
      if (offset <= seg.start) {
        high = mid - 1;
      } else if (offset > seg.end) {
        low = mid + 1;
      } else {
        return mid;
      }
    } else if (offset < seg.start) {
      high = mid - 1;
    } else if (offset >= seg.end) {
      low = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

/**
 * Collects DOM `Range` objects for every non-overlapping match of `query` inside `container`.
 *
 * - Concatenates adjacent inline text nodes (so syntax-highlighted tokens like `<span>con</span><span>st</span>`
 *   still match `"const"`) without joining across block/line boundaries.
 * - Normalizes both text and query with Unicode NFC (and case-folding when `caseSensitive` is false)
 *   while mapping match bounds back to exact UTF-16 DOM offsets.
 * - Never mutates the DOM and works identically in jsdom / unsupported browsers.
 */
export function collectTextSearchMatches(
  container: HTMLElement | null | undefined,
  query: string,
  options: CollectTextSearchMatchesOptions = {},
): Range[] {
  if (!container || !query) return [];
  const doc = container.ownerDocument;
  if (!doc || typeof doc.createRange !== 'function') return [];

  const caseSensitive = options.caseSensitive ?? false;
  const maxMatches = Math.max(0, Math.trunc(options.maxMatches ?? DEFAULT_MAX_SEARCH_MATCHES));
  if (maxMatches === 0) return [];

  const nfcQuery = query.normalize('NFC');
  const normalizedQuery = caseSensitive ? nfcQuery : nfcQuery.toLowerCase();
  if (!normalizedQuery) return [];

  const runs = collectInlineTextRuns(container, options.shouldSkipElement);
  const ranges: Range[] = [];

  for (const runNodes of runs) {
    if (ranges.length >= maxMatches) break;

    const segments: TextSegment[] = [];
    let rawRun = '';
    let cursor = 0;
    for (const textNode of runNodes) {
      const value = textNode.data;
      if (!value) continue;
      segments.push({ node: textNode, start: cursor, end: cursor + value.length });
      rawRun += value;
      cursor += value.length;
    }
    if (segments.length === 0 || !rawRun) continue;

    const { normalized, normStartToRaw, normEndToRaw } = buildNormalizedRun(rawRun, caseSensitive);
    if (!normalized) continue;

    let searchFrom = 0;
    while (ranges.length < maxMatches) {
      const matchStart = normalized.indexOf(normalizedQuery, searchFrom);
      if (matchStart === -1) break;
      const matchEnd = matchStart + normalizedQuery.length;
      searchFrom = matchEnd;

      const rawStart = normStartToRaw ? normStartToRaw[matchStart] : matchStart;
      const rawEnd = normEndToRaw ? normEndToRaw[matchEnd - 1] : matchEnd;
      if (rawStart === undefined || rawEnd === undefined || rawEnd <= rawStart) {
        continue;
      }

      const startSegIdx = findSegmentIndex(segments, rawStart, false);
      const endSegIdx = findSegmentIndex(segments, rawEnd, true);
      if (startSegIdx < 0 || endSegIdx < 0) continue;

      const startSeg = segments[startSegIdx]!;
      const endSeg = segments[endSegIdx]!;
      const startOffset = Math.max(0, Math.min(startSeg.node.data.length, rawStart - startSeg.start));
      const endOffset = Math.max(0, Math.min(endSeg.node.data.length, rawEnd - endSeg.start));

      try {
        const range = doc.createRange();
        range.setStart(startSeg.node, startOffset);
        range.setEnd(endSeg.node, endOffset);
        if (!range.collapsed) {
          ranges.push(range);
        }
      } catch {
        // Skip invalid ranges if a node mutated concurrently.
      }
    }
  }

  return ranges;
}

/**
 * Registers matched ranges for `ownerId` into `CSS.highlights` with separate normal/active layers.
 * Safely degrades to a no-op returning `{ supported: false, ... }` when `CSS.highlights` is absent.
 */
export function applyTextSearchHighlights(
  options: ApplyTextSearchHighlightsOptions,
): ApplyTextSearchHighlightsResult {
  const {
    ownerId,
    ranges,
    activeIndex,
    matchName = DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME,
    activeName = DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME,
  } = options;

  const validRanges = ranges.filter(isConnectedNonEmptyRange);
  const total = validRanges.length;
  const resolvedActiveIndex =
    total > 0 && typeof activeIndex === 'number' && Number.isFinite(activeIndex) && activeIndex >= 0
      ? Math.trunc(activeIndex) % total
      : -1;

  if (!isCssCustomHighlightSupported()) {
    return {
      supported: false,
      total,
      activeIndex: resolvedActiveIndex,
    };
  }

  const matchRanges: Range[] = [];
  const activeRanges: Range[] = [];

  for (let i = 0; i < validRanges.length; i += 1) {
    const range = validRanges[i]!;
    if (i === resolvedActiveIndex) {
      activeRanges.push(range);
    } else {
      matchRanges.push(range);
    }
  }

  const setOwnerRanges = (highlightName: string, nextRanges: Range[]) => {
    let ownerMap = rangesByHighlightName.get(highlightName);
    if (nextRanges.length === 0) {
      ownerMap?.delete(ownerId);
    } else {
      if (!ownerMap) {
        ownerMap = new Map<string, Range[]>();
        rangesByHighlightName.set(highlightName, ownerMap);
      }
      ownerMap.set(ownerId, nextRanges);
    }
    return syncHighlightRegistryName(highlightName);
  };

  const matchSupported = setOwnerRanges(matchName, matchRanges);
  const activeSupported = setOwnerRanges(activeName, activeRanges);

  return {
    supported: matchSupported && activeSupported,
    total,
    activeIndex: resolvedActiveIndex,
  };
}

/**
 * Removes all highlights registered under `ownerId` without disturbing other active owners.
 */
export function clearTextSearchHighlights(
  ownerId: string,
  options?: ClearTextSearchHighlightsOptions,
): void {
  const targetNames = options
    ? [
        options.matchName ?? DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME,
        options.activeName ?? DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME,
      ]
    : Array.from(rangesByHighlightName.keys());

  for (const name of new Set(targetNames)) {
    const ownerMap = rangesByHighlightName.get(name);
    if (!ownerMap || !ownerMap.has(ownerId)) continue;
    ownerMap.delete(ownerId);
    syncHighlightRegistryName(name);
  }
}

/**
 * Scrolls the matched DOM `Range` into view safely (no-op in jsdom or detached nodes).
 */
export function scrollSearchRangeIntoView(
  range: Range | null | undefined,
  options: ScrollIntoViewOptions = { block: 'center', inline: 'nearest', behavior: 'auto' },
): boolean {
  if (!range || range.collapsed || !range.startContainer?.isConnected) {
    return false;
  }
  const anchorElement =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  if (!anchorElement || typeof anchorElement.scrollIntoView !== 'function') {
    return false;
  }
  try {
    anchorElement.scrollIntoView(options);
    return true;
  } catch {
    return false;
  }
}

/** Clears all owner registries and `CSS.highlights` entries (for isolated unit tests). */
export function __resetTextSearchHighlightsForTests(): void {
  const names = Array.from(rangesByHighlightName.keys());
  rangesByHighlightName.clear();
  const globals = getHighlightGlobals();
  if (!globals) return;
  for (const name of names) {
    try {
      globals.highlights.delete(name);
    } catch {
      // Ignore mock teardown errors.
    }
  }
}
