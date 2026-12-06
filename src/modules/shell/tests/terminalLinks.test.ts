import assert from 'node:assert/strict';

import type { IBuffer, IBufferCell, IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm';
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  createTerminalLinkController,
  extractLogicalLine,
  findTerminalLinksInText,
  parseFilePathWithLocation,
  parseTerminalUri,
  type TerminalFileLinkTarget,
} from '@/modules/shell/utils/terminalLinks';

type MockRowInput = {
  text: string;
  isWrapped?: boolean;
  /** Optional explicit width-2 characters (CJK / fullwidth) to verify cell column mapping. */
  wideChars?: Set<string>;
};

function createMockBuffer(rows: MockRowInput[], cols = 80, viewportY = 0): IBuffer {
  const lines: IBufferLine[] = rows.map((row) => {
    const cells: Array<{ chars: string; width: number }> = [];
    for (const ch of row.text) {
      const isWide = row.wideChars?.has(ch) ?? /[\u3000-\u9FFF\uFF00-\uFFEF]/.test(ch);
      if (isWide) {
        cells.push({ chars: ch, width: 2 });
        cells.push({ chars: '', width: 0 });
      } else {
        cells.push({ chars: ch, width: 1 });
      }
    }
    while (cells.length < cols) {
      cells.push({ chars: '', width: 1 });
    }

    return {
      isWrapped: Boolean(row.isWrapped),
      length: cells.length,
      getCell: (x: number, cell?: IBufferCell) => {
        const entry = cells[x];
        if (!entry) return undefined;
        const target = cell as (IBufferCell & { _chars?: string; _width?: number }) | undefined;
        if (target) {
          target._chars = entry.chars;
          target._width = entry.width;
          return target;
        }
        return {
          getChars: () => entry.chars,
          getWidth: () => entry.width,
        } as unknown as IBufferCell;
      },
      translateToString: (trimRight?: boolean) => (trimRight ? row.text.trimEnd() : row.text.padEnd(cols, ' ')),
    } as unknown as IBufferLine;
  });

  return {
    type: 'normal',
    cursorY: 0,
    cursorX: 0,
    viewportY,
    baseY: viewportY,
    length: lines.length,
    getLine: (y: number) => lines[y],
    getNullCell: () => {
      const cell = {
        _chars: '',
        _width: 1,
        getChars() { return this._chars; },
        getWidth() { return this._width; },
      };
      return cell as unknown as IBufferCell;
    },
  } as unknown as IBuffer;
}

function createInteractiveTerminalHarness(rows: MockRowInput[], cols = 80) {
  const root = document.createElement('div');
  root.className = 'xterm enable-mouse-events';
  const screen = document.createElement('div');
  screen.className = 'xterm-screen';
  screen.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: cols * 10,
    bottom: Math.max(1, rows.length) * 20,
    width: cols * 10,
    height: Math.max(1, rows.length) * 20,
    toJSON: () => ({}),
  });
  root.appendChild(screen);
  document.body.appendChild(root);

  const buffer = createMockBuffer(rows, cols, 0);
  const providers: ILinkProvider[] = [];
  const ptyMouseEvents: string[] = [];

  // Simulate xterm's bindMouse() on `.xterm` when TUI mouse reporting is active.
  root.addEventListener('mousedown', (event) => {
    ptyMouseEvents.push(`mousedown:${event.button}`);
  });
  root.addEventListener('mouseup', (event) => {
    ptyMouseEvents.push(`mouseup:${event.button}`);
  });

  // Simulate xterm's Linkifier on `.xterm-screen` (registered during terminal.open(), before our attach()).
  let activeLinks: ILink[] = [];
  let currentLink: ILink | null = null;
  let mouseDownLink: ILink | null = null;

  const findLinkAtCell = (x: number, y: number): ILink | null => {
    for (const link of activeLinks) {
      const start = link.range.start.y * cols + link.range.start.x;
      const end = link.range.end.y * cols + link.range.end.x;
      const pos = y * cols + x;
      if (start <= pos && pos <= end) return link;
    }
    return null;
  };

  const cellFromEvent = (event: MouseEvent): [number, number] => {
    const col = Math.min(cols, Math.max(1, Math.floor(event.clientX / 10) + 1));
    const row = Math.min(Math.max(1, rows.length), Math.max(1, Math.floor(event.clientY / 20) + 1));
    return [col, row];
  };

  screen.addEventListener('mousemove', (event) => {
    const [col, row] = cellFromEvent(event);
    activeLinks = [];
    for (const provider of providers) {
      provider.provideLinks(row, (links) => {
        if (links) activeLinks.push(...links);
      });
    }
    const next = findLinkAtCell(col, row);
    if (next !== currentLink) {
      currentLink?.leave?.(event, currentLink.text);
      currentLink = next;
      currentLink?.hover?.(event, currentLink.text);
    }
  });

  screen.addEventListener('mousedown', () => {
    mouseDownLink = currentLink;
  });

  screen.addEventListener('mouseup', (event) => {
    const [col, row] = cellFromEvent(event);
    const hit = findLinkAtCell(col, row);
    if (currentLink && mouseDownLink === currentLink && hit === currentLink) {
      currentLink.activate(event, currentLink.text);
    }
  });

  const terminal = {
    cols,
    rows: Math.max(1, rows.length),
    element: root,
    buffer: { active: buffer },
    registerLinkProvider: (provider: ILinkProvider) => {
      providers.push(provider);
      return {
        dispose: () => {
          const index = providers.indexOf(provider);
          if (index >= 0) providers.splice(index, 1);
        },
      };
    },
    _core: {
      _mouseService: {
        getCoords: (event: MouseEvent) => cellFromEvent(event),
      },
      linkifier: {
        get currentLink() {
          return currentLink ? { link: currentLink } : undefined;
        },
      },
    },
  } as unknown as Terminal;

  const clientCoordsForCell = (col: number, row: number) => ({
    clientX: (col - 1) * 10 + 5,
    clientY: (row - 1) * 20 + 10,
  });

  const simulateTuiRepaint = () => {
    // Replicates xterm Linkifier clearing `_currentLink` during a viewport redraw mid-click.
    currentLink = null;
  };

  return {
    root,
    screen,
    terminal,
    providers,
    ptyMouseEvents,
    clientCoordsForCell,
    simulateTuiRepaint,
    getCurrentLink: () => currentLink,
    cleanup: () => {
      root.remove();
    },
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('terminal link parsing', () => {
  test('parses OSC 8 http(s) and file:/// URIs including Windows drives, encoding, and line fragments', () => {
    assert.deepEqual(
      parseTerminalUri('https://10.10.24.218:3443/path?foo=1#bar'),
      { kind: 'web', url: 'https://10.10.24.218:3443/path?foo=1#bar' },
    );

    assert.deepEqual(
      parseTerminalUri('file:///D:/workbench/claudecodeui/src/App.tsx#L10-L20'),
      { kind: 'file', path: 'D:/workbench/claudecodeui/src/App.tsx', line: 10, column: null },
    );

    assert.deepEqual(
      parseTerminalUri('file:///C:/Users/admin/My%20Docs/%E4%B8%AD%E6%96%87.md:42:8'),
      { kind: 'file', path: 'C:/Users/admin/My Docs/中文.md', line: 42, column: 8 },
    );

    assert.equal(parseTerminalUri('javascript:alert(1)'), null);
  });

  test('parses line and column suffixes on file paths without breaking Windows drive colons', () => {
    assert.deepEqual(parseFilePathWithLocation('D:\\workbench\\AGENTS.md'), {
      path: 'D:\\workbench\\AGENTS.md',
      line: null,
      column: null,
    });
    assert.deepEqual(parseFilePathWithLocation('D:\\workbench\\src\\App.tsx:269:12'), {
      path: 'D:\\workbench\\src\\App.tsx',
      line: 269,
      column: 12,
    });
    assert.deepEqual(parseFilePathWithLocation('src/App.tsx(42,7)'), {
      path: 'src/App.tsx',
      line: 42,
      column: 7,
    });
    assert.deepEqual(parseFilePathWithLocation('src/App.tsx#L15-L30'), {
      path: 'src/App.tsx',
      line: 15,
      column: null,
    });
  });

  test('detects HTTP(S), file:///, Windows paths, relative paths, and ignores non-link prose', () => {
    const line = [
      '打开 (https://en.wikipedia.org/wiki/Iron_Man_(2008_film))，',
      '以及 file:///D:/workbench/AGENTS.md#L12 ',
      '还有 D:\\workbench\\claudecodeui\\src\\App.tsx:42:5 ',
      '和 src/modules/shell/Shell.tsx:88 ',
      '以及 useShellTerminal.ts:269 ',
      '但忽略 console.log、2026/12/03、Cmd/Ctrl',
    ].join('');

    const matches = findTerminalLinksInText(line);
    assert.deepEqual(
      matches.map((item) => item.target),
      [
        { kind: 'web', url: 'https://en.wikipedia.org/wiki/Iron_Man_(2008_film)' },
        { kind: 'file', path: 'D:/workbench/AGENTS.md', line: 12, column: null },
        { kind: 'file', path: 'D:\\workbench\\claudecodeui\\src\\App.tsx', line: 42, column: 5 },
        { kind: 'file', path: 'src/modules/shell/Shell.tsx', line: 88, column: null },
        { kind: 'file', path: 'useShellTerminal.ts', line: 269, column: null },
      ],
    );
  });

  test('reconstructs soft-wrapped URLs across lines with accurate cell coordinates around wide CJK chars', () => {
    const buffer = createMockBuffer(
      [
        { text: '链接 https://example.com/very/long/path/' },
        { text: 'segment/continued?tab=1&x=2 end', isWrapped: true },
      ],
      40,
    );

    const extracted = extractLogicalLine(buffer, 2);
    assert.ok(extracted);
    assert.equal(extracted.text, '链接 https://example.com/very/long/path/segment/continued?tab=1&x=2 end');

    const matches = findTerminalLinksInText(extracted.text);
    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0].target, {
      kind: 'web',
      url: 'https://example.com/very/long/path/segment/continued?tab=1&x=2',
    });

    // '链' (cols 1-2), '接' (cols 3-4), ' ' (col 5), 'h' starts at col 6 on row 1.
    const startSpan = extracted.cellPositions[matches[0].start];
    const endSpan = extracted.cellPositions[matches[0].end - 1];
    assert.deepEqual(startSpan, { startX: 6, endX: 6, y: 1 });
    assert.equal(endSpan.y, 2);
  });
});

describe('terminal link interaction and TUI mouse reporting bypass', () => {
  test('Cmd+Click (macOS) and Ctrl+Click (Windows) open web URLs and files without leaking clicks into TUI PTY', () => {
    const openedUrls: string[] = [];
    const openedFiles: TerminalFileLinkTarget[] = [];

    const harness = createInteractiveTerminalHarness([
      { text: 'Visit https://example.com/docs and open D:\\workbench\\AGENTS.md:12' },
    ], 80);

    const controller = createTerminalLinkController({
      onOpenWebUrl: (url) => openedUrls.push(url),
      onOpenFile: (target) => openedFiles.push(target),
    });
    const dispose = controller.attach(harness.terminal, { enableTextLinkProvider: true });

    try {
      // 1. Plain click (no Cmd/Ctrl) must NOT activate links and MUST bubble to TUI mouse handler.
      const urlCoords = harness.clientCoordsForCell(10, 1);
      harness.screen.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, ...urlCoords }));
      harness.screen.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, ...urlCoords }));
      harness.screen.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, ...urlCoords }));

      assert.deepEqual(openedUrls, []);
      assert.deepEqual(harness.ptyMouseEvents, ['mousedown:0', 'mouseup:0']);

      // 2. macOS Cmd+Left-Click on URL opens web URL once and blocks TUI PTY mouse reporting.
      harness.ptyMouseEvents.length = 0;
      harness.screen.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, metaKey: true, ...urlCoords }));
      assert.equal(harness.getCurrentLink()?.decorations?.underline, true);
      assert.equal(harness.getCurrentLink()?.decorations?.pointerCursor, true);

      harness.screen.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, metaKey: true, ...urlCoords }));
      harness.screen.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, metaKey: true, ...urlCoords }));

      assert.deepEqual(openedUrls, ['https://example.com/docs']);
      assert.deepEqual(harness.ptyMouseEvents, []);

      // 3. Windows Ctrl+Left-Click on local Windows path opens workspace file with line number and blocks PTY click.
      const fileCoords = harness.clientCoordsForCell(45, 1);
      harness.screen.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, ctrlKey: true, ...fileCoords }));
      harness.screen.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, ctrlKey: true, ...fileCoords }));
      harness.screen.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, ctrlKey: true, ...fileCoords }));

      assert.deepEqual(openedFiles, [{ path: 'D:\\workbench\\AGENTS.md', line: 12, column: null }]);
      assert.deepEqual(harness.ptyMouseEvents, []);
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  test('activates OSC 8 file:/// link via onOpenFile and survives mid-click TUI redraw', () => {
    const openedUrls: string[] = [];
    const openedFiles: TerminalFileLinkTarget[] = [];
    const windowOpenSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const harness = createInteractiveTerminalHarness([
      { text: 'notes.md' },
    ], 40);

    const controller = createTerminalLinkController({
      onOpenWebUrl: (url) => openedUrls.push(url),
      onOpenFile: (target) => openedFiles.push(target),
    });
    assert.equal(controller.linkHandler.allowNonHttpProtocols, true);
    const dispose = controller.attach(harness.terminal, { enableTextLinkProvider: true });

    try {
      const coords = harness.clientCoordsForCell(3, 1);
      const oscRange = { start: { x: 1, y: 1 }, end: { x: 8, y: 1 } };
      const hoverEvent = new MouseEvent('mousemove', { bubbles: true, metaKey: true, ...coords });
      controller.linkHandler.hover?.(hoverEvent, 'file:///D:/workbench/tasks/_friday/AGENTS.md#L5-L10', oscRange);

      // Simulate mousedown -> TUI redraw clearing Linkifier state -> mouseup.
      harness.screen.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, metaKey: true, ...coords }));
      harness.simulateTuiRepaint();
      controller.linkHandler.leave?.(hoverEvent, 'file:///D:/workbench/tasks/_friday/AGENTS.md#L5-L10', oscRange);
      harness.screen.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, metaKey: true, ...coords }));

      assert.deepEqual(openedUrls, []);
      assert.equal(windowOpenSpy.mock.calls.length, 0);
      assert.deepEqual(openedFiles, [
        { path: 'D:/workbench/tasks/_friday/AGENTS.md', line: 5, column: null },
      ]);
      assert.deepEqual(harness.ptyMouseEvents, []);
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  test('toggles hover underline and pointer cursor dynamically when Cmd/Ctrl is pressed or released', () => {
    const harness = createInteractiveTerminalHarness([
      { text: 'https://example.com' },
    ], 40);

    const controller = createTerminalLinkController({});
    const dispose = controller.attach(harness.terminal, { enableTextLinkProvider: true });

    try {
      const coords = harness.clientCoordsForCell(5, 1);
      // Hover without modifier -> no underline or pointer cursor.
      harness.screen.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, ...coords }));
      const link = harness.getCurrentLink();
      expect(link).toBeTruthy();
      assert.equal(link?.decorations?.underline, false);
      assert.equal(link?.decorations?.pointerCursor, false);

      // Press Cmd -> immediately turns on underline + pointer cursor.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }));
      assert.equal(link?.decorations?.underline, true);
      assert.equal(link?.decorations?.pointerCursor, true);

      // Release Cmd -> immediately turns off underline + pointer cursor.
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta', metaKey: false }));
      assert.equal(link?.decorations?.underline, false);
      assert.equal(link?.decorations?.pointerCursor, false);
    } finally {
      dispose();
      harness.cleanup();
    }
  });
});
