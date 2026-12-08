import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import { useFileSystemWatch } from '@/shared/hooks/useFileSystemWatch';

vi.mock('@/shared/api', () => ({ api: { fileWatchWebSocketUrl: vi.fn(() => 'ws://localhost/file-tree') } }));

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeSocket.instances.push(this); }
  send(message: string) { this.sent.push(JSON.parse(message)); }
  close() { this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('WebSocket', FakeSocket); FakeSocket.instances = []; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

test('subscriptions follow expanded paths and idle connections do not poll the filesystem', () => {
  const changed = vi.fn();
  const { rerender, unmount } = renderHook(({ paths }) => useFileSystemWatch(paths, changed), { initialProps: { paths: ['/work'] } });
  const socket = FakeSocket.instances[0];
  socket.open();
  expect(socket.sent).toEqual([{ type: 'watch', paths: ['/work'] }]);
  rerender({ paths: ['/work', '/work/src'] });
  expect(socket.sent.at(-1)).toEqual({ type: 'watch', paths: ['/work', '/work/src'] });
  socket.receive({ type: 'ready' });
  expect(changed).toHaveBeenLastCalledWith(['/work', '/work/src']);
  socket.receive({ type: 'changed', paths: ['/work/src'] });
  expect(changed).toHaveBeenLastCalledWith(['/work/src']);
  const messages = socket.sent.length, notifications = changed.mock.calls.length;
  act(() => { vi.advanceTimersByTime(60000); });
  expect(socket.sent).toHaveLength(messages);
  expect(changed).toHaveBeenCalledTimes(notifications);
  expect(FakeSocket.instances).toHaveLength(1);
  unmount();
  act(() => { vi.advanceTimersByTime(60000); });
  expect(FakeSocket.instances).toHaveLength(1);
});

test('a disconnected watcher reconnects and catches up without restarting any terminal', () => {
  const changed = vi.fn();
  renderHook(() => useFileSystemWatch(['/work'], changed));
  FakeSocket.instances[0].open();
  FakeSocket.instances[0].close();
  act(() => { vi.advanceTimersByTime(3000); });
  expect(FakeSocket.instances).toHaveLength(2);
  FakeSocket.instances[1].open();
  FakeSocket.instances[1].receive({ type: 'ready' });
  expect(changed).toHaveBeenCalledWith(['/work']);
  expect(api.fileWatchWebSocketUrl).toHaveBeenCalled();
});

test('an editor watches its exact document and catches updates missed while disconnected', () => {
  const changed = vi.fn();
  const { rerender, unmount } = renderHook(({ files }) => useFileSystemWatch([], changed, files), { initialProps: { files: ['/work/notes.md'] } });
  const socket = FakeSocket.instances[0]; socket.open();
  expect(socket.sent[0]).toEqual({ type: 'watch', paths: [], files: ['/work/notes.md'] });
  socket.receive({ type: 'ready' });
  expect(changed).toHaveBeenLastCalledWith(['/work/notes.md']);
  rerender({ files: ['/work/other.md'] });
  expect(socket.sent.at(-1)).toEqual({ type: 'watch', paths: [], files: ['/work/other.md'] });
  socket.receive({ type: 'changed', paths: ['/work/other.md'] });
  expect(changed).toHaveBeenLastCalledWith(['/work/other.md']);
  unmount(); expect(socket.readyState).toBe(3);
});

test('multiple concurrent subscribers share a single /file-tree WebSocket and only close when all unmount', () => {
  const onTreeChange = vi.fn();
  const onEditorChange = vi.fn();

  const treeHook = renderHook(() => useFileSystemWatch(['/repo-a'], onTreeChange));
  const editorHook = renderHook(() => useFileSystemWatch([], onEditorChange, ['/repo-b/doc.md']));

  // Only one shared WebSocket connection is opened across both subscribers.
  expect(FakeSocket.instances).toHaveLength(1);
  const socket = FakeSocket.instances[0];
  socket.open();
  expect(socket.sent.at(-1)).toEqual({
    type: 'watch',
    paths: ['/repo-a'],
    files: ['/repo-b/doc.md'],
  });

  // Changes are routed to matching subscribers without waking unrelated ones.
  socket.receive({ type: 'changed', paths: ['/repo-b/doc.md'] });
  expect(onEditorChange).toHaveBeenLastCalledWith(['/repo-b/doc.md']);
  expect(onTreeChange).not.toHaveBeenCalled();

  socket.receive({ type: 'changed', paths: ['/repo-a/src/app.ts'] });
  expect(onTreeChange).toHaveBeenLastCalledWith(['/repo-a/src/app.ts']);

  // Unmounting one subscriber updates the watch payload without closing the shared socket.
  editorHook.unmount();
  expect(socket.readyState).toBe(1);
  expect(socket.sent.at(-1)).toEqual({ type: 'watch', paths: ['/repo-a'] });

  // Unmounting the final subscriber closes the shared socket cleanly.
  treeHook.unmount();
  expect(socket.readyState).toBe(3);
});
