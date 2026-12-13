import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type {
  IDockviewHeaderActionsProps,
  IDockviewPanelHeaderProps,
  IWatermarkPanelProps,
} from 'dockview-react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { PaletteOpsProvider } from '@/modules/command-palette';
import {
  DockActionsProvider,
  DockHeaderActions,
  DockWatermark,
  getQuickJumpShortcutLabel,
  PokedexBoardDockTab,
  QuotaBoardDockTab,
} from '@/modules/project-workspace/WorkspaceDockPanels';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { Project, WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

const TASK_ALPHA: WorkbenchTask = {
  id: 'task-alpha',
  title: 'ADAS 开发',
  status: 'in_progress',
  priority: 'high',
  repos: ['adas-repo'],
  sessions: [{ provider: 'agy', id: 'sess-alpha', label: '主对话' }],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  checklist: { done: 0, total: 0 },
  taskDir: '/Users/dev/workbench/tasks/task-alpha',
  readmePath: '/Users/dev/workbench/tasks/task-alpha/README.md',
  files: [],
};

const TASK_BETA: WorkbenchTask = {
  id: 'task-beta',
  title: '任务管理系统',
  status: 'in_progress',
  priority: 'medium',
  repos: ['claudecodeui'],
  sessions: [{ provider: 'codex', id: 'sess-beta', label: '前端改造' }],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  checklist: { done: 0, total: 0 },
  taskDir: '/Users/dev/workbench/tasks/task-beta',
  readmePath: '/Users/dev/workbench/tasks/task-beta/README.md',
  files: [],
};

const harness = vi.hoisted(() => ({
  registeredWorkspaceActions: null as null | {
    openKanban: () => void;
    openQuotaBoard?: () => void;
    openPokedexBoard?: () => void;
    openNewTerminal?: () => void;
    openTaskFile: (filePath: string, nodeId?: string) => void;
    openTaskSession: (
      binding: { provider: 'agy' | 'codex' | 'claude' | 'cursor'; id: string; label?: string },
      preferredRepo?: string,
      taskId?: string,
      nodeId?: string,
    ) => void;
    launchTaskTerminal: (options: {
      taskId: string;
      repoName?: string;
      provider?: 'agy' | 'codex' | 'claude' | 'cursor';
      isPlainShell?: boolean;
      nodeId?: string;
      agentId?: string;
      cwd?: string;
      label?: string;
    }) => void;
  },
  openGroupChatCallback: null as null | (() => void),
  nodes: [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
  ] as WorkbenchNodeInfo[],
  mockAgentsUpdate: vi.fn(async (..._args: unknown[]) => new Response(JSON.stringify({ ok: true }), { status: 200 })),
  dockApi: null as null | {
    addPanel: (item: { id: string; component: string; title: string; params?: Record<string, unknown> }) => void;
    removePanel: (id: string) => void;
    panels: Array<{
      id: string;
      component: string;
      title?: string;
      params?: Record<string, unknown>;
      api?: { close: () => void };
    }>;
  },
  killSpiesByTerminalId: new Map<string, ReturnType<typeof vi.fn>>(),
  lastOnSessionIdentified: null as null | ((sessionId: string, provider: string) => void),
  activeNodeId: 'local',
  activeNodeListeners: new Set<(nextId: string) => void>(),
  setActiveNodeIdSpy: vi.fn((nextId: string) => {
    harness.activeNodeId = nextId;
    for (const listener of harness.activeNodeListeners) {
      listener(nextId);
    }
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const actualApi = actual.api as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...actualApi,
      agents: {
        ...(actualApi.agents as Record<string, unknown>),
        update: (...args: unknown[]) => harness.mockAgentsUpdate(...args),
      },
    },
  };
});

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    GroupChatPanel: () => <div data-testid="mock-group-chat-panel">聊天室</div>,
    GroupChatToggleButton: () => null,
    useGroupChatOptional: () => ({
      setPanelActive: vi.fn(),
      registerOpenGroupChatPanel: (fn: () => void) => {
        harness.openGroupChatCallback = fn;
        return () => {
          harness.openGroupChatCallback = null;
        };
      },
    }),
  };
});

vi.mock('@/modules/agents', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    PokedexPanel: () => <div data-testid="mock-pokedex-panel">精灵图鉴</div>,
    TeamBoard: ({
      embedded,
      externalSearchQuery,
      externalSelectedNodeIds,
    }: {
      embedded?: boolean;
      externalSearchQuery?: string;
      externalSelectedNodeIds?: string[];
    } = {}) => (
      <div
        data-testid="mock-team-board"
        data-embedded={embedded ? 'true' : 'false'}
        data-search={externalSearchQuery ?? ''}
        data-nodes={(externalSelectedNodeIds ?? []).join(',')}
      >
        团队看板
      </div>
    ),
  };
});

vi.mock('@/modules/nodes/NodesContext', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => {
    const [activeNodeId, setLocalActiveNodeId] = useState(() => harness.activeNodeId);
    useEffect(() => {
      const listener = (nextId: string) => setLocalActiveNodeId(nextId);
      harness.activeNodeListeners.add(listener);
      return () => {
        harness.activeNodeListeners.delete(listener);
      };
    }, []);
    const activeNode =
      harness.nodes.find((node) => node.id === activeNodeId)
      ?? harness.nodes[0]
      ?? { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true };
    const onlineNodes = harness.nodes.filter((node) => node.isLocal || node.status === 'online');
    return {
      selfPeerId: 'local',
      nodes: harness.nodes,
      onlineNodes,
      activeNodeId,
      activeNode,
      setActiveNodeId: harness.setActiveNodeIdSpy,
      isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === 'local',
      isNodeOffline: (nodeId?: string | null) => {
        if (!nodeId || nodeId === 'local') return false;
        const matched = harness.nodes.find((node) => node.id === nodeId);
        return Boolean(matched && !matched.isLocal && matched.status !== 'online');
      },
      isLoading: false,
      refreshNodes: vi.fn(),
      getSelfPairingInfo: vi.fn(),
      createNode: vi.fn(),
      updateNode: vi.fn(),
      deleteNode: vi.fn(),
      testNode: vi.fn(),
      getNodeLabel: () => activeNode.displayName || activeNode.name || 'MacBook',
    };
  },
}));

vi.mock('@/modules/tasks/KanbanBoard', () => ({
  default: ({
    embedded,
    externalSearchQuery,
    externalSelectedNodeIds,
  }: {
    embedded?: boolean;
    externalSearchQuery?: string;
    externalSelectedNodeIds?: string[];
  } = {}) => (
    <div
      data-testid="mock-kanban-board"
      data-embedded={embedded ? 'true' : 'false'}
      data-search={externalSearchQuery ?? ''}
      data-nodes={(externalSelectedNodeIds ?? []).join(',')}
    >
      任务看板
    </div>
  ),
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => ({
    tasks: [TASK_ALPHA, TASK_BETA],
    localFridayTask: null,
    activeNodeId: 'local',
    focusedNodeId: 'local',
    availableRepos: [
      { name: 'adas-repo', path: '/Users/dev/workbench/adas-repo', projectId: 'p-adas' },
      { name: 'claudecodeui', path: '/Users/dev/workbench/claudecodeui', projectId: 'p-ui' },
    ],
    workbenchRoot: '/Users/dev/workbench',
    workbenchProjectId: 'mac-wb',
    selectedTaskId: 'task-alpha',
    setSelectedTaskId: vi.fn(),
    setFocusedTask: vi.fn(),
    getNodeSnapshot: (nodeId?: string) => (
      nodeId === 'win-1'
        ? {
            tasks: [],
            availableRepos: [],
            workbenchRoot: 'D:/workbench',
            workbenchProjectId: 'win-wb',
            repoGitSummaries: {},
            isLoading: false,
            error: null,
            isOffline: false,
          }
        : {
            tasks: [TASK_ALPHA, TASK_BETA],
            availableRepos: [
              { name: 'adas-repo', path: '/Users/dev/workbench/adas-repo', projectId: 'p-adas' },
              { name: 'claudecodeui', path: '/Users/dev/workbench/claudecodeui', projectId: 'p-ui' },
            ],
            workbenchRoot: '/Users/dev/workbench',
            workbenchProjectId: 'mac-wb',
            repoGitSummaries: {
              'adas-repo': { branch: 'main', added: 2, modified: 1, deleted: 0, total: 3 },
              claudecodeui: { branch: 'main', added: 0, modified: 5, deleted: 0, total: 5 },
            },
            isLoading: false,
            error: null,
            isOffline: false,
          }
    ),
    activeRepoDrawer: null,
    openRepoDrawer: vi.fn(),
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {
      'adas-repo': { branch: 'main', added: 2, modified: 1, deleted: 0, total: 3 },
      claudecodeui: { branch: 'main', added: 0, modified: 5, deleted: 0, total: 5 },
    },
    isLoading: false,
    error: null,
    refreshTasks: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(),
    renameSession: vi.fn(),
    deleteTask: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
      syncSessionTabTitle: vi.fn(),
    },
    registerWorkspaceActions: (actions: typeof harness.registeredWorkspaceActions) => {
      harness.registeredWorkspaceActions = actions;
      return () => {
        harness.registeredWorkspaceActions = null;
      };
    },
  }),
}));

vi.mock('@/modules/project-workspace/WorkspaceErrorBoundary', () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/modules/code-editor', () => ({
  FileReadOnlyViewer: () => <div data-testid="editor" />,
}));

vi.mock('@/modules/project-workspace/WorkspaceTerminal', () => {
  function MockWorkspaceTerminal({
    project,
    session,
    isActive,
    initialTerminalId,
    nodeId,
    isPlainShell,
    onSessionIdentified,
    onRegisterKill,
  }: {
    project: Project;
    session?: { id: string } | null;
    isActive?: boolean;
    initialTerminalId?: string;
    nodeId?: string;
    isPlainShell?: boolean;
    onSessionIdentified?: (sessionId: string, provider: string) => void;
    onRegisterKill?: (kill: () => void) => () => void;
  }) {
    harness.lastOnSessionIdentified = onSessionIdentified ?? null;
    useEffect(() => {
      if (!onRegisterKill) return undefined;
      const key = isPlainShell
        ? (nodeId && nodeId !== 'local' ? `plain:${nodeId}` : 'plain')
        : (session?.id || initialTerminalId || 'unknown');
      const spy = vi.fn();
      harness.killSpiesByTerminalId.set(key, spy);
      return onRegisterKill(spy);
    }, [initialTerminalId, isPlainShell, nodeId, onRegisterKill, session?.id]);
    return (
      <div
        data-testid="mock-terminal"
        data-node-id={nodeId ?? 'local'}
        data-terminal-id={initialTerminalId ?? ''}
        data-project-path={project.fullPath || project.path}
        data-active={isActive ? 'true' : 'false'}
      >
        {project.displayName}
      </div>
    );
  }
  return { default: MockWorkspaceTerminal };
});

vi.mock('dockview-react', () => {
  type PanelItem = {
    id: string;
    component: string;
    title: string;
    params?: Record<string, unknown>;
    api?: {
      id: string;
      component: string;
      isActive: boolean;
      isVisible: boolean;
      isGroupActive: boolean;
      setActive: ReturnType<typeof vi.fn>;
      setTitle: ReturnType<typeof vi.fn>;
      close: () => void;
      updateParameters: ReturnType<typeof vi.fn>;
      onDidActiveChange: () => { dispose: () => void };
      onDidVisibilityChange: () => { dispose: () => void };
    };
  };

  function MockDockview({
    components,
    watermarkComponent: WatermarkComponent,
    onReady,
  }: {
    components: Record<string, (props: Record<string, unknown>) => ReactNode>;
    watermarkComponent?: (props: IWatermarkPanelProps) => ReactNode;
    onReady: (event: { api: Record<string, unknown> }) => void;
  }) {
    const [panels, setPanels] = useState<PanelItem[]>([]);
    useEffect(() => {
      const currentPanels: PanelItem[] = [];
      const removeListeners = new Set<(panel: PanelItem) => void>();
      const activePanelListeners = new Set<(event: { panel?: PanelItem }) => void>();
      const removePanelById = (id: string) => {
        const index = currentPanels.findIndex((panel) => panel.id === id);
        if (index < 0) return;
        const [removed] = currentPanels.splice(index, 1);
        setPanels([...currentPanels]);
        removeListeners.forEach((listener) => listener(removed));
        const nextActive = currentPanels[currentPanels.length - 1];
        activePanelListeners.forEach((listener) => listener({ panel: nextActive }));
      };
      const dockApi = {
        get groups() {
          return [{ id: 'g1', api: { isMaximized: () => false } }];
        },
        get activeGroup() {
          return { id: 'g1', api: { isMaximized: () => false } };
        },
        get panels() {
          return currentPanels;
        },
        getPanel: (id: string) => currentPanels.find((panel) => panel.id === id),
        addPanel: (item: PanelItem) => {
          const panel: PanelItem = {
            ...item,
            api: {
              id: item.id,
              component: item.component,
              isActive: true,
              isVisible: true,
              isGroupActive: true,
              setActive: vi.fn(),
              setTitle: vi.fn(),
              close: () => removePanelById(item.id),
              updateParameters: vi.fn((nextParams: Record<string, unknown>) => {
                panel.params = { ...(panel.params ?? {}), ...nextParams };
                setPanels([...currentPanels]);
              }),
              onDidActiveChange: () => ({ dispose: () => undefined }),
              onDidVisibilityChange: () => ({ dispose: () => undefined }),
            },
          };
          currentPanels.push(panel);
          setPanels([...currentPanels]);
          return panel;
        },
        removePanel: removePanelById,
        onDidRemovePanel: (listener: (panel: PanelItem) => void) => {
          removeListeners.add(listener);
          return { dispose: () => removeListeners.delete(listener) };
        },
        onDidActivePanelChange: (listener: (event: { panel?: PanelItem }) => void) => {
          activePanelListeners.add(listener);
          return { dispose: () => activePanelListeners.delete(listener) };
        },
        onDidMaximizedGroupChange: () => ({ dispose: () => undefined }),
      };
      harness.dockApi = dockApi;
      onReady({ api: dockApi });
    }, [onReady]);

    return (
      <div data-testid="mock-dockview">
        {panels.length === 0 && WatermarkComponent ? (
          <WatermarkComponent
            containerApi={{} as IWatermarkPanelProps['containerApi']}
          />
        ) : null}
        {panels.map((panel) => {
          const Component = components[panel.component];
          return Component ? (
            <div key={panel.id} data-testid={`dock-panel-${panel.component}-${panel.id}`}>
              <Component
                api={panel.api}
                containerApi={{
                  hasMaximizedGroup: () => false,
                  onDidMaximizedGroupChange: () => ({ dispose: () => undefined }),
                }}
                params={panel.params ?? {}}
              />
            </div>
          ) : null;
        })}
      </div>
    );
  }

  return {
    DockviewReact: MockDockview,
    themeDracula: {},
    themeLight: {},
  };
});

const MAC_PROJECT: Project = {
  projectId: 'mac-wb',
  path: '/Users/dev/workbench',
  fullPath: '/Users/dev/workbench',
  displayName: 'workbench',
};

beforeEach(() => {
  setCurrentSelfPeerId('local');
});

afterEach(() => {
  setCurrentSelfPeerId('');
  harness.registeredWorkspaceActions = null;
  harness.openGroupChatCallback = null;
  harness.dockApi = null;
  harness.nodes = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
  ];
  harness.killSpiesByTerminalId.clear();
  harness.activeNodeId = 'local';
  harness.activeNodeListeners.clear();
  harness.setActiveNodeIdSpy.mockClear();
});

test('shows FRIDAY pixel home watermark on fresh load, omits legacy WorkspaceTaskContextBar on agent terminals, and keeps shell-node-toolbar on plain shell terminals', () => {
  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[MAC_PROJECT]}
        selectedProject={MAC_PROJECT}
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
    </PaletteOpsProvider>,
  );

  // 1. Fresh load defaults to the v3.4.4 Lakeside Home stage (0 open tabs, frameless silver logo).
  const home = screen.getByTestId('friday-home-watermark');
  expect(home).toBeTruthy();
  expect(screen.queryByTestId('mock-kanban-board')).toBeNull();
  expect(screen.queryByTestId('workspace-task-context-bar')).toBeNull();
  expect(within(home).getByTestId('lakeside-home-canvas')).toBeTruthy();
  const logoSvg = within(home).getByRole('img', { name: 'FRIDAY' });
  expect(logoSvg.getAttribute('viewBox')).toBe('0 0 186 59');
  expect(logoSvg.getAttribute('shape-rendering')).toBe('crispEdges');
  expect(logoSvg.getAttribute('data-variant')).toBe('silver');
  expect(logoSvg.innerHTML).toContain('#9aa4c2');
  expect(within(home).queryByTestId('friday-home-sprite-backdrop')).toBeNull();

  // 1b. Opening unified Workbench via workspaceActions has NO global WorkspaceTaskContextBar.
  act(() => {
    harness.registeredWorkspaceActions?.openKanban?.();
  });
  expect(screen.getByTestId('mock-kanban-board')).toBeTruthy();
  expect(screen.queryByTestId('workspace-task-context-bar')).toBeNull();

  // 2. Opening Group Chat tab also has NO WorkspaceTaskContextBar.
  act(() => {
    harness.openGroupChatCallback?.();
  });
  expect(screen.getByTestId('mock-group-chat-panel')).toBeTruthy();
  expect(screen.queryByTestId('workspace-task-context-bar')).toBeNull();

  // 3. Opening two different agent terminals mounts cleanly inside CompanionTerminalDockHost (zero Dockview terminal tabs, NO legacy context bar).
  act(() => {
    harness.registeredWorkspaceActions?.openTaskSession(
      { provider: 'agy', id: 'sess-alpha', label: '主对话' },
      'adas-repo',
      'task-alpha',
      'local',
    );
    harness.registeredWorkspaceActions?.openTaskSession(
      { provider: 'codex', id: 'sess-beta', label: '前端改造' },
      'claudecodeui',
      'task-beta',
      'local',
    );
  });

  expect((harness.dockApi?.panels ?? []).filter((p) => p.component === 'terminal')).toHaveLength(0);
  const companionDock = screen.getByTestId('companion-terminal-dock');
  expect(companionDock.getAttribute('data-open')).toBe('true');
  expect(within(companionDock).queryByTestId('workspace-task-context-bar')).toBeNull();
  expect(within(companionDock).queryByTestId('shell-node-toolbar')).toBeNull();
  expect(within(companionDock).getAllByTestId('mock-terminal')).toHaveLength(2);
  expect(within(companionDock).getByTestId('companion-terminal-tabs').textContent).toContain('主对话');
  expect(within(companionDock).getByTestId('companion-terminal-tabs').textContent).toContain('前端改造');

  // 4. Plain shell TerminalDockPanel (direct unit test) renders NO context bar and DOES render shell-node-toolbar.
  act(() => {
    harness.dockApi?.addPanel({
      id: 'terminal:plain-shell',
      component: 'terminal',
      title: 'Shell · workbench',
      params: {
        kind: 'terminal',
        project: MAC_PROJECT,
        session: null,
        newSessionTrigger: 1,
        terminalId: 'plain-shell',
        nodeId: 'local',
        isPlainShell: true,
      },
    });
  });

  const plainPanel = screen.getByTestId('dock-panel-terminal-terminal:plain-shell');
  expect(within(plainPanel).queryByTestId('workspace-task-context-bar')).toBeNull();
  expect(within(plainPanel).getByTestId('shell-node-toolbar')).toBeTruthy();
});

test('DockHeaderActions declutters single-pane views (no +, dynamic maximize only when split/maximized, 0 buttons on single-pane Chat & Kanban)', () => {
  const openNewTerminal = vi.fn();
  const groupListeners = new Set<() => void>();
  const groups: Array<{ id: string }> = [{ id: 'group-1' }];
  const mockContainerApi = {
    get groups() {
      return groups;
    },
    onDidMaximizedGroupChange: () => ({ dispose: () => undefined }),
    onDidAddGroup: (cb: () => void) => {
      groupListeners.add(cb);
      return { dispose: () => groupListeners.delete(cb) };
    },
    onDidRemoveGroup: (cb: () => void) => {
      groupListeners.add(cb);
      return { dispose: () => groupListeners.delete(cb) };
    },
  };
  const mockGroup = {
    id: 'group-1',
    api: {
      isMaximized: () => false,
      maximize: vi.fn(),
      exitMaximized: vi.fn(),
    },
  };

  // 1. Single-pane terminal: only split right + split down (no +, no maximize).
  const { rerender } = render(
    <DockActionsProvider value={{ openKanban: vi.fn(), openGroupChat: vi.fn(), openNewTerminal }}>
      <DockHeaderActions
        {...({
          activePanel: { id: 'term-1', api: { component: 'terminal' } },
          containerApi: mockContainerApi,
          group: mockGroup,
        } as unknown as IDockviewHeaderActionsProps)}
      />
    </DockActionsProvider>,
  );

  expect(screen.queryByRole('button', { name: '打开任务看板' })).toBeNull();
  expect(screen.queryByRole('button', { name: '新建终端' })).toBeNull();
  expect(screen.queryByRole('button', { name: '最大化当前分屏' })).toBeNull();
  expect(screen.getByRole('button', { name: '向右分屏' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '向下分屏' })).toBeTruthy();
  expect(screen.getAllByRole('button').length).toBe(2);

  // 2. Single-pane groupChat: completely empty (0 buttons).
  rerender(
    <DockActionsProvider value={{ openKanban: vi.fn(), openGroupChat: vi.fn(), openNewTerminal }}>
      <DockHeaderActions
        {...({
          activePanel: { id: 'group-chat', api: { component: 'groupChat' } },
          containerApi: mockContainerApi,
          group: mockGroup,
        } as unknown as IDockviewHeaderActionsProps)}
      />
    </DockActionsProvider>,
  );
  expect(screen.queryAllByRole('button').length).toBe(0);

  // 3. Single-pane kanban: completely empty (0 buttons).
  rerender(
    <DockActionsProvider value={{ openKanban: vi.fn(), openGroupChat: vi.fn(), openNewTerminal }}>
      <DockHeaderActions
        {...({
          activePanel: { id: 'kanban', api: { component: 'kanban' } },
          containerApi: mockContainerApi,
          group: mockGroup,
        } as unknown as IDockviewHeaderActionsProps)}
      />
    </DockActionsProvider>,
  );
  expect(screen.queryAllByRole('button').length).toBe(0);

  // 4. Multi-pane split (groups.length === 2): Maximize button appears dynamically via onDidAddGroup!
  act(() => {
    groups.push({ id: 'group-2' });
    groupListeners.forEach((cb) => cb());
  });
  expect(screen.getByRole('button', { name: '最大化当前分屏' })).toBeTruthy();
  expect(screen.getAllByRole('button').length).toBe(1);

  // 5. Returning to single pane removes Maximize dynamically via onDidRemoveGroup!
  act(() => {
    groups.pop();
    groupListeners.forEach((cb) => cb());
  });
  expect(screen.queryByRole('button', { name: '最大化当前分屏' })).toBeNull();
});

test('Ctrl+` shortcut opens a fresh terminal panel globally in WorkspaceMain', () => {
  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[MAC_PROJECT]}
        selectedProject={MAC_PROJECT}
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
    </PaletteOpsProvider>,
  );

  expect(screen.queryByTestId('mock-terminal')).toBeNull();
  const keyEvent = new KeyboardEvent('keydown', {
    key: '`',
    code: 'Backquote',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    window.dispatchEvent(keyEvent);
  });
  expect(keyEvent.defaultPrevented).toBe(true);
  expect(screen.getByTestId('mock-terminal')).toBeTruthy();
});

test('Agent session terminal tab detaches without killing PTY on close while plain shell tab kills PTY on close', () => {
  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[MAC_PROJECT]}
        selectedProject={MAC_PROJECT}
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
    </PaletteOpsProvider>,
  );

  // 1. Open two Agent session terminals + one plain shell terminal in CompanionTerminalDockHost.
  act(() => {
    harness.registeredWorkspaceActions?.openTaskSession(
      { provider: 'agy', id: 'sess-alpha', label: '主对话' },
      'adas-repo',
      'task-alpha',
      'local',
    );
    harness.registeredWorkspaceActions?.openTaskSession(
      { provider: 'codex', id: 'sess-beta', label: '前端改造' },
      'claudecodeui',
      'task-beta',
      'local',
    );
    harness.registeredWorkspaceActions?.openNewTerminal?.();
  });

  expect((harness.dockApi?.panels ?? []).filter((p) => p.component === 'terminal')).toHaveLength(0);
  const alphaKill = harness.killSpiesByTerminalId.get('sess-alpha');
  const betaKill = harness.killSpiesByTerminalId.get('sess-beta');
  const plainKill = harness.killSpiesByTerminalId.get('plain');
  expect(alphaKill).toBeTruthy();
  expect(betaKill).toBeTruthy();
  expect(plainKill).toBeTruthy();

  // 2. Closing Agent session tab alpha via `×` detaches cleanly WITHOUT calling killPanel!
  fireEvent.click(screen.getByRole('button', { name: '断开预览 主对话' }));
  expect(alphaKill).toHaveBeenCalledTimes(0);

  // 3. Closing plain shell tab via `×` opens confirm dialog and DOES call killPanel upon confirmation!
  fireEvent.click(screen.getByRole('button', { name: /^关闭 Shell/ }));
  expect(plainKill).toHaveBeenCalledTimes(0);
  fireEvent.click(screen.getByRole('button', { name: '结束进程' }));
  expect(plainKill).toHaveBeenCalledTimes(1);

  // 4. Agent tab beta renders no legacy stop-process context bar and detaches cleanly without killing PTY on close.
  const companionDock = screen.getByTestId('companion-terminal-dock');
  expect(within(companionDock).queryByTestId('workspace-task-context-bar')).toBeNull();
  expect(within(companionDock).queryByTestId('context-bar-stop-process-button')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '断开预览 前端改造' }));
  expect(betaKill).toHaveBeenCalledTimes(0);
  expect(screen.queryByRole('button', { name: '断开预览 前端改造' })).toBeNull();
});

test('WorkspaceMain launchTaskTerminal with agentId/cwd/label binds real sessionId back to api.agents.update and emits friday:agents-changed', async () => {
  harness.mockAgentsUpdate.mockClear();
  harness.lastOnSessionIdentified = null;
  const changedListener = vi.fn();
  window.addEventListener('friday:agents-changed', changedListener);

  try {
    render(
      <PaletteOpsProvider>
        <WorkspaceMain
          projects={[MAC_PROJECT]}
          selectedProject={MAC_PROJECT}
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
      </PaletteOpsProvider>,
    );

    act(() => {
      harness.registeredWorkspaceActions?.launchTaskTerminal({
        taskId: 'agent-new-1',
        provider: 'codex',
        nodeId: 'local',
        agentId: 'agent-new-1',
        cwd: '/Users/dev/workbench/agents/agent-new-1',
        label: '新同学小蓝',
      });
    });

    expect((harness.dockApi?.panels ?? []).filter((p) => p.component === 'terminal')).toHaveLength(0);
    const mockTerm = screen.getByTestId('mock-terminal');
    expect(mockTerm.getAttribute('data-project-path')).toBe('/Users/dev/workbench/agents/agent-new-1');
    expect(screen.getByTestId('companion-terminal-tabs').textContent).toContain('新同学小蓝');
    expect(harness.lastOnSessionIdentified).toBeTruthy();

    // Simulate CLI reporting real sessionId -> calls api.agents.update and fires friday:agents-changed!
    await act(async () => {
      harness.lastOnSessionIdentified?.('real-sess-999', 'codex');
      await Promise.resolve();
    });

    expect(harness.mockAgentsUpdate).toHaveBeenCalledTimes(1);
    expect(harness.mockAgentsUpdate).toHaveBeenCalledWith(
      'agent-new-1',
      {
        sessionId: 'real-sess-999',
        provider: 'codex',
        launchCwd: '/Users/dev/workbench/agents/agent-new-1',
      },
      undefined,
    );
    expect(changedListener).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener('friday:agents-changed', changedListener);
  }
});

test('FRIDAY pixel home watermark renders dynamic online nodes and navigates to Chat, Team, and Projects via its 3 buttons', () => {
  harness.nodes = [
    { id: 'local', name: 'MacBook Air', displayName: '测试用户的MacBook Air', status: 'online', isLocal: true },
    { id: 'win-1', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false },
  ];

  const activePanelEvents: string[] = [];
  const handleActivePanel = (event: Event) => {
    const comp = (event as CustomEvent<{ component?: string }>).detail?.component;
    if (comp) activePanelEvents.push(comp);
  };
  window.addEventListener('workbench:active-dock-panel', handleActivePanel);

  try {
    render(
      <PaletteOpsProvider>
        <WorkspaceMain
          projects={[MAC_PROJECT]}
          selectedProject={MAC_PROJECT}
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
      </PaletteOpsProvider>,
    );

    const home = screen.getByTestId('friday-home-watermark');
    expect(within(home).getByTestId('lakeside-home-canvas')).toBeTruthy();
    const logoSvg = within(home).getByRole('img', { name: 'FRIDAY' });
    expect(logoSvg.getAttribute('data-variant')).toBe('silver');
    expect(within(home).queryByTestId('friday-home-sprite-backdrop')).toBeNull();
    expect(screen.getByTestId('friday-home-status').textContent).toContain('MAC · WIN');
    expect(screen.getByTestId('friday-home-shortcuts').textContent).toContain('命令面板');
    expect(screen.getByTestId('friday-home-shortcuts').textContent).toContain(getQuickJumpShortcutLabel());
    expect(getQuickJumpShortcutLabel('MacIntel')).toBe('⌘K');
    expect(getQuickJumpShortcutLabel('Win32')).toBe('Ctrl+K');
    expect(getQuickJumpShortcutLabel('Linux x86_64')).toBe('Ctrl+K');
    expect(activePanelEvents).toContain('home');

    // v3.4.4 Lakeside Home shows the 2-row riveted GBA menu (`最近项目` + `查看未读`).
    expect(within(home).getByTestId('lakeside-home-menu-recent')).toBeTruthy();
    expect(within(home).getByTestId('lakeside-home-menu-unread')).toBeTruthy();

    // 1. Opening Group Chat via callback mounts panel cleanly.
    act(() => {
      harness.openGroupChatCallback?.();
    });
    expect(screen.getByTestId('mock-group-chat-panel')).toBeTruthy();

    // Closing the only tab returns to the FRIDAY pixel home screen and notifies `home`.
    act(() => {
      harness.dockApi?.panels[0]?.api?.close();
    });
    expect(screen.getByTestId('friday-home-watermark')).toBeTruthy();
    expect(activePanelEvents[activePanelEvents.length - 1]).toBe('home');

    // 2. Opening Workbench via workspaceActions mounts single-page unified 工作台 panel.
    act(() => {
      harness.registeredWorkspaceActions?.openKanban?.();
    });
    expect(screen.queryByTestId('workbench-view-switcher')).toBeNull();
    expect(screen.getByTestId('workbench-filter-bar')).toBeTruthy();
    expect(screen.getByTestId('workbench-dock-panel')).toBeTruthy();
    expect(screen.getByTestId('mock-kanban-board').getAttribute('data-embedded')).toBe('true');
    expect(screen.getByTestId('mock-team-board').getAttribute('data-embedded')).toBe('true');
    expect(harness.dockApi?.panels.length).toBe(1);
    expect(harness.dockApi?.panels[0]?.id).toBe('kanban');
    expect(harness.dockApi?.panels[0]?.title).toBe('工作台');

    // Unified top bar: single-select soft borderless node pill switcher (no "全部" multi-select button) + unified search forwards to BOTH boards.
    expect(screen.queryByTestId('workbench-node-filter-all')).toBeNull();
    const nodeTabList = screen.getByTestId('workbench-node-tabs');
    expect(nodeTabList.getAttribute('role')).toBe('tablist');
    const localTab = screen.getByTestId('workbench-node-filter-local');
    const winTab = screen.getByTestId('workbench-node-filter-win-1');
    expect(localTab.getAttribute('role')).toBe('tab');
    expect(winTab.getAttribute('role')).toBe('tab');
    expect(localTab.querySelector('[data-pixel-icon="pokeball"]')).toBeNull();
    expect(localTab.querySelector('span.rounded-full')).toBeTruthy();
    expect(localTab.className.includes('friday-gba-card')).toBe(true);
    expect(localTab.getAttribute('data-selected')).toBe('true');
    expect(localTab.getAttribute('aria-selected')).toBe('true');
    expect(winTab.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByTestId('mock-kanban-board').getAttribute('data-nodes')).toBe('local');
    expect(screen.getByTestId('mock-team-board').getAttribute('data-nodes')).toBe('local');

    fireEvent.change(screen.getByTestId('workbench-search-input'), { target: { value: '工程' } });
    expect(screen.getByTestId('mock-kanban-board').getAttribute('data-search')).toBe('工程');
    expect(screen.getByTestId('mock-team-board').getAttribute('data-search')).toBe('工程');

    // Clicking WIN tab switches global activeNodeId via setActiveNodeId('win-1') and syncs BOTH boards to ['win-1'].
    fireEvent.click(winTab);
    expect(harness.setActiveNodeIdSpy).toHaveBeenCalledWith('win-1');
    expect(winTab.getAttribute('aria-selected')).toBe('true');
    expect(localTab.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByTestId('mock-kanban-board').getAttribute('data-nodes')).toBe('win-1');
    expect(screen.getByTestId('mock-team-board').getAttribute('data-nodes')).toBe('win-1');

    // Clicking MAC tab switches back to 'local'.
    fireEvent.click(localTab);
    expect(harness.setActiveNodeIdSpy).toHaveBeenCalledWith('local');
    expect(localTab.getAttribute('aria-selected')).toBe('true');
    expect(winTab.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByTestId('mock-kanban-board').getAttribute('data-nodes')).toBe('local');
    expect(screen.getByTestId('mock-team-board').getAttribute('data-nodes')).toBe('local');

    // Re-calling openKanban() focuses the SAME single Workbench tab without duplicating.
    act(() => {
      harness.registeredWorkspaceActions?.openKanban?.();
    });
    expect(harness.dockApi?.panels.length).toBe(1);
    expect(harness.dockApi?.panels[0]?.id).toBe('kanban');
    expect(harness.dockApi?.panels[0]?.title).toBe('工作台');
  } finally {
    window.removeEventListener('workbench:active-dock-panel', handleActivePanel);
  }
});

test('DockWatermark falls back to FRIDAY ONLINE when node context has only generic fallback label', () => {
  harness.nodes = [
    { id: 'local', name: '本机', displayName: '本机', status: 'online', isLocal: true },
  ];
  const openGroupChat = vi.fn();
  const openKanban = vi.fn();

  render(
    <DockActionsProvider
      value={{
        openKanban,
        openGroupChat,
        openNewTerminal: vi.fn(),
      }}
    >
      <DockWatermark
        containerApi={{} as IWatermarkPanelProps['containerApi']}
      />
    </DockActionsProvider>,
  );

  expect(screen.getByTestId('friday-home-status').textContent).toContain('FRIDAY ONLINE');
  expect(screen.queryByTestId('home-entry-chat')).toBeNull();
  expect(screen.queryByTestId('home-entry-workbench')).toBeNull();
});

test('WorkspaceMain enriches workbench:active-dock-panel events with panelId, sessionId, and nodeId across terminal, quota-board, and close transitions', () => {
  const details: Array<{ component?: string; panelId?: string | null; sessionId?: string | null; nodeId?: string | null }> = [];
  const handleActivePanel = (event: Event) => {
    const detail = (event as CustomEvent<{
      component?: string;
      panelId?: string | null;
      sessionId?: string | null;
      nodeId?: string | null;
    }>).detail;
    if (detail) details.push(detail);
  };
  window.addEventListener('workbench:active-dock-panel', handleActivePanel);

  const winProject: Project = {
    projectId: 'win-wb',
    path: 'D:\\workbench',
    fullPath: 'D:\\workbench',
    displayName: 'win-workbench',
    nodeId: 'win-1',
  };
  harness.nodes = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
    { id: 'win-1', name: 'Win', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];

  try {
    render(
      <PaletteOpsProvider>
        <WorkspaceMain
          projects={[MAC_PROJECT, winProject]}
          selectedProject={MAC_PROJECT}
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
      </PaletteOpsProvider>,
    );

    // 1. Open local & remote session terminals -> open in CompanionTerminalDockHost (never add Dockview terminal tabs or replace primary view).
    act(() => {
      harness.registeredWorkspaceActions?.openTaskSession(
        { provider: 'agy', id: 'sess-local-1', label: '星期五 · high' },
        undefined,
        '_friday',
        'local',
      );
      harness.registeredWorkspaceActions?.openTaskSession(
        { provider: 'codex', id: 'sess-win-1', label: 'Win 验收 1 号' },
        undefined,
        'task-win',
        'win-1',
      );
    });
    expect((harness.dockApi?.panels ?? []).filter((p) => p.component === 'terminal')).toHaveLength(0);
    expect(screen.getByTestId('companion-terminal-dock').getAttribute('data-open')).toBe('true');
    expect(screen.getByTestId('companion-terminal-tabs').textContent).toContain('星期五 · high');
    expect(screen.getByTestId('companion-terminal-tabs').textContent).toContain('Win 验收 1 号');

    // 3. Open Quota Board -> emits quota-board with null sessionId & nodeId.
    act(() => {
      harness.registeredWorkspaceActions?.openQuotaBoard?.();
    });
    expect(details[details.length - 1]).toEqual({
      component: 'quota-board',
      panelId: 'quota-board',
      sessionId: null,
      nodeId: null,
    });

    // 4. Open Pokédex Board -> emits pokedex-board with null sessionId & nodeId, and repeat calls focus existing tab without duplicating.
    act(() => {
      harness.registeredWorkspaceActions?.openPokedexBoard?.();
    });
    expect(details[details.length - 1]).toEqual({
      component: 'pokedex-board',
      panelId: 'pokedex-board',
      sessionId: null,
      nodeId: null,
    });
    expect(screen.getByTestId('mock-pokedex-panel')).toBeTruthy();
    const panelCountAfterPokedex = harness.dockApi?.panels.length;
    act(() => {
      harness.registeredWorkspaceActions?.openPokedexBoard?.();
    });
    expect(harness.dockApi?.panels.length).toBe(panelCountAfterPokedex);

    // 5. Close all panels -> emits home with null sessionId & nodeId.
    act(() => {
      while (harness.dockApi && harness.dockApi.panels.length > 0) {
        harness.dockApi.panels[0]?.api?.close();
      }
    });
    expect(details[details.length - 1]).toEqual({
      component: 'home',
      panelId: null,
      sessionId: null,
      nodeId: null,
    });
  } finally {
    window.removeEventListener('workbench:active-dock-panel', handleActivePanel);
  }
});

test('QuotaBoardDockTab and PokedexBoardDockTab match DockviewDefaultTab native SVG close button and middle-click close behavior', () => {
  const cases = [
    {
      Component: QuotaBoardDockTab,
      fallbackTitle: '额度',
      updatedTitle: '额度 (双机)',
      closeLabel: '关闭额度',
    },
    {
      Component: PokedexBoardDockTab,
      fallbackTitle: '精灵图鉴',
      updatedTitle: '精灵图鉴 (1025)',
      closeLabel: '关闭精灵图鉴',
    },
  ] as const;

  for (const { Component, fallbackTitle, updatedTitle, closeLabel } of cases) {
    const close = vi.fn();
    let titleListener: ((event: { title: string }) => void) | null = null;
    const dispose = vi.fn();
    const api = {
      title: fallbackTitle,
      close,
      onDidTitleChange: (cb: (event: { title: string }) => void) => {
        titleListener = cb;
        return { dispose };
      },
    } as unknown as IDockviewPanelHeaderProps['api'];

    const { container, unmount } = render(
      <Component
        api={api}
        containerApi={{} as IDockviewPanelHeaderProps['containerApi']}
        params={{}}
        tabLocation="header"
      />,
    );

    const tabEl = container.querySelector('.dv-default-tab');
    expect(tabEl).toBeTruthy();
    expect(tabEl?.className).toBe('dv-default-tab');
    expect(tabEl?.textContent).toContain(fallbackTitle);

    const closeBtn = within(container).getByRole('button', { name: closeLabel });
    expect(closeBtn.className).toBe('dv-default-tab-action');
    // Must render native Dockview 11x11 SVG close glyph instead of a raw text '×'.
    expect(closeBtn.textContent).toBe('');
    const svg = closeBtn.querySelector('svg.dv-svg');
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute('width')).toBe('11');
    expect(svg?.getAttribute('height')).toBe('11');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 28 28');

    // pointerDown on close button prevents Dockview drag/focus stealing.
    const pointerDownEvent = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    closeBtn.dispatchEvent(pointerDownEvent);
    expect(pointerDownEvent.defaultPrevented).toBe(true);

    // Click closes once.
    fireEvent.click(closeBtn);
    expect(close).toHaveBeenCalledTimes(1);

    // Middle-click (button=1) closes when pointer stays on tab.
    act(() => {
      tabEl!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 1 }));
      tabEl!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(close).toHaveBeenCalledTimes(2);

    // Leaving tab before pointerUp cancels middle-click close.
    act(() => {
      tabEl!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 1 }));
    });
    fireEvent.pointerLeave(tabEl!);
    act(() => {
      tabEl!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(close).toHaveBeenCalledTimes(2);

    // Live title updates propagate via api.onDidTitleChange.
    act(() => {
      titleListener?.({ title: updatedTitle });
    });
    expect(tabEl?.textContent).toContain(updatedTitle);

    unmount();
    expect(dispose).toHaveBeenCalledTimes(1);
  }
});

test('Plain shell tab renders NodePillSwitcher toolbar, lazily keeps per-node PTYs alive across switches, omits toolbar on Agent terminals, and kills all mounted PTYs on close', () => {
  harness.nodes = [
    { id: 'local', name: 'MacBook Air', displayName: 'MacBook Air', platform: 'darwin', status: 'online', isLocal: true },
    { id: 'win-1', name: 'Win工作机', displayName: 'Win工作机', platform: 'win32', status: 'online', isLocal: false },
  ];

  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[MAC_PROJECT]}
        selectedProject={MAC_PROJECT}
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
    </PaletteOpsProvider>,
  );

  // Direct TerminalDockPanel unit check: Agent vs plain shell toolbar, lazy multi-node PTY persistence, and kill-all on close.
  const killRegistry = new Map<string, () => void>();
  act(() => {
    harness.dockApi?.addPanel({
      id: 'session:sess-alpha',
      component: 'terminal',
      title: '主对话',
      params: {
        kind: 'terminal',
        project: MAC_PROJECT,
        session: { id: 'sess-alpha', provider: 'agy' },
        newSessionTrigger: 0,
        terminalId: 'sess-alpha',
        nodeId: 'local',
        isPlainShell: false,
      },
    });
    harness.dockApi?.addPanel({
      id: 'terminal:plain-multi',
      component: 'terminal',
      title: 'Shell · workbench',
      params: {
        kind: 'terminal',
        project: MAC_PROJECT,
        session: null,
        newSessionTrigger: 1,
        terminalId: 'plain-multi',
        nodeId: 'local',
        isPlainShell: true,
        onRegisterKill: (panelId: string, kill: () => void) => {
          killRegistry.set(panelId, kill);
          return () => {
            if (killRegistry.get(panelId) === kill) killRegistry.delete(panelId);
          };
        },
      },
    });
  });

  // Agent session terminal must NOT render shell-node-toolbar.
  const agentPanelEl = screen.getByTestId('dock-panel-terminal-session:sess-alpha');
  expect(within(agentPanelEl).queryByTestId('shell-node-toolbar')).toBeNull();

  // Plain shell panel renders shell-node-toolbar with NodePillSwitcher and initially mounts only `local`.
  const plainPanelRecord = harness.dockApi?.panels.find(
    (p) => p.component === 'terminal' && p.params?.isPlainShell === true,
  );
  expect(plainPanelRecord).toBeTruthy();
  const plainPanelEl = screen.getByTestId(`dock-panel-terminal-${plainPanelRecord!.id}`);
  expect(within(plainPanelEl).getByTestId('shell-node-toolbar')).toBeTruthy();
  expect(within(plainPanelEl).getByTestId('shell-node-switcher')).toBeTruthy();

  const localPill = within(plainPanelEl).getByTestId('shell-node-filter-local');
  const winPill = within(plainPanelEl).getByTestId('shell-node-filter-win-1');
  expect(localPill.getAttribute('aria-selected')).toBe('true');
  expect(winPill.getAttribute('aria-selected')).toBe('false');
  expect(within(plainPanelEl).getByTestId('shell-node-pane-local').getAttribute('data-shell-active')).toBe('true');
  expect(within(plainPanelEl).queryByTestId('shell-node-pane-win-1')).toBeNull();

  // Switching to WIN lazily mounts win-1 while keeping local mounted (hidden, NOT unmounted) and moving focus to win-1.
  fireEvent.click(winPill);
  expect(winPill.getAttribute('aria-selected')).toBe('true');
  expect(localPill.getAttribute('aria-selected')).toBe('false');

  const localPane = within(plainPanelEl).getByTestId('shell-node-pane-local');
  const winPane = within(plainPanelEl).getByTestId('shell-node-pane-win-1');
  expect(localPane.className).toContain('hidden');
  expect(winPane.className).not.toContain('hidden');

  const localTerm = within(localPane).getByTestId('mock-terminal');
  const winTerm = within(winPane).getByTestId('mock-terminal');
  expect(localTerm.getAttribute('data-active')).toBe('false');
  expect(winTerm.getAttribute('data-active')).toBe('true');
  expect(winTerm.getAttribute('data-node-id')).toBe('win-1');
  expect(winTerm.getAttribute('data-project-path')).toBe('D:/workbench');
  expect(localTerm.getAttribute('data-terminal-id')).toMatch(/:local$/);
  expect(winTerm.getAttribute('data-terminal-id')).toMatch(/:win-1$/);

  const localKill = harness.killSpiesByTerminalId.get('plain');
  const winKill = harness.killSpiesByTerminalId.get('plain:win-1');
  expect(localKill).toBeTruthy();
  expect(winKill).toBeTruthy();
  expect(localKill).toHaveBeenCalledTimes(0);
  expect(winKill).toHaveBeenCalledTimes(0);

  // Switching back to MAC restores local visibility without killing WIN PTY.
  fireEvent.click(localPill);
  expect(localPane.className).not.toContain('hidden');
  expect(winPane.className).toContain('hidden');
  expect(localTerm.getAttribute('data-active')).toBe('true');
  expect(winTerm.getAttribute('data-active')).toBe('false');
  expect(winKill).toHaveBeenCalledTimes(0);

  // Closing the plain shell tab kills ALL mounted node PTYs (both local and win-1).
  act(() => {
    killRegistry.get(plainPanelRecord!.id)?.();
    harness.dockApi?.removePanel(plainPanelRecord!.id);
  });
  expect(localKill).toHaveBeenCalledTimes(1);
  expect(winKill).toHaveBeenCalledTimes(1);
});

test('plain shell TerminalDockPanel automatically falls back to local when the active remote machine goes offline', () => {
  harness.nodes = [
    { id: 'local', name: 'MacBook Air', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'win-1', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];

  const { rerender } = render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[MAC_PROJECT]}
        selectedProject={MAC_PROJECT}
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
    </PaletteOpsProvider>,
  );

  act(() => {
    harness.dockApi?.addPanel({
      id: 'terminal:plain-offline',
      component: 'terminal',
      title: 'Shell · workbench',
      params: {
        kind: 'terminal',
        project: MAC_PROJECT,
        session: null,
        newSessionTrigger: 1,
        terminalId: 'plain-offline',
        nodeId: 'local',
        isPlainShell: true,
      },
    });
  });

  const plainPanelRecord = harness.dockApi?.panels.find(
    (p) => p.component === 'terminal' && p.params?.isPlainShell === true,
  );
  expect(plainPanelRecord).toBeTruthy();
  const plainPanelEl = screen.getByTestId(`dock-panel-terminal-${plainPanelRecord!.id}`);

  // Switch active plain shell node to win-1.
  fireEvent.click(within(plainPanelEl).getByTestId('shell-node-filter-win-1'));
  expect(within(plainPanelEl).getByTestId('shell-node-pane-win-1').getAttribute('data-shell-active')).toBe('true');

  // Remote node win-1 goes offline -> TerminalDockPanel must automatically switch back to local!
  harness.nodes = [
    { id: 'local', name: 'MacBook Air', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'win-1', name: 'Win工作机', displayName: 'Win工作机', status: 'offline', isLocal: false, platform: 'win32' },
  ];
  rerender(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[MAC_PROJECT]}
        selectedProject={MAC_PROJECT}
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
    </PaletteOpsProvider>,
  );

  expect(within(plainPanelEl).getByTestId('shell-node-pane-local').getAttribute('data-shell-active')).toBe('true');
  expect(within(plainPanelEl).queryByTestId('shell-node-pane-win-1')).toBeNull();
});

test('v3.4.4 Gate 1: friday:return-home shows non-destructive Lakeside Home overlay without closing live terminals/panels, and Esc or panel switch restores them intact', () => {
  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[MAC_PROJECT]}
        selectedProject={MAC_PROJECT}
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
    </PaletteOpsProvider>,
  );

  // Open a live terminal panel + Group Chat panel, and simulate a live chat editor with draft focused inside Dock subtree.
  act(() => {
    harness.registeredWorkspaceActions?.openTaskSession?.(
      { provider: 'claude', id: 'sess-live-1', label: '工程 2 号' },
      'claudecodeui',
      'task-management',
      'local',
    );
    harness.openGroupChatCallback?.();
  });

  const dockSubtree = screen.getByTestId('workspace-dockview-subtree');
  const fakeEditor = document.createElement('div');
  fakeEditor.setAttribute('contenteditable', 'true');
  fakeEditor.setAttribute('tabindex', '0');
  fakeEditor.textContent = '未发送草稿';
  const editorEnterSpy = vi.fn();
  fakeEditor.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') editorEnterSpy();
  });
  screen.getByTestId('mock-group-chat-panel').appendChild(fakeEditor);
  fakeEditor.focus();
  expect(document.activeElement).toBe(fakeEditor);

  expect(harness.dockApi?.panels.length).toBe(1);
  expect(screen.getByTestId('companion-terminal-dock').getAttribute('data-open')).toBe('true');
  expect(screen.queryByTestId('workspace-home-overlay')).toBeNull();

  // Trigger Return Home -> overlay mounts LakesideHomeStage, Dock subtree becomes `inert`, and focus moves to Home!
  act(() => {
    window.dispatchEvent(new CustomEvent('friday:return-home'));
  });
  expect(screen.getByTestId('workspace-home-overlay')).toBeTruthy();
  expect(dockSubtree.hasAttribute('inert')).toBe(true);
  expect(dockSubtree.getAttribute('aria-hidden')).toBe('true');
  expect(harness.dockApi?.panels.length).toBe(1);
  expect(screen.getByTestId('mock-group-chat-panel')).toBeTruthy();
  expect(document.activeElement).not.toBe(fakeEditor);

  // Simulate Dialog unmount trying to return focus to the underlying editor -> focusin guard blocks it!
  act(() => {
    fakeEditor.focus();
  });
  expect(document.activeElement).not.toBe(fakeEditor);
  expect(document.activeElement).toBe(screen.getByTestId('lakeside-home-menu-recent'));

  // Pressing Enter while on Home overlay opens Level-2 submenu (0 accidental sends to editor) & preserves draft!
  fireEvent.keyDown(document.activeElement ?? window, { key: 'Enter' });
  expect(editorEnterSpy).toHaveBeenCalledTimes(0);
  expect(fakeEditor.textContent).toBe('未发送草稿');
  expect(screen.getByTestId('lakeside-home-submenu')).toBeTruthy();

  // Esc steps back layer by layer: 1st Esc closes Level-2 -> Level-1; 2nd Esc dismisses overlay & restores focus to editor!
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByTestId('lakeside-home-submenu')).toBeNull();
  expect(screen.getByTestId('workspace-home-overlay')).toBeTruthy();

  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByTestId('workspace-home-overlay')).toBeNull();
  expect(dockSubtree.hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(fakeEditor);
  expect(fakeEditor.textContent).toBe('未发送草稿');
  expect(harness.dockApi?.panels.length).toBe(1);
  expect(screen.getByTestId('companion-terminal-dock').getAttribute('data-open')).toBe('true');

  // Trigger Return Home again -> re-clicking Group Chat from left rail dismisses overlay too!
  act(() => {
    window.dispatchEvent(new CustomEvent('friday:return-home'));
  });
  expect(screen.getByTestId('workspace-home-overlay')).toBeTruthy();
  act(() => {
    harness.openGroupChatCallback?.();
  });
  expect(screen.queryByTestId('workspace-home-overlay')).toBeNull();
  expect(dockSubtree.hasAttribute('inert')).toBe(false);
  expect(harness.dockApi?.panels.length).toBe(1);
});
