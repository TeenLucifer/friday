import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { FileReadOnlyViewer } from '@/modules/code-editor';
import { GroupChatSearchPanel } from '@/modules/group-chat';
import { TaskDetailDrawer, TaskFormModal } from '@/modules/tasks';
import { api } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupMessage, WorkbenchTask } from '@/shared/types';
import {
  DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME,
  DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME,
  getOverlayStackSnapshot,
  registerOverlayLayer,
} from '@/shared/ui';
import { __resetImeGuardForTests } from '@/shared/ui/imeGuard';
import { __resetOverlayStackForTests } from '@/shared/ui/overlayStack';
import { __resetTextSearchHighlightsForTests } from '@/shared/ui/textSearchHighlights';

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false }),
}));

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 1, username: 'tester' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    activeNodeId: 'local',
    selfPeerId: 'local',
    nodes: [{ id: 'local', name: 'MacBook', displayName: 'MacBook', platform: 'darwin', isLocal: true, status: 'online' }],
    onlineNodes: [{ id: 'local', name: 'MacBook', displayName: 'MacBook', platform: 'darwin', isLocal: true, status: 'online' }],
    isNodeOffline: () => false,
    getNodeLabel: () => 'MacBook',
  }),
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => ({
    deleteTask: vi.fn(async () => undefined),
  }),
}));

class MockHighlight extends Set<Range> {
  constructor(...ranges: Range[]) {
    super(ranges);
  }
}

function installMockCssHighlights() {
  const registry = new Map<string, MockHighlight>();
  const globalScope = globalThis as unknown as {
    CSS?: { highlights?: Map<string, MockHighlight> };
    Highlight?: typeof MockHighlight;
  };
  const prevCss = globalScope.CSS;
  const prevHighlight = globalScope.Highlight;
  globalScope.CSS = { ...(prevCss ?? {}), highlights: registry };
  globalScope.Highlight = MockHighlight;
  return {
    registry,
    restore: () => {
      if (prevCss === undefined) {
        delete globalScope.CSS;
      } else {
        globalScope.CSS = prevCss;
      }
      if (prevHighlight === undefined) {
        delete globalScope.Highlight;
      } else {
        globalScope.Highlight = prevHighlight;
      }
    },
  };
}

function makeTask(overrides: Partial<WorkbenchTask> = {}): WorkbenchTask {
  return {
    id: 'proj-v362',
    title: '波次三收口项目',
    status: 'in_progress',
    priority: 'medium',
    description: '初始项目说明',
    repos: ['/Users/dev/Code/shop'],
    sessions: [],
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: '/Users/dev/.friday/tasks/proj-v362',
    readmePath: '/Users/dev/.friday/tasks/proj-v362/README.md',
    files: [],
    ...overrides,
  } as unknown as WorkbenchTask;
}

describe('v3.6.2 Wave 3 Track 4 — Viewer Cmd+F CSS.highlights, GroupChatSearchPanel & Tasks IME/overlayStack sweep', () => {
  beforeEach(() => {
    setCurrentSelfPeerId('local');
    __resetImeGuardForTests();
    __resetOverlayStackForTests();
    __resetTextSearchHighlightsForTests();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    __resetImeGuardForTests();
    __resetOverlayStackForTests();
    __resetTextSearchHighlightsForTests();
  });

  test('FileReadOnlyViewer Cmd+F opens ViewerFindBar, highlights via native CSS.highlights with zero <mark>, preserves line quote selection, guards IME Enter, and closes via overlayStack Escape', async () => {
    const mockHighlights = installMockCssHighlights();
    try {
      const code = [
        'const tokenAlpha = 1;',
        'const TokenBeta = tokenAlpha + 2;',
        'export const finalToken = TokenBeta;',
      ].join('\n');
      vi.spyOn(api, 'readFile').mockResolvedValue(
        new Response(JSON.stringify({ content: code, fileRev: 'rev-find-1' }), { status: 200 }),
      );

      render(
        <div>
          <div className="xterm">
            <textarea data-testid="fake-xterm" />
          </div>
          <div data-testid="group-chat-panel">
            <div tabIndex={0} data-testid="fake-chat-area" />
          </div>
          <FileReadOnlyViewer
            file={{ name: 'tokens.ts', path: '/repo/src/tokens.ts', projectName: 'friday' }}
          />
        </div>,
      );

      const codeBody = await screen.findByTestId('file-viewer-code-body');

      // 1. Cmd+F inside .xterm or GroupChatPanel is NEVER hijacked.
      for (const id of ['fake-xterm', 'fake-chat-area']) {
        const el = screen.getByTestId(id);
        el.focus();
        const ev = new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true });
        el.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(false);
        expect(screen.queryByTestId('file-viewer-find-bar')).toBeNull();
        el.blur();
      }

      // 2. Cmd+F inside viewer opens ViewerFindBar and focuses input.
      const reader = screen.getByTestId('file-viewer-reader');
      const openEv = new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true });
      reader.dispatchEvent(openEv);
      expect(openEv.defaultPrevented).toBe(true);

      const findBar = await screen.findByTestId('file-viewer-find-bar');
      expect(findBar.getAttribute('data-overlay-managed')).toBe('true');

      const findInput = screen.getByTestId('file-viewer-find-input') as HTMLInputElement;
      fireEvent.change(findInput, { target: { value: 'token' } });

      // 5 case-insensitive matches across lines 1..3 (line numbers are skipped!).
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('1 / 5');
      // Native CSS.highlights used: 1 active + 4 normal, ZERO <mark> nodes in code body!
      expect(codeBody.querySelectorAll('mark')).toHaveLength(0);
      expect(mockHighlights.registry.get(DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME)?.size).toBe(1);
      expect(mockHighlights.registry.get(DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME)?.size).toBe(4);

      // Searching "1" skips line number `1` and only matches `= 1;` on line 1.
      fireEvent.change(findInput, { target: { value: '1' } });
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('1 / 1');

      // Restore "token" and test IME composition safety on Enter (mid-composition + Safari grace window).
      fireEvent.change(findInput, { target: { value: 'token' } });
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('1 / 5');

      fireEvent.compositionStart(findInput);
      fireEvent.keyDown(findInput, { key: 'Enter', isComposing: true });
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('1 / 5');
      fireEvent.compositionEnd(findInput, { target: { value: 'token' } });
      // Safari post-compositionend immediate Enter is suppressed within grace window.
      fireEvent.keyDown(findInput, { key: 'Enter' });
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('1 / 5');

      // Next / Prev buttons and Shift+Enter cycle cleanly with wrap-around.
      fireEvent.click(screen.getByTestId('file-viewer-find-next-btn'));
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('2 / 5');
      fireEvent.click(screen.getByTestId('file-viewer-find-prev-btn'));
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('1 / 5');
      fireEvent.click(screen.getByTestId('file-viewer-find-prev-btn'));
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('5 / 5');

      // Case-sensitive toggle (`Aa`) narrows "token" to lowercase matches only (2 occurrences).
      fireEvent.click(screen.getByTestId('file-viewer-find-case-btn'));
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('1 / 2');

      // Wave 2 line quote selection continues working intact while highlights are active,
      // and Escape closes stacked QuoteSelectionFloatingBar FIRST (LIFO), then ViewerFindBar SECOND!
      fireEvent.click(screen.getByTestId('code-line-select-2'));
      expect(screen.getByTestId('code-quote-floating-bar')).toBeTruthy();
      expect(screen.getByTestId('code-quote-line-badge').textContent).toBe('L2');

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('code-quote-floating-bar')).toBeNull();
      expect(screen.getByTestId('file-viewer-find-bar')).toBeTruthy();

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('file-viewer-find-bar')).toBeNull();
      expect(mockHighlights.registry.size).toBe(0);
      expect(getOverlayStackSnapshot()).toHaveLength(0);
    } finally {
      mockHighlights.restore();
    }
  });

  test('FileReadOnlyViewer backgrounding (isActive=false) and file switch clear ViewerFindBar, overlayStack, and CSS.highlights without resurrection', async () => {
    const mockHighlights = installMockCssHighlights();
    try {
      vi.spyOn(api, 'readFile').mockImplementation(async (_projectId, filePath) => {
        if (filePath === '/repo/a.ts') {
          return new Response(JSON.stringify({ content: 'const alpha = 1;', fileRev: 'r1' }), { status: 200 });
        }
        return new Response(JSON.stringify({ content: 'const beta = 2;', fileRev: 'r2' }), { status: 200 });
      });

      const { rerender } = render(
        <FileReadOnlyViewer
          file={{ name: 'a.ts', path: '/repo/a.ts', projectName: 'friday' }}
          isActive
        />,
      );
      await screen.findByTestId('file-viewer-code-body');

      fireEvent.click(screen.getByTestId('file-viewer-find-btn'));
      fireEvent.change(screen.getByTestId('file-viewer-find-input'), { target: { value: 'alpha' } });
      expect(mockHighlights.registry.get(DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME)?.size).toBe(1);
      expect(getOverlayStackSnapshot()).toHaveLength(1);

      // Background tab -> immediately clears overlay & highlights.
      rerender(
        <FileReadOnlyViewer
          file={{ name: 'a.ts', path: '/repo/a.ts', projectName: 'friday' }}
          isActive={false}
        />,
      );
      expect(screen.queryByTestId('file-viewer-find-bar')).toBeNull();
      expect(mockHighlights.registry.size).toBe(0);
      expect(getOverlayStackSnapshot()).toHaveLength(0);

      // Re-activate -> stale find bar does NOT resurrect.
      rerender(
        <FileReadOnlyViewer
          file={{ name: 'a.ts', path: '/repo/a.ts', projectName: 'friday' }}
          isActive
        />,
      );
      expect(screen.queryByTestId('file-viewer-find-bar')).toBeNull();

      // Re-open on a.ts, then switch to b.ts -> closes cleanly and clears highlights.
      fireEvent.click(screen.getByTestId('file-viewer-find-btn'));
      expect(screen.getByTestId('file-viewer-find-bar')).toBeTruthy();
      rerender(
        <FileReadOnlyViewer
          file={{ name: 'b.ts', path: '/repo/b.ts', projectName: 'friday' }}
          isActive
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId('file-viewer-code-body').textContent).toContain('beta');
      });
      expect(screen.queryByTestId('file-viewer-find-bar')).toBeNull();
      expect(mockHighlights.registry.size).toBe(0);
    } finally {
      mockHighlights.restore();
    }
  });

  test('GroupChatSearchPanel uses native CSS.highlights with zero <mark> when supported and protects Chinese IME composition', async () => {
    const mockHighlights = installMockCssHighlights();
    try {
      const sampleMsg: GroupMessage = {
        msgUid: 'msg-ime-1',
        sortKey: '1798500000000_0000_local:1',
        channelId: 'project:local:p1',
        senderType: 'member',
        senderName: '梦幻',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'meng',
        taskTitle: null,
        sessionId: null,
        provider: 'agy',
        kind: 'chat',
        background: null,
        conclusion: null,
        content: '原生高亮检索测试：原生高亮零 DOM 改写',
        artifacts: [],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-29T11:00:00.000Z',
      };
      const searchSpy = vi.spyOn(api.groupChat, 'searchMessages').mockResolvedValue(
        new Response(
          JSON.stringify({ ok: true, total: 1, hasMore: false, items: [sampleMsg], channelSummary: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      vi.useFakeTimers();
      const onClose = vi.fn();
      const { unmount } = render(
        <GroupChatSearchPanel
          open
          channelId="project:local:p1"
          channelTitle="测试群"
          senderOptions={[]}
          onJumpToMessage={vi.fn()}
          onClose={onClose}
        />,
      );

      const input = screen.getByTestId('chat-search-input') as HTMLInputElement;

      // Mid-IME composition: intermediate pinyin never triggers search and Escape does NOT close panel.
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: 'yuansheng' } });
      fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(searchSpy).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      // Commit CJK query on compositionEnd -> debounced search runs.
      fireEvent.compositionEnd(input, { target: { value: '原生高亮' } });
      await act(async () => {
        vi.advanceTimersByTime(260);
        await Promise.resolve();
      });
      vi.useRealTimers();

      expect(searchSpy).toHaveBeenCalledTimes(1);
      await screen.findByTestId('chat-search-item-msg-ime-1');

      const resultsBox = screen.getByTestId('chat-search-results');
      expect(resultsBox.getAttribute('data-highlight-mode')).toBe('css-highlights');
      expect(resultsBox.querySelectorAll('mark')).toHaveLength(0);
      expect(mockHighlights.registry.get(DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME)?.size).toBe(2);

      // Non-composing Escape closes panel cleanly.
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);

      unmount();
      expect(mockHighlights.registry.size).toBe(0);
    } finally {
      mockHighlights.restore();
    }
  });

  test('TaskFormModal + FolderPickerModal obey LIFO overlayStack Escape and block IME Enter form submission', async () => {
    vi.spyOn(api, 'browseFilesystem').mockResolvedValue(
      new Response(
        JSON.stringify({
          path: '/Users/dev/Code',
          suggestions: [{ path: '/Users/dev/Code/shop', name: 'shop', type: 'directory' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const onClose = vi.fn();
    const onSubmit = vi.fn(async () => undefined);

    const { unmount } = render(
      <TaskFormModal
        availableRepos={[]}
        availableAgents={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />,
    );

    const titleInput = screen.getByPlaceholderText('项目名称') as HTMLInputElement;

    // Mid-IME Enter in TaskFormModal title input must NOT submit form.
    fireEvent.compositionStart(titleInput);
    fireEvent.change(titleInput, { target: { value: 'xinxiangmu' } });
    const midImeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    titleInput.dispatchEvent(midImeEnter);
    expect(midImeEnter.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();

    // Safari post-compositionend immediate Enter is also prevented from prematurely submitting.
    fireEvent.compositionEnd(titleInput, { target: { value: '新项目' } });
    const safariPostImeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    titleInput.dispatchEvent(safariPostImeEnter);
    expect(safariPostImeEnter.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();

    // Open stacked FolderPickerModal over TaskFormModal.
    fireEvent.click(screen.getByTestId('task-form-add-folder-btn'));
    await screen.findByTestId('folder-picker-modal');
    expect(getOverlayStackSnapshot()).toHaveLength(2);

    // Mid-IME Escape AND Enter inside FolderPickerModal are both safely guarded.
    const pathInput = screen.getByTestId('folder-picker-path-input') as HTMLInputElement;
    fireEvent.compositionStart(pathInput);
    const pathImeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    pathInput.dispatchEvent(pathImeEnter);
    expect(pathImeEnter.defaultPrevented).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    expect(screen.getByTestId('folder-picker-modal')).toBeTruthy();
    fireEvent.compositionEnd(pathInput, { target: { value: '/Users/dev/Code' } });

    // First real Escape closes ONLY FolderPickerModal (LIFO), keeping TaskFormModal open.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('folder-picker-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(getOverlayStackSnapshot()).toHaveLength(1);

    // Second real Escape closes TaskFormModal cleanly and unmounting releases overlayStack.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    expect(getOverlayStackSnapshot()).toHaveLength(0);
  });

  test('TaskDetailDrawer guards header title IME Enter, closes overflow menu & FolderPickerModal in LIFO order, and unregisters when hidden', async () => {
    vi.spyOn(api, 'browseFilesystem').mockResolvedValue(
      new Response(JSON.stringify({ path: '/Users/dev', suggestions: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const onClose = vi.fn();
    const onUpdateTask = vi.fn(async () => undefined);
    const task = makeTask();

    const { rerender } = render(
      <TaskDetailDrawer
        task={task}
        subtasks={[]}
        availableAgents={[]}
        availableRepos={[]}
        workbenchRoot="/Users/dev/workbench"
        activeNodeId="local"
        repoGitSummaries={{}}
        busySessionIds={new Set()}
        workspaceActions={{
          openKanban: vi.fn(),
          openTaskFile: vi.fn(),
          openTaskSession: vi.fn(),
          launchTaskTerminal: vi.fn(),
          syncSessionTabTitle: vi.fn(),
        }}
        onClose={onClose}
        onSelectTask={vi.fn()}
        onOpenRepoByName={vi.fn()}
        onOpenDirectory={vi.fn()}
        onUpdateTask={onUpdateTask}
        onUpdateTaskStatus={vi.fn(async () => undefined)}
        onCreateSubtask={vi.fn(async () => undefined)}
        onRefreshTasks={vi.fn(async () => undefined)}
      />,
    );

    const titleInput = screen.getByLabelText('编辑任务标题') as HTMLInputElement;
    titleInput.focus();
    const blurSpy = vi.spyOn(titleInput, 'blur');

    // Mid-IME Enter does NOT blur/commit the inline title input.
    fireEvent.compositionStart(titleInput);
    fireEvent.keyDown(titleInput, { key: 'Enter', isComposing: true });
    expect(blurSpy).not.toHaveBeenCalled();
    fireEvent.compositionEnd(titleInput, { target: { value: '波次三收口完成' } });

    // Open overflow menu -> Escape closes ONLY overflow menu, NOT drawer.
    fireEvent.click(screen.getByTestId('task-detail-more-btn'));
    expect(screen.getByTestId('task-detail-more-menu')).toBeTruthy();
    expect(getOverlayStackSnapshot()).toHaveLength(2);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('task-detail-more-menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(getOverlayStackSnapshot()).toHaveLength(1);

    // Open FolderPickerModal over TaskDetailDrawer -> Escape closes ONLY FolderPickerModal.
    fireEvent.click(screen.getByTestId('task-summary-tab-artifacts'));
    fireEvent.click(screen.getByTestId('drawer-add-folder-btn'));
    await screen.findByTestId('folder-picker-modal');
    expect(getOverlayStackSnapshot()).toHaveLength(2);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('folder-picker-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Hidden keep-alive drawer unregisters from overlayStack completely so Escape does NOT close it.
    rerender(
      <TaskDetailDrawer
        hidden
        task={task}
        subtasks={[]}
        availableAgents={[]}
        availableRepos={[]}
        workbenchRoot="/Users/dev/workbench"
        activeNodeId="local"
        repoGitSummaries={{}}
        busySessionIds={new Set()}
        workspaceActions={{
          openKanban: vi.fn(),
          openTaskFile: vi.fn(),
          openTaskSession: vi.fn(),
          launchTaskTerminal: vi.fn(),
          syncSessionTabTitle: vi.fn(),
        }}
        onClose={onClose}
        onSelectTask={vi.fn()}
        onOpenRepoByName={vi.fn()}
        onOpenDirectory={vi.fn()}
        onUpdateTask={onUpdateTask}
        onUpdateTaskStatus={vi.fn(async () => undefined)}
        onCreateSubtask={vi.fn(async () => undefined)}
        onRefreshTasks={vi.fn(async () => undefined)}
      />,
    );
    expect(getOverlayStackSnapshot()).toHaveLength(0);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  test('R1 regressions: TaskDetailDrawer + PokemonAvatarPickerModal Escape never penetrates to underlying overlayStack, and FileReadOnlyViewer Cmd+F yields to active dialogs/activeElement and refreshes same-path diffInfo highlights', async () => {
    const mockHighlights = installMockCssHighlights();
    const underlyingClose = vi.fn();
    const unregisterUnderlying = registerOverlayLayer({
      id: 'underlying-popover-test',
      kind: 'popover',
      closeOnEscape: true,
      close: underlyingClose,
    });

    try {
      // P1-1: With an underlying overlayStack layer + TaskDetailDrawer + legacy PokemonAvatarPickerModal open,
      // pressing Escape ONCE closes ONLY PokemonAvatarPickerModal without closing TaskDetailDrawer or the underlying layer.
      const onDrawerClose = vi.fn();
      const { unmount: unmountDrawer } = render(
        <TaskDetailDrawer
          task={makeTask()}
          subtasks={[]}
          availableAgents={[]}
          availableRepos={[]}
          workbenchRoot="/Users/dev/workbench"
          activeNodeId="local"
          repoGitSummaries={{}}
          busySessionIds={new Set()}
          workspaceActions={{
            openKanban: vi.fn(),
            openTaskFile: vi.fn(),
            openTaskSession: vi.fn(),
            launchTaskTerminal: vi.fn(),
            syncSessionTabTitle: vi.fn(),
          }}
          onClose={onDrawerClose}
          onSelectTask={vi.fn()}
          onOpenRepoByName={vi.fn()}
          onOpenDirectory={vi.fn()}
          onUpdateTask={vi.fn(async () => undefined)}
          onUpdateTaskStatus={vi.fn(async () => undefined)}
          onCreateSubtask={vi.fn(async () => undefined)}
          onRefreshTasks={vi.fn(async () => undefined)}
        />,
      );

      fireEvent.click(screen.getByTestId('task-detail-change-avatar'));
      await screen.findByText(/更换项目/);

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByText(/更换项目/)).toBeNull();
      expect(onDrawerClose).not.toHaveBeenCalled();
      expect(underlyingClose).not.toHaveBeenCalled();
      unmountDrawer();
      unregisterUnderlying();

      // P1-2 & P2-1: Active modal backdrop / activeElement .xterm blocks Cmd+F on FileReadOnlyViewer;
      // and updating same-path diffInfo immediately updates match counts & CSS.highlights.
      const { rerender } = render(
        <div>
          <div className="xterm">
            <textarea data-testid="r1-active-xterm" />
          </div>
          <div data-testid="r1-modal-backdrop" tabIndex={-1}>
            <div role="dialog" aria-modal="true">Modal</div>
          </div>
          <FileReadOnlyViewer
            file={{
              name: 'patch.ts',
              path: '/repo/patch.ts',
              diffInfo: {
                oldContent: 'const target = 1;',
                newContent: 'const target = 2;',
              },
            }}
          />
        </div>,
      );
      await screen.findByTestId('file-viewer-diff-body');

      // Focus on outer modal backdrop (not inside [role="dialog"]!) -> Cmd+F MUST NOT be hijacked!
      const backdrop = screen.getByTestId('r1-modal-backdrop');
      backdrop.focus();
      const modalCmdF = new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true });
      backdrop.dispatchEvent(modalCmdF);
      expect(modalCmdF.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('file-viewer-find-bar')).toBeNull();

      // Remove modal, focus inside .xterm, dispatch Cmd+F on window -> activeElement check blocks hijack!
      rerender(
        <div>
          <div className="xterm">
            <textarea data-testid="r1-active-xterm" />
          </div>
          <FileReadOnlyViewer
            file={{
              name: 'patch.ts',
              path: '/repo/patch.ts',
              diffInfo: {
                oldContent: 'const target = 1;',
                newContent: 'const target = 2;',
              },
            }}
          />
        </div>,
      );
      const xtermInput = screen.getByTestId('r1-active-xterm');
      xtermInput.focus();
      const xtermWindowCmdF = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(xtermWindowCmdF);
      expect(xtermWindowCmdF.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('file-viewer-find-bar')).toBeNull();
      xtermInput.blur();

      // Now open ViewerFindBar and verify same-path diffInfo update refreshes match count & CSS.highlights.
      fireEvent.click(screen.getByTestId('file-viewer-find-btn'));
      fireEvent.change(screen.getByTestId('file-viewer-find-input'), { target: { value: 'target' } });
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('1 / 2');

      rerender(
        <div>
          <div className="xterm">
            <textarea data-testid="r1-active-xterm" />
          </div>
          <FileReadOnlyViewer
            file={{
              name: 'patch.ts',
              path: '/repo/patch.ts',
              diffInfo: {
                oldContent: 'const target = 1;',
                newContent: 'const target = 2;\nconst targetTwo = target + 1;',
              },
            }}
          />
        </div>,
      );
      expect(screen.getByTestId('file-viewer-find-count').textContent).toBe('1 / 4');
      expect(mockHighlights.registry.get(DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME)?.size).toBe(1);
      expect(mockHighlights.registry.get(DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME)?.size).toBe(3);
    } finally {
      unregisterUnderlying();
      mockHighlights.restore();
    }
  });
});
