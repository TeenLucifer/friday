import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  __resetTextSearchHighlightsForTests,
  applyTextSearchHighlights,
  clearTextSearchHighlights,
  collectTextSearchMatches,
  DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME,
  DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME,
  isCssCustomHighlightSupported,
  scrollSearchRangeIntoView,
} from '@/shared/ui/textSearchHighlights';

class MockHighlight extends Set<Range> {
  constructor(...ranges: Range[]) {
    super(ranges);
  }
}

function installMockCssHighlights() {
  const registry = new Map<string, MockHighlight>();
  const globalScope = globalThis as unknown as {
    CSS?: { highlights?: Map<string, MockHighlight> };
    Highlight?: typeof MockHighlight;
  };
  const prevCss = globalScope.CSS;
  const prevHighlight = globalScope.Highlight;
  globalScope.CSS = { ...(prevCss ?? {}), highlights: registry };
  globalScope.Highlight = MockHighlight;
  return {
    registry,
    restore: () => {
      if (prevCss === undefined) {
        delete globalScope.CSS;
      } else {
        globalScope.CSS = prevCss;
      }
      if (prevHighlight === undefined) {
        delete globalScope.Highlight;
      } else {
        globalScope.Highlight = prevHighlight;
      }
    },
  };
}

describe('textSearchHighlights (CSS Custom Highlight API primitive)', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    __resetTextSearchHighlightsForTests();
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    __resetTextSearchHighlightsForTests();
    host.remove();
    vi.restoreAllMocks();
  });

  test('collects cross-text-node inline matches without mutating DOM or bridging across block boundaries', () => {
    host.innerHTML = [
      '<p><span>con</span><span>st</span> <code>alphaBeta</code></p>',
      '<table><tbody>',
      '<tr><td class="select-none">1</td><td>foo</td></tr>',
      '<tr><td class="select-none">2</td><td>bar</td></tr>',
      '</tbody></table>',
      '<p>hello<br/>world</p>',
    ].join('');

    const beforeHtml = host.innerHTML;

    const constRanges = collectTextSearchMatches(host, 'CONST');
    expect(constRanges).toHaveLength(1);
    expect(constRanges[0]!.toString()).toBe('const');

    const camelRanges = collectTextSearchMatches(host, 'alphabeta');
    expect(camelRanges).toHaveLength(1);
    expect(camelRanges[0]!.toString()).toBe('alphaBeta');

    // Case-sensitive mode distinguishes case.
    expect(collectTextSearchMatches(host, 'alphabeta', { caseSensitive: true })).toHaveLength(0);
    expect(collectTextSearchMatches(host, 'alphaBeta', { caseSensitive: true })).toHaveLength(1);

    // Block/table/BR boundaries never glue adjacent lines into false matches.
    expect(collectTextSearchMatches(host, 'foobar')).toHaveLength(0);
    expect(collectTextSearchMatches(host, 'helloworld')).toHaveLength(0);

    // Zero DOM mutation (<mark> is never injected).
    expect(host.innerHTML).toBe(beforeHtml);
    expect(host.querySelectorAll('mark')).toHaveLength(0);
  });

  test('normalizes Unicode NFC across split combining marks and handles CJK + surrogate pairs accurately', () => {
    // NFD "cafe\u0301" split across two spans so `'e'` and combining acute `'\u0301'` sit in different Text nodes.
    host.innerHTML =
      '<p><span>cafe</span><span>\u0301</span> · 🚀梦幻搜索 · <span>É</span>tude</p>';

    const cafeMatches = collectTextSearchMatches(host, 'caf\u00e9');
    expect(cafeMatches).toHaveLength(1);
    expect(cafeMatches[0]!.toString()).toBe('cafe\u0301');

    const cjkMatches = collectTextSearchMatches(host, '梦幻');
    expect(cjkMatches).toHaveLength(1);
    expect(cjkMatches[0]!.toString()).toBe('梦幻');

    const emojiMatches = collectTextSearchMatches(host, '🚀梦');
    expect(emojiMatches).toHaveLength(1);
    expect(emojiMatches[0]!.toString()).toBe('🚀梦');

    const accentCaseMatches = collectTextSearchMatches(host, 'e\u0301tude');
    expect(accentCaseMatches).toHaveLength(1);
    expect(accentCaseMatches[0]!.toString()).toBe('Étude');
  });

  test('skips ignored, hidden, script/style, and custom-filtered subtrees', () => {
    host.innerHTML = [
      '<p>visible token</p>',
      '<p data-search-highlight-ignore="true">ignored token</p>',
      '<p aria-hidden="true">aria hidden token</p>',
      '<p hidden>hidden token</p>',
      '<script>const token = 1;</script>',
      '<span class="gutter-cell">token</span>',
    ].join('');

    const ranges = collectTextSearchMatches(host, 'token', {
      shouldSkipElement: (el) => el.classList.contains('gutter-cell'),
    });
    expect(ranges).toHaveLength(1);
    expect(ranges[0]!.toString()).toBe('token');
    expect(ranges[0]!.startContainer.parentElement?.textContent).toBe('visible token');
  });

  test('degrades gracefully when CSS.highlights is unsupported without throwing', () => {
    expect(isCssCustomHighlightSupported()).toBe(false);
    host.innerHTML = '<p>alpha beta alpha</p>';

    const ranges = collectTextSearchMatches(host, 'alpha');
    expect(ranges).toHaveLength(2);

    const res = applyTextSearchHighlights({
      ownerId: 'fallback-owner',
      ranges,
      activeIndex: 1,
    });
    expect(res).toEqual({ supported: false, total: 2, activeIndex: 1 });
    expect(() => clearTextSearchHighlights('fallback-owner')).not.toThrow();
  });

  test('registers dual normal/active CSS.highlights and isolates concurrent owners cleanly', () => {
    const mock = installMockCssHighlights();
    try {
      expect(isCssCustomHighlightSupported()).toBe(true);
      host.innerHTML = '<div id="a">one two one two</div><div id="b">one three</div>';
      const boxA = host.querySelector<HTMLElement>('#a')!;
      const boxB = host.querySelector<HTMLElement>('#b')!;

      const rangesA = collectTextSearchMatches(boxA, 'one');
      const rangesB = collectTextSearchMatches(boxB, 'one');

      const resA = applyTextSearchHighlights({
        ownerId: 'owner-a',
        ranges: rangesA,
        activeIndex: 1,
      });
      expect(resA).toEqual({ supported: true, total: 2, activeIndex: 1 });

      const resB = applyTextSearchHighlights({
        ownerId: 'owner-b',
        ranges: rangesB,
      });
      expect(resB).toEqual({ supported: true, total: 1, activeIndex: -1 });

      const matchHighlight = mock.registry.get(DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME);
      const activeHighlight = mock.registry.get(DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME);
      expect(matchHighlight?.size).toBe(2); // 1 non-active from A + 1 from B
      expect(activeHighlight?.size).toBe(1); // active index 1 from A
      expect(Array.from(activeHighlight ?? [])[0]).toBe(rangesA[1]);

      // Clearing owner A preserves owner B's match range and removes active highlight cleanly.
      clearTextSearchHighlights('owner-a');
      expect(mock.registry.get(DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME)).toBeUndefined();
      expect(mock.registry.get(DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME)?.size).toBe(1);
      expect(Array.from(mock.registry.get(DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME) ?? [])[0]).toBe(rangesB[0]);

      // Clearing owner B removes the registry entry completely.
      clearTextSearchHighlights('owner-b');
      expect(mock.registry.size).toBe(0);
    } finally {
      mock.restore();
    }
  });

  test('scrollSearchRangeIntoView scrolls parent element safely and ignores detached ranges', () => {
    const p = document.createElement('p');
    p.textContent = 'scroll target text';
    const scrollSpy = vi.fn();
    p.scrollIntoView = scrollSpy;
    host.appendChild(p);

    const ranges = collectTextSearchMatches(host, 'target');
    expect(scrollSearchRangeIntoView(ranges[0])).toBe(true);
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    // Detached node returns false without throwing.
    p.remove();
    expect(scrollSearchRangeIntoView(ranges[0])).toBe(false);
    expect(scrollSearchRangeIntoView(null)).toBe(false);
  });
});
