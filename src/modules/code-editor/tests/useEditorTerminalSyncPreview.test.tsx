import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  useEditorTerminalSync,
  type EditorLivePreview,
} from '@/modules/code-editor/hooks/useEditorTerminalSync';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

class MockEditorSyncSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static sockets: MockEditorSyncSocket[] = [];
  readyState = MockEditorSyncSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  onopen?: () => void;
  onmessage?: (ev: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;

  constructor(public url: string) {
    MockEditorSyncSocket.sockets.push(this);
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }

  close() {
    this.readyState = MockEditorSyncSocket.CLOSED;
    this.onclose?.();
  }

  emit(payload: unknown) {
    act(() => {
      this.onmessage?.({ data: JSON.stringify(payload) });
    });
  }

  connect() {
    act(() => {
      this.onopen?.();
    });
    this.emit({ type: 'status', state: 'connected', editor: 'nvim' });
  }
}

type HookProps = {
  target: { nodeId: string; path: string; line?: number; requestId?: number } | null;
  reloadToken?: number;
  visibleFile?: { nodeId: string; path: string };
  previewEnabled?: boolean;
};

const FILE_A = '/tmp/docs/alpha.md';
const FILE_B = '/tmp/docs/beta.md';

describe('useEditorTerminalSync live Markdown preview subscription (md-live-client)', () => {
  let onFileChanged: ReturnType<typeof vi.fn>;
  let onSaved: ReturnType<typeof vi.fn>;
  let prepareMock: ReturnType<typeof vi.fn>;
  let supportsLivePreviewFlag: boolean | undefined;

  beforeEach(() => {
    localStorage.setItem('auth-token', 'test-token');
    setCurrentSelfPeerId('local');
    MockEditorSyncSocket.sockets = [];
    supportsLivePreviewFlag = true;
    onFileChanged = vi.fn();
    onSaved = vi.fn();
    prepareMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        syncSessionId: string;
        filePath: string;
      };
      return Response.json({
        available: true,
        editor: 'nvim',
        command: `nvim --listen ${body.syncSessionId}`,
        normalizedPath: body.filePath,
        supportsJumpAck: true,
        ...(supportsLivePreviewFlag !== undefined ? { supportsLivePreview: supportsLivePreviewFlag } : {}),
      });
    });
    vi.stubGlobal('WebSocket', MockEditorSyncSocket);
    vi.stubGlobal('fetch', prepareMock);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    setCurrentSelfPeerId('');
    localStorage.clear();
  });

  function mountSync(initial: HookProps) {
    return renderHook(
      (props: HookProps) =>
        useEditorTerminalSync(
          props.target,
          onFileChanged,
          onSaved,
          props.reloadToken ?? 0,
          props.visibleFile,
          props.previewEnabled ?? false,
        ),
      { initialProps: initial },
    );
  }

  function lastSentOfType(socket: MockEditorSyncSocket, type: string) {
    return [...socket.sent].reverse().find((msg) => msg.type === type);
  }

  it('stays idle when previewEnabled is false and cleanly toggles subscribe/unsubscribe while dropping stale subscriptionIds', async () => {
    const targetA = { nodeId: 'local', path: FILE_A, requestId: 1 };
    const { result, rerender } = mountSync({ target: targetA, previewEnabled: false });

    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(1));
    const socket = MockEditorSyncSocket.sockets[0];
    socket.connect();

    expect(result.current.preview).toBeNull();
    expect(socket.sent.some((m) => m.type === 'preview-subscribe')).toBe(false);

    // Enable preview -> subscribes with first subscriptionId.
    rerender({ target: targetA, previewEnabled: true });
    await waitFor(() => expect(lastSentOfType(socket, 'preview-subscribe')).toBeTruthy());
    const sub1 = lastSentOfType(socket, 'preview-subscribe') as { subscriptionId: string; filePath: string };
    expect(sub1.filePath).toBe(FILE_A);
    expect(result.current.preview).toBeNull(); // Waiting for initial snapshot

    socket.emit({
      type: 'preview',
      subscriptionId: sub1.subscriptionId,
      filePath: FILE_A,
      content: '# Draft v1',
      modified: true,
      changedtick: 2,
    });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      content: '# Draft v1',
      modified: true,
    } satisfies EditorLivePreview);

    // Disable preview -> unsubscribes and clears preview immediately.
    rerender({ target: targetA, previewEnabled: false });
    await waitFor(() => expect(lastSentOfType(socket, 'preview-unsubscribe')).toEqual({
      type: 'preview-unsubscribe',
      subscriptionId: sub1.subscriptionId,
    }));
    expect(result.current.preview).toBeNull();

    // Late frame from sub1 while disabled is ignored.
    socket.emit({
      type: 'preview',
      subscriptionId: sub1.subscriptionId,
      filePath: FILE_A,
      content: '# Stale while disabled',
      modified: true,
      changedtick: 3,
    });
    expect(result.current.preview).toBeNull();

    // Re-enable preview -> allocates a NEW subscriptionId (p2) and ignores late frames from p1.
    rerender({ target: targetA, previewEnabled: true });
    await waitFor(() => {
      const subs = socket.sent.filter((m) => m.type === 'preview-subscribe');
      expect(subs).toHaveLength(2);
    });
    const sub2 = lastSentOfType(socket, 'preview-subscribe') as { subscriptionId: string; filePath: string };
    expect(sub2.subscriptionId).not.toBe(sub1.subscriptionId);

    socket.emit({
      type: 'preview',
      subscriptionId: sub1.subscriptionId,
      filePath: FILE_A,
      content: '# Late p1 frame',
      modified: true,
      changedtick: 99,
    });
    expect(result.current.preview).toBeNull();

    socket.emit({
      type: 'preview',
      subscriptionId: sub2.subscriptionId,
      filePath: FILE_A,
      content: '# Fresh p2 snapshot',
      modified: false,
      changedtick: 5,
    });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      content: '# Fresh p2 snapshot',
      modified: false,
    });
  });

  it('handles unsaved edits, monotonic changedtick guard, :w save (same changedtick), undo back to clean, and external reloadToken refresh', async () => {
    const targetA = { nodeId: 'local', path: FILE_A, requestId: 1 };
    const { result, rerender } = mountSync({ target: targetA, previewEnabled: true, reloadToken: 0 });

    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(1));
    const socket = MockEditorSyncSocket.sockets[0];
    socket.connect();

    await waitFor(() => expect(lastSentOfType(socket, 'preview-subscribe')).toBeTruthy());
    const subId = (lastSentOfType(socket, 'preview-subscribe') as { subscriptionId: string }).subscriptionId;

    // 1. Initial clean snapshot -> unsaved edit (tick 10 -> 11)
    socket.emit({ type: 'preview', subscriptionId: subId, filePath: FILE_A, content: '# Base', modified: false, changedtick: 10 });
    socket.emit({ type: 'preview', subscriptionId: subId, filePath: FILE_A, content: '# Base\nunsaved', modified: true, changedtick: 11 });
    expect(result.current.preview).toEqual({ nodeId: 'local', filePath: FILE_A, content: '# Base\nunsaved', modified: true });

    // 2. Out-of-order older changedtick (10 < 11) is strictly ignored!
    socket.emit({ type: 'preview', subscriptionId: subId, filePath: FILE_A, content: '# Base', modified: false, changedtick: 10 });
    expect(result.current.preview).toEqual({ nodeId: 'local', filePath: FILE_A, content: '# Base\nunsaved', modified: true });

    // 3. :w save keeps changedtick=11 while flipping modified=false, and triggers onSaved.
    socket.emit({ type: 'saved', filePath: `/private${FILE_A}`, line: 2, modified: false, fileRev: 'rev-2', seq: 1 });
    expect(onSaved).toHaveBeenCalledTimes(1);
    socket.emit({ type: 'preview', subscriptionId: subId, filePath: `/private${FILE_A}`, content: '# Base\nunsaved', modified: false, changedtick: 11 });
    expect(result.current.preview).toEqual({ nodeId: 'local', filePath: FILE_A, content: '# Base\nunsaved', modified: false });

    // 4. Edit again (tick 12, modified=true) then Undo back to clean (tick 13, modified=false).
    socket.emit({ type: 'preview', subscriptionId: subId, filePath: FILE_A, content: '# Base\nunsaved\ntypo', modified: true, changedtick: 12 });
    socket.emit({ type: 'preview', subscriptionId: subId, filePath: FILE_A, content: '# Base\nunsaved', modified: false, changedtick: 13 });
    expect(result.current.preview).toEqual({ nodeId: 'local', filePath: FILE_A, content: '# Base\nunsaved', modified: false });

    // 5. External disk change (reloadToken bumps): sends `refresh` without dropping active subscription,
    //    and accepts checktime-reloaded preview snapshot.
    const subCountBefore = socket.sent.filter((m) => m.type === 'preview-subscribe').length;
    rerender({ target: targetA, previewEnabled: true, reloadToken: 1 });
    await waitFor(() => expect(lastSentOfType(socket, 'refresh')).toEqual({ type: 'refresh', filePath: FILE_A }));
    expect(socket.sent.filter((m) => m.type === 'preview-subscribe')).toHaveLength(subCountBefore);

    socket.emit({ type: 'preview', subscriptionId: subId, filePath: FILE_A, content: '# Updated externally', modified: false, changedtick: 14 });
    expect(result.current.preview).toEqual({ nodeId: 'local', filePath: FILE_A, content: '# Updated externally', modified: false });
  });

  it('isolates previews across file switches, fast A->B->A, cross-file payloads, and node switches without bleed', async () => {
    const targetA = { nodeId: 'local', path: FILE_A, requestId: 1 };
    const targetB = { nodeId: 'local', path: FILE_B, requestId: 2 };
    const targetA2 = { nodeId: 'local', path: FILE_A, requestId: 3 };
    const targetRemote = { nodeId: 'remote-1', path: FILE_A, requestId: 4 };

    const { result, rerender } = mountSync({ target: targetA, previewEnabled: true });
    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(1));
    const localWs = MockEditorSyncSocket.sockets[0];
    localWs.connect();

    await waitFor(() => expect(lastSentOfType(localWs, 'preview-subscribe')).toBeTruthy());
    const subA = (lastSentOfType(localWs, 'preview-subscribe') as { subscriptionId: string }).subscriptionId;
    localWs.emit({ type: 'preview', subscriptionId: subA, filePath: FILE_A, content: '# Alpha draft', modified: true, changedtick: 2 });
    expect(result.current.preview).toMatchObject({ nodeId: 'local', filePath: FILE_A, content: '# Alpha draft' });

    // Switch A -> B: preview becomes null IMMEDIATELY on the same render frame (zero flash of A on B!),
    // unsubscribes A, and waits for `jumped` before subscribing B.
    rerender({ target: targetB, previewEnabled: true });
    expect(result.current.preview).toBeNull();
    await waitFor(() => expect(lastSentOfType(localWs, 'jump')).toMatchObject({ filePath: FILE_B, rev: 1 }));
    expect(lastSentOfType(localWs, 'preview-unsubscribe')).toEqual({ type: 'preview-unsubscribe', subscriptionId: subA });

    // Late A frame during jump is dropped.
    localWs.emit({ type: 'preview', subscriptionId: subA, filePath: FILE_A, content: '# Late Alpha', modified: true, changedtick: 3 });
    expect(result.current.preview).toBeNull();

    // Fast B -> A before B finishes jumping.
    rerender({ target: targetA2, previewEnabled: true });
    await waitFor(() => expect(lastSentOfType(localWs, 'jump')).toMatchObject({ filePath: FILE_A, rev: 2 }));
    // Stale `jumped` for rev 1 (B) is ignored and must NOT subscribe B.
    localWs.emit({ type: 'jumped', rev: 1, filePath: FILE_B, line: 1 });
    expect(localWs.sent.filter((m) => m.type === 'preview-subscribe')).toHaveLength(1);

    // Latest `jumped` for rev 2 (A) settles -> subscribes A with fresh subscriptionId.
    localWs.emit({ type: 'jumped', rev: 2, filePath: FILE_A, line: 1 });
    await waitFor(() => expect(localWs.sent.filter((m) => m.type === 'preview-subscribe')).toHaveLength(2));
    const subA2 = (lastSentOfType(localWs, 'preview-subscribe') as { subscriptionId: string }).subscriptionId;
    expect(subA2).not.toBe(subA);

    // Cross-file frame claiming subA2 but carrying FILE_B path, missing path, or blank path is strictly rejected!
    localWs.emit({ type: 'preview', subscriptionId: subA2, filePath: FILE_B, content: '# Wrong file', modified: false, changedtick: 4 });
    localWs.emit({ type: 'preview', subscriptionId: subA2, filePath: '', content: '# Empty path', modified: false, changedtick: 4 });
    localWs.emit({ type: 'preview', subscriptionId: subA2, filePath: '   ', content: '# Blank path', modified: false, changedtick: 4 });
    localWs.emit({ type: 'preview', subscriptionId: subA2, content: '# Missing path', modified: false, changedtick: 4 });
    expect(result.current.preview).toBeNull();

    localWs.emit({ type: 'preview', subscriptionId: subA2, filePath: FILE_A, content: '# Alpha settled', modified: true, changedtick: 4 });
    expect(result.current.preview).toMatchObject({ nodeId: 'local', filePath: FILE_A, content: '# Alpha settled' });

    // Switch to remote node with the SAME path: local unsubscribes, late local frames dropped, remote subscribes independently.
    rerender({ target: targetRemote, previewEnabled: true });
    expect(result.current.preview).toBeNull();
    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(2));
    expect(lastSentOfType(localWs, 'preview-unsubscribe')).toEqual({ type: 'preview-unsubscribe', subscriptionId: subA2 });

    const remoteWs = MockEditorSyncSocket.sockets[1];
    remoteWs.connect();
    await waitFor(() => expect(lastSentOfType(remoteWs, 'preview-subscribe')).toBeTruthy());
    const subRemote = (lastSentOfType(remoteWs, 'preview-subscribe') as { subscriptionId: string }).subscriptionId;

    // Late local frame must NEVER bleed into remote node view!
    localWs.emit({ type: 'preview', subscriptionId: subA2, filePath: FILE_A, content: '# Local bleed', modified: true, changedtick: 5 });
    expect(result.current.preview).toBeNull();

    remoteWs.emit({ type: 'preview', subscriptionId: subRemote, filePath: FILE_A, content: '# Remote draft', modified: true, changedtick: 2 });
    expect(result.current.preview).toEqual({
      nodeId: 'remote-1',
      filePath: FILE_A,
      content: '# Remote draft',
      modified: true,
    });

    // Switch back to local FILE_A: reuses existing local session without prepare/jump, re-subscribes with new ID.
    const targetA3 = { nodeId: 'local', path: FILE_A, requestId: 5 };
    rerender({ target: targetA3, previewEnabled: true });
    expect(result.current.preview).toBeNull();
    await waitFor(() => expect(localWs.sent.filter((m) => m.type === 'preview-subscribe')).toHaveLength(3));
    expect(prepareMock).toHaveBeenCalledTimes(2);
  });

  it('re-subscribes to the original unsaved buffer after JUMP_BLOCKED and unsubscribes immediately on in-Neovim buffer switch', async () => {
    const targetA = { nodeId: 'local', path: FILE_A, requestId: 1 };
    const targetB = { nodeId: 'local', path: FILE_B, requestId: 2 };
    const { result, rerender } = mountSync({ target: targetA, visibleFile: { nodeId: 'local', path: FILE_A }, previewEnabled: true });

    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(1));
    const socket = MockEditorSyncSocket.sockets[0];
    socket.connect();
    await waitFor(() => expect(lastSentOfType(socket, 'preview-subscribe')).toBeTruthy());

    // Attempt jump A -> B, server responds JUMP_BLOCKED (still on unsaved A).
    rerender({ target: targetB, visibleFile: { nodeId: 'local', path: FILE_B }, previewEnabled: true });
    await waitFor(() => expect(lastSentOfType(socket, 'jump')).toMatchObject({ filePath: FILE_B, rev: 1 }));

    socket.emit({
      type: 'error',
      code: 'JUMP_BLOCKED',
      rev: 1,
      filePath: FILE_A,
      line: 3,
      modified: true,
      message: 'pending key sequence',
    });
    expect(onFileChanged).toHaveBeenCalledWith(FILE_A, 'local', 3);

    // Even when parent restores visibleFile=A with target=null (unsaved buffer), preview stays bound to A!
    rerender({ target: null, visibleFile: { nodeId: 'local', path: FILE_A }, previewEnabled: true });
    const subAfterBlock = lastSentOfType(socket, 'preview-subscribe') as { subscriptionId: string; filePath: string };
    expect(subAfterBlock.filePath).toBe(FILE_A);

    socket.emit({
      type: 'preview',
      subscriptionId: subAfterBlock.subscriptionId,
      filePath: FILE_A,
      content: '# Blocked unsaved A',
      modified: true,
      changedtick: 7,
    });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      content: '# Blocked unsaved A',
      modified: true,
    });

    // User switches buffer directly inside Neovim (`:e beta.md`) -> immediately unsubscribes A and clears preview.
    socket.emit({
      type: 'cursor',
      filePath: FILE_B,
      line: 1,
      modified: false,
      origin: 'editor',
      seq: 10,
    });
    expect(lastSentOfType(socket, 'preview-unsubscribe')).toEqual({
      type: 'preview-unsubscribe',
      subscriptionId: subAfterBlock.subscriptionId,
    });
    expect(result.current.preview).toBeNull();
  });

  it('surfaces PREVIEW_TOO_LARGE without disconnecting Neovim and auto-recovers when content shrinks below 1 MiB', async () => {
    const targetA = { nodeId: 'local', path: FILE_A, requestId: 1 };
    const { result } = mountSync({ target: targetA, previewEnabled: true });

    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(1));
    const socket = MockEditorSyncSocket.sockets[0];
    socket.connect();
    await waitFor(() => expect(lastSentOfType(socket, 'preview-subscribe')).toBeTruthy());
    const subId = (lastSentOfType(socket, 'preview-subscribe') as { subscriptionId: string }).subscriptionId;

    // First establish a valid live snapshot at changedtick=20 before exceeding 1 MiB.
    socket.emit({
      type: 'preview',
      subscriptionId: subId,
      filePath: FILE_A,
      content: '# Normal before paste',
      modified: true,
      changedtick: 20,
    });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      content: '# Normal before paste',
      modified: true,
    });

    socket.emit({
      type: 'preview-error',
      subscriptionId: subId,
      filePath: FILE_A,
      code: 'PREVIEW_TOO_LARGE',
      message: '文档超过 1 MiB 实时预览上限，请保存后刷新预览',
    });

    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      code: 'PREVIEW_TOO_LARGE',
      message: '文档超过 1 MiB 实时预览上限，请保存后刷新预览',
    });
    // Editor session stays completely alive!
    expect(result.current.view?.hint).toBeUndefined();
    expect(result.current.panes).toHaveLength(1);
    expect(socket.readyState).toBe(MockEditorSyncSocket.OPEN);

    // Older snapshot from before changedtick=20 MUST NOT overwrite PREVIEW_TOO_LARGE!
    socket.emit({
      type: 'preview',
      subscriptionId: subId,
      filePath: FILE_A,
      content: '# Stale tick 19',
      modified: true,
      changedtick: 19,
    });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      code: 'PREVIEW_TOO_LARGE',
      message: '文档超过 1 MiB 实时预览上限，请保存后刷新预览',
    });

    // Subsequent cursor moves must NOT spam duplicate preview-subscribe frames.
    const subCountAfterError = socket.sent.filter((m) => m.type === 'preview-subscribe').length;
    socket.emit({ type: 'cursor', filePath: FILE_A, line: 2, modified: true, seq: 1 });
    socket.emit({ type: 'cursor', filePath: FILE_A, line: 3, modified: true, seq: 2 });
    expect(socket.sent.filter((m) => m.type === 'preview-subscribe')).toHaveLength(subCountAfterError);

    // User trims text below 1 MiB (changedtick=25 >= 20) -> recovers automatically, and :w save at same tick refreshes cleanly.
    socket.emit({
      type: 'preview',
      subscriptionId: subId,
      filePath: FILE_A,
      content: '# Trimmed below 1 MiB',
      modified: true,
      changedtick: 25,
    });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      content: '# Trimmed below 1 MiB',
      modified: true,
    });
    socket.emit({
      type: 'preview',
      subscriptionId: subId,
      filePath: FILE_A,
      content: '# Trimmed below 1 MiB',
      modified: false,
      changedtick: 25,
    });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      content: '# Trimmed below 1 MiB',
      modified: false,
    });

    // Late preview-error carrying an explicit older changedtick (21 < 25) MUST NOT overwrite recovered content!
    socket.emit({
      type: 'preview-error',
      subscriptionId: subId,
      filePath: FILE_A,
      code: 'PREVIEW_TOO_LARGE',
      message: 'stale too-large error',
      changedtick: 21,
    });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      content: '# Trimmed below 1 MiB',
      modified: false,
    });
  });

  it('clears stale draft on disconnect/exit and automatically re-subscribes after retry()', async () => {
    const targetA = { nodeId: 'local', path: FILE_A, requestId: 1 };
    const { result } = mountSync({ target: targetA, previewEnabled: true });

    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(1));
    const ws1 = MockEditorSyncSocket.sockets[0];
    ws1.connect();
    await waitFor(() => expect(lastSentOfType(ws1, 'preview-subscribe')).toBeTruthy());
    const sub1 = (lastSentOfType(ws1, 'preview-subscribe') as { subscriptionId: string }).subscriptionId;

    ws1.emit({ type: 'preview', subscriptionId: sub1, filePath: FILE_A, content: '# Unsaved draft', modified: true, changedtick: 3 });
    expect(result.current.preview).toMatchObject({ content: '# Unsaved draft' });

    // WS disconnects -> stale draft content is cleared and replaced with PREVIEW_DISCONNECTED notice.
    act(() => {
      ws1.close();
    });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      code: 'PREVIEW_DISCONNECTED',
      message: '编辑器连接已断开，已保留原编辑会话',
    });
    expect('content' in (result.current.preview ?? {})).toBe(false);

    // Retry reattaches the same session and re-subscribes with a fresh subscriptionId.
    act(() => {
      result.current.retry();
    });
    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(2));
    expect(result.current.preview).toBeNull();
    const ws2 = MockEditorSyncSocket.sockets[1];
    ws2.connect();
    await waitFor(() => expect(lastSentOfType(ws2, 'jump')).toMatchObject({ filePath: FILE_A, rev: 1 }));
    ws2.emit({ type: 'jumped', rev: 1, filePath: FILE_A, line: 1 });
    await waitFor(() => expect(lastSentOfType(ws2, 'preview-subscribe')).toBeTruthy());
    const sub2 = (lastSentOfType(ws2, 'preview-subscribe') as { subscriptionId: string }).subscriptionId;
    expect(sub2).not.toBe(sub1);

    ws2.emit({ type: 'preview', subscriptionId: sub2, filePath: FILE_A, content: '# Recovered draft', modified: true, changedtick: 4 });
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      content: '# Recovered draft',
      modified: true,
    });

    // Neovim exit -> removes pane, clears draft content, surfaces PREVIEW_DISCONNECTED.
    ws2.emit({ type: 'status', state: 'exited', editor: 'nvim' });
    expect(result.current.panes).toHaveLength(0);
    expect(result.current.preview).toEqual({
      nodeId: 'local',
      filePath: FILE_A,
      code: 'PREVIEW_DISCONNECTED',
      message: 'Neovim 已退出，当前为只读预览',
    });
  });

  it('gracefully degrades on older peers (supportsLivePreview=false or UNKNOWN_MESSAGE_TYPE) without disconnecting Neovim', async () => {
    // Case 1: explicit supportsLivePreview: false
    supportsLivePreviewFlag = false;
    const targetA = { nodeId: 'remote-old', path: FILE_A, requestId: 1 };
    const first = mountSync({ target: targetA, previewEnabled: true });

    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(1));
    const wsOld = MockEditorSyncSocket.sockets[0];
    wsOld.connect();

    await waitFor(() => expect(first.result.current.preview).toEqual({
      nodeId: 'remote-old',
      filePath: FILE_A,
      code: 'PREVIEW_UNAVAILABLE',
      message: '当前节点暂不支持实时草稿预览，请保存后刷新预览',
    }));
    expect(wsOld.sent.some((m) => m.type === 'preview-subscribe')).toBe(false);
    expect(first.result.current.view?.hint).toBeUndefined();
    first.unmount();

    // Case 2: older peer omits supportsLivePreview and replies UNKNOWN_MESSAGE_TYPE
    supportsLivePreviewFlag = undefined;
    MockEditorSyncSocket.sockets = [];
    const targetB = { nodeId: 'remote-legacy', path: FILE_B, requestId: 2 };
    const second = mountSync({ target: targetB, previewEnabled: true });

    await waitFor(() => expect(MockEditorSyncSocket.sockets).toHaveLength(1));
    const wsLegacy = MockEditorSyncSocket.sockets[0];
    wsLegacy.connect();
    await waitFor(() => expect(lastSentOfType(wsLegacy, 'preview-subscribe')).toBeTruthy());

    wsLegacy.emit({
      type: 'error',
      code: 'UNKNOWN_MESSAGE_TYPE',
      message: 'Unsupported message type: preview-subscribe',
    });

    expect(second.result.current.preview).toEqual({
      nodeId: 'remote-legacy',
      filePath: FILE_B,
      code: 'PREVIEW_UNAVAILABLE',
      message: '当前节点暂不支持实时草稿预览，请保存后刷新预览',
    });
    // Must NOT disconnect or fail the Neovim editor session!
    expect(wsLegacy.readyState).toBe(MockEditorSyncSocket.OPEN);
    expect(second.result.current.view?.hint).toBeUndefined();
    expect(second.result.current.panes).toHaveLength(1);
  });
});
