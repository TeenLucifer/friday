import { act, render, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import { PaletteOpsProvider } from '@/modules/command-palette';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import type { CodeEditorFile, Project } from '@/shared/types';

const state = vi.hoisted(() => ({
  addPanelCalls: [] as Array<{ id: string; component: string; title?: string; params?: Record<string, unknown> }>,
  listTasksMock: vi.fn(),
  refreshTasksMock: vi.fn(),
  remoteSnapshotLoaded: false,
  registeredWorkspaceActions: null as null | {
    openKanban: () => void;
    openTaskFile: (filePath: string, nodeId?: string) => void;
    openTaskSession: (...args: unknown[]) => void;
    launchTaskTerminal: (...args: unknown[]) => void;
  },
}));

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));

vi.mock('@/shared/api', () => ({
  api: {
    tasks: {
      list: (...args: unknown[]) => state.listTasksMock(...args),
    },
    getFiles: vi.fn(),
    browseFilesystem: vi.fn(),
  },
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false },
    ],
    activeNodeId: 'local',
    activeNode: { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(),
    getSelfPairingInfo: vi.fn(),
    createNode: vi.fn(),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    testNode: vi.fn(),
    getNodeLabel: (nodeId?: string | null) => (nodeId === 'node-win' ? 'Win工作机' : 'MacBook'),
  }),
}));

vi.mock('@/modules/tasks', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    KanbanBoard: () => <div data-testid="kanban" />,
    useTasks: () => ({
      tasks: [],
      availableRepos: [{ name: 'claudecodeui', path: '/Users/wangjintao/workbench/claudecodeui' }],
      workbenchRoot: '/Users/wangjintao/workbench',
      workbenchProjectId: 'mac-wb-id',
      selectedTaskId: null,
      setSelectedTaskId: vi.fn(),
      setFocusedTask: vi.fn(),
      getNodeSnapshot: (nodeId?: string | null) => {
        if (nodeId === 'node-win' && !state.remoteSnapshotLoaded) {
          return {
            tasks: [],
            availableRepos: [],
            workbenchRoot: '',
            workbenchProjectId: null,
            repoGitSummaries: {},
            isLoading: true,
            error: null,
            isOffline: false,
          };
        }
        if (nodeId === 'node-win') {
          return {
            tasks: [],
            availableRepos: [],
            workbenchRoot: 'D:/workbench',
            workbenchProjectId: 'win-wb-id',
            repoGitSummaries: {},
            isLoading: false,
            error: null,
            isOffline: false,
          };
        }
        return {
          tasks: [],
          availableRepos: [{ name: 'claudecodeui', path: '/Users/wangjintao/workbench/claudecodeui' }],
          workbenchRoot: '/Users/wangjintao/workbench',
          workbenchProjectId: 'mac-wb-id',
          repoGitSummaries: {},
          isLoading: false,
          error: null,
          isOffline: false,
        };
      },
      activeRepoDrawer: null,
      openRepoDrawer: vi.fn(),
      toggleRepoDrawer: vi.fn(),
      toggleRepoByName: vi.fn(),
      repoGitSummaries: {},
      isLoading: false,
      error: null,
      refreshTasks: (...args: unknown[]) => state.refreshTasksMock(...args),
      createTask: vi.fn(),
      updateTask: vi.fn(),
      bindSession: vi.fn(),
      unbindSession: vi.fn(),
      deleteTask: vi.fn(),
      workspaceActions: {
        openKanban: vi.fn(),
        openTaskFile: vi.fn(),
        openTaskSession: vi.fn(),
        launchTaskTerminal: vi.fn(),
      },
      registerWorkspaceActions: (actions: typeof state.registeredWorkspaceActions) => {
        state.registeredWorkspaceActions = actions;
        return () => {
          state.registeredWorkspaceActions = null;
        };
      },
    }),
  };
});

vi.mock('@/modules/project-workspace/WorkspaceErrorBoundary', () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/modules/code-editor', () => ({
  CodeEditor: ({ file }: { file: CodeEditorFile }) => (
    <div data-testid="editor" data-project={file.projectId} data-node={file.nodeId}>
      {file.path}
    </div>
  ),
}));

vi.mock('@/modules/project-workspace/WorkspaceTerminal', () => ({
  default: () => <div data-testid="terminal" />,
}));

vi.mock('@/modules/project-workspace/WorkspaceTaskContextBar', () => ({
  default: () => null,
}));

vi.mock('dockview-react', () => {
  type PanelItem = {
    id: string;
    component: string;
    title: string;
    params: Record<string, unknown>;
    api?: {
      component: string;
      isActive: boolean;
      isVisible: boolean;
      setActive: ReturnType<typeof vi.fn>;
      setTitle: ReturnType<typeof vi.fn>;
      updateParameters: ReturnType<typeof vi.fn>;
      onDidActiveChange: () => { dispose: () => void };
      onDidVisibilityChange: () => { dispose: () => void };
    };
  };

  function MockDockview({
    components,
    onReady,
  }: {
    components: Record<string, (props: Record<string, unknown>) => ReactNode>;
    onReady: (event: { api: Record<string, unknown> }) => void;
  }) {
    const [panels, setPanels] = useState<PanelItem[]>([]);
    useEffect(() => {
      const currentPanels: PanelItem[] = [];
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
              component: item.component,
              isActive: true,
              isVisible: true,
              setActive: vi.fn(),
              setTitle: vi.fn(),
              updateParameters: vi.fn(),
              onDidActiveChange: () => ({ dispose: () => undefined }),
              onDidVisibilityChange: () => ({ dispose: () => undefined }),
            },
          };
          state.addPanelCalls.push({
            id: item.id,
            component: item.component,
            title: item.title,
            params: item.params,
          });
          currentPanels.push(panel);
          setPanels([...currentPanels]);
          return panel;
        },
        onDidRemovePanel: () => ({ dispose: () => undefined }),
        onDidActivePanelChange: () => ({ dispose: () => undefined }),
        onDidMaximizedGroupChange: () => ({ dispose: () => undefined }),
      };
      onReady({ api: dockApi });
    }, [onReady]);

    return (
      <div data-testid="mock-dockview">
        {panels.map((panel) => {
          const Component = components[panel.component];
          return Component ? (
            <div key={panel.id} data-panel-id={panel.id}>
              <Component api={panel.api} containerApi={{}} params={panel.params} />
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

const MAC_WORKBENCH_PROJECT: Project = {
  projectId: 'mac-wb-id',
  path: '/Users/wangjintao/workbench',
  fullPath: '/Users/wangjintao/workbench',
  displayName: 'workbench',
};

afterEach(() => {
  state.addPanelCalls.length = 0;
  state.listTasksMock.mockReset();
  state.refreshTasksMock.mockReset();
  state.remoteSnapshotLoaded = false;
  state.registeredWorkspaceActions = null;
});

function renderWorkspace() {
  return render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[MAC_WORKBENCH_PROJECT]}
        selectedProject={MAC_WORKBENCH_PROJECT}
        selectedSession={null}
        activeTab="shell"
        setActiveTab={vi.fn()}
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
}

test('lazily resolves remote workbench metadata for openTaskFile instead of leaking local projectId or silently dropping clicks', async () => {
  state.listTasksMock.mockResolvedValue(
    new Response(
      JSON.stringify({
        workbenchRoot: 'D:/workbench',
        workbenchProjectId: 'win-wb-id',
        tasks: [],
        availableRepos: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  renderWorkspace();
  expect(state.registeredWorkspaceActions).not.toBeNull();

  act(() => {
    state.registeredWorkspaceActions?.openTaskFile(
      'D:/workbench/tasks/ego-speed-train/sandbox/r3_dip_frames_diag.png',
      'node-win',
    );
  });

  await waitFor(() => {
    const filePanel = state.addPanelCalls.find((call) => call.component === 'file');
    expect(filePanel).toBeDefined();
  });

  expect(state.listTasksMock).toHaveBeenCalledWith('node-win');
  const filePanel = state.addPanelCalls.find((call) => call.component === 'file');
  const fileParam = (filePanel?.params as { file?: CodeEditorFile } | undefined)?.file;
  expect(fileParam?.projectId).toBe('win-wb-id');
  expect(fileParam?.nodeId).toBe('node-win');
  expect(fileParam?.path).toBe('D:/workbench/tasks/ego-speed-train/sandbox/r3_dip_frames_diag.png');
  expect(filePanel?.title).toBe('[Win工作机] r3_dip_frames_diag.png');
});

test('still opens a remote file tab with fallback workbench root when remote metadata fetch fails, and resolves local relative repo paths', async () => {
  state.listTasksMock.mockRejectedValue(new Error('Remote node offline'));

  renderWorkspace();
  expect(state.registeredWorkspaceActions).not.toBeNull();

  act(() => {
    state.registeredWorkspaceActions?.openTaskFile(
      'claudecodeui/src/modules/group-chat/GroupChatSidebar.tsx',
    );
    state.registeredWorkspaceActions?.openTaskFile(
      'D:/workbench/tasks/ego-speed-train/sandbox/offline.png',
      'node-win',
    );
  });

  await waitFor(() => {
    const filePanels = state.addPanelCalls.filter((call) => call.component === 'file');
    expect(filePanels.length).toBe(2);
  });

  const filePanels = state.addPanelCalls.filter((call) => call.component === 'file');
  const localFile = (filePanels[0].params as { file?: CodeEditorFile } | undefined)?.file;
  const remoteFallbackFile = (filePanels[1].params as { file?: CodeEditorFile } | undefined)?.file;

  expect(localFile?.projectId).toBe('mac-wb-id');
  expect(localFile?.nodeId).toBe('local');
  expect(localFile?.path).toBe('/Users/wangjintao/workbench/claudecodeui/src/modules/group-chat/GroupChatSidebar.tsx');

  expect(remoteFallbackFile?.projectId).toBe('workbench:node-win');
  expect(remoteFallbackFile?.nodeId).toBe('node-win');
  expect(remoteFallbackFile?.projectPath).toBe('D:/workbench');
  expect(remoteFallbackFile?.path).toBe('D:/workbench/tasks/ego-speed-train/sandbox/offline.png');
});

test('lazily resolves remote workbench metadata for openTaskSession on cold start instead of silently dropping clicks', async () => {
  state.listTasksMock.mockResolvedValue(
    new Response(
      JSON.stringify({
        workbenchRoot: 'D:/workbench',
        workbenchProjectId: 'win-wb-id',
        tasks: [],
        availableRepos: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  renderWorkspace();
  expect(state.registeredWorkspaceActions).not.toBeNull();

  act(() => {
    state.registeredWorkspaceActions?.openTaskSession(
      {
        provider: 'agy',
        id: 'ee190bd5-3322-4a3a-bf0c-4189f12df6ae',
        label: 'Win 验收 2 号',
      },
      'friday',
      'task-management',
      'node-win',
    );
  });

  await waitFor(() => {
    const termPanel = state.addPanelCalls.find((call) => call.component === 'terminal');
    expect(termPanel).toBeDefined();
  });

  expect(state.listTasksMock).toHaveBeenCalledWith('node-win');
  const termPanel = state.addPanelCalls.find((call) => call.component === 'terminal');
  const params = termPanel?.params as {
    nodeId?: string;
    project?: Project;
    session?: { id?: string; provider?: string; summary?: string };
  } | undefined;
  expect(termPanel?.id).toBe('session:node-win:ee190bd5-3322-4a3a-bf0c-4189f12df6ae');
  expect(termPanel?.title).toBe('[Win工作机] Win 验收 2 号');
  expect(params?.nodeId).toBe('node-win');
  expect(params?.project?.projectId).toBe('win-wb-id');
  expect(params?.project?.fullPath).toBe('D:/workbench/friday');
  expect(params?.session?.id).toBe('ee190bd5-3322-4a3a-bf0c-4189f12df6ae');
  expect(params?.session?.provider).toBe('agy');
});

test('still opens a remote session panel with safe fallback project when cold-start metadata fetch fails', async () => {
  state.listTasksMock.mockRejectedValue(new Error('Remote node unreachable'));

  renderWorkspace();
  expect(state.registeredWorkspaceActions).not.toBeNull();

  act(() => {
    state.registeredWorkspaceActions?.openTaskSession(
      {
        provider: 'agy',
        id: 'ee190bd5-3322-4a3a-bf0c-4189f12df6ae',
        label: 'Win 验收 2 号',
      },
      undefined,
      'win-qa-2',
      'node-win',
    );
  });

  await waitFor(() => {
    const termPanel = state.addPanelCalls.find((call) => call.component === 'terminal');
    expect(termPanel).toBeDefined();
  });

  const termPanel = state.addPanelCalls.find((call) => call.component === 'terminal');
  const params = termPanel?.params as {
    nodeId?: string;
    project?: Project;
    session?: { id?: string };
  } | undefined;
  expect(termPanel?.title).toBe('[Win工作机] Win 验收 2 号');
  expect(params?.nodeId).toBe('node-win');
  expect(params?.project?.projectId).toBe('workbench:node-win');
  expect(params?.session?.id).toBe('ee190bd5-3322-4a3a-bf0c-4189f12df6ae');
});
