import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { expect, test, vi } from 'vitest';

import { PaletteOpsProvider, usePaletteOps } from '@/modules/command-palette';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import { api } from '@/shared/api';
import type { CodeEditorFile, Project, ProjectSession } from '@/shared/types';

const lifecycle = vi.hoisted(() => ({
  mount: vi.fn(),
  unmount: vi.fn(),
  setSelectedTaskId: vi.fn(),
  tasks: [] as Array<{
    id: string;
    title: string;
    status: string;
    repos: string[];
    sessions: Array<{ provider: string; id: string; label?: string }>;
    taskDir: string;
    readmePath: string;
  }>,
  activePanelListeners: [] as Array<(event: { panel?: unknown }) => void>,
  addPanelCalls: [] as Array<{ id: string; component: string; tabComponent?: string; title?: string; position?: Record<string, unknown>; params?: Record<string, unknown> }>,
  activeGroupId: undefined as string | undefined,
  registeredWorkspaceActions: null as null | {
    openKanban: () => void;
    openTeamBoard?: () => void;
    openTaskFile: (filePath: string) => void;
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
    syncSessionTabTitle?: (options: {
      sessionId: string;
      title: string;
      provider?: 'agy' | 'codex' | 'claude' | 'cursor';
      nodeId?: string;
    }) => void;
  },
  panelSetTitleCalls: [] as Array<{ id: string; title: string }>,
  panelSetActiveCalls: [] as string[],
  removePanelListeners: [] as Array<(panel: { id: string; params?: Record<string, unknown> }) => void>,
  bindSession: vi.fn(),
}));

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));
vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [
      { id: 'local', name: '本机', displayName: '本机', status: 'online', isLocal: true },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false },
    ],
    activeNodeId: 'local',
    activeNode: { id: 'local', name: '本机', displayName: '本机', status: 'online', isLocal: true },
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(),
    getSelfPairingInfo: vi.fn(),
    createNode: vi.fn(),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    testNode: vi.fn(),
    getNodeLabel: (nodeId?: string | null) => (nodeId === 'node-win' ? 'Win工作机' : '本机'),
  }),
}));
vi.mock('@/modules/tasks', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    KanbanBoard: () => <div data-testid="kanban" />,
    useTasks: () => ({
      tasks: lifecycle.tasks,
      availableRepos: [],
      workbenchRoot: 'D:/workbench',
      workbenchProjectId: 'workbench',
      selectedTaskId: null,
      setSelectedTaskId: lifecycle.setSelectedTaskId,
      activeRepoDrawer: null,
      openRepoDrawer: vi.fn(),
      toggleRepoDrawer: vi.fn(),
      toggleRepoByName: vi.fn(),
      repoGitSummaries: {},
      isLoading: false,
      error: null,
      refreshTasks: vi.fn(),
      createTask: vi.fn(),
      updateTask: vi.fn(),
      bindSession: lifecycle.bindSession,
      unbindSession: vi.fn(),
      deleteTask: vi.fn(),
      workspaceActions: {
        openKanban: vi.fn(),
        openTaskFile: vi.fn(),
        openTaskSession: vi.fn(),
        launchTaskTerminal: vi.fn(),
      },
      registerWorkspaceActions: (actions: typeof lifecycle.registeredWorkspaceActions) => {
        lifecycle.registeredWorkspaceActions = actions;
        return () => {
          lifecycle.registeredWorkspaceActions = null;
        };
      },
    }),
  };
});
vi.mock('@/modules/project-workspace/WorkspaceErrorBoundary', () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/modules/project-workspace/WorkspaceTaskContextBar', () => ({ default: () => null }));
vi.mock('@/modules/code-editor', () => ({
  CodeEditor: ({ file }: { file: CodeEditorFile }) => <div data-testid="editor" data-project={file.projectId}>{file.path}</div>,
}));
vi.mock('@/modules/project-workspace/WorkspaceTerminal', () => ({
  default: function Terminal({ project, session }: { project: Project; session: ProjectSession | null }) {
    useEffect(() => { lifecycle.mount(); return lifecycle.unmount; }, []);
    return <div data-testid="terminal" data-project={project.projectId}>{session?.id ?? 'new'}</div>;
  },
}));

vi.mock('dockview-react', () => {
  type PanelItem = {
    id: string;
    component: string;
    title: string;
    params: Record<string, unknown>;
    position?: Record<string, unknown>;
    api?: {
      component: string;
      setActive: ReturnType<typeof vi.fn>;
      setTitle: (nextTitle: string) => void;
      updateParameters: (nextParams: Record<string, unknown>) => void;
    };
  };
  function MockDockview({ components, onReady }: {
    components: Record<string, (props: Record<string, unknown>) => ReactNode>;
    onReady: (event: { api: Record<string, unknown> }) => void;
  }) {
    const [panels, setPanels] = useState<PanelItem[]>([]);
    useEffect(() => {
      const listeners: Array<(panel: { id: string }) => void> = [];
      const currentPanels: PanelItem[] = [];
      const attachPanelApi = (item: PanelItem): PanelItem => {
        if (!item.api) {
          item.api = {
            component: item.component,
            setActive: vi.fn(() => {
              lifecycle.panelSetActiveCalls.push(item.id);
            }),
            setTitle: (nextTitle: string) => {
              item.title = nextTitle;
              lifecycle.panelSetTitleCalls.push({ id: item.id, title: nextTitle });
            },
            updateParameters: (nextParams: Record<string, unknown>) => {
              item.params = { ...item.params, ...nextParams };
            },
          };
        }
        return item;
      };
      const api = {
        get groups() {
          return lifecycle.activeGroupId ? [{ id: lifecycle.activeGroupId, panels: [] }] : [];
        },
        panels: currentPanels,
        get activeGroup() {
          return lifecycle.activeGroupId ? { id: lifecycle.activeGroupId, panels: [] } : undefined;
        },
        getPanel: (id: string) => {
          const found = currentPanels.find((p) => p.id === id);
          return found ? attachPanelApi(found) : undefined;
        },
        getGroup: (id: string) => (id ? { id, panels: [] } : undefined),
        onDidActivePanelChange: (cb: (event: { panel?: unknown }) => void) => {
          lifecycle.activePanelListeners.push(cb);
          return { dispose: vi.fn() };
        },
        onDidRemovePanel: (cb: (panel: { id: string; params?: Record<string, unknown> }) => void) => {
          listeners.push(cb);
          lifecycle.removePanelListeners.push(cb);
          return { dispose: vi.fn() };
        },
        addPanel: (item: PanelItem & { tabComponent?: string }) => {
          lifecycle.addPanelCalls.push({
            id: item.id,
            component: item.component,
            tabComponent: item.tabComponent,
            title: item.title,
            position: item.position,
            params: item.params,
          });
          currentPanels.push(attachPanelApi(item));
          setPanels([...currentPanels]);
        },
      };
      onReady({ api });
    }, [onReady]);

    return (
      <div>
        {panels.map((panel) => {
          const Comp = components[panel.component];
          return (
            <div key={panel.id}>
              <Comp
                api={{
                  id: panel.id,
                  isActive: true,
                  isGroupActive: true,
                  isVisible: true,
                  setActive: vi.fn(),
                  setTitle: vi.fn(),
                  close: vi.fn(),
                  onDidActiveChange: () => ({ dispose: vi.fn() }),
                  onDidVisibilityChange: () => ({ dispose: vi.fn() }),
                }}
                params={panel.params}
              />
            </div>
          );
        })}
      </div>
    );
  }
  return { DockviewReact: MockDockview, themeDracula: {}, themeLight: {} };
});

const terminalProject: Project = { projectId: 'workbench', path: 'D:/workbench', fullPath: 'D:/workbench', displayName: 'Workbench' };
const fileProject: Project = { projectId: 'agent', path: 'D:/projects/agent', fullPath: 'D:/projects/agent', displayName: 'agent' };

function OpenFile() {
  const palette = usePaletteOps();
  return <button onClick={() => palette.openFileInEditor('D:/projects/agent/script.ps1', 12, fileProject)}>Open other file</button>;
}

test('an independent file owner opens in its own dock panel while the terminal remains mounted', () => {
  const selectProject = vi.fn();
  render(
    <PaletteOpsProvider>
      <OpenFile />
      <WorkspaceMain
        selectedProject={terminalProject}
        selectedSession={{ id: 'running-session' }}
        activeTab="shell"
        setActiveTab={vi.fn()}
        isMobile={false}
        onMenuClick={vi.fn()}
        isLoading={false}
        onShowSettings={vi.fn()}
        newSessionTrigger={0}
        onProjectSelect={selectProject}
        onProjectsRefresh={vi.fn()}
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  const terminal = screen.getByTestId('terminal');
  fireEvent.click(screen.getByRole('button', { name: 'Open other file' }));
  expect(screen.getByTestId('editor').getAttribute('data-project')).toBe('agent');
  expect(screen.getByTestId('terminal')).toBe(terminal);
  expect(terminal.textContent).toBe('running-session');
  expect(terminal.getAttribute('data-project')).toBe('workbench');
  expect(selectProject).not.toHaveBeenCalled();
  expect(lifecycle.mount).toHaveBeenCalledTimes(1);
  expect(lifecycle.unmount).not.toHaveBeenCalled();
});

test('re-selecting the same session under a resolved provider focuses the existing panel without duplicating it', () => {
  const { rerender } = render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[terminalProject]}
        selectedProject={terminalProject}
        selectedSession={{ id: 'agy-1', __provider: 'codex' }}
        activeTab="shell"
        setActiveTab={vi.fn()}
        isMobile={false}
        onMenuClick={vi.fn()}
        isLoading={false}
        onShowSettings={vi.fn()}
        newSessionTrigger={0}
        sessionSelectTrigger={1}
        onProjectSelect={vi.fn()}
        onProjectsRefresh={vi.fn()}
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  expect(screen.getAllByTestId('terminal')).toHaveLength(1);

  rerender(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[terminalProject]}
        selectedProject={terminalProject}
        selectedSession={{ id: 'agy-1', __provider: 'agy', summary: 'Resolved Title' }}
        activeTab="shell"
        setActiveTab={vi.fn()}
        isMobile={false}
        onMenuClick={vi.fn()}
        isLoading={false}
        onShowSettings={vi.fn()}
        newSessionTrigger={0}
        sessionSelectTrigger={2}
        onProjectSelect={vi.fn()}
        onProjectsRefresh={vi.fn()}
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  expect(screen.getAllByTestId('terminal')).toHaveLength(1);
});

test('opening files, images, sessions and new task terminals always adds tabs inside the active group without auto-splitting', () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.activeGroupId = 'group-focused';

  render(
    <PaletteOpsProvider>
      <OpenFile />
      <WorkspaceMain
        projects={[terminalProject]}
        selectedProject={terminalProject}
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
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  lifecycle.addPanelCalls.length = 0;

  fireEvent.click(screen.getByRole('button', { name: 'Open other file' }));
  act(() => {
    lifecycle.registeredWorkspaceActions?.openTaskFile('D:/workbench/tasks/demo/screenshot.png');
    lifecycle.registeredWorkspaceActions?.openTaskSession({ provider: 'agy', id: 'sess-99', label: 'Demo AGY' });
    lifecycle.registeredWorkspaceActions?.launchTaskTerminal({ taskId: 'demo', provider: 'codex' });
  });

  expect(lifecycle.addPanelCalls).toHaveLength(4);
  for (const call of lifecycle.addPanelCalls) {
    expect(call.position).toEqual({ referenceGroup: 'group-focused' });
  }
  lifecycle.activeGroupId = undefined;
});

test('focusing a bound session or task file panel automatically selects its owning task in the sidebar', () => {
  lifecycle.setSelectedTaskId.mockClear();
  lifecycle.activePanelListeners.length = 0;
  lifecycle.tasks = [
    {
      id: 'task-alpha',
      title: 'Alpha',
      status: 'in_progress',
      repos: [],
      sessions: [{ provider: 'agy', id: 'sess-alpha', label: 'Alpha AGY' }],
      taskDir: 'D:/workbench/tasks/task-alpha',
      readmePath: 'D:/workbench/tasks/task-alpha/README.md',
    },
    {
      id: 'task-beta',
      title: 'Beta',
      status: 'in_progress',
      repos: [],
      sessions: [{ provider: 'codex', id: 'sess-beta', label: 'Beta Codex' }],
      taskDir: 'D:/workbench/tasks/task-beta',
      readmePath: 'D:/workbench/tasks/task-beta/README.md',
    },
  ];

  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[terminalProject]}
        selectedProject={terminalProject}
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
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  act(() => {
    lifecycle.registeredWorkspaceActions?.openTaskSession({ provider: 'agy', id: 'sess-alpha', label: 'Alpha AGY' });
  });
  expect(lifecycle.setSelectedTaskId).toHaveBeenLastCalledWith('task-alpha');

  // Switching Dockview active panel to Beta's README auto-selects task-beta.
  act(() => {
    for (const listener of lifecycle.activePanelListeners) {
      listener({
        panel: {
          id: 'file:beta',
          api: { component: 'file' },
          params: { kind: 'file', file: { name: 'README.md', path: 'D:/workbench/tasks/task-beta/README.md' } },
        },
      });
    }
  });
  expect(lifecycle.setSelectedTaskId).toHaveBeenLastCalledWith('task-beta');

  // Clicking back inside Alpha's already-mounted terminal pane re-focuses task-alpha.
  fireEvent.mouseDown(screen.getByTestId('terminal'));
  expect(lifecycle.setSelectedTaskId).toHaveBeenLastCalledWith('task-alpha');

  lifecycle.tasks = [];
});

test('launching a terminal under the pinned _friday task starts in tasks/_friday inside the active group', () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.activeGroupId = 'group-focused';

  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[terminalProject]}
        selectedProject={terminalProject}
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
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  lifecycle.addPanelCalls.length = 0;

  act(() => {
    lifecycle.registeredWorkspaceActions?.launchTaskTerminal({ taskId: '_friday', provider: 'agy' });
  });

  expect(lifecycle.addPanelCalls).toHaveLength(1);
  expect(lifecycle.addPanelCalls[0].component).toBe('terminal');
  expect(lifecycle.addPanelCalls[0].position).toEqual({ referenceGroup: 'group-focused' });
  expect((lifecycle.addPanelCalls[0].params?.project as Project | undefined)?.fullPath).toBe('D:/workbench/tasks/_friday');
  lifecycle.activeGroupId = undefined;
});

test('launching a brand-new terminal for a regular task defaults cwd to task.taskDir while resuming keeps existing session project cwd', () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.tasks = [
    {
      id: 'task-alpha',
      title: 'Alpha 任务',
      status: 'in_progress',
      repos: ['claudecodeui'],
      sessions: [{ provider: 'agy', id: 'sess-alpha-existing', label: '已有会话' }],
      taskDir: 'D:/workbench/tasks/task-alpha',
      readmePath: 'D:/workbench/tasks/task-alpha/README.md',
    },
  ];
  const projectWithExistingSession: Project = {
    ...terminalProject,
    sessions: [
      { id: 'sess-alpha-existing', summary: '已有会话', provider: 'agy' },
    ],
  };

  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[projectWithExistingSession]}
        selectedProject={projectWithExistingSession}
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
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  lifecycle.addPanelCalls.length = 0;

  act(() => {
    lifecycle.registeredWorkspaceActions?.launchTaskTerminal({ taskId: 'task-alpha', provider: 'agy' });
    lifecycle.registeredWorkspaceActions?.openTaskSession(
      { provider: 'agy', id: 'sess-alpha-existing', label: '已有会话' },
      'claudecodeui',
      'task-alpha',
    );
  });

  expect(lifecycle.addPanelCalls).toHaveLength(2);
  // New session defaults cwd to task.taskDir so the CLI reads tasks/task-alpha/AGENTS.md.
  expect((lifecycle.addPanelCalls[0].params?.project as Project | undefined)?.fullPath).toBe('D:/workbench/tasks/task-alpha');
  // Resuming an existing historical session keeps its original project cwd intact.
  expect((lifecycle.addPanelCalls[1].params?.project as Project | undefined)?.fullPath).toBe(terminalProject.fullPath);
  lifecycle.tasks = [];
});

test('openTaskSession preserves codex/claude provider when matched project.sessions item only sets provider without __provider', () => {
  lifecycle.addPanelCalls.length = 0;
  const projectWithCodexAndClaude: Project = {
    projectId: 'wb-proj',
    displayName: 'workbench',
    fullPath: '/Users/wangjintao/workbench',
    sessions: [
      { id: '01a23bee-9dea-7ca1-a638-edd3a530fbd2', summary: '排查 agy 慢速瓶颈', provider: 'codex' },
      { id: 'claude-sess-42', summary: 'Claude 调试', provider: 'claude' },
    ],
  };

  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[projectWithCodexAndClaude]}
        selectedProject={projectWithCodexAndClaude}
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
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  lifecycle.addPanelCalls.length = 0;

  act(() => {
    lifecycle.registeredWorkspaceActions?.openTaskSession({
      provider: 'codex',
      id: '01a23bee-9dea-7ca1-a638-edd3a530fbd2',
      label: '排查 agy 慢速瓶颈',
    });
  });

  expect(lifecycle.addPanelCalls).toHaveLength(1);
  const codexPanelSession = lifecycle.addPanelCalls[0].params?.session as ProjectSession | undefined;
  expect(codexPanelSession?.provider).toBe('codex');
  expect(codexPanelSession?.__provider).toBe('codex');

  act(() => {
    lifecycle.registeredWorkspaceActions?.openTaskSession({
      provider: 'claude',
      id: 'claude-sess-42',
      label: 'Claude 调试',
    });
  });

  expect(lifecycle.addPanelCalls).toHaveLength(2);
  const claudePanelSession = lifecycle.addPanelCalls[1].params?.session as ProjectSession | undefined;
  expect(claudePanelSession?.provider).toBe('claude');
  expect(claudePanelSession?.__provider).toBe('claude');
});

test('syncSessionTabTitle updates open Dockview terminal tab titles for both local and remote nodes while preserving [机器名] prefix', () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.panelSetTitleCalls.length = 0;

  const project: Project = {
    projectId: 'workbench',
    displayName: 'workbench',
    fullPath: 'D:/workbench',
    sessions: [
      { id: 'sess-local-1', summary: '旧本地会话', provider: 'codex' },
    ],
  };

  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[project]}
        selectedProject={project}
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
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  act(() => {
    lifecycle.registeredWorkspaceActions?.openTaskSession(
      { provider: 'codex', id: 'sess-local-1', label: '旧本地会话' },
      undefined,
      'task-local',
      'local',
    );
    lifecycle.registeredWorkspaceActions?.openTaskSession(
      { provider: 'agy', id: 'sess-remote-1', label: '旧远程会话' },
      undefined,
      'task-remote',
      'node-win',
    );
  });

  lifecycle.panelSetTitleCalls.length = 0;

  act(() => {
    lifecycle.registeredWorkspaceActions?.syncSessionTabTitle?.({
      sessionId: 'sess-local-1',
      title: '新本地会话',
      provider: 'codex',
      nodeId: 'local',
    });
    lifecycle.registeredWorkspaceActions?.syncSessionTabTitle?.({
      sessionId: 'sess-remote-1',
      title: '新远程会话',
      provider: 'agy',
      nodeId: 'node-win',
    });
  });

  expect(lifecycle.panelSetTitleCalls).toEqual([
    { id: 'session:sess-local-1', title: '新本地会话' },
    { id: 'session:node-win:sess-remote-1', title: '[Win工作机] 新远程会话' },
  ]);
});

test('opening a remote session does not snap back to local selectedSession on node refresh, prop rerender, or closing non-local tabs', () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.panelSetActiveCalls.length = 0;
  lifecycle.removePanelListeners.length = 0;

  const localFridaySession: ProjectSession = {
    id: 'friday-local-1',
    summary: '星期五会话',
    provider: 'agy',
    __provider: 'agy',
    __projectId: 'workbench',
  };
  const baseProject: Project = {
    projectId: 'workbench',
    displayName: 'workbench',
    fullPath: 'D:/workbench',
    sessions: [localFridaySession],
  };

  const renderWorkspace = (
    project: Project,
    session: ProjectSession,
    sessionSelectTrigger = 0,
  ) => (
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[project]}
        selectedProject={project}
        selectedSession={session}
        sessionSelectTrigger={sessionSelectTrigger}
        activeTab="shell"
        setActiveTab={vi.fn()}
        isMobile={false}
        onMenuClick={vi.fn()}
        isLoading={false}
        onShowSettings={vi.fn()}
        newSessionTrigger={0}
        onProjectSelect={vi.fn()}
        onProjectsRefresh={vi.fn()}
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>
  );

  const view = render(renderWorkspace(baseProject, localFridaySession, 0));

  // Switch to a remote node session while parent selectedSession remains the local Friday session.
  act(() => {
    lifecycle.registeredWorkspaceActions?.openTaskSession(
      { provider: 'codex', id: 'remote-win-1', label: 'Win 远程任务' },
      undefined,
      'task-remote',
      'node-win',
    );
  });

  lifecycle.panelSetActiveCalls.length = 0;

  // 1. Rerender with fresh project/session object references & rebuilt getNodeLabel/openSessionPanel.
  view.rerender(
    renderWorkspace(
      { ...baseProject, sessions: [{ ...localFridaySession }] },
      { ...localFridaySession },
      0,
    ),
  );
  expect(lifecycle.panelSetActiveCalls).toEqual([]);

  // 2. Close a file tab and a remote tab — neither should reset local lastOpenedSessionKeyRef.
  const latestRemoveListener = lifecycle.removePanelListeners.at(-1);
  act(() => {
    latestRemoveListener?.({
      id: 'file:workbench:D:/workbench/README.md',
      params: { kind: 'file', nodeId: 'local' },
    });
    latestRemoveListener?.({
      id: 'session:node-win:remote-win-2',
      params: {
        kind: 'terminal',
        nodeId: 'node-win',
        session: { id: 'remote-win-2', provider: 'codex' },
      },
    });
  });

  view.rerender(
    renderWorkspace(
      { ...baseProject, sessions: [{ ...localFridaySession }] },
      { ...localFridaySession },
      0,
    ),
  );
  expect(lifecycle.panelSetActiveCalls).toEqual([]);

  // 3. Explicit sidebar re-click on the local Friday session (sessionSelectTrigger increments) still focuses it.
  view.rerender(renderWorkspace(baseProject, localFridaySession, 1));
  expect(lifecycle.panelSetActiveCalls).toEqual(['session:friday-local-1']);
});

test('launching a first-time agent terminal uses explicit cwd + label and writes back sessionId to api.agents.update on bind', async () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.bindSession.mockClear();

  const updateSpy = vi
    .spyOn(api.agents, 'update')
    .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const changedListener = vi.fn();
  window.addEventListener('friday:agents-changed', changedListener);

  try {
    render(
      <PaletteOpsProvider>
        <WorkspaceMain
          projects={[terminalProject]}
          selectedProject={terminalProject}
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
          onRenameSession={async () => true}
        />
      </PaletteOpsProvider>,
    );

    lifecycle.addPanelCalls.length = 0;

    act(() => {
      lifecycle.registeredWorkspaceActions?.launchTaskTerminal({
        taskId: 'agent-new-1',
        provider: 'codex',
        nodeId: 'local',
        agentId: 'agent-new-1',
        cwd: '/Users/wangjintao/workbench/claudecodeui',
        label: '新同学',
      });
    });

    expect(lifecycle.addPanelCalls).toHaveLength(1);
    const launchParams = lifecycle.addPanelCalls[0].params as {
      project?: Project;
      initialProvider?: string;
      onSessionBound?: (panelId: string, sessionId: string, provider: string) => void;
    };
    expect(launchParams.project?.fullPath).toBe('/Users/wangjintao/workbench/claudecodeui');
    expect(launchParams.initialProvider).toBe('codex');
    expect(launchParams.onSessionBound).toBeTruthy();

    await act(async () => {
      launchParams.onSessionBound?.(lifecycle.addPanelCalls[0].id, 'sess-first-run-99', 'codex');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateSpy).toHaveBeenCalledWith(
      'agent-new-1',
      {
        sessionId: 'sess-first-run-99',
        provider: 'codex',
        launchCwd: '/Users/wangjintao/workbench/claudecodeui',
      },
      undefined,
    );
    expect(changedListener).toHaveBeenCalledTimes(1);
    // When taskId === agentId (launched from Team panel without a real task), do not call bindSession on a fake taskId.
    expect(lifecycle.bindSession).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('friday:agents-changed', changedListener);
    updateSpy.mockRestore();
  }
});

test('openTeamBoard opens a single team-board Dockview tab with custom tabComponent and focuses it on repeat calls', () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.panelSetActiveCalls.length = 0;

  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[terminalProject]}
        selectedProject={terminalProject}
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
        onRenameSession={async () => true}
      />
    </PaletteOpsProvider>,
  );

  lifecycle.addPanelCalls.length = 0;
  lifecycle.panelSetActiveCalls.length = 0;

  act(() => {
    lifecycle.registeredWorkspaceActions?.openTeamBoard?.();
  });

  expect(lifecycle.addPanelCalls).toHaveLength(1);
  expect(lifecycle.addPanelCalls[0]).toMatchObject({
    id: 'team-board',
    component: 'team-board',
    tabComponent: 'team-board',
    title: '团队看板',
  });

  act(() => {
    lifecycle.registeredWorkspaceActions?.openTeamBoard?.();
  });
  expect(lifecycle.addPanelCalls).toHaveLength(1);
  expect(lifecycle.panelSetActiveCalls).toContain('team-board');
});
