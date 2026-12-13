import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { FileReadOnlyViewer } from '@/modules/code-editor';
import type { EditorSyncState } from '@/modules/code-editor';
import {
  clearReadOnlyViewerProjectCache,
  computeLineDiffResult,
  computeSimpleLineDiff,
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

test('v3.5.1 Git gutter renders added/modified/deleted (including top line 0) bars, toggles in-place HEAD Diff for code & markdown, refreshes on reloadToken, and isolates cross-file switches', async () => {
  const codePathA = '/Users/dev/workbench/repo/目录 A/demo.ts';
  const codePathB = '/Users/dev/workbench/repo/目录 B/demo.ts';
  const untrackedMdPath = '/Users/dev/workbench/repo/notes.md';

  const staleGutterHolder: { resolve: ((res: Response) => void) | null } = { resolve: null };
  let gutterCallCount = 0;

  vi.spyOn(api, 'readFile').mockImplementation(async (_projectId, filePath) => {
    if (filePath === codePathA) {
      return new Response(
        JSON.stringify({
          content: 'line 1\nadded line 2\nline 3\nmodified line 4\nline 5\n',
          fileRev: '100-50',
        }),
        { status: 200 },
      );
    }
    if (filePath === codePathB) {
      return new Response(
        JSON.stringify({ content: 'clean B1\nclean B2\n', fileRev: '200-20' }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({ content: '# New Doc\n\nHello world\n', fileRev: '300-22' }),
      { status: 200 },
    );
  });

  const gutterSpy = vi.spyOn(api.git, 'fileGutter').mockImplementation(async (filePath) => {
    gutterCallCount += 1;
    if (filePath === codePathA) {
      // On 3rd call (during switch-away race test), delay A's response to prove stale isolation
      if (gutterCallCount === 3) {
        return new Promise<Response>((resolve) => {
          staleGutterHolder.resolve = resolve;
        });
      }
      return new Response(
        JSON.stringify({
          isGitRepo: true,
          status: 'modified',
          addedLines: [2],
          modifiedLines: [4],
          deletedAfterLines: [0, 5],
          additions: 2,
          deletions: 3,
          headContent: 'top removed\nline 1\nline 3\nold line 4\nline 5\nbottom removed\n',
        }),
        { status: 200 },
      );
    }
    if (filePath === codePathB) {
      return new Response(
        JSON.stringify({
          isGitRepo: true,
          status: 'clean',
          addedLines: [],
          modifiedLines: [],
          deletedAfterLines: [],
          additions: 0,
          deletions: 0,
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        isGitRepo: true,
        status: 'untracked',
        addedLines: [1, 2, 3],
        modifiedLines: [],
        deletedAfterLines: [],
        additions: 3,
        deletions: 0,
        headContent: '',
      }),
      { status: 200 },
    );
  });

  const { rerender } = render(
    <FileReadOnlyViewer
      file={{ name: 'demo.ts', path: codePathA, projectName: 'wb-1' }}
      reloadToken={0}
    />,
  );

  // 1. Code viewer displays VS Code gutter bars (added green, modified blue, top deletion 0 & line 5 red triangles)
  await screen.findByTestId('file-viewer-code-body');
  await waitFor(() => {
    expect(screen.getByTestId('git-gutter-added-2')).toBeTruthy();
  });
  expect(screen.getByTestId('git-gutter-modified-4')).toBeTruthy();
  expect(screen.getByTestId('git-gutter-deleted-0')).toBeTruthy();
  expect(screen.getByTestId('git-gutter-deleted-5')).toBeTruthy();

  // 2. Topbar shows `Git 改动 (+2 -3)` and toggles in-place DiffReadOnlyBody
  const diffToggle = screen.getByTestId('file-viewer-git-diff-toggle');
  expect(diffToggle.textContent).toContain('Git 改动');
  expect(diffToggle.textContent).toContain('+2');
  expect(diffToggle.textContent).toContain('-3');
  expect(diffToggle.getAttribute('aria-pressed')).toBe('false');

  fireEvent.click(diffToggle);
  const diffBody = await screen.findByTestId('file-viewer-diff-body');
  expect(diffToggle.getAttribute('aria-pressed')).toBe('true');
  expect(diffBody.textContent).toContain('old line 4');
  expect(diffBody.textContent).toContain('modified line 4');

  // Toggle back to code view
  fireEvent.click(diffToggle);
  await screen.findByTestId('file-viewer-code-body');
  expect(screen.queryByTestId('file-viewer-diff-body')).toBeNull();

  // 3. Incrementing reloadToken refreshes api.git.fileGutter
  rerender(
    <FileReadOnlyViewer
      file={{ name: 'demo.ts', path: codePathA, projectName: 'wb-1' }}
      reloadToken={1}
    />,
  );
  await waitFor(() => {
    expect(gutterSpy).toHaveBeenCalledTimes(2);
  });

  // 4. Cross-file switch race: A has a delayed gutter request, switch immediately to clean B -> zero bleed
  rerender(
    <FileReadOnlyViewer
      file={{ name: 'demo.ts', path: codePathA, projectName: 'wb-1' }}
      reloadToken={2}
    />,
  );
  await waitFor(() => {
    expect(gutterSpy).toHaveBeenCalledTimes(3);
  });
  rerender(
    <FileReadOnlyViewer
      file={{ name: 'demo.ts', path: codePathB, projectName: 'wb-1' }}
      reloadToken={2}
    />,
  );
  await waitFor(() => {
    expect(screen.getByTestId('file-viewer-code-body').textContent).toContain('clean B1');
  });
  // Resolve stale A response after B is active -> MUST be ignored!
  staleGutterHolder.resolve?.(
    new Response(
      JSON.stringify({
        isGitRepo: true,
        status: 'modified',
        addedLines: [2],
        modifiedLines: [4],
        deletedAfterLines: [0],
        additions: 9,
        deletions: 9,
        headContent: 'stale',
      }),
      { status: 200 },
    ),
  );
  await waitFor(() => {
    expect(screen.queryByTestId('file-viewer-git-diff-toggle')).toBeNull();
    expect(screen.queryByTestId('git-gutter-added-2')).toBeNull();
  });

  // 5. Untracked Markdown file shows `未跟踪 +3` and toggles in-place Diff cleanly
  rerender(
    <FileReadOnlyViewer
      file={{ name: 'notes.md', path: untrackedMdPath, projectName: 'wb-1' }}
      reloadToken={2}
    />,
  );
  await screen.findByTestId('file-viewer-markdown-body');
  const mdDiffToggle = await screen.findByTestId('file-viewer-git-diff-toggle');
  expect(mdDiffToggle.textContent).toContain('未跟踪');
  expect(mdDiffToggle.textContent).toContain('+3');
  fireEvent.click(mdDiffToggle);
  const mdDiffBody = await screen.findByTestId('file-viewer-diff-body');
  expect(mdDiffBody.textContent).toContain('# New Doc');
  // Untracked 3-line markdown with trailing LF must report exact +3/-0 (never +4 phantom blank line)
  expect(mdDiffBody.textContent).toContain('+3');
  expect(mdDiffBody.querySelectorAll('tr[data-diff-kind="add"]').length).toBe(3);
});

test('computeSimpleLineDiff strips only final line terminator, preserves real blank lines, and keeps trailing-newline-only Git diffs', () => {
  // 1. Empty file
  expect(computeSimpleLineDiff('', '')).toEqual([]);

  // 2. Single blank LF / CRLF line -> 1 added line (not 2)
  expect(computeSimpleLineDiff('', '\n')).toEqual([
    { kind: 'add', oldLine: null, newLine: 1, text: '' },
  ]);
  expect(computeSimpleLineDiff('', '\r\n')).toEqual([
    { kind: 'add', oldLine: null, newLine: 1, text: '' },
  ]);

  // 3. Two lines with trailing LF or CRLF -> exact 2 added lines (no phantom 3rd line)
  expect(computeSimpleLineDiff('', 'const a = 1;\nconst b = 2;\n')).toEqual([
    { kind: 'add', oldLine: null, newLine: 1, text: 'const a = 1;' },
    { kind: 'add', oldLine: null, newLine: 2, text: 'const b = 2;' },
  ]);
  expect(computeSimpleLineDiff('', 'const a = 1;\r\nconst b = 2;\r\n')).toEqual([
    { kind: 'add', oldLine: null, newLine: 1, text: 'const a = 1;' },
    { kind: 'add', oldLine: null, newLine: 2, text: 'const b = 2;' },
  ]);

  // 4. Real blank line before final terminator IS preserved (3 lines)
  expect(computeSimpleLineDiff('', 'line 1\nline 2\n\n')).toEqual([
    { kind: 'add', oldLine: null, newLine: 1, text: 'line 1' },
    { kind: 'add', oldLine: null, newLine: 2, text: 'line 2' },
    { kind: 'add', oldLine: null, newLine: 3, text: '' },
  ]);

  // 5. Trailing-newline-only change on final line preserves Git diff (+1 / -1 on last line)
  expect(computeSimpleLineDiff('line 1\nline 2', 'line 1\nline 2\n')).toEqual([
    { kind: 'context', oldLine: 1, newLine: 1, text: 'line 1' },
    { kind: 'remove', oldLine: 2, newLine: null, text: 'line 2' },
    { kind: 'add', oldLine: null, newLine: 2, text: 'line 2' },
  ]);
  expect(computeSimpleLineDiff('line 1\nline 2\n', 'line 1\nline 2')).toEqual([
    { kind: 'context', oldLine: 1, newLine: 1, text: 'line 1' },
    { kind: 'remove', oldLine: 2, newLine: null, text: 'line 2' },
    { kind: 'add', oldLine: null, newLine: 2, text: 'line 2' },
  ]);
});

test('computeLineDiffResult handles 501+ line localized edits accurately and returns truncated=true (zero fake rows) when over budget', () => {
  // 1. Exact dx501.ts repro: 501-line file with only line 250 modified -> exact +1 / -1, 500 context lines
  const base501 = Array.from({ length: 501 }, (_, idx) => `export const line_${idx + 1} = ${idx + 1};`);
  const edited501 = [...base501];
  edited501[249] = 'export const line_250 = 999999;';

  const res501 = computeLineDiffResult(`${base501.join('\n')}\n`, `${edited501.join('\n')}\n`);
  expect(res501.truncated).toBe(false);
  const removed501 = res501.lines.filter((l) => l.kind === 'remove');
  const added501 = res501.lines.filter((l) => l.kind === 'add');
  const context501 = res501.lines.filter((l) => l.kind === 'context');
  expect(removed501).toEqual([
    { kind: 'remove', oldLine: 250, newLine: null, text: 'export const line_250 = 250;' },
  ]);
  expect(added501).toEqual([
    { kind: 'add', oldLine: null, newLine: 250, text: 'export const line_250 = 999999;' },
  ]);
  expect(context501.length).toBe(500);

  // 2. Large 1,200-line file with BOTH first and last line modified (zero common prefix/suffix) -> bounded Myers stays exact (+2 / -2)
  const base1200 = Array.from({ length: 1200 }, (_, idx) => `const item_${idx + 1} = ${idx + 1};`);
  const edited1200 = [...base1200];
  edited1200[0] = 'const item_1 = 10001;';
  edited1200[1199] = 'const item_1200 = 20002;';

  const res1200 = computeLineDiffResult(`${base1200.join('\n')}\n`, `${edited1200.join('\n')}\n`);
  expect(res1200.truncated).toBe(false);
  expect(res1200.lines.filter((l) => l.kind === 'remove').map((l) => l.oldLine)).toEqual([1, 1200]);
  expect(res1200.lines.filter((l) => l.kind === 'add').map((l) => l.newLine)).toEqual([1, 1200]);
  expect(res1200.lines.filter((l) => l.kind === 'context').length).toBe(1198);

  // 3. Over-budget huge rewrite (600 completely different lines -> edit distance 1200 > 1000) -> truncated=true, empty lines (NEVER fake red/green)
  const oldRewrite = Array.from({ length: 600 }, (_, idx) => `old_row_${idx + 1}`).join('\n');
  const newRewrite = Array.from({ length: 600 }, (_, idx) => `new_row_${idx + 1}`).join('\n');
  const resOver = computeLineDiffResult(`${oldRewrite}\n`, `${newRewrite}\n`);
  expect(resOver).toEqual({ lines: [], truncated: true });
});

test('FileReadOnlyViewer in-place Git Diff renders exact +1/-1 on 501-line file and shows authentic gitStats notice when over budget', async () => {
  const dx501Path = '/Users/dev/workbench/repo/dx501.ts';
  const hugeRewritePath = '/Users/dev/workbench/repo/huge-rewrite.ts';

  const base501Lines = Array.from({ length: 501 }, (_, idx) => `export const v_${idx + 1} = ${idx + 1};`);
  const head501 = `${base501Lines.join('\n')}\n`;
  const work501Lines = [...base501Lines];
  work501Lines[249] = 'export const v_250 = 424242;';
  const work501 = `${work501Lines.join('\n')}\n`;

  const headHuge = `${Array.from({ length: 600 }, (_, idx) => `old_line_${idx + 1}`).join('\n')}\n`;
  const workHuge = `${Array.from({ length: 600 }, (_, idx) => `new_line_${idx + 1}`).join('\n')}\n`;

  vi.spyOn(api, 'readFile').mockImplementation(async (_projectId, filePath) => {
    if (filePath === dx501Path) {
      return new Response(JSON.stringify({ content: work501, fileRev: '501-1' }), { status: 200 });
    }
    return new Response(JSON.stringify({ content: workHuge, fileRev: '600-1' }), { status: 200 });
  });

  vi.spyOn(api.git, 'fileGutter').mockImplementation(async (filePath) => {
    if (filePath === dx501Path) {
      return new Response(
        JSON.stringify({
          isGitRepo: true,
          status: 'modified',
          addedLines: [],
          modifiedLines: [250],
          deletedAfterLines: [],
          additions: 1,
          deletions: 1,
          headContent: head501,
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        isGitRepo: true,
        status: 'modified',
        addedLines: [],
        modifiedLines: Array.from({ length: 600 }, (_, idx) => idx + 1),
        deletedAfterLines: [],
        additions: 600,
        deletions: 600,
        headContent: headHuge,
      }),
      { status: 200 },
    );
  });

  const { rerender } = render(
    <FileReadOnlyViewer
      file={{ name: 'dx501.ts', path: dx501Path, projectName: 'wb-1' }}
    />,
  );

  await screen.findByTestId('file-viewer-code-body');
  const toggle501 = await screen.findByTestId('file-viewer-git-diff-toggle');
  fireEvent.click(toggle501);

  const diff501 = await screen.findByTestId('file-viewer-diff-body');
  expect(diff501.getAttribute('data-diff-truncated')).toBe('false');
  expect(diff501.querySelectorAll('tr[data-diff-kind="add"]').length).toBe(1);
  expect(diff501.querySelectorAll('tr[data-diff-kind="remove"]').length).toBe(1);
  expect(diff501.querySelectorAll('tr[data-diff-kind="context"]').length).toBe(500);
  expect(screen.queryByTestId('file-viewer-diff-truncated')).toBeNull();

  // Switch to over-budget 600-line complete rewrite: must show authentic gitStats (+600/-600) and zero fake diff rows
  rerender(
    <FileReadOnlyViewer
      file={{ name: 'huge-rewrite.ts', path: hugeRewritePath, projectName: 'wb-1' }}
    />,
  );
  await screen.findByTestId('file-viewer-code-body');
  const toggleHuge = await screen.findByTestId('file-viewer-git-diff-toggle');
  fireEvent.click(toggleHuge);

  const diffHuge = await screen.findByTestId('file-viewer-diff-body');
  expect(diffHuge.getAttribute('data-diff-truncated')).toBe('true');
  const truncatedNotice = screen.getByTestId('file-viewer-diff-truncated');
  expect(truncatedNotice.textContent).toContain('+600 / -600');
  expect(diffHuge.querySelectorAll('tr[data-diff-kind]').length).toBe(0);
});
