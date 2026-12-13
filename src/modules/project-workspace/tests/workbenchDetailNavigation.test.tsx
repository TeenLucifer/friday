import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React, { useEffect, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import {
  dispatchWorkbenchDetailReturn,
  FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT,
  peekActiveWorkbenchReturnTo,
  resetWorkbenchDetailNavForTest,
  type WorkbenchDetailNavTarget,
} from '@/modules/project-workspace/workbenchDetailNav';

const harness = vi.hoisted(() => ({
  openKanban: vi.fn(),
  openGroupChat: vi.fn(),
  openPokedexBoard: vi.fn(),
  openQuotaBoard: vi.fn(),
  setActiveNodeId: vi.fn(),
  projectReceived: [] as WorkbenchDetailNavTarget[],
  agentReceived: [] as WorkbenchDetailNavTarget[],
  dockMountKanban: null as null | (() => void),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: true, toggleDarkMode: vi.fn() }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: [
      { id: 'local', displayName: 'MacBook', status: 'online', isLocal: true },
      { id: 'node-win', displayName: 'Win主机', status: 'online', isLocal: false },
    ],
    onlineNodes: [
      { id: 'local', displayName: 'MacBook', status: 'online', isLocal: true },
      { id: 'node-win', displayName: 'Win主机', status: 'online', isLocal: false },
    ],
    setActiveNodeId: harness.setActiveNodeId,
  }),
  NodePillSwitcher: () => <div data-testid="mock-node-pill-switcher" />,
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({ tasks: [], availableRepos: [] }),
  KanbanBoard: function MockKanbanBoard() {
    useEffect(() => {
      const onDetail = (event: Event) => {
        const detail = (event as CustomEvent<WorkbenchDetailNavTarget>).detail;
        if (detail?.kind === 'project') {
          harness.projectReceived.push(detail);
        }
      };
      window.addEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, onDetail);
      return () => window.removeEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, onDetail);
    }, []);
    return <div data-testid="mock-kanban-board" />;
  },
}));

vi.mock('@/modules/agents', () => ({
  PokedexPanel: () => <div data-testid="mock-pokedex-panel" />,
  TeamBoard: function MockTeamBoard() {
    useEffect(() => {
      const onDetail = (event: Event) => {
        const detail = (event as CustomEvent<WorkbenchDetailNavTarget>).detail;
        if (detail?.kind === 'agent') {
          harness.agentReceived.push(detail);
        }
      };
      window.addEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, onDetail);
      return () => window.removeEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, onDetail);
    }, []);
    return <div data-testid="mock-team-board" />;
  },
}));

vi.mock('@/modules/group-chat', () => ({
  GroupChatPanel: () => <div data-testid="mock-group-chat-panel" />,
  useGroupChatOptional: () => null,
}));

vi.mock('@/modules/sidebar', () => ({
  QuotaBoardPanel: () => <div data-testid="mock-quota-board-panel" />,
}));

vi.mock('@/modules/code-editor', () => ({
  FileReadOnlyViewer: () => <div data-testid="mock-code-editor" />,
}));

vi.mock('@/modules/project-workspace/CompanionTerminalDockHost', () => ({
  default: () => <div data-testid="mock-companion-terminal" />,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT: 'friday:open-companion-terminal',
}));

vi.mock('@/modules/project-workspace/hooks/useDockviewPanelManager', () => ({
  useDockviewPanelManager: () => ({
    openKanban: () => {
      harness.openKanban();
      harness.dockMountKanban?.();
    },
    openGroupChat: harness.openGroupChat,
    openPokedexBoard: harness.openPokedexBoard,
    openQuotaBoard: harness.openQuotaBoard,
    openFileInDock: vi.fn(),
    openTerminalInDock: vi.fn(),
    handleDockReady: vi.fn(),
  }),
}));

vi.mock('@/modules/project-workspace/hooks/useWorkspaceTerminalLaunch', () => ({
  useWorkspaceTerminalLaunch: () => ({
    openNewTerminal: vi.fn(),
    handleDockReady: vi.fn(),
  }),
}));

vi.mock('dockview-react', () => ({
  themeDracula: {},
  themeLight: {},
  DockviewDefaultTab: () => <div />,
  DockviewReact: function MockDockviewReact({
    components,
  }: {
    components: Record<string, React.ComponentType<{ api: { isGroupActive: boolean; setActive: () => void } }>>;
  }) {
    const [kanbanMounted, setKanbanMounted] = useState(false);
    useEffect(() => {
      harness.dockMountKanban = () => setKanbanMounted(true);
      return () => {
        harness.dockMountKanban = null;
      };
    }, []);
    const KanbanComp = components.kanban;
    return (
      <div data-testid="mock-dockview-root">
        {kanbanMounted && KanbanComp ? (
          <KanbanComp api={{ isGroupActive: true, setActive: vi.fn() }} />
        ) : null}
      </div>
    );
  },
}));

function renderWorkspaceMain(strict = false) {
  const tree = (
    <WorkspaceMain
      projects={[]}
      selectedProject={null}
      selectedSession={null}
      isMobile={false}
      onMenuClick={vi.fn()}
      isLoading={false}
      onShowSettings={vi.fn()}
      newSessionTrigger={0}
      onProjectSelect={vi.fn()}
      onProjectsRefresh={vi.fn()}
      onRenameSession={vi.fn().mockResolvedValue(true)}
    />
  );
  return render(strict ? <React.StrictMode>{tree}</React.StrictMode> : tree);
}

afterEach(() => {
  cleanup();
  resetWorkbenchDetailNavForTest();
  harness.openKanban.mockReset();
  harness.openGroupChat.mockReset();
  harness.openPokedexBoard.mockReset();
  harness.openQuotaBoard.mockReset();
  harness.setActiveNodeId.mockReset();
  harness.projectReceived = [];
  harness.agentReceived = [];
});

describe('Cross-page workbench detail navigation (cold start, warm start & returnTo)', () => {
  test('cold start from Chat -> Project buffers target, mounts Workbench, consumes once, syncs node, and returns to Chat', () => {
    renderWorkspaceMain();
    expect(screen.queryByTestId('mock-kanban-board')).toBeNull();

    // First-ever jump from chat before KanbanDockPanel has mounted
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
          detail: {
            kind: 'project',
            id: 'task-management',
            nodeId: 'node-win',
            returnTo: { panel: 'chat', channelId: 'project:123', msgUid: 'msg-9' },
          },
        }),
      );
    });

    expect(harness.openKanban).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mock-kanban-board')).toBeTruthy();
    expect(screen.getByTestId('workbench-dock-panel').getAttribute('data-active-page')).toBe('projects');
    expect(screen.getByTestId('workbench-projects-board-section').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('workbench-team-board-section').getAttribute('data-active')).toBe('false');
    expect(harness.setActiveNodeId).toHaveBeenCalledWith('node-win');
    expect(harness.projectReceived).toHaveLength(1);
    expect(harness.projectReceived[0]).toMatchObject({
      kind: 'project',
      id: 'task-management',
      nodeId: 'node-win',
      returnTo: { panel: 'chat', channelId: 'project:123', msgUid: 'msg-9' },
      __replayed: true,
    });
    expect(harness.agentReceived).toHaveLength(0);
    expect(peekActiveWorkbenchReturnTo()).toEqual({
      panel: 'chat',
      channelId: 'project:123',
      msgUid: 'msg-9',
    });

    // Clicking ← 返回 dispatches workbench-detail-return -> returns to Chat and clears returnTo
    act(() => {
      expect(dispatchWorkbenchDetailReturn()).toBe(true);
    });
    expect(harness.openGroupChat).toHaveBeenCalledTimes(1);
    expect(peekActiveWorkbenchReturnTo()).toBeNull();
    expect(dispatchWorkbenchDetailReturn()).toBe(false);
  });

  test('cold start from Pokédex -> Agent delivers target once and returns to Pokédex', () => {
    renderWorkspaceMain();
    expect(screen.queryByTestId('mock-team-board')).toBeNull();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
          detail: {
            kind: 'agent',
            id: 'task-management-ae6060',
            nodeId: 'local',
            returnTo: { panel: 'pokedex-board' },
          },
        }),
      );
    });

    expect(harness.openKanban).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mock-team-board')).toBeTruthy();
    expect(screen.getByTestId('workbench-dock-panel').getAttribute('data-active-page')).toBe('team');
    expect(screen.getByTestId('workbench-team-board-section').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('workbench-projects-board-section').getAttribute('data-active')).toBe('false');
    expect(harness.agentReceived).toHaveLength(1);
    expect(harness.agentReceived[0]).toMatchObject({
      kind: 'agent',
      id: 'task-management-ae6060',
      nodeId: 'local',
      returnTo: { panel: 'pokedex-board' },
      __replayed: true,
    });
    expect(harness.projectReceived).toHaveLength(0);

    act(() => {
      expect(dispatchWorkbenchDetailReturn()).toBe(true);
    });
    expect(harness.openPokedexBoard).toHaveBeenCalledTimes(1);
  });

  test('warm start delivers directly once without double-replaying and supports React StrictMode cold start', () => {
    renderWorkspaceMain(true);

    // Cold start inside StrictMode still delivers exactly once
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
          detail: {
            kind: 'project',
            id: 'proj-strict',
            nodeId: 'local',
            returnTo: { panel: 'chat', channelId: 'main' },
          },
        }),
      );
    });
    expect(harness.projectReceived).toHaveLength(1);

    // Warm jump while Workbench is already mounted delivers directly once (no __replayed duplicate)
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
          detail: {
            kind: 'agent',
            id: 'agent-warm',
            nodeId: 'node-win',
            returnTo: { panel: 'pokedex-board' },
          },
        }),
      );
    });
    expect(harness.agentReceived).toHaveLength(1);
    expect(harness.agentReceived[0]?.__replayed).toBeUndefined();
    expect(harness.setActiveNodeId).toHaveBeenCalledWith('node-win');

    act(() => {
      expect(dispatchWorkbenchDetailReturn()).toBe(true);
    });
    expect(harness.openPokedexBoard).toHaveBeenCalledTimes(1);
  });

  test('manual 项目 | 人员 tab switch preserves each tab scrollTop and shared search query', () => {
    renderWorkspaceMain();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
          detail: { kind: 'project', id: 'proj-1', nodeId: 'local' },
        }),
      );
    });

    const projectsPane = screen.getByTestId('workbench-projects-board-section');
    const teamPane = screen.getByTestId('workbench-team-board-section');
    // v3.5.2: Remove `friday-gba-page-enter` ONLY from projects board pane (preventing fixed TaskDetailDrawer hijack) while keeping team pane transition intact.
    expect(projectsPane.className).not.toContain('friday-gba-page-enter');
    const searchInput = screen.getByTestId('workbench-search-input') as HTMLInputElement;

    fireEvent.change(searchInput, { target: { value: '卡咪龟' } });
    projectsPane.scrollTop = 240;
    fireEvent.scroll(projectsPane);

    // Switch to 人员 tab
    fireEvent.click(screen.getByTestId('workbench-tab-team'));
    expect(screen.getByTestId('workbench-dock-panel').getAttribute('data-active-page')).toBe('team');
    expect(teamPane.className).toContain('friday-gba-page-enter');
    expect(searchInput.value).toBe('卡咪龟');
    teamPane.scrollTop = 180;
    fireEvent.scroll(teamPane);

    // Switch back to 项目 tab -> restores 240px scrollTop
    fireEvent.click(screen.getByTestId('workbench-tab-projects'));
    expect(screen.getByTestId('workbench-dock-panel').getAttribute('data-active-page')).toBe('projects');
    expect(projectsPane.scrollTop).toBe(240);

    // Switch back to 人员 tab -> restores 180px scrollTop
    fireEvent.click(screen.getByTestId('workbench-tab-team'));
    expect(teamPane.scrollTop).toBe(180);
  });
});
