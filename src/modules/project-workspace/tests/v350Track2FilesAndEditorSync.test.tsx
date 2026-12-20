import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  __resetNodeFileTreeWatchPoolsForTests,
  buildNodeFileTreeWatchWebSocketUrl,
  useNodeFileTreeWatch,
} from '@/modules/file-tree';
import FilesWorkspaceView from '@/modules/project-workspace/FilesWorkspaceView';
import {
  __resetFilesWorkspaceNavForTests,
  FRIDAY_ACTIVE_FILE_CHANGED_EVENT,
  requestOpenWorkspaceFile,
  type ActiveWorkspaceFileSnapshot,
} from '@/modules/project-workspace/filesWorkspaceNav';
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
  selected: 'local',
  online: true,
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
    activeNodeId: mocks.selected,
    setActiveNodeId: (id: string) => { mocks.selected = id; },
    nodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
      { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: mocks.online ? 'online' : 'offline', isLocal: false },
    ],
    onlineNodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
      { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: mocks.online ? 'online' : 'offline', isLocal: false },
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
        data-active-line={String(props.targetLine ?? '')}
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

describe('FRIDAY v3.5.0 Track 2 (Files rail, remote single-file watch, Files navigation)', () => {
  beforeEach(() => {
    setCurrentSelfPeerId('local');
    __resetFilesWorkspaceNavForTests();
    __resetNodeFileTreeWatchPoolsForTests();
    mocks.selected = 'local';
    mocks.online = true;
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

  test('WS URL builders route local and remote nodes cleanly for /file-tree ', () => {
    const loc = { protocol: 'https:', host: 'friday.local:3443' };
    expect(buildNodeFileTreeWatchWebSocketUrl('local', { selfPeerId: 'local', location: loc, token: 'tok', isPlatform: false }))
      .toBe('wss://friday.local:3443/file-tree?token=tok');
    expect(buildNodeFileTreeWatchWebSocketUrl('node-linux', { selfPeerId: 'local', location: loc, token: 'tok', isPlatform: false }))
      .toBe('wss://friday.local:3443/ws/nodes/node-linux/file-tree?token=tok');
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
      expect(mocks.viewerProps?.primaryEditor).toBe(true);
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

  test('global machine changes keep isolated windows and late editor events cannot navigate or fall back locally', () => {
    const view = render(<FilesWorkspaceView />);
    const select = (node: string) => {
      mocks.selected = node;
      view.rerender(<FilesWorkspaceView onReturnToSource={vi.fn()} />);
    };
    const open = (nodeId: string) => act(() => requestOpenWorkspaceFile({ nodeId, filePath: '/same.md' }));
    open('local');
    const original = screen.getByTestId('files-workspace-view');
    const late = mocks.viewerProps?.onEditorFileChanged as (file: string, id: string) => void;
    select('node-linux');
    expect(screen.queryByTestId('files-workspace-view')).toBeNull();
    mocks.online = false;
    select('node-linux');
    open('node-linux');
    expect(screen.getByText('小新 Linux 已离线')).toBeTruthy();
    expect(screen.getAllByTestId('mock-readonly-viewer')).toHaveLength(1);
    mocks.online = true;
    select('node-linux');
    open('node-linux');
    act(() => late('/local-only.md', 'local'));
    expect(mocks.selected).toBe('node-linux');
    expect(screen.getByTestId('files-workspace-view').dataset.filePath).toBe('/same.md');
    select('local');
    expect(screen.getByTestId('files-workspace-view')).toBe(original);
    expect(original.dataset.filePath).toBe('/local-only.md');
    act(() => { open('node-linux'); open('local'); });
    expect(mocks.selected).toBe('local');
  });

  test('SidebarActivityRail mode helpers resolve files mode cleanly when expanded or collapsed', () => {
    expect(normalizeSidebarMode('files')).toBe('files');
    expect(resolveSidebarSyncForDockPanel('files', true)).toEqual({ mode: 'files' });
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

  test('FilesWorkspaceView empty state renders Open Folder CTA dispatching friday:open-folder-picker', () => {
    const events: unknown[] = [];
    const onOpenPicker = (event: Event) => events.push((event as CustomEvent).detail);
    window.addEventListener('friday:open-folder-picker', onOpenPicker);
    try {
      render(<FilesWorkspaceView />);
      fireEvent.click(screen.getByTestId('files-workspace-open-folder-btn'));
      expect(events).toEqual([{ nodeId: 'local' }]);
    } finally {
      window.removeEventListener('friday:open-folder-picker', onOpenPicker);
    }
  });
});
