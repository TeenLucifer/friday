import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  __resetFilesWorkspaceNavForTests,
} from '@/modules/project-workspace/filesWorkspaceNav';
import {
  isEditableOrTerminalFocusTarget,
  shouldIgnoreNavigationShortcutEvent,
  useNavigationHistory,
} from '@/modules/project-workspace/hooks/useNavigationHistory';
import {
  canGoBackNavigation,
  canGoForwardNavigation,
  createNavigationHistoryState,
  getCurrentNavigationEntry,
  goBackNavigation,
  goForwardNavigation,
  MAX_NAVIGATION_HISTORY_ENTRIES,
  pushNavigationHistory,
  type NavigationHistoryEntry,
} from '@/modules/project-workspace/navigationHistory';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import { ACTIVE_DOCK_PANEL_EVENT } from '@/shared/hooks/useActiveDockPanel';
import {
  installGlobalImeGuard,
  registerOverlayLayer,
} from '@/shared/ui';

type MockDockPanel = {
  id: string;
  title?: string;
  api: {
    component: string;
    isVisible?: boolean;
    setActive: ReturnType<typeof vi.fn>;
  };
  params?: Record<string, unknown>;
};

const dockHarness = vi.hoisted(() => ({
  activePanel: null as MockDockPanel | null,
  panels: [] as MockDockPanel[],
  groups: [{ id: 'g1' }] as Array<{ id: string }>,
  activeListeners: new Set<(event: { panel?: MockDockPanel | null }) => void>(),
  addListeners: new Set<() => void>(),
  removeListeners: new Set<() => void>(),
  layoutListeners: new Set<() => void>(),
  openKanban: vi.fn(),
  openQuotaBoard: vi.fn(),
  openPokedexBoard: vi.fn(),
  openGroupChat: vi.fn(),
  openFilesWorkspace: vi.fn(),
  openNewTerminal: vi.fn(),
  handleDockReady: vi.fn(),
  groupChat: {
    activeChannelId: 'group',
    channels: [
      { id: 'group', title: '总工作群', name: '总工作群' },
      { id: 'project:local:task-management', title: 'Agent 任务管理系统', name: 'Agent 任务管理系统' },
    ],
    selectChannel: vi.fn(),
    totalUnreadCount: 0,
  },
}));

vi.mock('dockview-react', () => ({
  themeDracula: { name: 'dracula', className: 'dockview-theme-dracula' },
  themeLight: { name: 'light', className: 'dockview-theme-light' },
  DockviewReact: ({ onReady }: { onReady: (event: { api: unknown }) => void }) => {
    if (!dockHarness.handleDockReady.mock.calls.length) {
      const api = {
        get panels() {
          return dockHarness.panels;
        },
        get groups() {
          return dockHarness.groups;
        },
        get activePanel() {
          return dockHarness.activePanel;
        },
        getPanel: (id: string) => dockHarness.panels.find((p) => p.id === id),
        onDidActivePanelChange: (cb: (event: { panel?: MockDockPanel | null }) => void) => {
          dockHarness.activeListeners.add(cb);
          return { dispose: () => dockHarness.activeListeners.delete(cb) };
        },
        onDidAddPanel: (cb: () => void) => {
          dockHarness.addListeners.add(cb);
          return { dispose: () => dockHarness.addListeners.delete(cb) };
        },
        onDidRemovePanel: (cb: () => void) => {
          dockHarness.removeListeners.add(cb);
          return { dispose: () => dockHarness.removeListeners.delete(cb) };
        },
        onDidLayoutChange: (cb: () => void) => {
          dockHarness.layoutListeners.add(cb);
          return { dispose: () => dockHarness.layoutListeners.delete(cb) };
        },
      };
      queueMicrotask(() => {
        onReady({ api });
      });
    }
    return <div data-testid="mock-dockview-react" />;
  },
}));

vi.mock('@/modules/project-workspace/hooks/useDockviewPanelManager', () => ({
  useDockviewPanelManager: () => ({
    openKanban: dockHarness.openKanban,
    openQuotaBoard: dockHarness.openQuotaBoard,
    openPokedexBoard: dockHarness.openPokedexBoard,
    openGroupChat: dockHarness.openGroupChat,
    openFilesWorkspace: dockHarness.openFilesWorkspace,
    resolveWorkbenchProject: () => null,
    handleOpenTerminalFile: vi.fn(),
    setSelectedTaskId: vi.fn(),
  }),
}));

vi.mock('@/modules/project-workspace/hooks/useWorkspaceTerminalLaunch', () => ({
  useWorkspaceTerminalLaunch: () => ({
    openNewTerminal: dockHarness.openNewTerminal,
    handleDockReady: dockHarness.handleDockReady,
  }),
}));

vi.mock('@/modules/project-workspace/WorkspaceDockPanels', () => ({
  buildDockTabContextMenuItems: () => [],
  DockActionsProvider: ({ children }: { children: unknown }) => children,
  DockHeaderActions: () => null,
  FileDockPanel: () => null,
  FilesWorkspaceDockPanel: () => null,
  GroupChatDockPanel: () => null,
  KanbanDockPanel: () => null,
  PokedexBoardDockPanel: () => null,
  PokedexBoardDockTab: () => null,
  QuotaBoardDockPanel: () => null,
  QuotaBoardDockTab: () => null,
  TerminalDockPanel: () => null,
  WorkspaceDefaultDockTab: () => null,
}));

vi.mock('@/modules/project-workspace/CompanionTerminalDockHost', () => ({
  default: () => null,
  FRIDAY_FOCUS_COMPANION_TERMINAL_EVENT: 'friday:focus-companion-terminal',
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT: 'friday:open-companion-terminal',
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: vi.fn() }),
}));

vi.mock('@/modules/group-chat', () => ({
  useGroupChatOptional: () => dockHarness.groupChat,
}));

function activatePanel(panel: MockDockPanel) {
  if (!dockHarness.panels.some((item) => item.id === panel.id)) {
    dockHarness.panels = [...dockHarness.panels, panel];
  }
  dockHarness.activePanel = panel;
  for (const listener of dockHarness.activeListeners) {
    listener({ panel });
  }
}

describe('v3.6.1 Track 2 — Workspace Navigation History Stack & Topbar ←/→', () => {
  beforeEach(() => {
    __resetFilesWorkspaceNavForTests();
    dockHarness.activePanel = null;
    dockHarness.panels = [];
    dockHarness.groups = [{ id: 'g1' }];
    dockHarness.activeListeners.clear();
    dockHarness.addListeners.clear();
    dockHarness.removeListeners.clear();
    dockHarness.layoutListeners.clear();
    dockHarness.openKanban.mockReset();
    dockHarness.openQuotaBoard.mockReset();
    dockHarness.openPokedexBoard.mockReset();
    dockHarness.openGroupChat.mockReset();
    dockHarness.openFilesWorkspace.mockReset();
    dockHarness.openNewTerminal.mockReset();
    dockHarness.handleDockReady.mockReset();
    dockHarness.groupChat.activeChannelId = 'group';
    dockHarness.groupChat.selectChannel.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    __resetFilesWorkspaceNavForTests();
  });

  test('pure navigationHistory deduplicates consecutive entries, truncates forward branch on new push, and caps at 50 steps', () => {
    let state = createNavigationHistoryState();
    expect(canGoBackNavigation(state)).toBe(false);
    expect(canGoForwardNavigation(state)).toBe(false);

    state = pushNavigationHistory(state, { kind: 'groupChat', channelId: 'group', label: '聊天 · 总工作群' });
    // Consecutive identical destination coalesces cleanly.
    state = pushNavigationHistory(state, { kind: 'groupChat', channelId: 'group', label: '聊天 · 总工作群' });
    expect(state.entries).toHaveLength(1);

    state = pushNavigationHistory(state, { kind: 'groupChat', channelId: 'project:local:tm', label: '聊天 · 项目群' });
    state = pushNavigationHistory(state, { kind: 'kanban', projectId: 'friday', label: '工作台' });
    state = pushNavigationHistory(state, { kind: 'files', nodeId: 'local', filePath: '/repo/README.md' });
    expect(state.entries).toHaveLength(4);
    expect(state.index).toBe(3);
    expect(getCurrentNavigationEntry(state)?.label).toBe('文件 · README.md');

    // Back twice -> lands on project group; forward stack preserved.
    const back1 = goBackNavigation(state);
    expect(back1.entry?.kind).toBe('kanban');
    const back2 = goBackNavigation(back1.state);
    expect(back2.entry?.channelId).toBe('project:local:tm');
    expect(canGoForwardNavigation(back2.state)).toBe(true);

    // Coalescing current entry in the middle of history MUST NOT truncate forward entries!
    const coalesced = pushNavigationHistory(back2.state, {
      kind: 'groupChat',
      channelId: 'project:local:tm',
      label: '聊天 · Agent 任务管理系统',
    });
    expect(coalesced.entries).toHaveLength(4);
    expect(coalesced.index).toBe(1);
    expect(canGoForwardNavigation(coalesced)).toBe(true);

    // Pushing a brand-new destination truncates forward entries.
    const branched = pushNavigationHistory(coalesced, { kind: 'quota-board', label: '额度' });
    expect(branched.entries).toHaveLength(3);
    expect(canGoForwardNavigation(branched)).toBe(false);
    expect(getCurrentNavigationEntry(branched)?.kind).toBe('quota-board');

    // Forward step works after going back.
    const backFromQuota = goBackNavigation(branched);
    const forwardToQuota = goForwardNavigation(backFromQuota.state);
    expect(forwardToQuota.entry?.kind).toBe('quota-board');

    // Enforce 50-entry ceiling cleanly.
    let capped = createNavigationHistoryState();
    for (let i = 1; i <= MAX_NAVIGATION_HISTORY_ENTRIES + 15; i += 1) {
      capped = pushNavigationHistory(capped, {
        kind: 'files',
        nodeId: 'local',
        filePath: `/repo/file-${i}.ts`,
      });
    }
    expect(capped.entries).toHaveLength(MAX_NAVIGATION_HISTORY_ENTRIES);
    expect(capped.index).toBe(MAX_NAVIGATION_HISTORY_ENTRIES - 1);
    expect(capped.entries[0]!.filePath).toBe('/repo/file-16.ts');
    expect(capped.entries[capped.index]!.filePath).toBe('/repo/file-65.ts');
  });

  test('useNavigationHistory respects IME guard, inputs/textarea/contenteditable/xterm, overlayStack, and suppresses replay loops', () => {
    installGlobalImeGuard();
    const navigated: Array<{ key: string; direction: 'back' | 'forward' }> = [];

    const { result, unmount } = renderHook(() =>
      useNavigationHistory({
        onNavigate: (entry: NavigationHistoryEntry, direction) => {
          navigated.push({ key: entry.key, direction });
          // Simulate synchronous reflection during replay (must NOT corrupt forward stack).
          result.current.recordEntry({
            kind: entry.kind,
            channelId: entry.channelId,
            filePath: entry.filePath,
            nodeId: entry.nodeId,
            label: entry.label,
          });
        },
        enableShortcuts: true,
      }),
    );

    act(() => {
      result.current.recordEntry({ kind: 'groupChat', channelId: 'ch-1', label: '聊天 1' });
      result.current.recordEntry({ kind: 'kanban', label: '工作台' });
      result.current.recordEntry({ kind: 'files', filePath: '/repo/a.ts', nodeId: 'local' });
    });

    expect(result.current.canGoBack).toBe(true);
    expect(result.current.canGoForward).toBe(false);

    // 1. Alt+ArrowLeft navigates back from outside inputs.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, cancelable: true }));
    });
    expect(navigated).toEqual([{ key: 'kanban:local:', direction: 'back' }]);
    expect(result.current.canGoBack).toBe(true);
    expect(result.current.canGoForward).toBe(true);

    // 2. Meta+] navigates forward.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ']', metaKey: true, cancelable: true }));
    });
    expect(navigated[1]).toEqual({ key: 'files:local:/repo/a.ts', direction: 'forward' });

    // 3. Strictly ignored inside input, textarea, contenteditable, and .xterm!
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermInner = document.createElement('div');
    xterm.appendChild(xtermInner);
    document.body.append(input, textarea, editable, xterm);

    expect(isEditableOrTerminalFocusTarget(input)).toBe(true);
    expect(isEditableOrTerminalFocusTarget(textarea)).toBe(true);
    expect(isEditableOrTerminalFocusTarget(editable)).toBe(true);
    expect(isEditableOrTerminalFocusTarget(xtermInner)).toBe(true);

    input.focus();
    const countBefore = navigated.length;
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }),
      );
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: '[', metaKey: true, bubbles: true, cancelable: true }),
      );
      editable.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }),
      );
      xtermInner.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(navigated).toHaveLength(countBefore);
    input.blur();

    // 4. Strictly ignored while IME composition is active (`isComposing` / `keyCode: 229`).
    const imeEvent = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      isComposing: true,
      cancelable: true,
    });
    expect(shouldIgnoreNavigationShortcutEvent(imeEvent)).toBe(true);
    act(() => {
      window.dispatchEvent(imeEvent);
    });
    expect(navigated).toHaveLength(countBefore);

    // 5. Strictly ignored while an overlayStack layer is open (e.g. Command Palette / Dialog).
    const unregisterOverlay = registerOverlayLayer({
      id: 'test-dialog-guard',
      kind: 'dialog',
      close: () => undefined,
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, cancelable: true }));
    });
    expect(navigated).toHaveLength(countBefore);
    unregisterOverlay();

    input.remove();
    textarea.remove();
    editable.remove();
    xterm.remove();
    unmount();
  });

  test('WorkspaceMain omits removed top ←/→ nav history bar while keeping friday:quote-to-chat auto-open chat intact', async () => {
    const baseProps = {
      projects: [],
      selectedProject: null,
      selectedSession: null,
      isMobile: false,
      onMenuClick: vi.fn(),
      isLoading: false,
      onShowSettings: vi.fn(),
      newSessionTrigger: 0,
      onProjectSelect: vi.fn(),
      onProjectsRefresh: vi.fn(),
      onRenameSession: vi.fn(async () => true),
    };

    render(<WorkspaceMain {...baseProps} />);
    await act(async () => {
      await Promise.resolve();
    });

    // Top ← / → navigation history bar is removed to preserve vertical height & avoid duplicate titles.
    expect(screen.queryByTestId('workspace-nav-history-bar')).toBeNull();
    expect(screen.queryByTestId('workspace-nav-back-btn')).toBeNull();
    expect(screen.queryByTestId('workspace-nav-forward-btn')).toBeNull();
    expect(screen.queryByTestId('workspace-nav-current-label')).toBeNull();

    const chatPanel: MockDockPanel = {
      id: 'group-chat',
      api: { component: 'groupChat', isVisible: false, setActive: vi.fn() },
    };
    const filesPanel: MockDockPanel = {
      id: 'files-workspace',
      api: { component: 'files', isVisible: true, setActive: vi.fn() },
    };

    act(() => {
      activatePanel(chatPanel);
      activatePanel(filesPanel);
    });

    // Dispatching friday:quote-to-chat while active view is Files still brings Group Chat forward!
    dockHarness.openGroupChat.mockClear();
    chatPanel.api.isVisible = false;
    act(() => {
      window.dispatchEvent(
        new CustomEvent(ACTIVE_DOCK_PANEL_EVENT, {
          detail: { component: 'files', panelId: 'files-workspace' },
        }),
      );
      window.dispatchEvent(
        new CustomEvent('friday:quote-to-chat', {
          detail: { filePath: '/repo/src/app.ts', startLine: 1, text: 'const x = 1;' },
        }),
      );
    });
    expect(dockHarness.openGroupChat).toHaveBeenCalledTimes(1);
  });

  test('R2 P2-1: manual switch to a brand-new third channel immediately after Back is never swallowed by replay suppression', () => {
    const navigated: string[] = [];
    const { result, unmount } = renderHook(() =>
      useNavigationHistory({
        onNavigate: (entry) => {
          navigated.push(entry.key);
        },
        enableShortcuts: false,
      }),
    );

    act(() => {
      result.current.recordEntry({ kind: 'groupChat', channelId: 'ch-1', label: '频道 1' });
      result.current.recordEntry({ kind: 'groupChat', channelId: 'ch-2', label: '频道 2' });
    });

    // Go back from ch-2 -> ch-1.
    act(() => {
      result.current.goBack();
    });
    expect(navigated).toEqual(['groupChat:ch-1']);
    expect(result.current.currentEntry?.channelId).toBe('ch-1');

    // Stale reflection of ch-2 while settling IS ignored (preserving forward stack).
    act(() => {
      result.current.recordEntry({ kind: 'groupChat', channelId: 'ch-2', label: '频道 2' });
    });
    expect(result.current.currentEntry?.channelId).toBe('ch-1');
    expect(result.current.canGoForward).toBe(true);

    // Manual switch to a brand-new ch-3 immediately within 350ms MUST be recorded immediately!
    act(() => {
      result.current.recordEntry({ kind: 'groupChat', channelId: 'ch-3', label: '频道 3' });
    });
    expect(result.current.currentEntry?.channelId).toBe('ch-3');
    expect(result.current.canGoForward).toBe(false);

    unmount();
  });
});
