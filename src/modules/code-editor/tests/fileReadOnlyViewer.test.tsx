import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { FileReadOnlyViewer } from '@/modules/code-editor';
import type { EditorSyncState } from '@/modules/code-editor';
import {
  clearReadOnlyViewerProjectCache,
  extractMarkdownOutline,
  findNearestSourceBlock,
  resolveRelativeAssetPath,
} from '@/modules/code-editor/utils/fileReader';
import { api } from '@/shared/api';

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));

const SAMPLE_MD = [
  '# 工程 1 号',
  '',
  '负责前端、后端与工程化交付。',
  '',
  '## 人员档案',
  '',
  '| 字段 | 值 |',
  '| --- | --- |',
  '| 职能 | 工程全栈 |',
  '',
  '```ts',
  'export const answer = 42;',
  '```',
  '',
  '```mermaid',
  'graph LR',
  '  A --> B',
  '```',
  '',
  '![架构图](./assets/arch.png)',
].join('\n');

const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;

beforeEach(() => {
  clearReadOnlyViewerProjectCache();
  URL.createObjectURL = vi.fn(() => 'blob:http://127.0.0.1:3001/md-img');
  URL.revokeObjectURL = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectUrl;
  URL.revokeObjectURL = originalRevokeObjectUrl;
});

test('Markdown viewer injects data-source-line, preserves single-click reading, triggers terminal on dblclick/button, renders outline & sync states', async () => {
  const readFileSpy = vi.spyOn(api, 'readFile').mockResolvedValue(
    new Response(JSON.stringify({ content: SAMPLE_MD, fileRev: 'rev-1' }), { status: 200 }),
  );
  const readBlobSpy = vi.spyOn(api, 'readFileBlob').mockResolvedValue(
    new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { 'Content-Type': 'image/png' },
    }),
  );

  const onLoaded = vi.fn();
  const onOpenInTerminal = vi.fn();
  const onToggleFollow = vi.fn();
  const onBack = vi.fn();

  const baseSync: EditorSyncState = {
    editor: 'nvim',
    status: 'connected',
    followEnabled: true,
    modified: false,
    activeLine: 5, // '## 人员档案'
    activeFilePath: '/Users/dev/workbench/agents/a1/AGENTS.md',
    fileRev: 'rev-1',
  };

  const { rerender } = render(
    <FileReadOnlyViewer
      file={{
        name: 'AGENTS.md',
        path: '/Users/dev/workbench/agents/a1/AGENTS.md',
        projectName: 'wb-1',
      }}
      backLabel="人员档案"
      onBack={onBack}
      onLoaded={onLoaded}
      syncState={baseSync}
      onToggleFollow={onToggleFollow}
      onOpenInTerminal={onOpenInTerminal}
    />,
  );

  const body = await screen.findByTestId('file-viewer-markdown-body');
  expect(readFileSpy).toHaveBeenCalledTimes(1);
  expect(onLoaded).toHaveBeenCalledWith({
    filePath: '/Users/dev/workbench/agents/a1/AGENTS.md',
    fileRev: 'rev-1',
    lineCount: 20,
  });

  // Relative image resolves against Markdown directory via authenticated blob endpoint.
  await waitFor(() => {
    expect(readBlobSpy).toHaveBeenCalledWith('wb-1', '/Users/dev/workbench/agents/a1/assets/arch.png');
  });

  // Active sync line 5 highlights the heading block cleanly.
  const heading5 = body.querySelector<HTMLElement>('h2[data-source-line="5"]');
  expect(heading5).toBeTruthy();
  expect(heading5?.getAttribute('data-sync-active')).toBe('true');

  // Outline lists extracted headings and clicking them does NOT launch terminal.
  const outline = screen.getByTestId('file-viewer-outline');
  expect(within(outline).getByTestId('file-viewer-outline-item-1').textContent).toBe('工程 1 号');
  expect(within(outline).getByTestId('file-viewer-outline-item-5').textContent).toBe('人员档案');
  fireEvent.click(within(outline).getByTestId('file-viewer-outline-item-5'));
  expect(onOpenInTerminal).not.toHaveBeenCalled();

  // Single-click on body paragraph never launches terminal; double-click launches at exact source line.
  const para = body.querySelector<HTMLElement>('p[data-source-line="3"]')!;
  fireEvent.click(para);
  expect(onOpenInTerminal).not.toHaveBeenCalled();
  fireEvent.doubleClick(para);
  expect(onOpenInTerminal).toHaveBeenCalledWith({
    filePath: '/Users/dev/workbench/agents/a1/AGENTS.md',
    line: 3,
    source: 'dblclick',
  });

  // Follow toggle invokes callback.
  const followBtn = screen.getByTestId('file-viewer-follow-toggle');
  expect(followBtn.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(followBtn);
  expect(onToggleFollow).toHaveBeenCalledTimes(1);

  // When buffer becomes modified, shows「等待保存」and suspends active line highlight;
  // when undone/saved (`modified: false`), highlight resumes cleanly.
  rerender(
    <FileReadOnlyViewer
      file={{
        name: 'AGENTS.md',
        path: '/Users/dev/workbench/agents/a1/AGENTS.md',
        projectName: 'wb-1',
      }}
      backLabel="人员档案"
      onBack={onBack}
      onLoaded={onLoaded}
      syncState={{ ...baseSync, modified: true, activeLine: 5 }}
      onToggleFollow={onToggleFollow}
      onOpenInTerminal={onOpenInTerminal}
    />,
  );
  expect(screen.getByTestId('file-viewer-sync-status').textContent).toContain('等待保存');
  expect(heading5?.getAttribute('data-sync-active')).toBeNull();

  // Background reloadToken refreshes content smoothly without unmounting body.
  readFileSpy.mockResolvedValueOnce(
    new Response(JSON.stringify({ content: `${SAMPLE_MD}\n\n新增保存行`, fileRev: 'rev-2' }), { status: 200 }),
  );
  rerender(
    <FileReadOnlyViewer
      file={{
        name: 'AGENTS.md',
        path: '/Users/dev/workbench/agents/a1/AGENTS.md',
        projectName: 'wb-1',
      }}
      reloadToken={1}
      backLabel="人员档案"
      onBack={onBack}
      onLoaded={onLoaded}
      syncState={{ ...baseSync, modified: false, activeLine: 5, fileRev: 'rev-2' }}
      onToggleFollow={onToggleFollow}
      onOpenInTerminal={onOpenInTerminal}
    />,
  );
  await waitFor(() => {
    expect(screen.getByTestId('file-viewer-markdown-body').textContent).toContain('新增保存行');
  });
  expect(onLoaded).toHaveBeenLastCalledWith({
    filePath: '/Users/dev/workbench/agents/a1/AGENTS.md',
    fileRev: 'rev-2',
    lineCount: 22,
  });

  // Back button invokes onBack.
  fireEvent.click(screen.getByTestId('file-viewer-back-btn'));
  expect(onBack).toHaveBeenCalledTimes(1);
});

test('Code viewer highlights syntax, jumps on line-number click or dblclick, and shows Vim / missing-editor states', async () => {
  const code = ['const alpha = 1;', 'export function greet(name: string) {', '  return `hi ${name}`;', '}'].join('\n');
  vi.spyOn(api, 'readFile').mockResolvedValue(
    new Response(JSON.stringify({ content: code, fileRev: 'r1' }), { status: 200 }),
  );

  const onOpenInTerminal = vi.fn();
  const { rerender } = render(
    <FileReadOnlyViewer
      file={{
        name: 'demo.ts',
        path: '/Users/dev/workbench/friday/src/demo.ts',
        projectName: 'friday',
      }}
      syncState={{
        editor: 'vim',
        status: 'connected',
        followEnabled: true,
        modified: false,
        activeLine: 2,
        activeFilePath: '/Users/dev/workbench/friday/src/demo.ts',
        fileRev: 'r1',
      }}
      onOpenInTerminal={onOpenInTerminal}
    />,
  );

  const codeBody = await screen.findByTestId('file-viewer-code-body');
  expect(codeBody.getAttribute('data-code-language')).toBe('typescript');
  expect(codeBody.querySelector('.hljs-keyword')).toBeTruthy();
  expect(screen.getByTestId('file-viewer-sync-status').textContent).toContain('Vim');

  // Clicking line number 3 jumps directly to line 3 with source='line-number'.
  fireEvent.click(screen.getByTestId('code-line-number-3'));
  expect(onOpenInTerminal).toHaveBeenCalledWith({
    filePath: '/Users/dev/workbench/friday/src/demo.ts',
    line: 3,
    source: 'line-number',
  });

  // Clicking header「终端编辑」uses active line 2 with source='button'.
  fireEvent.click(screen.getByTestId('file-viewer-open-terminal-btn'));
  expect(onOpenInTerminal).toHaveBeenCalledWith({
    filePath: '/Users/dev/workbench/friday/src/demo.ts',
    line: 2,
    source: 'button',
  });

  // Missing editor hint renders cleanly.
  rerender(
    <FileReadOnlyViewer
      file={{
        name: 'demo.ts',
        path: '/Users/dev/workbench/friday/src/demo.ts',
        projectName: 'friday',
      }}
      syncState={{
        editor: 'none',
        status: 'idle',
        followEnabled: false,
        modified: false,
        activeLine: null,
        activeFilePath: null,
        fileRev: null,
        hint: '请安装 Neovim 以启用双向同步',
      }}
      onOpenInTerminal={onOpenInTerminal}
    />,
  );
  expect(screen.getByTestId('file-viewer-sync-hint').textContent).toContain('请安装 Neovim');
});

test('Diff viewer renders read-only added/removed lines and supports line-number terminal jump', async () => {
  const onOpenInTerminal = vi.fn();
  render(
    <FileReadOnlyViewer
      file={{
        name: 'app.ts',
        path: '/Users/dev/workbench/friday/src/app.ts',
        diffInfo: {
          oldContent: 'const a = 1;\nconst b = 2;',
          newContent: 'const a = 1;\nconst b = 3;\nconst c = 4;',
        },
      }}
      onOpenInTerminal={onOpenInTerminal}
    />,
  );

  const diffBody = await screen.findByTestId('file-viewer-diff-body');
  expect(diffBody.querySelectorAll('[data-diff-kind="add"]').length).toBe(2);
  expect(diffBody.querySelectorAll('[data-diff-kind="remove"]').length).toBe(1);

  fireEvent.click(screen.getByTestId('diff-line-number-3'));
  expect(onOpenInTerminal).toHaveBeenCalledWith({
    filePath: '/Users/dev/workbench/friday/src/app.ts',
    line: 3,
    source: 'line-number',
  });
});

test('fileReader pure helpers: blank-line nearest block, outline skips code fences, and relative asset paths preserve Chinese/spaces', () => {
  const div = document.createElement('div');
  div.innerHTML =
    '<h1 data-source-line="1" data-source-end-line="1">Title</h1>'
    + '<p data-source-line="4" data-source-end-line="6">Paragraph</p>';
  // Blank line 2 is closer to line 1 (distance 1) than line 4 (distance 2).
  expect(findNearestSourceBlock(div, 2)?.tagName).toBe('H1');
  // Blank line 3 is closer to line 4 (distance 1) than line 1 (distance 2).
  expect(findNearestSourceBlock(div, 3)?.tagName).toBe('P');

  const outline = extractMarkdownOutline('# H1\n```md\n# Fake Inside Fence\n```\n## H2\n');
  expect(outline.map((h) => h.text)).toEqual(['H1', 'H2']);

  expect(
    resolveRelativeAssetPath('/Users/dev/workbench/中文 目录/README.md', './子 图/demo.png'),
  ).toBe('/Users/dev/workbench/中文 目录/子 图/demo.png');
  expect(resolveRelativeAssetPath('/Users/dev/workbench/a.md', 'https://example.com/x.png')).toBeNull();
});

test('Switching from Markdown with relative image to sibling Markdown never resolves stale image against new directory (zero 404 cross-bleed)', async () => {
  const pathA = '/tmp/v350-qa/目录 A/验收 说明.md';
  const pathB = '/tmp/v350-qa/目录 B/验收 说明.md';
  const requestedBlobs: string[] = [];

  vi.spyOn(api, 'readFile').mockImplementation(async (_projectId, filePath) => {
    if (filePath === pathA) {
      return new Response(
        JSON.stringify({ content: '# FIRST\n\n![pixel](./pixel.png)\n', fileRev: '100-30' }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({ content: '# SECOND\n\n纯文本无图片\n', fileRev: '200-20' }),
      { status: 200 },
    );
  });

  vi.spyOn(api, 'readFileBlob').mockImplementation(async (_projectId, filePath) => {
    requestedBlobs.push(filePath);
    if (filePath === '/tmp/v350-qa/目录 A/pixel.png') {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }
    return new Response('Not Found', { status: 404 });
  });

  const { rerender } = render(
    <FileReadOnlyViewer
      file={{ name: '验收 说明.md', path: pathA, projectName: 'wb-1' }}
    />,
  );

  await screen.findByTestId('file-viewer-markdown-body');
  await waitFor(() => {
    expect(requestedBlobs).toContain('/tmp/v350-qa/目录 A/pixel.png');
  });

  // Switch A -> B -> A -> B back-to-back.
  rerender(<FileReadOnlyViewer file={{ name: '验收 说明.md', path: pathB, projectName: 'wb-1' }} />);
  await waitFor(() => {
    expect(screen.getByTestId('file-viewer-markdown-body').textContent).toContain('SECOND');
  });

  rerender(<FileReadOnlyViewer file={{ name: '验收 说明.md', path: pathA, projectName: 'wb-1' }} />);
  await waitFor(() => {
    expect(screen.getByTestId('file-viewer-markdown-body').textContent).toContain('FIRST');
  });

  rerender(<FileReadOnlyViewer file={{ name: '验收 说明.md', path: pathB, projectName: 'wb-1' }} />);
  await waitFor(() => {
    expect(screen.getByTestId('file-viewer-markdown-body').textContent).toContain('SECOND');
  });

  // Must NEVER request non-existent `/tmp/v350-qa/目录 B/pixel.png`.
  expect(requestedBlobs.filter((p) => p.includes('目录 B'))).toEqual([]);
});
