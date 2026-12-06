import { useEffect } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    ws: null,
    sendMessage: vi.fn(),
    latestMessage: null,
    isConnected: false,
    subscribe: () => () => undefined,
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' }],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
}));

const { TasksProvider, useTasks } = await import('@/modules/tasks/context/TasksContext');

afterEach(() => {
  cleanup();
});

test('TasksProvider forwards registered openTeamBoard and openNewTerminal through workspaceActions', () => {
  const registeredOpenKanban = vi.fn();
  const registeredOpenTeamBoard = vi.fn();
  const registeredOpenNewTerminal = vi.fn();
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      JSON.stringify({ tasks: [], availableRepos: [], workbenchRoot: '/tmp', workbenchProjectId: null }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  function Harness() {
    const { registerWorkspaceActions, workspaceActions } = useTasks();

    useEffect(() => registerWorkspaceActions({
      openKanban: registeredOpenKanban,
      openTeamBoard: registeredOpenTeamBoard,
      openNewTerminal: registeredOpenNewTerminal,
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    }), [registerWorkspaceActions]);

    return (
      <div>
        <button type="button" data-testid="btn-kanban" onClick={() => workspaceActions.openKanban()}>
          kanban
        </button>
        <button type="button" data-testid="btn-team-board" onClick={() => workspaceActions.openTeamBoard?.()}>
          team-board
        </button>
        <button type="button" data-testid="btn-new-terminal" onClick={() => workspaceActions.openNewTerminal?.()}>
          new-terminal
        </button>
      </div>
    );
  }

  try {
    render(
      <TasksProvider>
        <Harness />
      </TasksProvider>,
    );

    fireEvent.click(screen.getByTestId('btn-kanban'));
    fireEvent.click(screen.getByTestId('btn-team-board'));
    fireEvent.click(screen.getByTestId('btn-new-terminal'));

    expect(registeredOpenKanban).toHaveBeenCalledTimes(1);
    expect(registeredOpenTeamBoard).toHaveBeenCalledTimes(1);
    expect(registeredOpenNewTerminal).toHaveBeenCalledTimes(1);
  } finally {
    fetchSpy.mockRestore();
  }
});

test('TasksProvider toggleRepoByName resolves both workbench repos and arbitrary absolute paths', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (
    new Response(
      JSON.stringify({
        tasks: [],
        availableRepos: [{ name: 'friday', path: '/Users/dev/workbench/friday', projectId: 'p1' }],
        workbenchRoot: '/Users/dev/workbench',
        workbenchProjectId: 'wb-1',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  ));

  function RepoHarness() {
    const { activeRepoDrawer, toggleRepoByName } = useTasks();

    return (
      <div>
        <div data-testid="active-drawer">
          {activeRepoDrawer ? `${activeRepoDrawer.name}|${activeRepoDrawer.path}|${activeRepoDrawer.nodeId}` : 'none'}
        </div>
        <button type="button" data-testid="open-abs-unix" onClick={() => toggleRepoByName('/Users/dev/external/demo-app')}>
          open-abs-unix
        </button>
        <button type="button" data-testid="open-abs-win" onClick={() => toggleRepoByName('D:/projects/win-tool', 'node-win')}>
          open-abs-win
        </button>
        <button type="button" data-testid="open-rel" onClick={() => toggleRepoByName('friday')}>
          open-rel
        </button>
      </div>
    );
  }

  try {
    render(
      <TasksProvider>
        <RepoHarness />
      </TasksProvider>,
    );

    fireEvent.click(screen.getByTestId('open-abs-unix'));
    expect(screen.getByTestId('active-drawer').textContent).toBe('demo-app|/Users/dev/external/demo-app|local');

    // Clicking the same absolute path again toggles the drawer closed.
    fireEvent.click(screen.getByTestId('open-abs-unix'));
    expect(screen.getByTestId('active-drawer').textContent).toBe('none');

    // Remote Windows absolute path resolves directly without prepending workbenchRoot.
    fireEvent.click(screen.getByTestId('open-abs-win'));
    expect(screen.getByTestId('active-drawer').textContent).toBe('win-tool|D:/projects/win-tool|node-win');

    // Relative workbench repo continues to resolve against workbenchRoot / availableRepos.
    await vi.waitFor(() => {
      fireEvent.click(screen.getByTestId('open-rel'));
      expect(screen.getByTestId('active-drawer').textContent).toBe('friday|/Users/dev/workbench/friday|local');
    });
  } finally {
    fetchSpy.mockRestore();
  }
});
