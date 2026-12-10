import { act, renderHook, waitFor } from '@testing-library/react';
import type { Terminal } from '@xterm/xterm';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { useShellImages } from '@/modules/shell/hooks/useShellImages';

const upload = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({ api: { assets: { uploadImages: upload } }, readApiErrorMessage: () => null }));
const file = () => new File(['image'], 'screenshot.png', { type: 'image/png' });
const response = (path = 'C:/Users/admin/.cloudcli/assets/screenshot.png') => ({ ok: true, json: async () => ({ images: [{ path }] }) });

function setup(enabled = true, provider?: 'codex' | 'claude' | 'agy', nodeId?: string) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const paste = vi.fn();
  const terminalRef = { current: { paste, focus: vi.fn() } as unknown as Terminal | null };
  const wsRef = { current: { readyState: WebSocket.OPEN } as WebSocket | null };
  const hook = renderHook(() => useShellImages({ containerRef: { current: container }, terminalRef, wsRef, enabled, provider, nodeId }));
  return { ...hook, container, terminalRef, wsRef, paste };
}

beforeEach(() => {
  upload.mockReset();
  upload.mockResolvedValue(response());
});

test('uploads the screenshot and pastes its Windows path using the terminal paste API without submitting', async () => {
  const { result, paste } = setup();
  await act(async () => { await result.current.uploadImages([file()]); });
  expect(upload).toHaveBeenCalledOnce();
  expect((upload.mock.calls[0][0] as FormData).getAll('images')).toHaveLength(1);
  expect(paste.mock.calls).toEqual([['"C:/Users/admin/.cloudcli/assets/screenshot.png" ']]);
  expect(result.current.status).toMatchObject({ busy: false, error: false });
});

test.each(['paste', 'drop'])('%s consumes clipboard/drop files before xterm inserts text', async (type) => {
  const { container, paste } = setup();
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: { files: [file()] } });
  act(() => { container.dispatchEvent(event); });
  await waitFor(() => expect(paste).toHaveBeenCalledOnce());
  expect(event.defaultPrevented).toBe(true);
});

test('ordinary text paste is left to xterm and never uploaded', () => {
  const { container } = setup();
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files: [] } });
  container.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(upload).not.toHaveBeenCalled();
});

test('switching terminals while an upload is pending cannot inject into the new session', async () => {
  let finish!: (value: unknown) => void;
  upload.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const { result, wsRef, paste } = setup();
  let pending!: Promise<void>;
  act(() => { pending = result.current.uploadImages([file()]); });
  wsRef.current = { readyState: WebSocket.OPEN } as WebSocket;
  await act(async () => { finish(response()); await pending; });
  expect(paste).not.toHaveBeenCalled();
  expect(result.current.status.error).toBe(true);
});

test.each([
  [new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' })],
  [new File(['text'], 'document.txt', { type: 'text/plain' })],
  Array.from({ length: 6 }, file),
])('invalid image batches are rejected before upload', async (...files) => {
  const { result, paste } = setup();
  await act(async () => { await result.current.uploadImages(files); });
  expect(upload).not.toHaveBeenCalled();
  expect(paste).not.toHaveBeenCalled();
  expect(result.current.status.error).toBe(true);
});

test('a failed or incomplete upload stays out of the terminal', async () => {
  upload.mockResolvedValue({ ok: true, json: async () => ({ images: [] }) });
  const { result, paste } = setup();
  await act(async () => { await result.current.uploadImages([file()]); });
  expect(paste).not.toHaveBeenCalled();
  expect(result.current.status.error).toBe(true);
});

test('disconnected terminals and plain-shell contexts do not receive uploaded paths', async () => {
  const disconnected = setup();
  disconnected.wsRef.current = null;
  await act(async () => { await disconnected.result.current.uploadImages([file()]); });
  const disabled = setup(false);
  await act(async () => { await disabled.result.current.uploadImages([file()]); });
  expect(upload).not.toHaveBeenCalled();
});

test('formats AGY pasted images as @path mentions and falls back to clipboardData.items', async () => {
  const { container, paste } = setup(true, 'agy');
  const screenshot = file();
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files: [],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => screenshot }],
    },
  });
  act(() => { container.dispatchEvent(event); });
  await waitFor(() => expect(paste).toHaveBeenCalledOnce());
  expect(paste.mock.calls).toEqual([['@C:/Users/admin/.cloudcli/assets/screenshot.png ']]);
});

test('forwards remote nodeId to api.assets.uploadImages so remote terminal screenshots upload to the target machine', async () => {
  const { result, paste } = setup(true, 'claude', 'node-win-42');
  await act(async () => { await result.current.uploadImages([file()]); });
  expect(upload).toHaveBeenCalledOnce();
  expect(upload.mock.calls[0][1]).toBe('node-win-42');
  expect(paste).toHaveBeenCalledOnce();
});
