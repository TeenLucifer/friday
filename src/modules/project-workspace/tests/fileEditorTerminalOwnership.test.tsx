import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { PaletteOpsProvider, usePaletteOps } from '@/modules/command-palette';
import {
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
  type OpenCompanionTerminalDetail,
} from '@/modules/project-workspace/CompanionTerminalDockHost';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import { api } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { CodeEditorFile, Project, ProjectSession } from '@/shared/types';

const lifecycle = vi.hoisted(() => ({
  mount: vi.fn(),
  unmount: vi.fn(),
  setSelectedTaskId: vi.fn(),
  companionOpenCalls: [] as OpenCompanionTerminalDetail[],
  lastOnSessionIdentified: null as null | ((sessionId: string, provider: string) => void),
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
}));

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));
vi.mock('@/modules/nodes', () => ({
  NodePillSwitcher: () => null,
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [
      { id: 'local', name: '本机', displayName: '本机', status: 'online', isLocal: true },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false },
    ],
    onlineNodes: [
      { id: 'local', name: '本机', displayName: '本机', status: 'online', isLocal: true },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false },
    ],
    activeNodeId: 'local',
    activeNode: { id: 'local', name: '本机', displayName: '本机', status: 'online', isLocal: true },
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
vi.mock('@/modules/code-editor', () => ({
  CodeEditor: ({ file }: { file: CodeEditorFile }) => <div data-testid="editor" data-project={file.projectId}>{file.path}</div>,
}));
vi.mock('@/modules/project-workspace/WorkspaceTerminal', () => ({
  default: function Terminal({
    project,
    session,
    onSessionIdentified,
  }: {
    project: Project;
    session: ProjectSession | null;
    onSessionIdentified?: (sessionId: string, provider: string) => void;
  }) {
    lifecycle.lastOnSessionIdentified = onSessionIdentified ?? null;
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

const onCompanionOpen = (event: Event) => {
  const detail = (event as CustomEvent<OpenCompanionTerminalDetail | undefined>).detail;
  if (detail) lifecycle.companionOpenCalls.push(detail);
};

beforeEach(() => {
  setCurrentSelfPeerId('local');
  lifecycle.companionOpenCalls.length = 0;
  lifecycle.lastOnSessionIdentified = null;
  window.addEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onCompanionOpen);
});

afterEach(() => {
  window.removeEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onCompanionOpen);
  setCurrentSelfPeerId('');
});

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

test('opening code files adds tabs inside active group while images route to lightbox and sessions/terminals route to companion dock', () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.activeGroupId = 'group-focused';

  render(
    <PaletteOpsProvider>
      <OpenFile />
      <WorkspaceMain
        projects={[terminalProject]}
        selectedProject={terminalProject}
        selectedSession={null}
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
  lifecycle.companionOpenCalls.length = 0;

  fireEvent.click(screen.getByRole('button', { name: 'Open other file' }));
  act(() => {
    lifecycle.registeredWorkspaceActions?.openTaskFile('D:/workbench/tasks/demo/screenshot.png');
    lifecycle.registeredWorkspaceActions?.openTaskSession({ provider: 'agy', id: 'sess-99', label: 'Demo AGY' });
    lifecycle.registeredWorkspaceActions?.launchTaskTerminal({ taskId: 'demo', provider: 'codex' });
  });

  // Image file (.png) is intercepted by ImageLightboxModal; sessions/terminals route to CompanionTerminalDockHost (zero Dockview terminal tabs).
  expect(lifecycle.addPanelCalls).toHaveLength(1);
  expect(lifecycle.addPanelCalls[0].component).toBe('file');
  expect(lifecycle.addPanelCalls[0].position).toEqual({ referenceGroup: 'group-focused' });
  expect(lifecycle.companionOpenCalls).toHaveLength(2);
  expect(screen.getByTestId('companion-terminal-dock').getAttribute('data-open')).toBe('true');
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

test('launching a terminal under the pinned _friday task starts in tasks/_friday inside companion dock', () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.activeGroupId = 'group-focused';

  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[terminalProject]}
        selectedProject={terminalProject}
        selectedSession={null}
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
  lifecycle.companionOpenCalls.length = 0;

  act(() => {
    lifecycle.registeredWorkspaceActions?.launchTaskTerminal({ taskId: '_friday', provider: 'agy' });
  });

  expect(lifecycle.addPanelCalls).toHaveLength(0);
  expect(lifecycle.companionOpenCalls).toHaveLength(1);
  expect(lifecycle.companionOpenCalls[0].project?.fullPath).toBe('D:/workbench/tasks/_friday');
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
  lifecycle.companionOpenCalls.length = 0;

  act(() => {
    lifecycle.registeredWorkspaceActions?.launchTaskTerminal({ taskId: 'task-alpha', provider: 'agy' });
    lifecycle.registeredWorkspaceActions?.openTaskSession(
      { provider: 'agy', id: 'sess-alpha-existing', label: '已有会话' },
      'claudecodeui',
      'task-alpha',
    );
  });

  expect(lifecycle.addPanelCalls).toHaveLength(0);
  expect(lifecycle.companionOpenCalls).toHaveLength(2);
  // New session defaults cwd to task.taskDir so the CLI reads tasks/task-alpha/AGENTS.md.
  expect(lifecycle.companionOpenCalls[0].project?.fullPath).toBe('D:/workbench/tasks/task-alpha');
  // Resuming an existing historical session keeps its original project cwd intact.
  expect(lifecycle.companionOpenCalls[1].project?.fullPath).toBe(terminalProject.fullPath);
  lifecycle.tasks = [];
});

test('openTaskSession preserves codex/claude provider when matched project.sessions item only sets provider without __provider', () => {
  lifecycle.addPanelCalls.length = 0;
  const projectWithCodexAndClaude: Project = {
    projectId: 'wb-proj',
    displayName: 'workbench',
    fullPath: '/Users/dev/workbench',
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
  lifecycle.companionOpenCalls.length = 0;

  act(() => {
    lifecycle.registeredWorkspaceActions?.openTaskSession({
      provider: 'codex',
      id: '01a23bee-9dea-7ca1-a638-edd3a530fbd2',
      label: '排查 agy 慢速瓶颈',
    });
  });

  expect(lifecycle.addPanelCalls).toHaveLength(0);
  expect(lifecycle.companionOpenCalls).toHaveLength(1);
  expect(lifecycle.companionOpenCalls[0].provider).toBe('codex');
  expect(lifecycle.companionOpenCalls[0].session?.provider).toBe('codex');
  expect(lifecycle.companionOpenCalls[0].session?.__provider).toBe('codex');

  act(() => {
    lifecycle.registeredWorkspaceActions?.openTaskSession({
      provider: 'claude',
      id: 'claude-sess-42',
      label: 'Claude 调试',
    });
  });

  expect(lifecycle.addPanelCalls).toHaveLength(0);
  expect(lifecycle.companionOpenCalls).toHaveLength(2);
  expect(lifecycle.companionOpenCalls[1].provider).toBe('claude');
  expect(lifecycle.companionOpenCalls[1].session?.provider).toBe('claude');
  expect(lifecycle.companionOpenCalls[1].session?.__provider).toBe('claude');
});

test('syncSessionTabTitle updates open companion terminal capsule titles for both local and remote nodes', () => {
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

  const tabsBar = screen.getByTestId('companion-terminal-tabs');
  expect(tabsBar.textContent).toContain('旧本地会话');
  expect(tabsBar.textContent).toContain('旧远程会话');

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

  expect(tabsBar.textContent).toContain('新本地会话');
  expect(tabsBar.textContent).toContain('新远程会话');
  expect(tabsBar.textContent).not.toContain('旧本地会话');
  expect(tabsBar.textContent).not.toContain('旧远程会话');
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

  lifecycle.companionOpenCalls.length = 0;

  // 1. Rerender with fresh project/session object references & rebuilt getNodeLabel/openSessionPanel.
  view.rerender(
    renderWorkspace(
      { ...baseProject, sessions: [{ ...localFridaySession }] },
      { ...localFridaySession },
      0,
    ),
  );
  expect(lifecycle.companionOpenCalls).toEqual([]);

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
  expect(lifecycle.companionOpenCalls).toEqual([]);

  // 3. Explicit sidebar re-click on the local Friday session (sessionSelectTrigger increments) still focuses it.
  view.rerender(renderWorkspace(baseProject, localFridaySession, 1));
  expect(lifecycle.companionOpenCalls).toHaveLength(1);
  expect(lifecycle.companionOpenCalls[0].sessionId).toBe('friday-local-1');
});

test('launching a first-time agent terminal uses explicit cwd + label and writes back sessionId to api.agents.update on bind', async () => {
  lifecycle.addPanelCalls.length = 0;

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
    lifecycle.companionOpenCalls.length = 0;

    act(() => {
      lifecycle.registeredWorkspaceActions?.launchTaskTerminal({
        taskId: 'agent-new-1',
        provider: 'codex',
        nodeId: 'local',
        agentId: 'agent-new-1',
        cwd: '/Users/dev/workbench/claudecodeui',
        label: '新同学',
      });
    });

    expect(lifecycle.addPanelCalls).toHaveLength(0);
    expect(lifecycle.companionOpenCalls).toHaveLength(1);
    expect(lifecycle.companionOpenCalls[0].project?.fullPath).toBe('/Users/dev/workbench/claudecodeui');
    expect(lifecycle.companionOpenCalls[0].provider).toBe('codex');
    expect(lifecycle.lastOnSessionIdentified).toBeTruthy();

    await act(async () => {
      lifecycle.lastOnSessionIdentified?.('sess-first-run-99', 'codex');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateSpy).toHaveBeenCalledWith(
      'agent-new-1',
      {
        sessionId: 'sess-first-run-99',
        provider: 'codex',
        launchCwd: '/Users/dev/workbench/claudecodeui',
      },
      undefined,
    );
    expect(changedListener).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener('friday:agents-changed', changedListener);
    updateSpy.mockRestore();
  }
});

test('openKanban opens a single unified Workbench Dockview tab and focuses it on repeat calls', () => {
  lifecycle.addPanelCalls.length = 0;
  lifecycle.panelSetActiveCalls.length = 0;

  render(
    <PaletteOpsProvider>
      <WorkspaceMain
        projects={[terminalProject]}
        selectedProject={terminalProject}
        selectedSession={null}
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
    lifecycle.registeredWorkspaceActions?.openKanban?.();
  });

  expect(lifecycle.addPanelCalls).toHaveLength(1);
  expect(lifecycle.addPanelCalls[0]).toMatchObject({
    id: 'kanban',
    component: 'kanban',
    title: '工作台',
  });

  act(() => {
    lifecycle.registeredWorkspaceActions?.openKanban?.();
  });
  expect(lifecycle.addPanelCalls).toHaveLength(1);
  expect(lifecycle.panelSetActiveCalls).toContain('kanban');
});

test('image lightbox gallery cancels stale slow directory hydration, revokes late URLs on close, and retains 41st image', async () => {
  const opened: Array<{ filename: string; count: number }> = [];
  const revokedUrls: string[] = [];
  let blobSeq = 0;

  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: () => `blob:gallery-${++blobSeq}`,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: (url: string) => {
      revokedUrls.push(url);
    },
  });

  const readBlobSpy = vi.spyOn(api, 'readFileBlob').mockImplementation(async () => new Response('img-bytes'));
  const onOpen = (e: Event) => {
    const detail = (e as CustomEvent<{ items: Array<{ filename: string }>; initialIndex: number }>).detail;
    opened.push({
      filename: detail.items[detail.initialIndex]?.filename ?? '',
      count: detail.items.length,
    });
  };
  window.addEventListener('friday:open-image-lightbox', onOpen);

  try {
    let releaseSlowA!: (resp: Response) => void;
    const slowA = new Promise<Response>((resolve) => {
      releaseSlowA = resolve;
    });
    const getFilesSpy = vi
      .spyOn(api, 'getFiles')
      .mockImplementationOnce(() => slowA)
      .mockResolvedValueOnce(new Response('[]'));

    render(
      <PaletteOpsProvider>
        <WorkspaceMain
          projects={[terminalProject]}
          selectedProject={terminalProject}
          selectedSession={null}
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

    const dir = 'D:/workbench/tasks/demo/';
    // 1. Open slow A, then immediately open B before A's directory list resolves.
    act(() => {
      lifecycle.registeredWorkspaceActions?.openTaskFile(`${dir}a.png`);
    });
    await vi.waitFor(() => expect(opened.at(-1)?.filename).toBe('a.png'));

    act(() => {
      lifecycle.registeredWorkspaceActions?.openTaskFile(`${dir}b.png`);
    });
    await vi.waitFor(() => expect(opened.at(-1)?.filename).toBe('b.png'));

    releaseSlowA(
      new Response(JSON.stringify(['a.png', 'c.png'].map((name) => ({ path: `${dir}${name}`, name, type: 'file' })))),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(opened.at(-1)?.filename).toBe('b.png');

    // 2. Opening 41st image in a 41-image directory retains '41.png' as selected after hydration.
    const files41 = Array.from({ length: 41 }, (_, i) => `${i + 1}.png`);
    getFilesSpy.mockResolvedValueOnce(
      new Response(JSON.stringify(files41.map((name) => ({ path: `${dir}${name}`, name, type: 'file' })))),
    );
    act(() => {
      lifecycle.registeredWorkspaceActions?.openTaskFile(`${dir}41.png`);
    });
    await vi.waitFor(() => expect(opened.at(-1)).toEqual({ filename: '41.png', count: 40 }));

    // 3. Closing the lightbox mid-hydration prevents reopening and revokes any late-created blob URLs.
    let releaseClosingSib!: (resp: Response) => void;
    const closingSibPromise = new Promise<Response>((resolve) => {
      releaseClosingSib = resolve;
    });
    getFilesSpy.mockResolvedValueOnce(
      new Response(JSON.stringify(['z1.png', 'z2.png'].map((name) => ({ path: `${dir}${name}`, name, type: 'file' })))),
    );
    readBlobSpy
      .mockResolvedValueOnce(new Response('primary-z1'))
      .mockImplementationOnce(() => closingSibPromise);

    const countBeforeZ = opened.length;
    act(() => {
      lifecycle.registeredWorkspaceActions?.openTaskFile(`${dir}z1.png`);
    });
    await vi.waitFor(() => expect(opened.length).toBe(countBeforeZ + 1));
    const eventsAfterPrimaryZ = opened.length;

    window.dispatchEvent(new CustomEvent('friday:close-image-lightbox'));
    releaseClosingSib(new Response('late-z2'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(opened.length).toBe(eventsAfterPrimaryZ);
    getFilesSpy.mockRestore();
  } finally {
    window.removeEventListener('friday:open-image-lightbox', onOpen);
    readBlobSpy.mockRestore();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: origCreate });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: origRevoke });
    expect(Array.isArray(revokedUrls)).toBe(true);
  }
});
