import { act, render, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { PaletteOpsProvider } from '@/modules/command-palette';
import { useDockviewPanelManager } from '@/modules/project-workspace/hooks/useDockviewPanelManager';
import { useWorkspaceTerminalLaunch } from '@/modules/project-workspace/hooks/useWorkspaceTerminalLaunch';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { CodeEditorFile, Project } from '@/shared/types';

const state = vi.hoisted(() => ({
  activeNodeId: 'local',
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
      listForNode: (...args: unknown[]) => state.listTasksMock(...args),
    },
    getFiles: vi.fn(),
    browseFilesystem: vi.fn(),
  },
}));

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false },
    ],
    onlineNodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false },
    ],
    activeNodeId: state.activeNodeId,
    activeNode:
      state.activeNodeId === 'node-win'
        ? { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false }
        : { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === 'local',
    isNodeOffline: () => false,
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

beforeEach(() => {
  setCurrentSelfPeerId('local');
});

vi.mock('@/modules/tasks', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    KanbanBoard: () => <div data-testid="kanban" />,
    useTasks: () => ({
      tasks: [],
      availableRepos: [
        { name: 'claudecodeui', path: '/Users/dev/workbench/claudecodeui' },
        { name: 'pet-collar', path: '/Users/dev/workbench/pet-collar' },
      ],
      workbenchRoot: '/Users/dev/workbench',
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
          availableRepos: [
            { name: 'claudecodeui', path: '/Users/dev/workbench/claudecodeui' },
            { name: 'pet-collar', path: '/Users/dev/workbench/pet-collar' },
          ],
          workbenchRoot: '/Users/dev/workbench',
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
  path: '/Users/dev/workbench',
  fullPath: '/Users/dev/workbench',
  displayName: 'workbench',
};

afterEach(() => {
  state.activeNodeId = 'local';
  state.addPanelCalls.length = 0;
  state.listTasksMock.mockReset();
  state.refreshTasksMock.mockReset();
  state.remoteSnapshotLoaded = false;
  state.registeredWorkspaceActions = null;
});

function renderWorkspace(
  projects: Project[] = [MAC_WORKBENCH_PROJECT],
  selectedProject: Project | null = projects[0] ?? MAC_WORKBENCH_PROJECT,
) {
  return render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={projects}
        selectedProject={selectedProject}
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
  expect(localFile?.path).toBe('/Users/dev/workbench/claudecodeui/src/modules/group-chat/GroupChatSidebar.tsx');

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

test('openTaskSession prefers current task preferredRepo path over stale moved historical project in projectsRef', () => {
  const staleMovedProject: Project = {
    projectId: 'legacy-pet-collar',
    path: '/Users/dev/Projects/pet-collar',
    fullPath: '/Users/dev/Projects/pet-collar',
    displayName: 'pet-collar',
    sessions: [
      {
        id: '01a12e9d-aaaa-4bbb-cccc-111111111111',
        provider: 'codex',
        summary: '历史旧标题',
        lastActivity: '2026-12-08T10:00:00.000Z',
      },
    ],
  };

  renderWorkspace([staleMovedProject, MAC_WORKBENCH_PROJECT], staleMovedProject);
  expect(state.registeredWorkspaceActions).not.toBeNull();

  act(() => {
    state.registeredWorkspaceActions?.openTaskSession(
      {
        provider: 'codex',
        id: '01a12e9d-aaaa-4bbb-cccc-111111111111',
        label: '宠物项圈PM',
      },
      'pet-collar',
      'pet-collar-promo',
      'local',
    );
  });

  const termPanel = state.addPanelCalls.find((call) => call.component === 'terminal');
  expect(termPanel).toBeDefined();
  const params = termPanel?.params as {
    nodeId?: string;
    project?: Project;
    session?: { id?: string; provider?: string; summary?: string; lastActivity?: string };
  } | undefined;
  expect(params?.nodeId).toBe('local');
  expect(params?.project?.fullPath).toBe('/Users/dev/workbench/pet-collar');
  expect(params?.project?.path).toBe('/Users/dev/workbench/pet-collar');
  expect(params?.session?.id).toBe('01a12e9d-aaaa-4bbb-cccc-111111111111');
  expect(params?.session?.summary).toBe('宠物项圈PM');
  expect(params?.session?.lastActivity).toBe('2026-12-08T10:00:00.000Z');
});

test('openTaskSession does not mix remote projectsRef when activeNodeId is remote and opening a local task session', () => {
  state.activeNodeId = 'node-win';
  state.remoteSnapshotLoaded = true;

  const remoteWinProject: Project = {
    projectId: 'win-pet-collar',
    path: 'D:/workbench/pet-collar',
    fullPath: 'D:/workbench/pet-collar',
    displayName: 'pet-collar',
    sessions: [
      {
        id: '01a12e9d-bbbb-4bbb-cccc-222222222222',
        provider: 'codex',
        summary: 'Remote Polluted Session',
      },
    ],
  };

  renderWorkspace([remoteWinProject], remoteWinProject);
  expect(state.registeredWorkspaceActions).not.toBeNull();

  act(() => {
    state.registeredWorkspaceActions?.openTaskSession(
      {
        provider: 'codex',
        id: '01a12e9d-bbbb-4bbb-cccc-222222222222',
        label: '宠物项圈PM',
      },
      'pet-collar',
      'pet-collar-promo',
      'local',
    );
  });

  const termPanel = state.addPanelCalls.find((call) => call.component === 'terminal');
  expect(termPanel).toBeDefined();
  const params = termPanel?.params as {
    nodeId?: string;
    project?: Project;
    session?: { id?: string; provider?: string; summary?: string };
  } | undefined;
  expect(params?.nodeId).toBe('local');
  expect(params?.project?.fullPath).toBe('/Users/dev/workbench/pet-collar');
  expect(params?.project?.path).toBe('/Users/dev/workbench/pet-collar');
  expect(params?.project?.projectId).not.toBe('win-pet-collar');
  expect(params?.session?.id).toBe('01a12e9d-bbbb-4bbb-cccc-222222222222');
});

test('when activeNodeId is remote with selectedProject D:\\workbench, local openNewTerminal / launchTaskTerminal / openFilePanel / openTaskSession all use Mac /Users/... paths', () => {
  state.activeNodeId = 'node-win';
  state.remoteSnapshotLoaded = true;

  const remoteWinWorkbench: Project = {
    projectId: 'win-wb-id',
    path: 'D:\\workbench',
    fullPath: 'D:\\workbench',
    displayName: 'workbench',
  };
  const remoteWinRepo: Project = {
    projectId: 'win-pet-collar',
    path: 'D:\\workbench\\pet-collar',
    fullPath: 'D:\\workbench\\pet-collar',
    displayName: 'pet-collar',
    sessions: [
      {
        id: '01a12e9d-cccc-4bbb-cccc-333333333333',
        provider: 'codex',
        summary: 'Win Polluted Session',
      },
    ],
  };

  const directCalls: Array<{ id: string; component: string; params: Record<string, unknown> }> = [];
  let directActions: {
    openNewTerminal: ReturnType<typeof useWorkspaceTerminalLaunch>['openNewTerminal'];
    openFilePanel: ReturnType<typeof useDockviewPanelManager>['openFilePanel'];
  } | null = null;

  function DirectHookHarness() {
    const manager = useDockviewPanelManager({
      projects: [remoteWinWorkbench, remoteWinRepo],
      selectedProject: remoteWinWorkbench,
      selectedSession: null,
      newSessionTrigger: 0,
      sessionSelectTrigger: 0,
    });
    const launch = useWorkspaceTerminalLaunch({
      manager,
      selectedProject: remoteWinWorkbench,
      selectedSession: null,
      newSessionTrigger: 0,
      sessionSelectTrigger: 0,
      onShowSettings: vi.fn(),
    });

    useEffect(() => {
      launch.handleDockReady({
        api: {
          groups: [{ id: 'g1', api: { isMaximized: () => false } }],
          activeGroup: { id: 'g1', api: { isMaximized: () => false } },
          panels: [],
          getPanel: () => undefined,
          addPanel: (item: { id: string; component: string; params: Record<string, unknown> }) => {
            directCalls.push(item);
            return item;
          },
          onDidRemovePanel: () => ({ dispose: () => undefined }),
          onDidActivePanelChange: () => ({ dispose: () => undefined }),
        },
      } as never);
      directActions = {
        openNewTerminal: launch.openNewTerminal,
        openFilePanel: manager.openFilePanel,
      };
    }, [launch, manager.openFilePanel]);

    return null;
  }

  render(
    <PaletteOpsProvider>
      <DirectHookHarness />
      <WorkspaceMain
        projects={[remoteWinWorkbench, remoteWinRepo]}
        selectedProject={remoteWinWorkbench}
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

  expect(state.registeredWorkspaceActions).not.toBeNull();
  expect(directActions).not.toBeNull();

  act(() => {
    // 1. Direct openNewTerminal targeting local node
    directActions?.openNewTerminal({ nodeId: 'local', initialProvider: 'codex' });
    // 2. Direct openFilePanel targeting local node without explicit fileProject
    directActions?.openFilePanel('/Users/dev/workbench/README.md', null, null, undefined, 'local');
    // 3. Workspace launchTaskTerminal for local _friday & local repo task
    state.registeredWorkspaceActions?.launchTaskTerminal({
      taskId: '_friday',
      provider: 'agy',
      nodeId: 'local',
    });
    state.registeredWorkspaceActions?.launchTaskTerminal({
      taskId: 'pet-collar-promo',
      repoName: 'pet-collar',
      provider: 'codex',
      nodeId: 'local',
    });
    // 4. Workspace openTaskFile targeting local node
    state.registeredWorkspaceActions?.openTaskFile('claudecodeui/README.md', 'local');
    // 5. Workspace openTaskSession targeting local node
    state.registeredWorkspaceActions?.openTaskSession(
      {
        provider: 'codex',
        id: '01a12e9d-cccc-4bbb-cccc-333333333333',
        label: '宠物项圈PM',
      },
      'pet-collar',
      'pet-collar-promo',
      'local',
    );
  });

  // Verify direct openNewTerminal & openFilePanel use Mac /Users/dev/workbench, never D:\workbench
  const directTerm = directCalls.find((call) => call.component === 'terminal');
  const directFile = directCalls.find((call) => call.component === 'file');
  expect((directTerm?.params.project as Project | undefined)?.fullPath).toBe('/Users/dev/workbench');
  expect(directTerm?.params.nodeId).toBe('local');
  expect((directFile?.params.file as CodeEditorFile | undefined)?.projectPath).toBe('/Users/dev/workbench');
  expect((directFile?.params.file as CodeEditorFile | undefined)?.nodeId).toBe('local');

  // Verify WorkspaceMain launchTaskTerminal / openTaskFile / openTaskSession all resolve Mac /Users/... paths
  const workspaceTerminals = state.addPanelCalls.filter((call) => call.component === 'terminal');
  const workspaceFiles = state.addPanelCalls.filter((call) => call.component === 'file');
  expect(workspaceTerminals).toHaveLength(3);
  expect(workspaceFiles).toHaveLength(1);

  expect((workspaceTerminals[0].params?.project as Project | undefined)?.fullPath).toBe('/Users/dev/workbench/tasks/_friday');
  expect((workspaceTerminals[1].params?.project as Project | undefined)?.fullPath).toBe('/Users/dev/workbench/pet-collar');
  expect((workspaceTerminals[2].params?.project as Project | undefined)?.fullPath).toBe('/Users/dev/workbench/pet-collar');
  expect((workspaceFiles[0].params?.file as CodeEditorFile | undefined)?.projectPath).toBe('/Users/dev/workbench');
  expect((workspaceFiles[0].params?.file as CodeEditorFile | undefined)?.path).toBe('/Users/dev/workbench/claudecodeui/README.md');

  for (const call of [...directCalls, ...state.addPanelCalls]) {
    const projectPath = (call.params?.project as Project | undefined)?.fullPath
      ?? (call.params?.file as CodeEditorFile | undefined)?.projectPath
      ?? '';
    expect(projectPath.startsWith('D:')).toBe(false);
    expect(projectPath.startsWith('/Users/dev/workbench')).toBe(true);
  }
});

test('opens and launches remote node peer _friday terminal and session with remote tasks/_friday path on cold start', async () => {
  state.activeNodeId = 'local';
  state.remoteSnapshotLoaded = false;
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
      { provider: 'agy', id: 'win-friday-sess-1', label: 'Win 星期五' },
      undefined,
      '_friday',
      'node-win',
    );
    state.registeredWorkspaceActions?.launchTaskTerminal({
      taskId: '_friday',
      provider: 'agy',
      nodeId: 'node-win',
      agentId: 'friday-win',
      label: 'Win 星期五',
    });
  });

  await waitFor(() => {
    const termPanels = state.addPanelCalls.filter((call) => call.component === 'terminal');
    expect(termPanels.length).toBe(2);
  });

  const termPanels = state.addPanelCalls.filter((call) => call.component === 'terminal');
  const sessionParams = termPanels[0]?.params as { nodeId?: string; taskId?: string; project?: Project } | undefined;
  const launchParams = termPanels[1]?.params as { nodeId?: string; taskId?: string; project?: Project } | undefined;

  expect(sessionParams?.nodeId).toBe('node-win');
  expect(sessionParams?.taskId).toBe('_friday');
  expect(sessionParams?.project?.fullPath).toBe('D:/workbench/tasks/_friday');

  expect(launchParams?.nodeId).toBe('node-win');
  expect(launchParams?.taskId).toBe('_friday');
  expect(launchParams?.project?.fullPath).toBe('D:/workbench/tasks/_friday');
});
