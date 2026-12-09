import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { PaletteOpsProvider } from '@/modules/command-palette';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';

const mockState = vi.hoisted(() => ({
  dockMountCount: 0,
  addPanelCalls: [] as Array<{ id: string; component: string; title?: string }>,
  setActiveCalls: [] as string[],
  openGroupChatCallback: null as null | (() => void),
  registeredWorkspaceActions: null as null | {
    openKanban: () => void;
    openTeamBoard?: () => void;
    openQuotaBoard?: () => void;
    openPokedexBoard?: () => void;
  },
}));

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
      { id: 'node-linux-offline', name: '小新 Linux', displayName: '小新 Linux', platform: 'linux', status: 'offline', isLocal: false },
    ],
    activeNodeId: 'node-linux-offline',
    activeNode: { id: 'node-linux-offline', name: '小新 Linux', displayName: '小新 Linux', platform: 'linux', status: 'offline', isLocal: false },
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(),
    getSelfPairingInfo: vi.fn(),
    createNode: vi.fn(),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    testNode: vi.fn(),
    getNodeLabel: (nodeId?: string | null) => (nodeId === 'node-linux-offline' ? '小新 Linux' : 'MacBook'),
    getNodePlatform: (nodeId?: string | null) => (nodeId === 'node-linux-offline' ? 'linux' : 'darwin'),
  }),
}));

vi.mock('@/modules/group-chat', () => ({
  GroupChatPanel: () => <div data-testid="mock-group-chat-panel" />,
  GroupChatToggleButton: ({ onOpen }: { onOpen?: () => void }) => (
    <button type="button" onClick={onOpen}>群聊</button>
  ),
  useGroupChatOptional: () => ({
    registerOpenGroupChatPanel: (cb: () => void) => {
      mockState.openGroupChatCallback = cb;
      return () => {
        if (mockState.openGroupChatCallback === cb) {
          mockState.openGroupChatCallback = null;
        }
      };
    },
  }),
}));

vi.mock('@/modules/tasks', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    KanbanBoard: () => <div data-testid="mock-kanban-board" />,
    useTasks: () => ({
      tasks: [],
      availableRepos: [],
      workbenchRoot: '',
      workbenchProjectId: null,
      selectedTaskId: null,
      setSelectedTaskId: vi.fn(),
      setFocusedTask: vi.fn(),
      getNodeSnapshot: () => ({
        tasks: [],
        availableRepos: [],
        workbenchRoot: '',
        workbenchProjectId: null,
        repoGitSummaries: {},
        isLoading: false,
        error: 'Node offline',
        isOffline: true,
      }),
      activeRepoDrawer: null,
      openRepoDrawer: vi.fn(),
      toggleRepoDrawer: vi.fn(),
      toggleRepoByName: vi.fn(),
      repoGitSummaries: {},
      isLoading: false,
      error: 'Node offline',
      refreshTasks: vi.fn(),
      createTask: vi.fn(),
      updateTask: vi.fn(),
      bindSession: vi.fn(),
      unbindSession: vi.fn(),
      deleteTask: vi.fn(),
      workspaceActions: {
        openKanban: vi.fn(),
        openTeamBoard: vi.fn(),
        openQuotaBoard: vi.fn(),
        openPokedexBoard: vi.fn(),
        openTaskFile: vi.fn(),
        openTaskSession: vi.fn(),
        launchTaskTerminal: vi.fn(),
      },
      registerWorkspaceActions: (actions: NonNullable<typeof mockState.registeredWorkspaceActions>) => {
        mockState.registeredWorkspaceActions = actions;
        return () => {
          mockState.registeredWorkspaceActions = null;
        };
      },
    }),
  };
});

vi.mock('@/modules/agents', () => ({
  TeamBoard: () => <div data-testid="mock-team-board" />,
  PokedexPanel: () => <div data-testid="mock-pokedex-panel" />,
}));

vi.mock('@/modules/sidebar', () => ({
  QuotaBoardPanel: () => <div data-testid="mock-quota-board" />,
}));

vi.mock('@/modules/code-editor', () => ({
  CodeEditor: () => <div data-testid="mock-code-editor" />,
}));

vi.mock('dockview-react', () => ({
  themeDracula: {},
  themeLight: {},
  DockviewReact: ({
    onReady,
    watermarkComponent: Watermark,
  }: {
    onReady?: (event: { api: unknown }) => void;
    watermarkComponent?: React.ComponentType<Record<string, unknown>>;
  }) => {
    useEffect(() => {
      mockState.dockMountCount += 1;
      const panels = new Map<string, { id: string; api: { component: string; setActive: () => void } }>();
      const api = {
        groups: [],
        activeGroup: undefined,
        get panels() {
          return Array.from(panels.values());
        },
        getPanel: (id: string) => panels.get(id),
        addPanel: (options: { id: string; component: string; title?: string }) => {
          mockState.addPanelCalls.push({
            id: options.id,
            component: options.component,
            title: options.title,
          });
          const panel = {
            id: options.id,
            api: {
              component: options.component,
              setActive: () => {
                mockState.setActiveCalls.push(options.id);
              },
            },
          };
          panels.set(options.id, panel);
          return panel;
        },
        onDidRemovePanel: () => ({ dispose: vi.fn() }),
        onDidActivePanelChange: () => ({ dispose: vi.fn() }),
      };
      onReady?.({ api });
    }, [onReady]);

    return (
      <div data-testid="mock-dockview-react">
        {Watermark ? <Watermark /> : null}
      </div>
    );
  },
}));

beforeEach(() => {
  mockState.dockMountCount = 0;
  mockState.addPanelCalls = [];
  mockState.setActiveCalls = [];
  mockState.openGroupChatCallback = null;
  mockState.registeredWorkspaceActions = null;
});

afterEach(() => {
  cleanup();
});

test('WorkspaceMain keeps DockviewReact mounted when selectedProject and workbenchProjectId are null (even while isLoading=true) and opens global boards/chat', async () => {
  const baseProps = {
    projects: [],
    selectedProject: null,
    selectedSession: null,
    isMobile: false,
    onMenuClick: vi.fn(),
    onShowSettings: vi.fn(),
    newSessionTrigger: 0,
    sessionSelectTrigger: 0,
    onProjectSelect: vi.fn(),
    onProjectsRefresh: vi.fn(),
    onRenameSession: vi.fn(async () => true),
  };

  const { rerender } = render(
    <PaletteOpsProvider>
      <WorkspaceMain {...baseProps} isLoading={true} />
    </PaletteOpsProvider>,
  );

  // Dockview canvas and FRIDAY home watermark remain mounted during offline/loading states
  expect(screen.getByTestId('mock-dockview-react')).toBeTruthy();
  expect(screen.getByTestId('friday-home-watermark')).toBeTruthy();
  expect(screen.getByTestId('friday-home-status').textContent).toContain('MAC ONLINE');

  await waitFor(() => {
    expect(mockState.openGroupChatCallback).not.toBeNull();
    expect(mockState.registeredWorkspaceActions).not.toBeNull();
  });

  // Clicking global boards / chat opens panels immediately even with no selectedProject or workbenchProjectId
  act(() => {
    mockState.openGroupChatCallback?.();
    mockState.registeredWorkspaceActions?.openKanban();
    mockState.registeredWorkspaceActions?.openTeamBoard?.();
    mockState.registeredWorkspaceActions?.openQuotaBoard?.();
    mockState.registeredWorkspaceActions?.openPokedexBoard?.();
  });

  expect(mockState.addPanelCalls.map((call) => [call.id, call.component])).toEqual([
    ['group-chat', 'groupChat'],
    ['kanban', 'kanban'],
    ['team-board', 'team-board'],
    ['quota-board', 'quota-board'],
    ['pokedex-board', 'pokedex-board'],
  ]);

  // Watermark entry buttons focus existing panels without error
  fireEvent.click(screen.getByTestId('home-entry-chat'));
  fireEvent.click(screen.getByTestId('home-entry-projects'));
  expect(mockState.setActiveCalls).toEqual(['group-chat', 'kanban']);

  // Transitioning isLoading true -> false must NOT remount DockviewReact
  rerender(
    <PaletteOpsProvider>
      <WorkspaceMain {...baseProps} isLoading={false} />
    </PaletteOpsProvider>,
  );

  expect(mockState.dockMountCount).toBe(1);
  expect(screen.getByTestId('mock-dockview-react')).toBeTruthy();
});
