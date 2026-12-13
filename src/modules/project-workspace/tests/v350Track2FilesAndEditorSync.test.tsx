import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  __resetNodeFileTreeWatchPoolsForTests,
  buildNodeFileTreeWatchWebSocketUrl,
  useNodeFileTreeWatch,
} from '@/modules/file-tree';
import {
  FRIDAY_COMPANION_EDITOR_CLOSED_EVENT,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
  FRIDAY_RENAME_COMPANION_EDITOR_EVENT,
  type OpenCompanionTerminalDetail,
} from '@/modules/project-workspace/CompanionTerminalDockHost';
import FilesWorkspaceView from '@/modules/project-workspace/FilesWorkspaceView';
import {
  __resetFilesWorkspaceNavForTests,
  FRIDAY_ACTIVE_FILE_CHANGED_EVENT,
  requestOpenWorkspaceFile,
  type ActiveWorkspaceFileSnapshot,
} from '@/modules/project-workspace/filesWorkspaceNav';
import {
  buildNodeEditorSyncWebSocketUrl,
  useEditorTerminalSync,
} from '@/modules/project-workspace/hooks/useEditorTerminalSync';
import {
  normalizeSidebarMode,
  resolveActiveRailItem,
  resolveSidebarSyncForDockPanel,
} from '@/modules/sidebar';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

type FakeWsInstance = {
  url: string;
  readyState: number;
  sent: string[];
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send: (data: string) => void;
  close: () => void;
  emitOpen: () => void;
  emitMessage: (payload: unknown) => void;
};

const mocks = vi.hoisted(() => ({
  sockets: [] as FakeWsInstance[],
  fetchMock: vi.fn(),
  viewerProps: null as null | Record<string, unknown>,
}));

vi.mock('@/shared/authToken', () => ({
  getStoredAuthToken: () => 'test-jwt-token',
}));

vi.mock('@/shared/api', () => ({
  authenticatedFetch: (...args: unknown[]) => mocks.fetchMock(...args),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
      { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: 'online', isLocal: false },
    ],
    onlineNodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
      { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: 'online', isLocal: false },
    ],
    getNodeLabel: (nid?: string | null) => (nid === 'node-linux' ? '小新 Linux' : 'MacBook'),
  }),
}));

vi.mock('@/modules/code-editor', () => ({
  FileReadOnlyViewer: (props: Record<string, unknown>) => {
    mocks.viewerProps = props;
    const file = props.file as { path: string; name: string };
    const backLabel = props.backLabel as string | null | undefined;
    const onBack = props.onBack as (() => void) | undefined;
    const reloadToken = props.reloadToken as number | undefined;
    const syncState = props.syncState as { activeLine?: number | null; modified?: boolean } | undefined;
    return (
      <div
        data-testid="mock-readonly-viewer"
        data-path={file.path}
        data-name={file.name}
        data-reload={String(reloadToken ?? 0)}
        data-active-line={String(syncState?.activeLine ?? '')}
        data-modified={String(Boolean(syncState?.modified))}
      >
        {backLabel && onBack && (
          <button type="button" data-testid="mock-back-btn" onClick={onBack}>
            {backLabel}
          </button>
        )}
      </div>
    );
  },
}));

const OriginalWebSocket = globalThis.WebSocket;

function installFakeWebSocket() {
  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    url: string;
    readyState = 0;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(url: string) {
      this.url = url;
      mocks.sockets.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    emitOpen() {
      this.readyState = 1;
      this.onopen?.();
    }
    emitMessage(payload: unknown) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
  }
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
}

describe('FRIDAY v3.5.0 Track 2 (Files rail, remote single-file watch, Neovim bidirectional sync)', () => {
  beforeEach(() => {
    setCurrentSelfPeerId('local');
    __resetFilesWorkspaceNavForTests();
    __resetNodeFileTreeWatchPoolsForTests();
    mocks.sockets.length = 0;
    mocks.fetchMock.mockReset();
    mocks.viewerProps = null;
    installFakeWebSocket();
  });

  afterEach(() => {
    cleanup();
    __resetFilesWorkspaceNavForTests();
    __resetNodeFileTreeWatchPoolsForTests();
    globalThis.WebSocket = OriginalWebSocket;
    setCurrentSelfPeerId('');
  });

  test('WS URL builders route local and remote nodes cleanly for /file-tree and /editor-sync', () => {
    const loc = { protocol: 'https:', host: 'friday.local:3443' };
    expect(buildNodeFileTreeWatchWebSocketUrl('local', { selfPeerId: 'local', location: loc, token: 'tok', isPlatform: false }))
      .toBe('wss://friday.local:3443/file-tree?token=tok');
    expect(buildNodeFileTreeWatchWebSocketUrl('node-linux', { selfPeerId: 'local', location: loc, token: 'tok', isPlatform: false }))
      .toBe('wss://friday.local:3443/ws/nodes/node-linux/file-tree?token=tok');
    expect(buildNodeEditorSyncWebSocketUrl('local', { selfPeerId: 'local', location: loc, token: 'tok', isPlatform: false }))
      .toBe('wss://friday.local:3443/editor-sync?token=tok');
    expect(buildNodeEditorSyncWebSocketUrl('node-linux', { selfPeerId: 'local', location: loc, token: 'tok', isPlatform: false }))
      .toBe('wss://friday.local:3443/ws/nodes/node-linux/editor-sync?token=tok');
  });

  test('useNodeFileTreeWatch watches remote single-file even when paths=[] (collapsed tree) and catches atomic-rename parent dir notifications', () => {
    const onChange = vi.fn();
    const { unmount } = renderHook(() =>
      useNodeFileTreeWatch({
        nodeId: 'node-linux',
        selfPeerId: 'local',
        paths: [],
        files: ['/home/dev/workbench/agents/a1/AGENTS.md'],
        onChange,
      }),
    );

    expect(mocks.sockets).toHaveLength(1);
    const ws = mocks.sockets[0];
    expect(ws.url).toContain('/ws/nodes/node-linux/file-tree?token=test-jwt-token');

    act(() => {
      ws.emitOpen();
    });
    expect(JSON.parse(ws.sent[0])).toEqual({
      type: 'watch',
      paths: [],
      files: ['/home/dev/workbench/agents/a1/AGENTS.md'],
    });

    // Atomic rename save notifies parent dir -> still triggers subscriber!
    act(() => {
      ws.emitMessage({ type: 'changed', paths: ['/home/dev/workbench/agents/a1'] });
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(['/home/dev/workbench/agents/a1']);

    unmount();
    expect(ws.readyState).toBe(3);
  });

  test('useEditorTerminalSync handles prepare, reuse, anti-ping-pong, monotonic seq, edit->u->redo->:w BufModifiedSet, manual pause, BufEnter, and detach', async () => {
    const companionOpens: OpenCompanionTerminalDetail[] = [];
    const companionRenames: Array<{ editorSyncSessionId?: string; label?: string }> = [];
    const onCompanionOpen = (e: Event) => {
      companionOpens.push((e as CustomEvent<OpenCompanionTerminalDetail>).detail);
    };
    const onCompanionRename = (e: Event) => {
      companionRenames.push((e as CustomEvent<{ editorSyncSessionId?: string; label?: string }>).detail);
    };
    window.addEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onCompanionOpen);
    window.addEventListener(FRIDAY_RENAME_COMPANION_EDITOR_EVENT, onCompanionRename);

    const onRequestReload = vi.fn();
    const onEditorFileChanged = vi.fn();

    mocks.fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          available: true,
          editor: 'nvim',
          command: 'nvim --listen /tmp/friday-nvim-1.sock +5 /home/dev/workbench/AGENTS.md',
          ipcAddress: '/tmp/friday-nvim-1.sock',
          normalizedPath: '/home/dev/workbench/AGENTS.md',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    try {
      const { result } = renderHook(() =>
        useEditorTerminalSync({
          nodeId: 'node-linux',
          selfPeerId: 'local',
          activeFilePath: '/home/dev/workbench/AGENTS.md',
          onRequestReload,
          onEditorFileChanged,
        }),
      );

      act(() => {
        result.current.notifyFileLoaded({
          filePath: '/home/dev/workbench/AGENTS.md',
          fileRev: 'rev-1',
        });
      });

      // 1. Cold-start openInTerminal on remote Linux node -> calls proxy /prepare, spawns companion capsule, opens WS & attaches.
      await act(async () => {
        await result.current.openInTerminal({
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 5,
          source: 'dblclick',
        });
      });

      expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
      expect(String(mocks.fetchMock.mock.calls[0][0])).toBe('/api/nodes/node-linux/proxy/api/editor-sync/prepare');
      expect(companionOpens).toHaveLength(1);
      expect(companionOpens[0].nodeId).toBe('node-linux');
      expect(companionOpens[0].label).toBe('Neovim · AGENTS.md');
      expect(companionOpens[0].command).toContain('nvim --listen');
      const syncSessionId = companionOpens[0].editorSyncSessionId!;
      expect(syncSessionId).toBeTruthy();

      expect(mocks.sockets).toHaveLength(1);
      const ws = mocks.sockets[0];
      expect(ws.url).toContain('/ws/nodes/node-linux/editor-sync?token=test-jwt-token');

      act(() => {
        ws.emitOpen();
        ws.emitMessage({ type: 'status', state: 'connected', editor: 'nvim' });
      });
      expect(JSON.parse(ws.sent[0])).toEqual({
        type: 'attach',
        syncSessionId,
        filePath: '/home/dev/workbench/AGENTS.md',
      });
      expect(result.current.syncState.status).toBe('connected');
      expect(result.current.syncState.editor).toBe('nvim');

      // 2. Second openInTerminal reuses live Neovim session via WS `jump` (zero duplicate /prepare calls!).
      await act(async () => {
        await result.current.openInTerminal({
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 12,
          source: 'line-number',
        });
      });
      expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(ws.sent[1])).toEqual({
        type: 'jump',
        filePath: '/home/dev/workbench/AGENTS.md',
        line: 12,
        origin: 'preview',
        rev: 1,
      });

      // 3. Preview echo (`origin: 'preview'`) is suppressed (anti-ping-pong), while real Neovim move updates activeLine.
      act(() => {
        ws.emitMessage({
          type: 'cursor',
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 12,
          modified: false,
          origin: 'preview',
          seq: 1,
        });
      });
      expect(result.current.syncState.activeLine).toBe(12);

      // 4. Four-step BufModifiedSet flow: edit -> undo (u) -> redo -> :w save!
      act(() => {
        // Step 1: edit -> modified=true (even on same line 12!)
        ws.emitMessage({
          type: 'modified',
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 12,
          modified: true,
          fileRev: 'rev-1',
          seq: 2,
        });
      });
      expect(result.current.syncState.modified).toBe(true);
      expect(result.current.syncState.followEnabled).toBe(true);

      act(() => {
        // Step 2: undo (`u`) -> modified=false, fileRev matches 'rev-1', NO BufWritePost -> restores follow without reload!
        ws.emitMessage({
          type: 'modified',
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 12,
          modified: false,
          fileRev: 'rev-1',
          seq: 3,
        });
      });
      expect(result.current.syncState.modified).toBe(false);
      expect(result.current.syncState.followEnabled).toBe(true);
      expect(onRequestReload).not.toHaveBeenCalled();

      // Stale out-of-order seq <= 3 must be dropped!
      act(() => {
        ws.emitMessage({
          type: 'cursor',
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 99,
          modified: true,
          seq: 2,
        });
      });
      expect(result.current.syncState.activeLine).toBe(12);
      expect(result.current.syncState.modified).toBe(false);

      act(() => {
        // Step 3: redo -> modified=true
        ws.emitMessage({
          type: 'modified',
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 12,
          modified: true,
          fileRev: 'rev-1',
          seq: 4,
        });
      });
      expect(result.current.syncState.modified).toBe(true);

      act(() => {
        // Step 4: `:w` save -> modified=false, reloads disk, and coalesces duplicate file-tree watch within 500ms!
        ws.emitMessage({
          type: 'saved',
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 14,
          modified: false,
          fileRev: 'rev-2',
          seq: 5,
        });
      });
      expect(result.current.syncState.modified).toBe(false);
      expect(result.current.syncState.activeLine).toBe(14);
      expect(result.current.syncState.fileRev).toBe('rev-2');
      expect(onRequestReload).toHaveBeenCalledTimes(1);
      expect(
        result.current.shouldSuppressWatchReload(
          ['/home/dev/workbench/AGENTS.md'],
          '/home/dev/workbench/AGENTS.md',
        ),
      ).toBe(true);

      // 5. BufEnter to another file updates companion capsule label & notifies FilesWorkspaceView without stealing focus.
      act(() => {
        ws.emitMessage({
          type: 'cursor',
          filePath: '/home/dev/workbench/memory.md',
          line: 3,
          modified: false,
          seq: 6,
        });
      });
      expect(onEditorFileChanged).toHaveBeenCalledWith('/home/dev/workbench/memory.md', 'node-linux', 3);
      expect(companionRenames.at(-1)).toEqual({
        editorSyncSessionId: syncSessionId,
        label: 'Neovim · memory.md',
      });

      // 6. Manual follow pause is NEVER overridden by subsequent save or modified transitions!
      act(() => {
        result.current.toggleFollow();
      });
      expect(result.current.syncState.followEnabled).toBe(false);
      act(() => {
        ws.emitMessage({
          type: 'saved',
          filePath: '/home/dev/workbench/memory.md',
          line: 4,
          modified: false,
          fileRev: 'rev-3',
          seq: 7,
        });
      });
      expect(result.current.syncState.followEnabled).toBe(false);

      // 7. Closing editor capsule sends `detach` and transitions session to `exited`.
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_COMPANION_EDITOR_CLOSED_EVENT, {
            detail: { editorSyncSessionId: syncSessionId, nodeId: 'node-linux' },
          }),
        );
      });
      expect(ws.sent.some((raw) => JSON.parse(raw).type === 'detach')).toBe(true);
      expect(result.current.syncState.status).toBe('exited');
    } finally {
      window.removeEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onCompanionOpen);
      window.removeEventListener(FRIDAY_RENAME_COMPANION_EDITOR_EVENT, onCompanionRename);
    }
  });

  test('useEditorTerminalSync degrades gracefully for vim fallback and missing editor (none)', async () => {
    const companionOpens: OpenCompanionTerminalDetail[] = [];
    const onCompanionOpen = (e: Event) => {
      companionOpens.push((e as CustomEvent<OpenCompanionTerminalDetail>).detail);
    };
    window.addEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onCompanionOpen);

    try {
      // Case A: editor === 'none' -> keeps preview with hint, opens 0 terminals & 0 WS.
      mocks.fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            available: false,
            editor: 'none',
            normalizedPath: '/Users/dev/workbench/README.md',
            hint: '未检测到 Neovim 或 Vim',
          }),
          { status: 200 },
        ),
      );

      const { result } = renderHook(() =>
        useEditorTerminalSync({
          nodeId: 'local',
          selfPeerId: 'local',
          activeFilePath: '/Users/dev/workbench/README.md',
          onRequestReload: vi.fn(),
          onEditorFileChanged: vi.fn(),
        }),
      );

      await act(async () => {
        await result.current.openInTerminal({
          filePath: '/Users/dev/workbench/README.md',
          line: 1,
          source: 'button',
        });
      });
      expect(companionOpens).toHaveLength(0);
      expect(mocks.sockets).toHaveLength(0);
      expect(result.current.syncState.editor).toBe('none');
      expect(result.current.syncState.hint).toBe('未检测到 Neovim 或 Vim');

      // Case B: editor === 'vim' -> launches Vim capsule with no RPC WS.
      mocks.fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            available: true,
            editor: 'vim',
            command: 'vim +8 /Users/dev/workbench/README.md',
            normalizedPath: '/Users/dev/workbench/README.md',
          }),
          { status: 200 },
        ),
      );
      await act(async () => {
        await result.current.openInTerminal({
          filePath: '/Users/dev/workbench/README.md',
          line: 8,
          source: 'button',
        });
      });
      expect(companionOpens).toHaveLength(1);
      expect(companionOpens[0].label).toBe('Vim · README.md');
      expect(mocks.sockets).toHaveLength(0);
      expect(result.current.syncState.editor).toBe('vim');
      expect(result.current.syncState.status).toBe('connected');
    } finally {
      window.removeEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onCompanionOpen);
    }
  });

  test('FilesWorkspaceView consumes pending request, preserves return stack, broadcasts active file, and handles rename & branch reload', () => {
    const activeSnapshots: Array<ActiveWorkspaceFileSnapshot | null> = [];
    const onActiveChanged = (e: Event) => {
      activeSnapshots.push((e as CustomEvent<ActiveWorkspaceFileSnapshot | null>).detail);
    };
    window.addEventListener(FRIDAY_ACTIVE_FILE_CHANGED_EVENT, onActiveChanged);

    const onReturnToSource = vi.fn();

    try {
      requestOpenWorkspaceFile({
        filePath: '/Users/dev/workbench/friday/README.md',
        fileName: 'README.md',
        nodeId: 'local',
        line: 18,
        returnTo: { label: '返回工作台', panel: 'kanban' },
      });

      render(<FilesWorkspaceView onReturnToSource={onReturnToSource} />);

      const viewer = screen.getByTestId('mock-readonly-viewer');
      expect(viewer.getAttribute('data-path')).toBe('/Users/dev/workbench/friday/README.md');
      expect(viewer.getAttribute('data-active-line')).toBe('18');
      expect(activeSnapshots.at(-1)).toEqual({
        filePath: '/Users/dev/workbench/friday/README.md',
        nodeId: 'local',
      });

      // Rename updates active file path cleanly.
      act(() => {
        window.dispatchEvent(
          new CustomEvent('workbench:file-renamed', {
            detail: {
              nodeId: 'local',
              oldPath: '/Users/dev/workbench/friday/README.md',
              newPath: '/Users/dev/workbench/friday/GUIDE.md',
              type: 'file',
            },
          }),
        );
      });
      expect(screen.getByTestId('mock-readonly-viewer').getAttribute('data-path')).toBe(
        '/Users/dev/workbench/friday/GUIDE.md',
      );

      // Git branch change bumps reloadToken.
      act(() => {
        window.dispatchEvent(
          new CustomEvent('workbench:git-branch-changed', {
            detail: { rootPath: '/Users/dev/workbench/friday' },
          }),
        );
      });
      expect(screen.getByTestId('mock-readonly-viewer').getAttribute('data-reload')).toBe('1');

      // Back button returns to preserved caller panel.
      fireEvent.click(screen.getByTestId('mock-back-btn'));
      expect(onReturnToSource).toHaveBeenCalledWith({ label: '返回工作台', panel: 'kanban' });
    } finally {
      window.removeEventListener(FRIDAY_ACTIVE_FILE_CHANGED_EVENT, onActiveChanged);
    }
  });

  test('SidebarActivityRail mode helpers resolve files mode cleanly when expanded or collapsed', () => {
    expect(normalizeSidebarMode('files')).toBe('files');
    expect(resolveSidebarSyncForDockPanel('files', true)).toEqual({ mode: 'files', closeRepoDrawer: true });
    expect(
      resolveActiveRailItem({ activeDockPanel: 'files', sidebarVisible: true, sidebarMode: 'files', hasGroupChat: true }),
    ).toBe('files');
    expect(
      resolveActiveRailItem({ activeDockPanel: 'files', sidebarVisible: false, sidebarMode: 'chat', hasGroupChat: true }),
    ).toBe('files');
  });

  test('StrictMode: FilesWorkspaceView consumes pending request by requestId after commit without dropping first open', () => {
    requestOpenWorkspaceFile({
      filePath: '/Users/dev/workbench/agents/a1/AGENTS.md',
      fileName: 'AGENTS.md',
      nodeId: 'local',
      returnTo: { label: '返回工作台', panel: 'kanban' },
    });

    render(
      <StrictMode>
        <FilesWorkspaceView onReturnToSource={vi.fn()} />
      </StrictMode>,
    );

    const viewer = screen.getByTestId('mock-readonly-viewer');
    expect(viewer.getAttribute('data-path')).toBe('/Users/dev/workbench/agents/a1/AGENTS.md');
    expect(screen.getByTestId('mock-back-btn').textContent).toBe('返回工作台');
  });

  test('useEditorTerminalSync reuses connecting session without duplicate spawn and skips reload when paused follow saves another file', async () => {
    const companionOpens: OpenCompanionTerminalDetail[] = [];
    const onCompanionOpen = (e: Event) => {
      companionOpens.push((e as CustomEvent<OpenCompanionTerminalDetail>).detail);
    };
    window.addEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onCompanionOpen);

    const onRequestReload = vi.fn();
    mocks.fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          available: true,
          editor: 'nvim',
          command: 'nvim --listen /tmp/friday-nvim-2.sock +4 /home/dev/workbench/AGENTS.md',
          normalizedPath: '/home/dev/workbench/AGENTS.md',
        }),
        { status: 200 },
      ),
    );

    try {
      const { result } = renderHook(() =>
        useEditorTerminalSync({
          nodeId: 'local',
          selfPeerId: 'local',
          activeFilePath: '/home/dev/workbench/AGENTS.md',
          onRequestReload,
          onEditorFileChanged: vi.fn(),
        }),
      );

      // 1st click starts connecting (WS not yet connected).
      await act(async () => {
        await result.current.openInTerminal({
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 4,
          source: 'button',
        });
      });
      expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
      expect(result.current.syncState.status).toBe('connecting');
      const syncId = companionOpens[0].editorSyncSessionId;

      // 2nd rapid click while still `connecting` reuses the SAME capsule & queues jump instead of calling /prepare again!
      await act(async () => {
        await result.current.openInTerminal({
          filePath: '/home/dev/workbench/AGENTS.md',
          line: 22,
          source: 'dblclick',
        });
      });
      expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
      expect(companionOpens).toHaveLength(2);
      expect(companionOpens[1].editorSyncSessionId).toBe(syncId);
      expect(companionOpens[1].command).toBeUndefined();

      // Once WS connects, the queued jump to line 22 is flushed immediately.
      const ws = mocks.sockets[0];
      act(() => {
        ws.emitOpen();
        ws.emitMessage({ type: 'status', state: 'connected', editor: 'nvim' });
      });
      const sentMessages = ws.sent.map((raw) => JSON.parse(raw));
      expect(sentMessages.some((m) => m.type === 'jump' && m.line === 22 && m.origin === 'preview')).toBe(true);

      // Pause follow and save a DIFFERENT file B -> must NOT trigger reload of preview File A!
      act(() => {
        result.current.toggleFollow();
      });
      act(() => {
        ws.emitMessage({
          type: 'saved',
          filePath: '/home/dev/workbench/other.md',
          line: 3,
          modified: false,
          fileRev: 'rev-other-1',
          seq: 10,
        });
      });
      expect(onRequestReload).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onCompanionOpen);
    }
  });

  test('useNodeFileTreeWatch matches macOS /private/tmp realpath events against /tmp subscriptions (single and multi-subscriber, direct and atomic write)', () => {
    const fileSubOnChange = vi.fn();
    const otherSubOnChange = vi.fn();
    const subscribedFile = '/tmp/friday-gate2-mac-wb/v350-deoxys/cases/目录 A/trace.log';

    const h1 = renderHook(() =>
      useNodeFileTreeWatch({
        nodeId: 'local',
        selfPeerId: 'local',
        paths: [],
        files: [subscribedFile],
        onChange: fileSubOnChange,
      }),
    );
    const h2 = renderHook(() =>
      useNodeFileTreeWatch({
        nodeId: 'local',
        selfPeerId: 'local',
        paths: ['/tmp/other-root'],
        files: [],
        onChange: otherSubOnChange,
      }),
    );

    const ws = mocks.sockets[0];
    act(() => {
      ws.emitOpen();
    });

    // Preserves original subscribed path in outbound watch payload.
    const latestWatch = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(latestWatch.files).toEqual([subscribedFile]);

    // 1. Direct write or atomic replace emitted with macOS /private/tmp prefix hits file subscriber ONLY.
    act(() => {
      ws.emitMessage({
        type: 'changed',
        paths: ['/private/tmp/friday-gate2-mac-wb/v350-deoxys/cases/目录 A/trace.log'],
      });
    });
    expect(fileSubOnChange).toHaveBeenCalledTimes(1);
    expect(otherSubOnChange).toHaveBeenCalledTimes(0);

    // 2. Parent directory notification under /private/tmp also hits file subscriber.
    act(() => {
      ws.emitMessage({
        type: 'changed',
        paths: ['/private/tmp/friday-gate2-mac-wb/v350-deoxys/cases/目录 A'],
      });
    });
    expect(fileSubOnChange).toHaveBeenCalledTimes(2);
    expect(otherSubOnChange).toHaveBeenCalledTimes(0);

    // 3. Unmounting second subscriber leaves single subscriber (collapsed tree) -> still matches arbitrary symlink alias.
    h2.unmount();
    act(() => {
      ws.emitMessage({
        type: 'changed',
        paths: ['/Volumes/Data/realpath-wb/v350-deoxys/cases/目录 A/trace.log'],
      });
    });
    expect(fileSubOnChange).toHaveBeenCalledTimes(3);

    h1.unmount();
  });

  test('useEditorTerminalSync avoids macOS /private/tmp breadcrumb jump and preserves logical /tmp alias on BufEnter', async () => {
    const logicalFile = '/tmp/friday-gate2-mac-wb/mew-qa/rich-demo.md';
    const realFile = '/private/tmp/friday-gate2-mac-wb/mew-qa/rich-demo.md';
    const realSecondFile = '/private/tmp/friday-gate2-mac-wb/mew-qa/other.md';
    const logicalSecondFile = '/tmp/friday-gate2-mac-wb/mew-qa/other.md';

    mocks.fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          available: true,
          editor: 'nvim',
          command: `nvim --listen /tmp/s.sock ${realFile}`,
          ipcAddress: '/tmp/s.sock',
          normalizedPath: realFile,
        }),
        { status: 200 },
      ),
    );

    const onRequestReload = vi.fn();
    const onEditorFileChanged = vi.fn();

    const { result } = renderHook(() =>
      useEditorTerminalSync({
        nodeId: 'local',
        selfPeerId: 'local',
        activeFilePath: logicalFile,
        onRequestReload,
        onEditorFileChanged,
      }),
    );

    await act(async () => {
      await result.current.openInTerminal({
        filePath: logicalFile,
        line: 1,
        source: 'button',
      });
    });

    // Session state preserves logical `/tmp/...` instead of rewriting to `/private/tmp/...`.
    expect(result.current.syncState.activeFilePath).toBe(logicalFile);

    const ws = mocks.sockets[0];
    act(() => {
      ws.emitOpen();
      ws.emitMessage({ type: 'status', state: 'connected', editor: 'nvim' });
    });

    // Cursor + modified + saved emitted by Neovim with `/private/tmp/...` MUST NOT trigger onEditorFileChanged (no breadcrumb jump).
    act(() => {
      ws.emitMessage({
        type: 'cursor',
        filePath: realFile,
        line: 5,
        modified: true,
        seq: 1,
      });
      ws.emitMessage({
        type: 'saved',
        filePath: realFile,
        line: 5,
        modified: false,
        fileRev: 'rev-mac-1',
        seq: 2,
      });
    });
    expect(onEditorFileChanged).not.toHaveBeenCalled();
    expect(onRequestReload).toHaveBeenCalledTimes(1);
    expect(result.current.syncState.activeFilePath).toBe(logicalFile);

    // Switching to another file inside Neovim maps `/private/tmp/...` back to logical `/tmp/...`.
    act(() => {
      ws.emitMessage({
        type: 'cursor',
        filePath: realSecondFile,
        line: 2,
        modified: false,
        seq: 3,
      });
    });
    expect(onEditorFileChanged).toHaveBeenCalledWith(logicalSecondFile, 'local', 2);
  });
});
