import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { FileReadOnlyViewer, StandaloneFileViewer } from '@/modules/code-editor';
import { buildNodeEditorSyncWebSocketUrl } from '@/modules/code-editor/hooks/useEditorTerminalSync';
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
  return <FileReadOnlyViewer primaryEditor file={{ path, name: path.split('/').pop()!, projectName: 'project' }}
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
  rerender(<FileReadOnlyViewer primaryEditor file={{ path: pathB, name: 'README', diffInfo: { oldContent: 'before', newContent: 'after' } }} />);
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
    primaryEditor file={{ path: pathB, name: 'README', projectName: 'project' }}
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
