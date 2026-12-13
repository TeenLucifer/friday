import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { FileReadOnlyViewer } from '@/modules/code-editor';
import { clearReadOnlyViewerProjectCache } from '@/modules/code-editor/utils/fileReader';
import { api } from '@/shared/api';
import { ImageLightboxModal } from '@/shared/ui';

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));

const chineseImageFile = {
  name: '产品图片.jpg',
  path: '/Users/dev/workbench/宠物项圈/产品图片.jpg',
  projectName: 'wb-1',
};

const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;

beforeEach(() => {
  clearReadOnlyViewerProjectCache();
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

test('FileReadOnlyViewer renders Chinese-filename image, omits Terminal Edit button, and opens ImageLightboxModal on click', async () => {
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(jpegBytes, { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
  );

  render(<FileReadOnlyViewer file={chineseImageFile} onOpenInTerminal={vi.fn()} />);

  const img = (await screen.findByRole('img', { name: '产品图片.jpg' })) as HTMLImageElement;
  expect(img.getAttribute('src')).toBe('blob:http://127.0.0.1:3001/chinese-image');
  // Images must never show text terminal editing CTA.
  expect(screen.queryByTestId('file-viewer-open-terminal-btn')).toBeNull();

  // Verify the actual fetch URL properly encoded the Chinese path.
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const requestedUrl = String(fetchSpy.mock.calls[0]?.[0]);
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

test('FileReadOnlyViewer renders PDF iframe read-only and omits Terminal Edit button', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
      status: 200,
      headers: { 'Content-Type': 'application/pdf' },
    }),
  );

  render(
    <FileReadOnlyViewer
      file={{ name: '设计稿.pdf', path: '/Users/dev/workbench/设计稿.pdf', projectName: 'wb-1' }}
      onOpenInTerminal={vi.fn()}
    />,
  );

  const iframe = await screen.findByTestId('file-viewer-pdf-body');
  expect(iframe.getAttribute('src')).toBe('blob:http://127.0.0.1:3001/chinese-image');
  expect(screen.queryByTestId('file-viewer-open-terminal-btn')).toBeNull();
});

test('api.readFileBlob encodes Chinese projectId, Chinese filePath, and remote node proxy prefix', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
  );

  await api.readFileBlob('repo:宠物项圈', '/Users/dev/workbench/宠物项圈/产品图片.jpg', {}, 'node-win');

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const requestedUrl = String(fetchSpy.mock.calls[0]?.[0]);
  expect(requestedUrl).toContain(
    `/api/nodes/node-win/proxy/api/file-tree/projects/${encodeURIComponent('repo:宠物项圈')}/files/content?path=`,
  );
  const parsed = new URL(requestedUrl, 'http://127.0.0.1:3001');
  expect(parsed.searchParams.get('path')).toBe('/Users/dev/workbench/宠物项圈/产品图片.jpg');
});

test('FileReadOnlyViewer shows error fallback when blob fetch fails', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Not found', { status: 404 }));

  render(<FileReadOnlyViewer file={chineseImageFile} />);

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

test('FileReadOnlyViewer renders native audio and video players and omits Terminal Edit button', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () => new Response(new Uint8Array([0x00, 0x01, 0x02]), { status: 200 }),
  );

  const { rerender } = render(
    <FileReadOnlyViewer
      file={{ name: 'demo.mp4', path: '/Users/dev/workbench/demo.mp4', projectName: 'wb-1' }}
      onOpenInTerminal={vi.fn()}
    />,
  );
  const videoHost = await screen.findByTestId('file-viewer-video-body');
  const videoEl = videoHost.querySelector('video');
  expect(videoEl).toBeTruthy();
  expect(videoEl?.hasAttribute('controls')).toBe(true);
  expect(screen.queryByTestId('file-viewer-open-terminal-btn')).toBeNull();

  rerender(
    <FileReadOnlyViewer
      file={{ name: 'voice.mp3', path: '/Users/dev/workbench/voice.mp3', projectName: 'wb-1' }}
      onOpenInTerminal={vi.fn()}
    />,
  );
  const audioHost = await screen.findByTestId('file-viewer-audio-body');
  const audioEl = audioHost.querySelector('audio');
  expect(audioEl).toBeTruthy();
  expect(audioEl?.hasAttribute('controls')).toBe(true);
  expect(screen.queryByTestId('file-viewer-open-terminal-btn')).toBeNull();
});

test('FileReadOnlyViewer renders binary fallback with format info and download CTA without Terminal Edit', async () => {
  render(
    <FileReadOnlyViewer
      file={{ name: 'archive.zip', path: '/Users/dev/workbench/archive.zip', projectName: 'wb-1' }}
      onOpenInTerminal={vi.fn()}
    />,
  );
  const binaryBody = await screen.findByTestId('file-viewer-binary-body');
  expect(binaryBody.textContent).toContain('ZIP 文件');
  expect(binaryBody.textContent).toContain('下载到本地');
  expect(screen.queryByTestId('file-viewer-open-terminal-btn')).toBeNull();
});
