import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { FileReadOnlyViewer, StandaloneFileViewer } from '@/modules/code-editor';
import { buildNodeEditorSyncWebSocketUrl } from '@/modules/code-editor/hooks/useEditorTerminalSync';
import { isCsvFileName } from '@/modules/code-editor/utils/fileReader';
import { api } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

vi.mock('@/modules/standalone-shell', () => ({
  StandaloneShell: (props: { isActive: boolean; terminalId: string; command: string; isPlainShell: boolean; onComplete: () => void }) => (
    <button data-testid="editor-shell" data-active={props.isActive} data-id={props.terminalId}
      data-plain={props.isPlainShell} onClick={() => props.onComplete()}>{props.command}</button>
  ),
}));

class EditorSocket {
  static OPEN = 1;
  static sockets: EditorSocket[] = [];
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  onopen?: () => void;
  onmessage?: (ev: { data: string }) => void;
  onclose?: () => void;

  constructor(public url: string) {
    EditorSocket.sockets.push(this);
  }

  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.onclose?.(); }
  emit(payload: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(payload) }));
  }
  connect() {
    this.onopen?.();
    this.emit({ type: 'status', state: 'connected', editor: 'nvim' });
  }
}

const pathA = '/tmp/src/README';
const pathB = '/tmp/test/README';
const prepare = vi.fn(async (url: string, init: RequestInit) => {
  const payload = JSON.parse(String(init.body));
  return Response.json({ available: true, editor: 'nvim', command: 'nvim --listen ' + payload.syncSessionId,
    normalizedPath: payload.filePath, supportsJumpAck: true, url });
});
const changed = vi.fn();
const companion = vi.fn();
function viewer(path: string, nodeId = 'local', requestId = 1, targetLine?: number, isActive = true) {
  return <FileReadOnlyViewer primaryEditor initialViewMode="neovim" file={{ path, name: path.split('/').pop()!, projectName: 'project' }}
    nodeId={nodeId} isActive={isActive} requestId={requestId} targetLine={targetLine} onEditorFileChanged={changed} />;
}

beforeEach(() => {
  localStorage.setItem('auth-token', 'test-token');
  setCurrentSelfPeerId('local');
  EditorSocket.sockets = [];
  vi.stubGlobal('WebSocket', EditorSocket);
  vi.stubGlobal('fetch', prepare);
  vi.spyOn(api, 'readFile').mockImplementation(async (_, path) =>
    Response.json({ content: path === pathA ? '' : path.endsWith('unknown') ? 'binary\0data' : '# Heading\nline 2' }));
  vi.spyOn(api.git, 'fileGutter').mockImplementation(async () => Response.json({ isGitRepo: false }));
  window.addEventListener('friday:open-companion-terminal', companion);
});
afterEach(() => {
  cleanup();
  window.removeEventListener('friday:open-companion-terminal', companion);
  expect(companion).not.toHaveBeenCalled();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  setCurrentSelfPeerId('');
  localStorage.clear();
});

test('empty extensionless file in StrictMode and fast A → B → A during attach keep one shell and only the latest jump', async () => {
  const { rerender, unmount } = render(<StrictMode>{viewer(pathA, 'local', 1, 8)}</StrictMode>);
  const shell = await screen.findByTestId('editor-shell');
  expect(shell.dataset.plain).toBe('true');
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare.mock.calls[0][0]).toBe('/api/editor-sync/prepare');
  expect(JSON.parse(String(prepare.mock.calls[0][1].body))).toMatchObject({ line: 8, filePath: pathA });
  const socket = EditorSocket.sockets[0];
  rerender(<StrictMode>{viewer(pathB, 'local', 2)}</StrictMode>);
  await waitFor(() => expect(api.readFile).toHaveBeenCalledWith('project', pathB));
  rerender(<StrictMode>{viewer(pathA, 'local', 3)}</StrictMode>);
  await act(async () => {});
  socket.connect();
  expect(socket.sent).toEqual([
    expect.objectContaining({ type: 'attach', syncSessionId: shell.dataset.id }),
    expect.objectContaining({ type: 'jump', line: 0, filePath: pathA, rev: 1 }),
  ]);
  socket.emit({ type: 'jumped', rev: 1, filePath: pathA, line: 1 });
  expect(screen.getByTestId('editor-shell')).toBe(shell);
  expect(shell.dataset.active).toBe('true');
  expect(prepare).toHaveBeenCalledTimes(1);
  unmount();
  expect(socket.sent.at(-1)).toEqual({ type: 'detach' });
});

test('ordered same-name jumps, dirty state, editor navigation, aliases, hidden tab and node isolation', async () => {
  const { rerender } = render(viewer(pathA));
  const local = await screen.findByTestId('editor-shell');
  const socket = EditorSocket.sockets[0];
  socket.connect();
  socket.emit({ type: 'modified', filePath: '/private' + pathA, seq: 2, modified: true, line: 5 });
  socket.emit({ type: 'cursor', filePath: pathB, seq: 1, modified: false, line: 6 });
  expect(screen.getByTestId('file-viewer-sync-status').textContent).toBe('未保存');
  rerender(viewer(pathB, 'local', 2, 7));
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ filePath: pathB, line: 7, rev: 1 }));
  rerender(viewer(pathA, 'local', 3));
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ filePath: pathA, line: 0, rev: 2 }));
  socket.emit({ type: 'cursor', filePath: pathB, seq: 3, modified: false, line: 7 });
  socket.emit({ type: 'jumped', rev: 1, filePath: pathB, line: 7 });
  expect(changed).not.toHaveBeenCalled();
  expect(local.dataset.active).toBe('false');
  socket.emit({ type: 'cursor', filePath: pathA, seq: 4, modified: true, line: 5 });
  socket.emit({ type: 'jumped', rev: 2, filePath: pathA, line: 5 });
  expect(local.dataset.active).toBe('true');
  rerender(viewer(pathA, 'local', 3, undefined, false));
  expect(local.dataset.active).toBe('false');
  rerender(viewer(pathA, 'local', 3));
  expect(local.dataset.active).toBe('true');
  expect(socket.sent).toHaveLength(3);
  socket.emit({ type: 'saved', filePath: '/private' + pathA, seq: 5, modified: false, line: 5 });
  expect(screen.queryByTestId('file-viewer-sync-status')).toBeNull();
  socket.emit({ type: 'cursor', filePath: '/private' + pathB, seq: 6, modified: false, line: 2 });
  expect(changed).toHaveBeenCalledWith(pathB, 'local', 2);
  rerender(viewer(pathA, 'remote', 4));
  await waitFor(() => expect(screen.getAllByTestId('editor-shell')).toHaveLength(2));
  expect(prepare.mock.calls[1][0]).toBe('/api/nodes/remote/proxy/api/editor-sync/prepare');
  expect(EditorSocket.sockets[1].url).toContain('/ws/nodes/remote/editor-sync?token=');
  socket.emit({ type: 'cursor', filePath: pathA, seq: 7, line: 6, modified: false });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(local.dataset.active).toBe('false');
  rerender(viewer(pathA, 'local', 5));
  await waitFor(() => expect(local.dataset.active).toBe('true'));
  expect(prepare).toHaveBeenCalledTimes(2);
});

test('standalone Markdown and Git previews replace the editor in place and keep the same PTY', async () => {
  vi.mocked(api.git.fileGutter).mockResolvedValue(Response.json({
    isGitRepo: true, status: 'modified', additions: 1, deletions: 1, headContent: '# Before',
  }));
  render(<MemoryRouter initialEntries={['/editor?path=/tmp/README.md&projectId=project&line=2']}>
    <StandaloneFileViewer />
  </MemoryRouter>);
  // Standalone route opens preview-first without launching Neovim until explicitly opted in.
  await screen.findByTestId('file-viewer-markdown-body');
  expect(prepare).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('file-viewer-neovim-btn'));
  const shell = await screen.findByTestId('editor-shell');
  expect(JSON.parse(String(prepare.mock.calls[0][1].body)).line).toBe(2);
  const editor = EditorSocket.sockets.find((socket) => socket.url.includes('/editor-sync'))!;
  const watcher = EditorSocket.sockets.find((socket) => socket.url.includes('/file-tree'))!;
  editor.connect();
  watcher.onopen?.();
  expect(watcher.sent[0]).toMatchObject({ files: ['/tmp/README.md'] });
  expect(screen.queryByTestId('file-viewer-markdown-body')).toBeNull();
  expect(screen.queryByTestId('file-viewer-follow-toggle')).toBeNull();
  fireEvent.click(screen.getByTestId('file-viewer-format-toggle'));
  await screen.findByTestId('file-viewer-markdown-body');
  expect(shell.dataset.active).toBe('false');
  fireEvent.click(screen.getByTestId('file-viewer-format-toggle'));
  fireEvent.click(screen.getByTestId('file-viewer-git-diff-toggle'));
  expect(shell.dataset.active).toBe('false');
  fireEvent.click(screen.getByTestId('file-viewer-git-diff-toggle'));
  expect(screen.getByTestId('editor-shell')).toBe(shell);
  expect(shell.dataset.active).toBe('true');
  expect(prepare).toHaveBeenCalledTimes(1);
});

test('binary, failed reads and explicit diffs never launch a PTY, missing Neovim falls back and retry is explicit', async () => {
  const { rerender } = render(viewer('/tmp/unknown'));
  await screen.findByTestId('file-viewer-binary-body');
  vi.mocked(api.readFile).mockResolvedValueOnce(Response.json({}, { status: 403 }));
  rerender(viewer('/tmp/missing'));
  await screen.findByTestId('file-viewer-error');
  rerender(<FileReadOnlyViewer primaryEditor initialViewMode="neovim" file={{ path: pathB, name: 'README', diffInfo: { oldContent: 'before', newContent: 'after' } }} />);
  expect(prepare).not.toHaveBeenCalled();
  prepare.mockResolvedValueOnce(Response.json({ available: true, editor: 'vim', command: 'vim' }));
  rerender(viewer('/tmp/config.toml'));
  await screen.findByTestId('file-viewer-editor-retry');
  expect(screen.queryByTestId('editor-shell')).toBeNull();
  fireEvent.click(screen.getByTestId('file-viewer-editor-retry'));
  const shell = await screen.findByTestId('editor-shell');
  fireEvent.click(shell);
  await screen.findByTestId('file-viewer-editor-retry');
  expect(screen.queryByTestId('editor-shell')).toBeNull();
  expect(prepare).toHaveBeenCalledTimes(2);
});

test('disconnected bridge retries the same PTY and no stale prepare can replace a newer selection', async () => {
  let resolve!: (value: Response) => void;
  prepare.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  const { rerender } = render(viewer('/tmp/a.log'));
  await waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
  rerender(viewer('/tmp/b.ts'));
  const shell = await screen.findByTestId('editor-shell');
  await act(async () => resolve(Response.json({ available: true, editor: 'nvim', command: 'obsolete' })));
  expect(screen.getAllByTestId('editor-shell')).toHaveLength(1);
  expect(EditorSocket.sockets).toHaveLength(1);
  act(() => EditorSocket.sockets[0].close());
  fireEvent.click(await screen.findByTestId('file-viewer-editor-retry'));
  const retry = EditorSocket.sockets[1];
  retry.connect();
  expect(retry.sent[0].syncSessionId).toBe(shell.dataset.id);
  retry.emit({ type: 'jumped', filePath: '/tmp/b.ts', line: 1, rev: 1 });
  expect(shell.dataset.active).toBe('true');
  expect(prepare).toHaveBeenCalledTimes(2);
});

test('editor websocket URLs use the target node and local auth', () => {
  const options = { selfPeerId: 'local', location: { protocol: 'https:', host: 'friday.test' }, token: 'tok' };
  expect(buildNodeEditorSyncWebSocketUrl('local', options)).toBe('wss://friday.test/editor-sync?token=tok');
  expect(buildNodeEditorSyncWebSocketUrl('remote', options)).toBe('wss://friday.test/ws/nodes/remote/editor-sync?token=tok');
});

test('Linux files differing only by case are distinct for tree jumps and editor buffer changes', async () => {
  const { rerender } = render(viewer('/lab/Main.ts', 'linux'));
  const shell = await screen.findByTestId('editor-shell');
  const socket = EditorSocket.sockets[0];
  socket.connect();
  rerender(viewer('/lab/main.ts', 'linux', 2));
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: 'jump', filePath: '/lab/main.ts', line: 0 }));
  socket.emit({ type: 'jumped', rev: 1, filePath: '/lab/main.ts', line: 3 });
  expect(shell.dataset.active).toBe('true');
  socket.emit({ type: 'cursor', filePath: '/lab/Main.ts', line: 4, seq: 1, modified: false });
  expect(changed).toHaveBeenCalledWith('/lab/Main.ts', 'linux', 4);
});

test('older nodes confirm navigation via cursor frames and reuse the last known line', async () => {
  prepare.mockResolvedValueOnce(Response.json({ available: true, editor: 'nvim', command: 'nvim', normalizedPath: pathA }));
  const { rerender } = render(viewer(pathA, 'remote'));
  const shell = await screen.findByTestId('editor-shell');
  const socket = EditorSocket.sockets[0];
  socket.connect();
  socket.emit({ type: 'cursor', filePath: pathA, line: 21, seq: 1, modified: true });
  rerender(viewer(pathB, 'remote'));
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: 'jump', filePath: pathB }));
  socket.emit({ type: 'cursor', filePath: pathB, line: 1, seq: 2, modified: false });
  expect(shell.dataset.active).toBe('true');
  rerender(viewer(pathA, 'remote'));
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: 'jump', filePath: pathA, line: 21 }));
  socket.emit({ type: 'cursor', filePath: pathA, line: 21, seq: 3, modified: true });
  expect(shell.dataset.active).toBe('true');
  expect(changed).not.toHaveBeenCalled();
});

test('logical paths survive canonical prepare and jump replies without restarting or losing the editor', async () => {
  prepare.mockResolvedValueOnce(Response.json({
    available: true, editor: 'nvim', normalizedPath: '/real/a', command: 'nvim', supportsJumpAck: true,
  }));
  const { rerender } = render(viewer('/logical/a'));
  const shell = await screen.findByTestId('editor-shell');
  const socket = EditorSocket.sockets[0];
  socket.connect();
  socket.emit({ type: 'cursor', filePath: '/real/a', line: 4, seq: 1, modified: false });
  rerender(viewer('/logical/b'));
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: 'jump', filePath: '/logical/b' }));
  socket.emit({ type: 'jumped', filePath: '/real/b', rev: 1, line: 1 });
  socket.emit({ type: 'cursor', filePath: '/real/b', line: 3, seq: 2, modified: false });
  expect(changed).not.toHaveBeenCalled();
  expect(shell.dataset.active).toBe('true');
  expect(screen.getByTestId('file-viewer-breadcrumb').title).toBe('/logical/b');
});

test('disk watcher refresh checks the exact active file without repeating its initial line jump', async () => {
  const frame = (reloadToken: number) => <FileReadOnlyViewer
    primaryEditor initialViewMode="neovim" file={{ path: pathB, name: 'README', projectName: 'project' }}
    nodeId="local" targetLine={7} reloadToken={reloadToken} />;
  const { rerender } = render(frame(0));
  const shell = await screen.findByTestId('editor-shell');
  const socket = EditorSocket.sockets[0];
  socket.connect();
  socket.emit({ type: 'cursor', filePath: pathB, line: 13, seq: 1, modified: false });
  rerender(frame(1));
  await waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'refresh', filePath: pathB }));
  expect(socket.sent).toHaveLength(2);
  expect(screen.getByTestId('editor-shell')).toBe(shell);
  expect(prepare).toHaveBeenCalledTimes(1);
});

test('blocked jump restores the dirty terminal and logical path until the user selects the file again', async () => {
  const { rerender } = render(viewer(pathA, 'remote'));
  const shell = await screen.findByTestId('editor-shell');
  const socket = EditorSocket.sockets[0];
  socket.connect();
  socket.emit({ type: 'modified', filePath: pathA, seq: 1, modified: true, line: 5 });
  rerender(viewer(pathB, 'remote', 2, 17));
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ filePath: pathB, rev: 1 }));
  socket.emit({ type: 'error', code: 'JUMP_BLOCKED', rev: 1, filePath: '/private' + pathA, line: 6 });
  expect(changed).toHaveBeenCalledWith(pathA, 'remote', 6);
  expect(screen.getByTestId('file-viewer-breadcrumb').title).toBe(pathA);
  expect(screen.getByTestId('file-viewer-sync-status').textContent).toBe('未保存');
  expect(screen.getByTestId('file-viewer-jump-blocked').textContent).toContain('Esc');
  expect(screen.queryByTestId('file-viewer-editor-retry')).toBeNull();
  expect(shell.dataset.active).toBe('true');
  expect(screen.getByTestId('file-viewer-neovim').hidden).toBe(false);

  // The workspace mirrors the original path. Disk reads must not gate access to a live dirty buffer.
  vi.mocked(api.readFile).mockRejectedValueOnce(new Error('removed on disk'));
  rerender(viewer(pathA, 'remote', 3));
  await act(async () => {});
  socket.emit({ type: 'jumped', filePath: pathB, line: 17, rev: 1 });
  socket.emit({ type: 'error', code: 'JUMP_BLOCKED', rev: 1 });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(shell.dataset.active).toBe('true');
  expect(socket.sent.map((m) => m.type)).toEqual(['attach', 'jump']);
  rerender(viewer(pathB, 'remote', 4, 17));
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ filePath: pathB, rev: 2, line: 17 }));
  socket.emit({ type: 'jumped', rev: 2, filePath: pathB, line: 17 });
  expect(screen.queryByTestId('file-viewer-jump-blocked')).toBeNull();
  expect(screen.getByTestId('editor-shell')).toBe(shell);
  expect(shell.dataset.active).toBe('true');
  expect(prepare).toHaveBeenCalledTimes(1);
});

test('only a blocked pending revision on the active node can restore a buffer', async () => {
  const { rerender } = render(viewer(pathA));
  const local = await screen.findByTestId('editor-shell');
  const socket = EditorSocket.sockets[0];
  socket.connect();
  rerender(viewer(pathB, 'local', 2));
  await waitFor(() => expect(socket.sent.at(-1)?.rev).toBe(1));
  rerender(viewer('/tmp/c', 'local', 3));
  await waitFor(() => expect(socket.sent.at(-1)?.rev).toBe(2));
  socket.emit({ type: 'error', code: 'JUMP_BLOCKED', rev: 1 });
  socket.emit({ type: 'error', code: 'JUMP_BLOCKED' });
  expect(local.dataset.active).toBe('false');
  expect(changed).not.toHaveBeenCalled();
  socket.emit({ type: 'error', code: 'JUMP_BLOCKED', rev: 2 });
  expect(changed).toHaveBeenCalledWith(pathA, 'local', 1);
  expect(local.dataset.active).toBe('true');
  rerender(viewer(pathB, 'local', 4));
  await waitFor(() => expect(socket.sent.at(-1)?.rev).toBe(3));
  rerender(viewer(pathB, 'remote', 5));
  await waitFor(() => expect(EditorSocket.sockets).toHaveLength(2));
  socket.emit({ type: 'error', code: 'JUMP_BLOCKED', rev: 3 });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(local.dataset.active).toBe('false');
  expect(screen.queryByTestId('file-viewer-jump-blocked')).toBeNull();
  expect(socket.readyState).toBe(EditorSocket.OPEN);
});

test('restored workspace focus follows visibility and a newer selection supersedes blocked events', async () => {
  const { rerender } = render(viewer(pathA));
  const shell = await screen.findByTestId('editor-shell');
  const socket = EditorSocket.sockets[0];
  socket.connect();
  rerender(viewer(pathB, 'local', 2));
  await waitFor(() => expect(socket.sent.at(-1)?.rev).toBe(1));
  socket.emit({ type: 'error', code: 'JUMP_BLOCKED', rev: 1, filePath: pathA, line: 3, modified: true });
  rerender(viewer(pathA, 'local', 3, undefined, false));
  await act(async () => {});
  expect(shell.dataset.active).toBe('false');
  rerender(viewer(pathA, 'local', 3));
  expect(shell.dataset.active).toBe('true');
  socket.emit({ type: 'cursor', filePath: pathB, origin: 'preview', seq: 2, line: 4, modified: false });
  expect(screen.getByTestId('file-viewer-sync-status').textContent).toBe('未保存');
  expect(changed).toHaveBeenCalledTimes(1);
  socket.emit({ type: 'saved', filePath: pathA, seq: 3, line: 3, modified: false });
  expect(screen.queryByTestId('file-viewer-sync-status')).toBeNull();
  expect(socket.sent).toHaveLength(2);
  act(() => socket.close());
  expect(screen.queryByTestId('file-viewer-jump-blocked')).toBeNull();
  fireEvent.click(await screen.findByTestId('file-viewer-editor-retry'));
  const next = EditorSocket.sockets[1];
  next.connect();
  expect(next.sent[0]).toMatchObject({ type: 'attach', syncSessionId: shell.dataset.id });
  expect(next.sent[1]).toMatchObject({ type: 'jump', filePath: pathA, rev: 2 });
  next.emit({ type: 'jumped', filePath: pathA, line: 3, rev: 2 });
  socket.emit({ type: 'error', code: 'JUMP_BLOCKED', rev: 1 });
  expect(screen.queryByTestId('file-viewer-jump-blocked')).toBeNull();
  expect(shell.dataset.active).toBe('true');
});

test('Markdown split and full preview share the live buffer while download and Git stay on disk', async () => {
  vi.mocked(api.git.fileGutter).mockResolvedValue(Response.json({
    isGitRepo: true, status: 'modified', additions: 1, deletions: 1, headContent: '# Original',
  }));
  const path = '/docs/Readme.MD';
  const { rerender } = render(viewer(path, 'local', 4, 8));
  const shell = await screen.findByTestId('editor-shell');
  const ws = EditorSocket.sockets[0];
  ws.connect();
  const click = (id: string) => fireEvent.click(screen.getByTestId('file-viewer-' + id));
  click('split-columns');
  expect(screen.getByTestId('file-viewer-neovim').dataset.shellResize).toBe('continuous');
  const sub = ws.sent.at(-1)!;
  expect(sub).toMatchObject({ type: 'preview-subscribe', filePath: path });
  const preview = { type: 'preview', subscriptionId: sub.subscriptionId, filePath: path, modified: true };
  ws.emit({ ...preview, content: '# 草稿', changedtick: 1 });
  expect(screen.queryByTestId('file-viewer-loading')).toBeNull();
  expect(screen.getByRole('heading').textContent).toBe('草稿');
  expect(screen.getByTestId('file-viewer-sync-status').textContent).toBe('未保存');
  expect(shell.dataset.active).toBe('true');
  click('split-rows');
  expect(screen.getByRole('separator').getAttribute('aria-orientation')).toBe('horizontal');
  expect(ws.sent.at(-1)).toBe(sub);
  click('format-toggle');
  expect(shell.dataset.active).toBe('false');
  expect(screen.getByRole('heading').textContent).toBe('草稿');
  ws.emit({ ...preview, content: '', changedtick: 2 });
  expect(screen.getByTestId('file-viewer-markdown-body').textContent).toBe('');
  ws.emit({ ...preview, content: '# 未存', changedtick: 3 });
  click('split-columns');
  expect(screen.getByTestId('editor-shell')).toBe(shell);
  expect(shell.dataset.active).toBe('true');
  expect(ws.sent.at(-1)).toBe(sub);
  const create = vi.fn((_blob: Blob) => 'blob:disk');
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = vi.fn();
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  click('more-btn');
  click('download-btn');
  const reader = new FileReader();
  const blob = create.mock.calls[0][0];
  reader.readAsText(blob);
  await waitFor(() => expect(reader.result).toBe('# Heading\nline 2'));
  click('git-diff-toggle');
  expect(ws.sent.at(-1)).toMatchObject({ type: 'preview-unsubscribe', subscriptionId: sub.subscriptionId });
  expect(screen.getByTestId('file-viewer-reader').textContent).toContain('Heading');
  expect(screen.getByTestId('file-viewer-reader').textContent).not.toContain('未存');
  click('git-diff-toggle');
  const next = ws.sent.at(-1)!;
  expect(next.subscriptionId).not.toBe(sub.subscriptionId);
  ws.emit({ ...preview, content: '# 串页', changedtick: 4 });
  expect(screen.queryByText('串页')).toBeNull();
  ws.emit({ ...preview, subscriptionId: next.subscriptionId, content: '# 新版', changedtick: 4 });
  expect(screen.getByRole('heading').textContent).toBe('新版');
  rerender(viewer(path, 'local', 4, 8, false));
  expect(ws.sent.at(-1)).toMatchObject({ type: 'preview-unsubscribe' });
  rerender(viewer(path, 'local', 4, 8));
  expect(ws.sent.at(-1)).toMatchObject({ type: 'preview-subscribe' });
  click('split-columns');
  expect(screen.queryByRole('separator')).toBeNull();
  expect(screen.getByTestId('file-viewer-neovim').dataset.shellResize).toBeUndefined();
  expect(screen.queryByTestId('file-viewer-reader')).toBeNull();
  expect(screen.getByTestId('editor-shell')).toBe(shell);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(ws.sent.some(({ type }) => type === 'jump' || type === 'detach')).toBe(false);
});

test('split fallback labels the saved version on overflow, recovers, and rejects other node drafts', async () => {
  const path = '/docs/a.md';
  const { rerender } = render(viewer(path));
  const shell = await screen.findByTestId('editor-shell');
  const ws = EditorSocket.sockets[0];
  ws.connect();
  fireEvent.click(screen.getByTestId('file-viewer-split-rows'));
  const sub = ws.sent.at(-1)!;
  const id = { subscriptionId: sub.subscriptionId, filePath: path };
  ws.emit({ ...id, type: 'preview-error', code: 'PREVIEW_TOO_LARGE', message: 'too large' });
  expect(screen.getByText(/1 MiB.*保存后刷新/)).toBeTruthy();
  expect(screen.getByRole('heading').textContent).toBe('Heading');
  expect(shell.dataset.active).toBe('true');
  ws.emit({ ...id, type: 'preview', changedtick: 2, modified: true, content: '# Local' });
  expect(screen.getByRole('heading').textContent).toBe('Local');
  expect(screen.queryByText(/1 MiB/)).toBeNull();
  rerender(viewer(path, 'remote'));
  await waitFor(() => expect(EditorSocket.sockets).toHaveLength(2));
  EditorSocket.sockets[1].connect();
  expect(screen.queryByRole('separator')).toBeNull();
  fireEvent.click(screen.getByTestId('file-viewer-split-columns'));
  ws.emit({ ...id, type: 'preview', changedtick: 3, modified: true, content: '# Local' });
  expect(screen.queryByText('Local')).toBeNull();
  act(() => EditorSocket.sockets[1].close());
  expect(screen.getByRole('heading').textContent).toBe('Heading');
  expect(screen.getByTestId('file-viewer-editor-retry')).toBeTruthy();
  expect(screen.queryByRole('separator')).toBeNull();
});

test('older peers can still split saved Markdown without disconnecting the editor', async () => {
  prepare.mockResolvedValueOnce(Response.json({
    available: true, command: 'nvim', editor: 'nvim', supportsJumpAck: true, supportsLivePreview: false,
  }));
  render(viewer('/docs/old.md'));
  const shell = await screen.findByTestId('editor-shell');
  const ws = EditorSocket.sockets[0];
  ws.connect();
  fireEvent.click(screen.getByTestId('file-viewer-split-columns'));
  expect(screen.getByText(/实时预览不可用.*已保存版本/)).toBeTruthy();
  expect(screen.getByRole('heading').textContent).toBe('Heading');
  expect(shell.dataset.active).toBe('true');
  expect(ws.sent.map(({ type }) => type)).toEqual(['attach']);
});

test.each(['file.md', 'file.markdown', 'file.mdx', 'file.ts'])('split actions require a primary .md terminal (%s)', async (name) => {
  const file = { name, path: '/docs/' + name, projectName: 'project' };
  const { rerender } = render(<FileReadOnlyViewer file={file} />);
  await waitFor(() => expect(screen.queryByTestId('file-viewer-loading')).toBeNull());
  expect(screen.queryByTestId('file-viewer-split-columns')).toBeNull();
  expect(prepare).not.toHaveBeenCalled();
  rerender(viewer(file.path));
  await screen.findByTestId('editor-shell');
  expect(Boolean(screen.queryByTestId('file-viewer-split-columns'))).toBe(name === 'file.md');
  if (name === 'file.markdown' || name === 'file.mdx') {
    fireEvent.click(screen.getByTestId('file-viewer-format-toggle'));
    expect(screen.getByRole('heading').textContent).toBe('Heading');
    expect(EditorSocket.sockets[0].sent).toHaveLength(0);
  }
});

test('split divider clamps both axes independently, rolls back cancellation and restores ratios after remount', async () => {
  vi.stubGlobal('PointerEvent', class extends MouseEvent { pointerId = 7; });
  let width = 1008;
  const height = 608;
  let measure = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) { measure = cb; }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height);
  const mount = async () => {
    const view = render(viewer('/docs/layout.md'));
    await screen.findByTestId('editor-shell');
    EditorSocket.sockets.at(-1)!.connect();
    return view;
  };
  const choose = (direction: string) => {
    fireEvent.click(screen.getByTestId('file-viewer-split-' + direction));
    const handle = screen.getByRole('separator');
    handle.setPointerCapture = vi.fn();
    const style = getComputedStyle(handle);
    expect(style.flexBasis).toBe('8px');
    expect(style.overflow).toBe('hidden');
    expect(Number.parseFloat(direction === 'columns' ? style.minWidth : style.minHeight)).toBe(0);
    return handle;
  };
  const first = await mount();
  const columns = choose('columns');
  expect(columns.getAttribute('aria-valuenow')).toBe('50');
  fireEvent.pointerDown(columns, { clientX: 503, button: 0 });
  fireEvent.pointerMove(columns, { clientX: 999 });
  expect(columns.getAttribute('aria-valuenow')).toBe('76');
  // The release itself is the last sample, not the preceding pointermove.
  fireEvent.pointerUp(columns, { clientX: 623 });
  expect(columns.getAttribute('aria-valuenow')).toBe('62');
  fireEvent.pointerDown(columns, { clientX: 623, button: 0 });
  fireEvent.pointerMove(columns, { clientX: 0 });
  expect(columns.getAttribute('aria-valuenow')).toBe('24');
  fireEvent.pointerCancel(columns);
  expect(columns.getAttribute('aria-valuenow')).toBe('62');
  width = 408;
  act(() => measure());
  expect(columns.getAttribute('aria-valuenow')).toBe('50');
  width = 1008;
  act(() => measure());
  expect(columns.getAttribute('aria-valuenow')).toBe('62');
  const rows = choose('rows');
  expect(rows.getAttribute('aria-valuenow')).toBe('50');
  fireEvent.pointerDown(rows, { clientY: 301, button: 0 });
  fireEvent.pointerMove(rows, { clientY: 10 });
  fireEvent.pointerUp(rows, { clientY: 10 });
  expect(rows.getAttribute('aria-valuenow')).toBe('20');
  fireEvent.keyDown(rows, { key: 'ArrowDown' });
  expect(rows.getAttribute('aria-valuenow')).toBe('25');
  first.unmount();
  await mount();
  expect(choose('columns').getAttribute('aria-valuenow')).toBe('62');
  const restored = choose('rows');
  expect(restored.getAttribute('aria-valuenow')).toBe('25');
  for (const axis of ['rows', 'columns']) {
    const handle = axis === 'rows' ? restored : choose(axis);
    const available = (axis === 'rows' ? height : width) - Number.parseFloat(handle.style.flexBasis);
    const minSize = axis === 'rows' ? 120 : 240;
    fireEvent.keyDown(handle, { key: 'End' });
    expect(handle.getAttribute('aria-valuenow')).toBe(String(100 - minSize * 100 / available));
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(handle.getAttribute('aria-valuenow')).toBe(String(minSize * 100 / available));
    fireEvent.doubleClick(handle);
    expect(handle.getAttribute('aria-valuenow')).toBe('50');
    expect(handle.parentElement?.style.getPropertyValue('--editor-size')).toBe('calc(50% - 4px)');
  }
});

test('isCsvFileName recognizes .csv/.tsv extensions and ignores unrelated filenames', () => {
  expect(isCsvFileName('metrics.csv')).toBe(true);
  expect(isCsvFileName('REPORT.CSV')).toBe(true);
  expect(isCsvFileName('table.tsv')).toBe(true);
  expect(isCsvFileName('data.csv?raw=1#top')).toBe(true);
  expect(isCsvFileName('', '/tmp/export.TSV')).toBe(true);
  expect(isCsvFileName('README.md')).toBe(false);
  expect(isCsvFileName('app.ts')).toBe(false);
  expect(isCsvFileName('metrics.csv.bak')).toBe(false);
});
