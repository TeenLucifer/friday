import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { StandaloneFileViewer } from '@/modules/code-editor';
import { clearReadOnlyViewerProjectCache } from '@/modules/code-editor/utils/fileReader';
import { api } from '@/shared/api';

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));

const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

beforeEach(() => {
  clearReadOnlyViewerProjectCache();
  window.localStorage.clear();
  URL.createObjectURL = vi.fn(() => 'blob:http://127.0.0.1:3001/draft-export');
  URL.revokeObjectURL = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectUrl;
  URL.revokeObjectURL = originalRevokeObjectUrl;
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'clipboard');
  }
});

test('StandaloneFileViewer supports legacy path+projectPath+projectId+line params and protects draft recovery', async () => {
  window.localStorage.setItem('vditor-legacy-draft', '# 旧草稿内容');
  const readFileSpy = vi.spyOn(api, 'readFile').mockResolvedValue(
    new Response(JSON.stringify({ content: '# 磁盘正文\n\n第二段', fileRev: 'rev-10' }), { status: 200 }),
  );

  // Simulate browser with disabled clipboard API.
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: undefined,
  });

  render(
    <MemoryRouter initialEntries={['/editor?path=docs/guide.md&projectPath=/Users/dev/workbench&projectId=wb-1&line=3']}>
      <StandaloneFileViewer />
    </MemoryRouter>,
  );

  await screen.findByTestId('file-viewer-markdown-body');
  expect(readFileSpy).toHaveBeenCalledWith('wb-1', '/Users/dev/workbench/docs/guide.md');

  const banner = screen.getByTestId('standalone-legacy-draft-banner');
  expect(banner.textContent).toContain('1 份旧版网页编辑器残留草稿');

  // 1. Copy when clipboard is unavailable MUST NOT show "已复制" and must instruct user to export.
  fireEvent.click(screen.getByTestId('standalone-legacy-draft-copy'));
  const copyFeedback = await screen.findByTestId('standalone-legacy-draft-feedback');
  expect(copyFeedback.getAttribute('data-feedback-kind')).toBe('error');
  expect(screen.getByTestId('standalone-legacy-draft-copy').textContent).toBe('复制草稿');
  expect(window.localStorage.getItem('vditor-legacy-draft')).toBe('# 旧草稿内容');

  // 2. Export only initiates download and MUST NOT delete localStorage drafts.
  fireEvent.click(screen.getByTestId('standalone-legacy-draft-export'));
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(window.localStorage.getItem('vditor-legacy-draft')).toBe('# 旧草稿内容');
  expect(screen.getByTestId('standalone-legacy-draft-banner')).toBeTruthy();
  expect(screen.getByTestId('standalone-legacy-draft-feedback').getAttribute('data-feedback-kind')).toBe('exported');

  // 3. Clear requires explicit two-step confirmation; cancel preserves draft.
  fireEvent.click(screen.getByTestId('standalone-legacy-draft-dismiss'));
  fireEvent.click(screen.getByTestId('standalone-legacy-draft-cancel-clear'));
  expect(window.localStorage.getItem('vditor-legacy-draft')).toBe('# 旧草稿内容');

  // 4. Confirming clear removes draft and hides banner.
  fireEvent.click(screen.getByTestId('standalone-legacy-draft-dismiss'));
  fireEvent.click(screen.getByTestId('standalone-legacy-draft-confirm-clear'));
  expect(screen.queryByTestId('standalone-legacy-draft-banner')).toBeNull();
  expect(window.localStorage.getItem('vditor-legacy-draft')).toBeNull();
});

test('StandaloneFileViewer shows copied state only when clipboard.writeText succeeds', async () => {
  window.localStorage.setItem('vditor-legacy-draft', '# 草稿 A');
  vi.spyOn(api, 'readFile').mockResolvedValue(
    new Response(JSON.stringify({ content: '# 正文', fileRev: 'rev-11' }), { status: 200 }),
  );
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  render(
    <MemoryRouter initialEntries={['/editor?file=/Users/dev/workbench/README.md&projectId=wb-1']}>
      <StandaloneFileViewer />
    </MemoryRouter>,
  );

  await screen.findByTestId('file-viewer-markdown-body');
  fireEvent.click(screen.getByTestId('standalone-legacy-draft-copy'));
  const feedback = await screen.findByTestId('standalone-legacy-draft-feedback');
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(feedback.getAttribute('data-feedback-kind')).toBe('copied');
  expect(screen.getByTestId('standalone-legacy-draft-copy').textContent).toBe('已复制');
});

test('StandaloneFileViewer parses ?diff=<JSON> query param into read-only diff view', async () => {
  vi.spyOn(api, 'readFile').mockResolvedValue(
    new Response(JSON.stringify({ content: 'const a = 2;\n', fileRev: 'rev-12' }), { status: 200 }),
  );
  const diffJson = encodeURIComponent(
    JSON.stringify({ old_string: 'const a = 1;', new_string: 'const a = 2;' }),
  );

  render(
    <MemoryRouter initialEntries={[`/editor?file=/Users/dev/workbench/app.ts&projectId=wb-1&diff=${diffJson}`]}>
      <StandaloneFileViewer />
    </MemoryRouter>,
  );

  const diffBody = await screen.findByTestId('file-viewer-diff-body');
  expect(diffBody.textContent).toContain('const a = 1;');
  expect(diffBody.textContent).toContain('const a = 2;');
});

test('StandaloneFileViewer shows alert when file path parameter is missing', () => {
  render(
    <MemoryRouter initialEntries={['/editor']}>
      <StandaloneFileViewer />
    </MemoryRouter>,
  );
  expect(screen.getByTestId('standalone-file-viewer-missing')).toBeTruthy();
});
