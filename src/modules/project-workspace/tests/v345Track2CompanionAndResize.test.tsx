import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PaletteOpsProvider } from '@/modules/command-palette';
import {
  buildFallbackProject,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
} from '@/modules/project-workspace/CompanionTerminalDockHost';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import { api } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { Project, ProjectSession } from '@/shared/types';

type MockDockPanel = {
  id: string;
  component: string;
  api: {
    id: string;
    component: string;
    close: ReturnType<typeof vi.fn>;
    setActive: ReturnType<typeof vi.fn>;
  };
  params?: Record<string, unknown>;
};

const harness = vi.hoisted(() => ({
  disableAutoResizingProp: undefined as boolean | undefined,
  layoutCalls: [] as Array<[number, number]>,
  isDisposed: false,
  initialPanels: [] as MockDockPanel[],
  addPanelSpy: vi.fn(),
  mountCountByTerminalId: new Map<string, number>(),
  unmountCountByTerminalId: new Map<string, number>(),
  lastOnSessionIdentified: null as null | ((sessionId: string, provider: string) => void),
  resizeCallbacks: [] as Array<ResizeObserverCallback>,
  resizeDisconnectSpy: vi.fn(),
  observedElements: [] as Element[],
  registeredWorkspaceActions: null as null | {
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
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: true, toggleDarkMode: vi.fn() }),
}));

vi.mock('@/modules/group-chat', () => ({
  lookupAuthoritativeAgentMeta: () => null,
  lookupAuthoritativeAvatarPokemonId: () => null,
  useGroupChatOptional: () => ({
    totalUnreadCount: 0,
    registerOpenGroupChatPanel: vi.fn(),
    openGroupChat: vi.fn(),
    members: [],
    agentAvatarIndex: null,
  }),
}));

vi.mock('@/modules/nodes', () => ({
  NodePillSwitcher: () => null,
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'node-linux', name: 'Linux测试机', displayName: 'Linux测试机', status: 'online', isLocal: false, platform: 'linux' },
    ],
    onlineNodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'node-linux', name: 'Linux测试机', displayName: 'Linux测试机', status: 'online', isLocal: false, platform: 'linux' },
    ],
    activeNodeId: 'local',
    activeNode: { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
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
    getNodeLabel: (nodeId?: string | null) => {
      if (nodeId === 'node-win') return 'Win工作机';
      if (nodeId === 'node-linux') return 'Linux测试机';
      return 'MacBook';
    },
  }),
}));

vi.mock('@/modules/tasks', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    KanbanBoard: () => <div data-testid="kanban" />,
    useTasks: () => ({
      tasks: [],
      availableRepos: [],
      workbenchRoot: '/Users/wangjintao/workbench',
      workbenchProjectId: 'mac-wb',
      selectedTaskId: null,
      setSelectedTaskId: vi.fn(),
      setFocusedTask: vi.fn(),
      getNodeSnapshot: (nodeId?: string | null) => {
        if (nodeId === 'node-win') {
          return {
            tasks: [],
            availableRepos: [],
            workbenchRoot: 'D:/workbench',
            workbenchProjectId: 'win-wb',
            repoGitSummaries: {},
            isLoading: false,
            error: null,
            isOffline: false,
          };
        }
        if (nodeId === 'node-linux') {
          // Simulates cold remote Linux node with no loaded workbenchRoot snapshot yet.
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
        return {
          tasks: [],
          availableRepos: [],
          workbenchRoot: '/Users/wangjintao/workbench',
          workbenchProjectId: 'mac-wb',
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
      registerWorkspaceActions: (actions: typeof harness.registeredWorkspaceActions) => {
        harness.registeredWorkspaceActions = actions;
        return () => {
          harness.registeredWorkspaceActions = null;
        };
      },
    }),
  };
});

vi.mock('@/modules/project-workspace/WorkspaceErrorBoundary', () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/modules/code-editor', () => ({
  FileReadOnlyViewer: () => <div data-testid="editor" />,
}));

vi.mock('@/modules/project-workspace/WorkspaceTerminal', () => ({
  default: function MockWorkspaceTerminal({
    project,
    session,
    initialTerminalId,
    nodeId,
    isPlainShell,
    onSessionIdentified,
  }: {
    project: Project;
    session: ProjectSession | null;
    initialTerminalId?: string;
    nodeId?: string;
    isPlainShell?: boolean;
    onSessionIdentified?: (sessionId: string, provider: string) => void;
  }) {
    const key = initialTerminalId || session?.id || 'term';
    harness.lastOnSessionIdentified = onSessionIdentified ?? null;
    useEffect(() => {
      harness.mountCountByTerminalId.set(key, (harness.mountCountByTerminalId.get(key) ?? 0) + 1);
      return () => {
        harness.unmountCountByTerminalId.set(key, (harness.unmountCountByTerminalId.get(key) ?? 0) + 1);
      };
    }, [key]);
    return (
      <div
        data-testid="mock-workspace-terminal"
        data-node-id={nodeId ?? 'local'}
        data-project-path={project.fullPath || project.path}
        data-plain-shell={isPlainShell ? 'true' : 'false'}
        data-session-id={session?.id ?? ''}
      />
    );
  },
}));

vi.mock('dockview-react', () => ({
  themeDracula: { name: 'dracula', className: 'dockview-theme-dracula' },
  themeLight: { name: 'light', className: 'dockview-theme-light' },
  DockviewReact: ({
    disableAutoResizing,
    onReady,
  }: {
    disableAutoResizing?: boolean;
    onReady: (event: { api: Record<string, unknown> }) => void;
  }) => {
    harness.disableAutoResizingProp = disableAutoResizing;
    useEffect(() => {
      const panels = [...harness.initialPanels];
      const api = {
        get isDisposed() {
          return harness.isDisposed;
        },
        get groups() {
          return [{ id: 'g1', api: { isMaximized: () => false } }];
        },
        get activeGroup() {
          return { id: 'g1', api: { isMaximized: () => false } };
        },
        get panels() {
          return panels;
        },
        get activePanel() {
          return panels[0] ?? null;
        },
        getPanel: (id: string) => panels.find((p) => p.id === id),
        addPanel: (item: Record<string, unknown>) => {
          harness.addPanelSpy(item);
          return item;
        },
        layout: (width: number, height: number) => {
          harness.layoutCalls.push([width, height]);
        },
        onDidActivePanelChange: () => ({ dispose: () => undefined }),
        onDidAddPanel: () => ({ dispose: () => undefined }),
        onDidRemovePanel: () => ({ dispose: () => undefined }),
        onDidAddGroup: () => ({ dispose: () => undefined }),
        onDidRemoveGroup: () => ({ dispose: () => undefined }),
        onDidLayoutChange: () => ({ dispose: () => undefined }),
        onDidMaximizedGroupChange: () => ({ dispose: () => undefined }),
      };
      onReady({ api });
    }, [onReady]);

    return <div data-testid="mock-dockview-react" />;
  },
}));

const MAC_PROJECT: Project = {
  projectId: 'mac-wb',
  displayName: 'workbench',
  path: '/Users/wangjintao/workbench',
  fullPath: '/Users/wangjintao/workbench',
};

const originalResizeObserver = globalThis.ResizeObserver;

describe('FRIDAY v3.4.5 Track 2 (#3 Companion Unification, #5 Sync ResizeObserver, #7 Remote Shell Path)', () => {
  beforeEach(() => {
    setCurrentSelfPeerId('local');
    harness.disableAutoResizingProp = undefined;
    harness.layoutCalls.length = 0;
    harness.isDisposed = false;
    harness.initialPanels = [];
    harness.addPanelSpy.mockReset();
    harness.mountCountByTerminalId.clear();
    harness.unmountCountByTerminalId.clear();
    harness.lastOnSessionIdentified = null;
    harness.resizeCallbacks.length = 0;
    harness.resizeDisconnectSpy.mockReset();
    harness.observedElements.length = 0;
    harness.registeredWorkspaceActions = null;

    class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        harness.resizeCallbacks.push(cb);
      }
      observe(el: Element) {
        harness.observedElements.push(el);
      }
      unobserve() {}
      disconnect() {
        harness.resizeDisconnectSpy();
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
    globalThis.ResizeObserver = originalResizeObserver;
    setCurrentSelfPeerId('');
  });

  test('#3 & v3.5.0 startup sanitization strips stale legacy Dockview terminal and file panels while preserving chat/files panels', () => {
    const chatClose = vi.fn();
    const staleTerm1Close = vi.fn();
    const staleTerm2Close = vi.fn();
    const staleFileClose = vi.fn();
    const filesWorkspaceClose = vi.fn();

    harness.initialPanels = [
      {
        id: 'group-chat',
        component: 'groupChat',
        api: { id: 'group-chat', component: 'groupChat', close: chatClose, setActive: vi.fn() },
      },
      {
        id: 'terminal:legacy-1',
        component: 'terminal',
        api: { id: 'terminal:legacy-1', component: 'terminal', close: staleTerm1Close, setActive: vi.fn() },
      },
      {
        id: 'session:legacy-2',
        component: 'terminal',
        api: { id: 'session:legacy-2', component: 'terminal', close: staleTerm2Close, setActive: vi.fn() },
      },
      {
        id: 'file:readme',
        component: 'file',
        api: { id: 'file:readme', component: 'file', close: staleFileClose, setActive: vi.fn() },
      },
      {
        id: 'files-workspace',
        component: 'files',
        api: { id: 'files-workspace', component: 'files', close: filesWorkspaceClose, setActive: vi.fn() },
      },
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

    expect(staleTerm1Close).toHaveBeenCalledTimes(1);
    expect(staleTerm2Close).toHaveBeenCalledTimes(1);
    expect(staleFileClose).toHaveBeenCalledTimes(1);
    expect(chatClose).not.toHaveBeenCalled();
    expect(filesWorkspaceClose).not.toHaveBeenCalled();
  });

  test('#3 cold-start agent bind keeps live terminal mounted without remounting and reuses bound capsule on subsequent opens', async () => {
    const updateSpy = vi
      .spyOn(api.agents, 'update')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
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
          taskId: 'task-management',
          agentId: 'eng-2',
          provider: 'codex',
          nodeId: 'local',
          cwd: '/Users/wangjintao/workbench/friday',
          label: '工程 2 号',
        });
      });

      expect(harness.addPanelSpy).not.toHaveBeenCalled();
      expect(screen.getAllByTestId('mock-workspace-terminal')).toHaveLength(1);
      const initialMountEntries = Array.from(harness.mountCountByTerminalId.entries());
      expect(initialMountEntries).toHaveLength(1);
      const [termKey, mountCountBefore] = initialMountEntries[0];
      expect(mountCountBefore).toBe(1);

      // CLI reports bound sessionId -> calls api.agents.update without remounting the live terminal pane!
      await act(async () => {
        harness.lastOnSessionIdentified?.('cold-bound-sess-42', 'codex');
        await Promise.resolve();
      });

      expect(updateSpy).toHaveBeenCalledWith(
        'eng-2',
        {
          sessionId: 'cold-bound-sess-42',
          provider: 'codex',
          launchCwd: '/Users/wangjintao/workbench/friday',
        },
        undefined,
      );
      expect(changedListener).toHaveBeenCalledTimes(1);
      expect(harness.mountCountByTerminalId.get(termKey)).toBe(1);
      expect(harness.unmountCountByTerminalId.get(termKey) ?? 0).toBe(0);

      // Subsequent openTaskSession with that newly bound sessionId reuses the SAME capsule (zero duplicate tabs).
      act(() => {
        harness.registeredWorkspaceActions?.openTaskSession(
          { provider: 'codex', id: 'cold-bound-sess-42', label: '工程 2 号' },
          undefined,
          'task-management',
          'local',
        );
      });

      expect(screen.getAllByTestId('mock-workspace-terminal')).toHaveLength(1);
      expect(harness.addPanelSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('friday:agents-changed', changedListener);
      updateSpy.mockRestore();
    }
  });

  test('#5 passes disableAutoResizing to DockviewReact and synchronously syncs api.layout(w, h) via ResizeObserver with dedup, disposed guard, and cleanup', () => {
    const { unmount } = render(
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

    expect(harness.disableAutoResizingProp).toBe(true);
    const subtreeEl = screen.getByTestId('workspace-dockview-subtree');
    expect(harness.observedElements).toContain(subtreeEl);
    expect(harness.resizeCallbacks.length).toBeGreaterThanOrEqual(1);

    const triggerResize = (width: number, height: number) => {
      for (const cb of harness.resizeCallbacks) {
        cb(
          [{ contentRect: { width, height } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      }
    };

    // 1. Non-zero resize calls api.layout synchronously (zero rAF needed).
    act(() => {
      triggerResize(920, 740);
    });
    expect(harness.layoutCalls).toEqual([[920, 740]]);

    // 2. Identical (width, height) is deduplicated.
    act(() => {
      triggerResize(920, 740);
    });
    expect(harness.layoutCalls).toEqual([[920, 740]]);

    // 3. Zero-sized rect is ignored.
    act(() => {
      triggerResize(0, 0);
    });
    expect(harness.layoutCalls).toEqual([[920, 740]]);

    // 4. Sidebar collapse width jump calls api.layout synchronously with new width.
    act(() => {
      triggerResize(1180, 740);
    });
    expect(harness.layoutCalls).toEqual([
      [920, 740],
      [1180, 740],
    ]);

    // 5. Disposed Dockview API is guarded.
    harness.isDisposed = true;
    act(() => {
      triggerResize(1280, 800);
    });
    expect(harness.layoutCalls).toEqual([
      [920, 740],
      [1180, 740],
    ]);

    // 6. Unmount disconnects ResizeObserver cleanly.
    unmount();
    expect(harness.resizeDisconnectSpy).toHaveBeenCalledTimes(1);
  });

  test('#7 buildFallbackProject isolates remote Linux/Win nodes from Mac local selectedProject path', () => {
    // 1. Remote node with resolved workbenchRoot uses that remote root.
    const winResolved: Project = {
      projectId: 'win-wb',
      displayName: 'Win',
      path: 'D:/workbench',
      fullPath: 'D:/workbench',
      nodeId: 'node-win',
    };
    expect(
      buildFallbackProject('node-win', undefined, undefined, MAC_PROJECT, [MAC_PROJECT], 'local', winResolved).path,
    ).toBe('D:/workbench');

    // 2. Remote Linux node with NO snapshot yet falls back to '.' — NEVER Mac's `/Users/wangjintao/workbench`!
    const linuxFallback = buildFallbackProject(
      'node-linux',
      undefined,
      undefined,
      MAC_PROJECT,
      [MAC_PROJECT],
      'local',
      null,
    );
    expect(linuxFallback.path).toBe('.');
    expect(linuxFallback.fullPath).toBe('.');
    expect(linuxFallback.path).not.toContain('/Users/');

    // 3. Remote node with explicit cwd uses that exact cwd.
    const linuxExplicit = buildFallbackProject(
      'node-linux',
      '/home/ubuntu/repo',
      'Ubuntu Repo',
      MAC_PROJECT,
      [MAC_PROJECT],
      'local',
      null,
    );
    expect(linuxExplicit.path).toBe('/home/ubuntu/repo');
    expect(linuxExplicit.displayName).toBe('Ubuntu Repo');

    // 4. Local Mac node without cwd still resolves Mac selectedProject.
    const localResolved = buildFallbackProject(
      'local',
      undefined,
      undefined,
      MAC_PROJECT,
      [MAC_PROJECT],
      'local',
      null,
    );
    expect(localResolved.path).toBe('/Users/wangjintao/workbench');
  });

  test('#7 Companion + Shell menu launches remote Linux/Win shells with node-safe cwd (never Mac path)', () => {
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

    // Open companion drawer with a local plain shell first so the `+ Shell ▾` header is visible.
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, { detail: { isPlainShell: true } }),
      );
    });

    // Open `+ Shell ▾` node menu -> choose remote Linux node (no snapshot loaded yet).
    fireEvent.click(screen.getByTestId('companion-add-shell-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Linux测试机/ }));

    // Open `+ Shell ▾` node menu -> choose remote Win node (snapshot has D:/workbench).
    fireEvent.click(screen.getByTestId('companion-add-shell-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Win工作机/ }));

    const terminals = screen.getAllByTestId('mock-workspace-terminal');
    expect(terminals).toHaveLength(3);

    const localTerm = terminals.find((el) => el.getAttribute('data-node-id') === 'local');
    const linuxTerm = terminals.find((el) => el.getAttribute('data-node-id') === 'node-linux');
    const winTerm = terminals.find((el) => el.getAttribute('data-node-id') === 'node-win');

    expect(localTerm?.getAttribute('data-project-path')).toBe('/Users/wangjintao/workbench');
    expect(linuxTerm?.getAttribute('data-project-path')).toBe('.');
    expect(winTerm?.getAttribute('data-project-path')).toBe('D:/workbench');
  });

  test('#3 companion z-[9450] layering, CSS inset vars across bottom/right/fullscreen/collapse/unmount, and Shell menu direction', () => {
    const { unmount } = render(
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

    const rootStyle = document.documentElement.style;
    expect(rootStyle.getPropertyValue('--friday-companion-inset-bottom')).toBe('0px');
    expect(rootStyle.getPropertyValue('--friday-companion-inset-right')).toBe('0px');

    // 1. Open bottom-docked companion terminal -> z-[9450], ResizeObserver publishes bottom inset, menu opens upward.
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, { detail: { isPlainShell: true } }),
      );
    });
    const dockEl = screen.getByTestId('companion-terminal-dock');
    expect(dockEl.className).toContain('z-[9450]');
    expect(harness.observedElements).toContain(dockEl);

    act(() => {
      const latestCb = harness.resizeCallbacks[harness.resizeCallbacks.length - 1];
      latestCb?.([{ contentRect: { width: 1200, height: 354 } } as ResizeObserverEntry], {} as ResizeObserver);
    });
    expect(rootStyle.getPropertyValue('--friday-companion-inset-bottom')).toBe('354px');
    expect(rootStyle.getPropertyValue('--friday-companion-inset-right')).toBe('0px');

    fireEvent.click(screen.getByTestId('companion-add-shell-btn'));
    expect(screen.getByTestId('companion-shell-node-menu').className).toContain('bottom-[calc(100%+6px)]');
    fireEvent.click(screen.getByTestId('companion-add-shell-btn'));

    // 2. Switch to right dock -> z-[9450], publishes right inset & clears bottom inset, menu opens downward.
    fireEvent.click(screen.getByTestId('companion-dock-toggle'));
    expect(dockEl.getAttribute('data-dock-mode')).toBe('right');
    expect(dockEl.className).toContain('z-[9450]');
    expect(rootStyle.getPropertyValue('--friday-companion-inset-bottom')).toBe('0px');
    expect(rootStyle.getPropertyValue('--friday-companion-inset-right')).toMatch(/^\d+px$/);
    expect(rootStyle.getPropertyValue('--friday-companion-inset-right')).not.toBe('0px');

    fireEvent.click(screen.getByTestId('companion-add-shell-btn'));
    expect(screen.getByTestId('companion-shell-node-menu').className).toContain('top-[calc(100%+6px)]');
    fireEvent.click(screen.getByTestId('companion-add-shell-btn'));

    // 3. Switch to fullscreen -> fixed inset-y-0 md:left-[44px] z-[9450], clears both insets, menu opens downward.
    fireEvent.click(screen.getByTestId('companion-fullscreen-toggle'));
    expect(dockEl.getAttribute('data-dock-mode')).toBe('fullscreen');
    expect(dockEl.className).toContain('fixed');
    expect(dockEl.className).toContain('md:left-[44px]');
    expect(dockEl.className).toContain('z-[9450]');
    expect(rootStyle.getPropertyValue('--friday-companion-inset-bottom')).toBe('0px');
    expect(rootStyle.getPropertyValue('--friday-companion-inset-right')).toBe('0px');

    fireEvent.click(screen.getByTestId('companion-add-shell-btn'));
    expect(screen.getByTestId('companion-shell-node-menu').className).toContain('top-[calc(100%+6px)]');

    // 4. Exit fullscreen back to right dock, then collapse -> clears both insets cleanly.
    fireEvent.click(screen.getByTestId('companion-fullscreen-toggle'));
    expect(rootStyle.getPropertyValue('--friday-companion-inset-right')).not.toBe('0px');
    fireEvent.click(screen.getByTestId('companion-collapse-btn'));
    expect(rootStyle.getPropertyValue('--friday-companion-inset-bottom')).toBe('0px');
    expect(rootStyle.getPropertyValue('--friday-companion-inset-right')).toBe('0px');

    // 5. Re-open and unmount -> unmount cleanup resets both insets to 0px.
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, { detail: { isPlainShell: true } }),
      );
    });
    expect(rootStyle.getPropertyValue('--friday-companion-inset-right')).not.toBe('0px');
    unmount();
    expect(rootStyle.getPropertyValue('--friday-companion-inset-bottom')).toBe('0px');
    expect(rootStyle.getPropertyValue('--friday-companion-inset-right')).toBe('0px');
  });
});
