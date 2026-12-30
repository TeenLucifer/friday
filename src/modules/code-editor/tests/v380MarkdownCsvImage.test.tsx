import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CsvReadOnlyBody } from '@/modules/code-editor/components/CsvReadOnlyBody';
import { ImagePanZoomBody } from '@/modules/code-editor/components/ImagePanZoomBody';
import { MarkdownReadOnlyBody } from '@/modules/code-editor/components/MarkdownReadOnlyBody';
import {
  compareCsvCellValues,
  parseCalloutLeadText,
  parseDelimitedTable,
  parseMarkdownFrontmatter,
} from '@/modules/code-editor/utils/markdownEnhancements';
import { __resetOverlayStackForTests, registerOverlayLayer } from '@/shared/ui/overlayStack';

vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async (_id: string, code: string) => ({
      svg: `<svg data-testid="mock-mermaid-svg"><text>${code}</text></svg>`,
    })),
  },
}));

afterEach(() => {
  cleanup();
  __resetOverlayStackForTests();
  vi.restoreAllMocks();
});

describe('markdownEnhancements pure parsers (YAML frontmatter, callouts, RFC-4180 CSV/TSV)', () => {
  it('parses YAML frontmatter with exact bodyLineOffset and ignores non-frontmatter horizontal rules', () => {
    const mdWithFm = [
      '---',
      'title: "Orca 预览升级"',
      'author: 工程 1 号',
      'tags: [markdown, csv, image]',
      'owners:',
      '  - 水箭龟',
      '  - 梦幻',
      '---',
      '',
      '# 正文标题',
      '正文段落',
    ].join('\n');

    const parsed = parseMarkdownFrontmatter(mdWithFm);
    expect(parsed.bodyLineOffset).toBe(8);
    expect(parsed.entries.map((e) => e.key)).toEqual(['title', 'author', 'tags', 'owners']);
    expect(parsed.entries[0]?.value).toBe('Orca 预览升级');
    expect(parsed.entries[2]).toEqual({
      key: 'tags',
      value: 'markdown, csv, image',
      isList: true,
      items: ['markdown', 'csv', 'image'],
    });
    expect(parsed.entries[3]).toEqual({
      key: 'owners',
      value: '水箭龟, 梦幻',
      isList: true,
      items: ['水箭龟', '梦幻'],
    });
    expect(parsed.bodyContent).toBe('\n# 正文标题\n正文段落');

    // Horizontal rule without valid YAML key-values (including prose + URLs like https://...) must NOT be swallowed.
    const hrDoc = ['---', '只是一段普通文字', 'https://example.com/docs', '---', '# Heading'].join('\n');
    const hrParsed = parseMarkdownFrontmatter(hrDoc);
    expect(hrParsed.entries).toEqual([]);
    expect(hrParsed.bodyLineOffset).toBe(0);
    expect(hrParsed.bodyContent).toBe(hrDoc);
  });

  it('detects all 5 callout markers with optional custom titles and remainder text', () => {
    expect(parseCalloutLeadText('[!NOTE]\n第一行内容')).toEqual({
      meta: { kind: 'note', label: '备注', customTitle: null },
      remainderText: '第一行内容',
    });
    expect(parseCalloutLeadText('[!warning] 发布红线\n请先跑单测')).toEqual({
      meta: { kind: 'warning', label: '注意', customTitle: '发布红线' },
      remainderText: '请先跑单测',
    });
    expect(parseCalloutLeadText('[!TIP] 快捷提示')).toEqual({
      meta: { kind: 'tip', label: '提示', customTitle: '快捷提示' },
      remainderText: null,
    });
    expect(parseCalloutLeadText('[!IMPORTANT]\n核心约束')?.meta.kind).toBe('important');
    expect(parseCalloutLeadText('[!CAUTION]\n危险操作')?.meta.kind).toBe('caution');
    expect(parseCalloutLeadText('普通引用文本')).toBeNull();
  });

  it('parses RFC-4180 CSV/TSV (quotes, escaped quotes, embedded newlines, maxRows cap) and sorts numerically', () => {
    const csv = [
      'id,name,note',
      '10,"Alice, ""Lead""","line1\nline2"',
      '2,Bob,plain',
      '1,Charlie,',
      '',
    ].join('\n');
    const table = parseDelimitedTable(csv, { fileName: 'team.csv' });
    expect(table.delimiter).toBe(',');
    expect(table.headers).toEqual(['id', 'name', 'note']);
    expect(table.rows).toEqual([
      ['10', 'Alice, "Lead"', 'line1\nline2'],
      ['2', 'Bob', 'plain'],
      ['1', 'Charlie', ''],
    ]);
    expect(table.totalRowCount).toBe(3);
    expect(table.truncated).toBe(false);

    // TSV auto-detection
    const tsv = 'colA\tcolB\nfoo\tbar\nbaz\tqux\n';
    const parsedTsv = parseDelimitedTable(tsv, { fileName: 'metrics.tsv' });
    expect(parsedTsv.delimiter).toBe('\t');
    expect(parsedTsv.rows).toEqual([
      ['foo', 'bar'],
      ['baz', 'qux'],
    ]);

    // Truncation safety: counts exact totalRowCount beyond maxRows with and without trailing newline.
    const manyCsv = ['k,v', '1,a', '2,b', '3,c', '4,d', '5,e'].join('\n') + '\n';
    const capped = parseDelimitedTable(manyCsv, { maxRows: 2 });
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toHaveLength(2);
    expect(capped.totalRowCount).toBe(5);

    const cappedNoTrail = ['k,v', '1,a', '2,b', '3,c', '4,d'].join('\n');
    expect(parseDelimitedTable(cappedNoTrail, { maxRows: 2 }).totalRowCount).toBe(4);

    // Numeric-aware sorting comparator
    expect(compareCsvCellValues('2', '10')).toBeLessThan(0);
    expect(compareCsvCellValues('', '1')).toBeGreaterThan(0);
  });
});

describe('MarkdownReadOnlyBody (v3.8.0 Orca-grade reading, left TOC, frontmatter, callouts, copy & Mermaid zoom)', () => {
  it('renders left TOC with H1/H2/H3 depth filter, collapsible YAML frontmatter preserving data-source-line, callouts, task list, and copyable code block', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const markdown = [
      '---',
      'title: 设计方案',
      'tags: [v3.8, orca]',
      '---',
      '',
      '# 一级总览',
      '',
      '正文介绍。',
      '',
      '## 二级章节',
      '',
      '### 三级细节',
      '',
      '> [!NOTE] 架构说明',
      '> 保持向后兼容。',
      '',
      '> [!WARNING]',
      '> 请勿修改公共契约。',
      '',
      '> 普通引用块',
      '',
      '- [x] 已完成任务',
      '- [ ] 待完成任务',
      '',
      '```ts',
      'const answer = 42;',
      '```',
      '',
      '| 列A | 列B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '| 3 | 4 |',
    ].join('\n');

    render(
      <MarkdownReadOnlyBody
        filePath="/tmp/doc.md"
        projectId="proj-1"
        content={markdown}
        showOutline={true}
        activeLine={null}
        followEnabled={false}
        modified={false}
      />,
    );

    const layout = screen.getByTestId('file-viewer-markdown-layout');
    const outline = screen.getByTestId('file-viewer-outline');
    const body = screen.getByTestId('file-viewer-markdown-body');

    // Left TOC panel appears before the reading body inside layout (not hidden behind xl).
    expect(outline.className).toContain('markdown-toc-panel');
    expect(outline.className).not.toContain('hidden');
    expect(layout.firstElementChild).toBe(outline);

    // Frontmatter card collapsed by default, toggles cleanly, and NEVER shifts body data-source-line!
    const fmCard = screen.getByTestId('markdown-frontmatter-card');
    expect(fmCard.textContent).toContain('Frontmatter · 2 项');
    expect(screen.queryByTestId('markdown-frontmatter-body')).toBeNull();
    fireEvent.click(screen.getByTestId('markdown-frontmatter-toggle'));
    const fmBody = screen.getByTestId('markdown-frontmatter-body');
    expect(fmBody.textContent).toContain('设计方案');
    expect(fmBody.textContent).toContain('v3.8');

    // Line 6 in source is `# 一级总览`, line 10 is `## 二级章节`, line 12 is `### 三级细节`.
    expect(body.querySelector('h1[data-source-line="6"]')?.textContent).toBe('一级总览');
    expect(body.querySelector('h2[data-source-line="10"]')?.textContent).toBe('二级章节');
    expect(body.querySelector('h3[data-source-line="12"]')?.textContent).toBe('三级细节');

    // TOC depth filters (H3 -> H2 -> H1)
    expect(within(outline).getByTestId('file-viewer-outline-item-6')).toBeTruthy();
    expect(within(outline).getByTestId('file-viewer-outline-item-10')).toBeTruthy();
    expect(within(outline).getByTestId('file-viewer-outline-item-12')).toBeTruthy();

    fireEvent.click(screen.getByTestId('markdown-toc-depth-2'));
    expect(within(outline).queryByTestId('file-viewer-outline-item-12')).toBeNull();
    expect(within(outline).getByTestId('file-viewer-outline-item-10')).toBeTruthy();

    fireEvent.click(screen.getByTestId('markdown-toc-depth-1'));
    expect(within(outline).queryByTestId('file-viewer-outline-item-10')).toBeNull();
    expect(within(outline).getByTestId('file-viewer-outline-item-6')).toBeTruthy();

    // Callouts vs plain blockquote
    const noteCallout = screen.getByTestId('markdown-callout-note');
    expect(noteCallout.getAttribute('data-callout')).toBe('note');
    expect(noteCallout.textContent).toContain('架构说明');
    expect(noteCallout.textContent).toContain('保持向后兼容。');
    expect(noteCallout.textContent).not.toContain('[!NOTE]');

    const warningCallout = screen.getByTestId('markdown-callout-warning');
    expect(warningCallout.textContent).toContain('注意');
    expect(warningCallout.textContent).toContain('请勿修改公共契约。');

    const plainQuotes = body.querySelectorAll('blockquote');
    expect(plainQuotes).toHaveLength(1);
    expect(plainQuotes[0]?.textContent).toContain('普通引用块');

    // Task list checkboxes & table wrapper
    expect(body.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    expect(screen.getByTestId('group-chat-markdown-table-wrap')).toBeTruthy();

    // Code block language label + one-click copy
    const copyBtn = screen.getByTestId('markdown-code-copy-btn');
    expect(copyBtn.textContent).toContain('复制');
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('const answer = 42;');
      expect(copyBtn.textContent).toContain('已复制');
    });
  });

  it('opens Mermaid fullscreen zoom modal via document.body portal with z-[10000] & LIFO overlay Esc isolation, and keeps empty markdown body empty', async () => {
    const underlyingClose = vi.fn();
    const unregisterUnderlying = registerOverlayLayer({
      id: 'mock-find-bar',
      kind: 'popover',
      closeOnEscape: true,
      close: underlyingClose,
    });

    try {
      const { container, rerender } = render(
        <div className="friday-file-reader">
          <MarkdownReadOnlyBody
            filePath="/tmp/diagram.md"
            projectId="proj-1"
            content={'```mermaid\ngraph LR\n  A --> B\n```'}
            showOutline={false}
            activeLine={null}
            followEnabled={false}
            modified={false}
          />
        </div>,
      );

      const zoomBtn = await screen.findByTestId('mermaid-zoom-btn');
      fireEvent.click(zoomBtn);
      const modal = screen.getByTestId('mermaid-zoom-modal');
      expect(modal.parentElement).toBe(document.body);
      expect(container.contains(modal)).toBe(false);
      expect(modal.className).toContain('z-[10000]');
      expect(modal.getAttribute('data-overlay-managed')).toBe('true');

      // Pressing Escape once closes ONLY the top Mermaid modal, NOT the underlying overlay layer (e.g. ViewerFindBar).
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => {
        expect(screen.queryByTestId('mermaid-zoom-modal')).toBeNull();
      });
      expect(underlyingClose).not.toHaveBeenCalled();

      // Empty content compatibility with existing Neovim viewer assertions
      rerender(
        <MarkdownReadOnlyBody
          filePath="/tmp/empty.md"
          projectId="proj-1"
          content=""
          showOutline={false}
          activeLine={null}
          followEnabled={false}
          modified={false}
        />,
      );
      expect(screen.getByTestId('file-viewer-markdown-body').textContent).toBe('');
    } finally {
      unregisterUnderlying();
    }
  });

  it('keeps TOC sticky inner decoupled from self-stretch, aligns IntersectionObserver root to .friday-file-reader, and resets cleanly when switching files', async () => {
    const originalIO = globalThis.IntersectionObserver;
    let triggerIntersection: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | null = null;
    let observedRoot: Element | Document | null | undefined;
    globalThis.IntersectionObserver = class {
      constructor(
        cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void,
        options?: IntersectionObserverInit,
      ) {
        triggerIntersection = cb;
        observedRoot = options?.root;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof IntersectionObserver;

    try {
      const { rerender } = render(
        <div className="friday-file-reader" data-testid="mock-reader-root">
          <MarkdownReadOnlyBody
            filePath="/tmp/doc-a.md"
            projectId="proj-1"
            content={'# 第一节\n\n内容 A\n\n## 第二节\n\n内容 B'}
            showOutline={true}
            activeLine={null}
            followEnabled={false}
            modified={false}
          />
        </div>,
      );

      // P1-1: outer <aside> stretches full height (no `sticky` on stretched container), inner wrapper holds `sticky top-0`.
      const outlineAside = screen.getByTestId('file-viewer-outline');
      const stickyInner = screen.getByTestId('markdown-toc-sticky-inner');
      expect(outlineAside.className).toContain('self-stretch');
      expect(outlineAside.className).not.toContain('sticky');
      expect(stickyInner.className).toContain('sticky');
      expect(stickyInner.className).toContain('top-0');
      expect(observedRoot).toBe(screen.getByTestId('mock-reader-root'));

      const h2El = screen.getByTestId('file-viewer-markdown-body').querySelector('h2[data-source-line="5"]')!;
      expect(triggerIntersection).not.toBeNull();
      triggerIntersection!([{ target: h2El, isIntersecting: true }]);

      await waitFor(() => {
        expect(screen.getByTestId('file-viewer-outline-item-5').getAttribute('data-active')).toBe('true');
      });

      // Switch to doc-b -> active TOC resets to doc-b's first heading (line 1), not stale line 5.
      rerender(
        <div className="friday-file-reader" data-testid="mock-reader-root">
          <MarkdownReadOnlyBody
            filePath="/tmp/doc-b.md"
            projectId="proj-1"
            content={'# 新文档标题\n\n正文'}
            showOutline={true}
            activeLine={null}
            followEnabled={false}
            modified={false}
          />
        </div>,
      );
      expect(screen.getByTestId('file-viewer-outline-item-1').getAttribute('data-active')).toBe('true');
    } finally {
      globalThis.IntersectionObserver = originalIO;
    }
  });
});

describe('CsvReadOnlyBody (v3.8.0 structured CSV/TSV preview)', () => {
  it('supports sorting (asc/desc/original), keyword filtering, TSV detection, truncation banner, and onSwitchToRaw', () => {
    const onSwitchToRaw = vi.fn();
    const csvContent = [
      'id,name,city',
      '10,"Alice, Smith",Hangzhou',
      '2,Bob,Shanghai',
      '1,Charlie,Beijing',
    ].join('\n');

    const { rerender } = render(
      <CsvReadOnlyBody
        filePath="/tmp/users.csv"
        fileName="users.csv"
        content={csvContent}
        onSwitchToRaw={onSwitchToRaw}
      />,
    );

    expect(screen.getByTestId('csv-summary-counts').textContent).toContain('共 3 行 · 3 列');
    const getFirstColumnOrder = () =>
      Array.from(screen.getByTestId('csv-table').querySelectorAll('tbody tr')).map(
        (tr) => tr.querySelectorAll('td')[1]?.textContent,
      );

    expect(getFirstColumnOrder()).toEqual(['10', '2', '1']);

    // Sort asc -> numeric order 1, 2, 10
    const sortCol0 = screen.getByTestId('csv-sort-col-0');
    fireEvent.click(sortCol0);
    expect(getFirstColumnOrder()).toEqual(['1', '2', '10']);

    // Sort desc -> 10, 2, 1
    fireEvent.click(sortCol0);
    expect(getFirstColumnOrder()).toEqual(['10', '2', '1']);

    // Third click restores original order
    fireEvent.click(sortCol0);
    expect(getFirstColumnOrder()).toEqual(['10', '2', '1']);

    // Filter by keyword
    const searchInput = screen.getByTestId('csv-search-input');
    fireEvent.change(searchInput, { target: { value: 'alice' } });
    expect(getFirstColumnOrder()).toEqual(['10']);
    expect(screen.getByTestId('csv-summary-counts').textContent).toContain('匹配 1 / 3 行');

    fireEvent.click(screen.getByTestId('csv-search-clear-btn'));
    expect(getFirstColumnOrder()).toEqual(['10', '2', '1']);

    // Switch to raw source callback
    fireEvent.click(screen.getByTestId('csv-switch-raw-btn'));
    expect(onSwitchToRaw).toHaveBeenCalledTimes(1);

    // Oversized CSV (> 5,000 rows) shows truncation warning banner safely
    const hugeLines = ['idx,val'];
    for (let i = 1; i <= 5_020; i += 1) {
      hugeLines.push(`${i},v${i}`);
    }
    rerender(
      <CsvReadOnlyBody
        filePath="/tmp/huge.csv"
        fileName="huge.csv"
        content={hugeLines.join('\n')}
        onSwitchToRaw={onSwitchToRaw}
      />,
    );
    const banner = screen.getByTestId('csv-truncated-banner');
    expect(banner.textContent).toContain('5,020');
    expect(banner.textContent).toContain('5,000');
  });
});

describe('ImagePanZoomBody (v3.8.0 interactive zoom, pan, fit, 1:1 & lightbox)', () => {
  it('supports button & wheel zoom (25%–500%), 1:1 / fit modes, drag panning, natural dimensions, lightbox & error callbacks', () => {
    const onOpenLightbox = vi.fn();
    const onImageError = vi.fn();

    render(
      <ImagePanZoomBody
        src="blob:http://127.0.0.1:3001/sample-img"
        alt="sample.png"
        onOpenLightbox={onOpenLightbox}
        onImageError={onImageError}
      />,
    );

    const img = screen.getByTestId('image-panzoom-img') as HTMLImageElement;
    const stage = screen.getByTestId('image-panzoom-stage');
    expect(img.getAttribute('data-fit-mode')).toBe('true');
    expect(screen.getByTestId('image-panzoom-percent').textContent).toBe('100%');

    // Simulate image load to verify natural dimensions readout
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 1920 });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 1080 });
    fireEvent.load(img);
    expect(screen.getByTestId('image-panzoom-dimensions').textContent).toBe('1920 × 1080');

    // Pure horizontal trackpad swipe (deltaY === 0) must NOT change zoom or exit fit mode.
    fireEvent.wheel(stage, { deltaX: 60, deltaY: 0 });
    expect(screen.getByTestId('image-panzoom-percent').textContent).toBe('100%');
    expect(img.getAttribute('data-fit-mode')).toBe('true');

    // Zoom in -> 125%
    fireEvent.click(screen.getByTestId('image-panzoom-zoom-in'));
    expect(screen.getByTestId('image-panzoom-percent').textContent).toBe('125%');
    expect(img.getAttribute('data-fit-mode')).toBe('false');

    // Drag to pan while zoomed
    fireEvent.mouseDown(stage, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 145, clientY: 120 });
    fireEvent.mouseUp(window);
    expect(img.style.transform).toContain('translate3d(45px, 20px, 0)');
    expect(img.style.transform).toContain('scale(1.25)');

    // Wheel zoom clamps cleanly to [25%, 500%]
    for (let i = 0; i < 30; i += 1) {
      fireEvent.wheel(stage, { deltaY: -100 });
    }
    expect(screen.getByTestId('image-panzoom-percent').textContent).toBe('500%');

    for (let i = 0; i < 40; i += 1) {
      fireEvent.wheel(stage, { deltaY: 100 });
    }
    expect(screen.getByTestId('image-panzoom-percent').textContent).toBe('25%');

    // 1:1 resets to 100% non-fit, Fit resets to fit-mode
    fireEvent.click(screen.getByTestId('image-panzoom-actual'));
    expect(screen.getByTestId('image-panzoom-percent').textContent).toBe('100%');
    expect(img.getAttribute('data-fit-mode')).toBe('false');

    fireEvent.click(screen.getByTestId('image-panzoom-fit'));
    expect(img.getAttribute('data-fit-mode')).toBe('true');

    // Lightbox & error callbacks
    fireEvent.click(screen.getByRole('button', { name: '全屏预览 sample.png' }));
    expect(onOpenLightbox).toHaveBeenCalledTimes(1);

    fireEvent.error(img);
    expect(onImageError).toHaveBeenCalledTimes(1);
  });
});
