import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import CodeEditor from '@/modules/code-editor/CodeEditor';
import { api } from '@/shared/api';
import { ImageLightboxModal } from '@/shared/ui';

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
  path: '/Users/dev/workbench/宠物项圈/产品图片.jpg',
  projectId: 'wb-1',
  projectPath: '/Users/dev/workbench',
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

test('CodeEditor renders Chinese-filename image and opens unified ImageLightboxModal on click', async () => {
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
  expect(parsed.searchParams.get('path')).toBe('/Users/dev/workbench/宠物项圈/产品图片.jpg');

  // Clicking the preview opens the unified ImageLightboxModal with zoom/rotate controls.
  fireEvent.click(screen.getByRole('button', { name: '全屏预览 产品图片.jpg' }));
  expect(screen.getByTestId('group-chat-image-lightbox')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '放大' }));
  expect(screen.getByTestId('image-lightbox-zoom-level').textContent).toBe('125%');
  fireEvent.click(screen.getByRole('button', { name: '重置缩放' }));
  expect(screen.getByTestId('image-lightbox-zoom-level').textContent).toBe('100%');
});

test('api.readFileBlob encodes Chinese projectId, Chinese filePath, and remote node proxy prefix', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
  );

  await api.readFileBlob('repo:宠物项圈', '/Users/dev/workbench/宠物项圈/产品图片.jpg', {}, 'node-win');

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const requestedUrl = String(fetchSpy.mock.calls[0][0]);
  expect(requestedUrl).toContain(
    `/api/nodes/node-win/proxy/api/file-tree/projects/${encodeURIComponent('repo:宠物项圈')}/files/content?path=`,
  );
  const parsed = new URL(requestedUrl, 'http://127.0.0.1:3001');
  expect(parsed.searchParams.get('path')).toBe('/Users/dev/workbench/宠物项圈/产品图片.jpg');
});

test('CodeEditor shows error fallback when blob fetch fails', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Not found', { status: 404 }));

  render(<CodeEditor file={chineseImageFile} onClose={vi.fn()} isSidebar />);

  await waitFor(() => {
    expect(screen.getByRole('alert')).toBeTruthy();
  });
  expect(screen.queryByRole('img')).toBeNull();
});

test('ImageLightboxModal supports multi-image prev/next gallery navigation and keyboard ArrowLeft/ArrowRight', () => {
  const onClose = vi.fn();
  render(
    <ImageLightboxModal
      items={[
        { src: 'https://example.com/1.png', filename: 'a.png' },
        { src: 'https://example.com/2.png', filename: 'b.png' },
        { src: 'https://example.com/3.png', filename: 'c.png' },
      ]}
      initialIndex={1}
      onClose={onClose}
    />,
  );

  expect(screen.getByTestId('image-lightbox-counter').textContent).toBe('2 / 3');
  expect(screen.getByTestId('image-lightbox-img').getAttribute('src')).toBe('https://example.com/2.png');

  fireEvent.click(screen.getByTestId('image-lightbox-next'));
  expect(screen.getByTestId('image-lightbox-counter').textContent).toBe('3 / 3');
  expect(screen.getByTestId('image-lightbox-img').getAttribute('src')).toBe('https://example.com/3.png');

  fireEvent.keyDown(window, { key: 'ArrowLeft' });
  expect(screen.getByTestId('image-lightbox-counter').textContent).toBe('2 / 3');

  fireEvent.keyDown(window, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(1);
});
