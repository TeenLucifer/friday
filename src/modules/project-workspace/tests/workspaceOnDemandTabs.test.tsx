import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { SidebarActivityRail } from '@/modules/sidebar';

type MockDockPanel = {
  id: string;
  api: {
    component: string;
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
  openNewTerminal: vi.fn(),
  handleDockReady: vi.fn(),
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
    openKanban: vi.fn(),
    openQuotaBoard: vi.fn(),
    openPokedexBoard: vi.fn(),
    openGroupChat: vi.fn(),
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
  DockWatermark: () => null,
  FileDockPanel: () => null,
  GroupChatDockPanel: () => null,
  KanbanDockPanel: () => null,
  PokedexBoardDockPanel: () => null,
  PokedexBoardDockTab: () => null,
  QuotaBoardDockPanel: () => null,
  QuotaBoardDockTab: () => null,
  TerminalDockPanel: () => null,
  WorkspaceDefaultDockTab: () => null,
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: true, toggleDarkMode: vi.fn() }),
}));

vi.mock('@/modules/group-chat', () => ({
  useGroupChatOptional: () => ({ totalUnreadCount: 0 }),
}));

vi.mock('@/modules/sidebar/SidebarNodeSwitcherMenu', () => ({
  default: () => <div data-testid="mock-rail-brand" />,
}));

import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';

describe('v3.4.1 on-demand Dockview tab bar & Rail terminal count badge', () => {
  beforeEach(() => {
    dockHarness.activePanel = null;
    dockHarness.panels = [];
    dockHarness.groups = [{ id: 'g1' }];
    dockHarness.activeListeners.clear();
    dockHarness.addListeners.clear();
    dockHarness.removeListeners.clear();
    dockHarness.layoutListeners.clear();
    dockHarness.openNewTerminal.mockReset();
    dockHarness.handleDockReady.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  test('hides tab bar on single-group primary views, reveals it on terminal/file/split, broadcasts terminal count, and focuses existing terminal on event', async () => {
    const receivedCounts: number[] = [];
    const onTerminalCount = (event: Event) => {
      const detail = (event as CustomEvent<{ count: number }>).detail;
      receivedCounts.push(detail.count);
    };
    window.addEventListener('workbench:terminal-count', onTerminalCount);

    const chatPanel: MockDockPanel = {
      id: 'group-chat',
      api: { component: 'groupChat', setActive: vi.fn() },
    };
    const term1: MockDockPanel = {
      id: 'terminal:t1',
      api: { component: 'terminal', setActive: vi.fn() },
      params: { kind: 'terminal' },
    };
    const term2: MockDockPanel = {
      id: 'terminal:t2',
      api: { component: 'terminal', setActive: vi.fn() },
      params: { kind: 'terminal' },
    };
    const filePanel: MockDockPanel = {
      id: 'file:readme',
      api: { component: 'file', setActive: vi.fn() },
    };

    dockHarness.panels = [chatPanel, term1, term2];
    dockHarness.activePanel = chatPanel;

    try {
      render(
        <WorkspaceMain
          selectedProject={null}
          selectedSession={null}
          isMobile={false}
          onMenuClick={vi.fn()}
          isLoading={false}
          onShowSettings={vi.fn()}
          newSessionTrigger={0}
          onProjectSelect={vi.fn()}
          onProjectsRefresh={vi.fn()}
          onRenameSession={vi.fn(async () => true)}
        />,
      );

      await act(async () => {
        await Promise.resolve();
      });

      const container = screen.getByTestId('workspace-dockview-container');
      // 1. Single group + groupChat active (even with 2 background terminals alive) -> tabs hidden, terminal count = 2.
      expect(container.getAttribute('data-tabs-hidden')).toBe('true');
      expect(container.className).toContain('workspace-dockview--tabs-hidden');
      expect(receivedCounts.at(-1)).toBe(2);

      // 2. Dispatching focus-existing-terminal focuses an existing terminal instead of opening a new one, revealing tabs.
      act(() => {
        window.dispatchEvent(new CustomEvent('workbench:focus-existing-terminal'));
      });
      expect(term2.api.setActive).toHaveBeenCalledTimes(1);
      expect(dockHarness.openNewTerminal).not.toHaveBeenCalled();
      expect(container.getAttribute('data-tabs-hidden')).toBe('false');

      // 3. Switching to kanban hides tabs again while single-group.
      const kanbanPanel: MockDockPanel = {
        id: 'kanban',
        api: { component: 'kanban', setActive: vi.fn() },
      };
      dockHarness.panels = [chatPanel, kanbanPanel, term1, term2, filePanel];
      dockHarness.activePanel = kanbanPanel;
      act(() => {
        for (const cb of dockHarness.activeListeners) cb({ panel: kanbanPanel });
      });
      expect(container.getAttribute('data-tabs-hidden')).toBe('true');

      // 4. Opening a file panel reveals the tab bar.
      dockHarness.activePanel = filePanel;
      act(() => {
        for (const cb of dockHarness.activeListeners) cb({ panel: filePanel });
      });
      expect(container.getAttribute('data-tabs-hidden')).toBe('false');

      // 5. Splitting into 2 groups keeps the tab bar visible even when groupChat is active.
      dockHarness.groups = [{ id: 'g1' }, { id: 'g2' }];
      dockHarness.activePanel = chatPanel;
      act(() => {
        for (const cb of dockHarness.layoutListeners) cb();
      });
      expect(container.getAttribute('data-tabs-hidden')).toBe('false');
    } finally {
      window.removeEventListener('workbench:terminal-count', onTerminalCount);
    }
  });

  test('SidebarActivityRail displays emerald active terminal count badge when activeTerminalCount > 0', () => {
    const onNewTerminal = vi.fn();
    const { rerender } = render(
      <SidebarActivityRail
        activeMode="chat"
        sidebarVisible
        activeDockPanel="groupChat"
        activeTerminalCount={0}
        onSelectMode={vi.fn()}
        onNewTerminal={onNewTerminal}
        onToggleSidebar={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('rail-terminal-count-badge')).toBeNull();

    rerender(
      <SidebarActivityRail
        activeMode="chat"
        sidebarVisible
        activeDockPanel="groupChat"
        activeTerminalCount={2}
        onSelectMode={vi.fn()}
        onNewTerminal={onNewTerminal}
        onToggleSidebar={vi.fn()}
      />,
    );

    const badge = screen.getByTestId('rail-terminal-count-badge');
    expect(badge.textContent).toBe('2');
    expect(badge.className).toContain('bg-[var(--gba-green)]');
    expect(screen.getByTestId('rail-new-terminal').getAttribute('title')).toContain('2 个运行中');

    fireEvent.click(screen.getByTestId('rail-new-terminal'));
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
  });

  test('StrictMode: preserves Dockview API & re-subscribes listeners when dockview-react fires onReady only once', async () => {
    const chatPanel: MockDockPanel = {
      id: 'group-chat',
      api: { component: 'groupChat', setActive: vi.fn() },
    };
    const termPanel: MockDockPanel = {
      id: 'terminal:t-strict',
      api: { component: 'terminal', setActive: vi.fn() },
      params: { kind: 'terminal' },
    };

    dockHarness.panels = [chatPanel, termPanel];
    dockHarness.activePanel = chatPanel;

    render(
      <StrictMode>
        <WorkspaceMain
          selectedProject={null}
          selectedSession={null}
          isMobile={false}
          onMenuClick={vi.fn()}
          isLoading={false}
          onShowSettings={vi.fn()}
          newSessionTrigger={0}
          onProjectSelect={vi.fn()}
          onProjectsRefresh={vi.fn()}
          onRenameSession={vi.fn(async () => true)}
        />
      </StrictMode>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Even after StrictMode Mount 1 -> Simulated Unmount -> Mount 2 (with single onReady),
    // listeners stay attached and focus-existing-terminal still reaches the preserved API!
    expect(dockHarness.activeListeners.size).toBe(1);
    const container = screen.getByTestId('workspace-dockview-container');
    expect(container.getAttribute('data-tabs-hidden')).toBe('true');

    act(() => {
      window.dispatchEvent(new CustomEvent('workbench:focus-existing-terminal'));
    });
    expect(termPanel.api.setActive).toHaveBeenCalledTimes(1);
    expect(dockHarness.openNewTerminal).not.toHaveBeenCalled();
    expect(container.getAttribute('data-tabs-hidden')).toBe('false');
  });
});
