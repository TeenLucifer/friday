import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { useEditorTerminalSync } from '@/modules/code-editor/hooks/useEditorTerminalSync';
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

describe('useEditorTerminalSync.readSelection', () => {
  beforeEach(() => {
    localStorage.setItem('auth-token', 'test-token');
    setCurrentSelfPeerId('local');
    MockEditorSyncSocket.sockets = [];
    vi.stubGlobal('WebSocket', MockEditorSyncSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { syncSessionId: string; filePath: string };
        return Response.json({
          available: true,
          editor: 'nvim',
          command: `nvim --listen ${body.syncSessionId}`,
          normalizedPath: body.filePath,
          supportsJumpAck: true,
          supportsLivePreview: true,
        });
      }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    setCurrentSelfPeerId('');
    localStorage.clear();
  });

  test('reads Visual selection over WS, handles inactive/timeout safely, and degrades cleanly on older peers', async () => {
    const target = { nodeId: 'local', path: '/tmp/docs/readme.md' };
    const { result } = renderHook(() =>
      useEditorTerminalSync(target, vi.fn(), vi.fn(), 0, target, false),
    );

    await waitFor(() => expect(MockEditorSyncSocket.sockets.length).toBe(1));
    const ws = MockEditorSyncSocket.sockets[0]!;
    ws.connect();
    const sessionId = result.current.panes[0]!.id;

    // 1. Active Visual selection returns text cleanly.
    const p1 = result.current.readSelection('local', sessionId);
    const req1 = ws.sent.find((m) => m.type === 'read-selection') as { requestId: string };
    expect(req1?.requestId).toBeTruthy();
    ws.emit({ type: 'selection-result', requestId: req1.requestId, active: true, mode: 'v', text: 'NIGHTLY_PYPI_SUFFIX' });
    expect(await p1).toBe('NIGHTLY_PYPI_SUFFIX');

    // 2. Inactive (Normal mode) returns null.
    const p2 = result.current.readSelection('local', sessionId);
    const req2 = ws.sent.filter((m) => m.type === 'read-selection')[1] as { requestId: string };
    ws.emit({ type: 'selection-result', requestId: req2.requestId, active: false, mode: 'n', text: '' });
    expect(await p2).toBeNull();

    // 3. Timeout after 1200ms resolves null and keeps the Neovim WS connected.
    vi.useFakeTimers();
    const p3 = result.current.readSelection('local', sessionId);
    await act(async () => {
      vi.advanceTimersByTime(1250);
    });
    expect(await p3).toBeNull();
    expect(ws.readyState).toBe(MockEditorSyncSocket.OPEN);
    expect(result.current.view?.hint).toBeUndefined();
    vi.useRealTimers();

    // 4. Older peer replying UNKNOWN_MESSAGE_TYPE for read-selection degrades cleanly without disconnecting Neovim!
    const p4 = result.current.readSelection('local', sessionId);
    ws.emit({ type: 'error', code: 'UNKNOWN_MESSAGE_TYPE', message: 'Unsupported message type: read-selection' });
    expect(await p4).toBeNull();
    expect(ws.readyState).toBe(MockEditorSyncSocket.OPEN);
    expect(result.current.view?.hint).toBeUndefined();

    // Subsequent calls skip sending WS traffic once marked unsupported.
    const countBefore = ws.sent.length;
    expect(await result.current.readSelection('local', sessionId)).toBeNull();
    expect(ws.sent.length).toBe(countBefore);
  });
});
