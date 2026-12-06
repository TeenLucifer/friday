import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import CodeEditor from '@/modules/code-editor/CodeEditor';
import ImagePreview from '@/modules/code-editor/ImagePreview';
import { api } from '@/shared/api';

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));
vi.mock('@/shared/hooks/useFileSystemWatch', () => ({ useFileSystemWatch: vi.fn() }));
vi.mock('@/modules/code-editor/hooks/useCodeEditorSettings', () => ({
  useCodeEditorSettings: () => ({
    fontSize: 14,
    wordWrap: true,
    minimapEnabled: false,
    showLineNumbers: true,
    vimMode: false,
  }),
}));

const chineseImageFile = {
  name: '产品图片.jpg',
  path: '/Users/wangjintao/workbench/宠物项圈/产品图片.jpg',
  projectId: 'wb-1',
  projectPath: '/Users/wangjintao/workbench',
};

const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;

beforeEach(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
    unobserve() {}
  } as unknown as typeof ResizeObserver;
  URL.createObjectURL = vi.fn(() => 'blob:http://127.0.0.1:3001/chinese-image');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectUrl;
  URL.revokeObjectURL = originalRevokeObjectUrl;
});

test('CodeEditor renders Chinese-filename image via static ImagePreview and properly URL-encodes the request', async () => {
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(jpegBytes, { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
  );

  render(<CodeEditor file={chineseImageFile} onClose={vi.fn()} isSidebar />);

  const img = await screen.findByRole('img', { name: '产品图片.jpg' }) as HTMLImageElement;
  expect(img.getAttribute('src')).toBe('blob:http://127.0.0.1:3001/chinese-image');

  // Verify the actual fetch URL properly encoded the Chinese path.
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const requestedUrl = String(fetchSpy.mock.calls[0][0]);
  expect(requestedUrl).toContain('/api/file-tree/projects/wb-1/files/content?path=');
  const parsed = new URL(requestedUrl, 'http://127.0.0.1:3001');
  expect(parsed.searchParams.get('path')).toBe('/Users/wangjintao/workbench/宠物项圈/产品图片.jpg');

  // Zoom controls from real react-zoom-pan-pinch render and do not throw when clicked.
  fireEvent.click(screen.getByRole('button', { name: 'filePreview.zoomIn' }));
  fireEvent.click(screen.getByRole('button', { name: 'filePreview.zoomOut' }));
  fireEvent.click(screen.getByRole('button', { name: 'filePreview.originalSize' }));
  fireEvent.click(screen.getByRole('button', { name: 'filePreview.fitImage' }));
});

test('api.readFileBlob encodes Chinese projectId, Chinese filePath, and remote node proxy prefix', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
  );

  await api.readFileBlob('repo:宠物项圈', '/Users/wangjintao/workbench/宠物项圈/产品图片.jpg', {}, 'node-win');

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const requestedUrl = String(fetchSpy.mock.calls[0][0]);
  expect(requestedUrl).toContain(
    `/api/nodes/node-win/proxy/api/file-tree/projects/${encodeURIComponent('repo:宠物项圈')}/files/content?path=`,
  );
  const parsed = new URL(requestedUrl, 'http://127.0.0.1:3001');
  expect(parsed.searchParams.get('path')).toBe('/Users/wangjintao/workbench/宠物项圈/产品图片.jpg');
});

test('CodeEditor shows error fallback instead of mounting ImagePreview with empty src when blob fetch fails', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Not found', { status: 404 }));

  render(<CodeEditor file={chineseImageFile} onClose={vi.fn()} isSidebar />);

  await waitFor(() => {
    expect(screen.getByRole('alert')).toBeTruthy();
  });
  expect(screen.queryByRole('img')).toBeNull();
});

test('ImagePreview gracefully handles empty src and image decode errors without throwing', () => {
  const { rerender } = render(<ImagePreview src="" name="产品图片.jpg" />);
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('img')).toBeNull();

  rerender(<ImagePreview src="blob:broken-image" name="产品图片.jpg" />);
  const img = screen.getByRole('img', { name: '产品图片.jpg' });
  fireEvent.error(img);
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('img')).toBeNull();
});
