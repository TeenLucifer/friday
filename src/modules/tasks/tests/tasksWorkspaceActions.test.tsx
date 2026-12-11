import { useEffect } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

const TEST_SELF_PEER_ID = 'peer-mac-local';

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
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: TEST_SELF_PEER_ID,
    nodes: [{ id: TEST_SELF_PEER_ID, displayName: 'MacBook', isLocal: true, status: 'online' }],
    onlineNodes: [{ id: TEST_SELF_PEER_ID, displayName: 'MacBook', isLocal: true, status: 'online' }],
    activeNodeId: TEST_SELF_PEER_ID,
    activeNode: { id: TEST_SELF_PEER_ID, displayName: 'MacBook', isLocal: true, status: 'online' },
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === TEST_SELF_PEER_ID,
    isNodeOffline: () => false,
    refreshNodes: vi.fn(),
  }),
}));

const { TasksProvider, useTasks } = await import('@/modules/tasks/context/TasksContext');

beforeEach(() => {
  setCurrentSelfPeerId(TEST_SELF_PEER_ID);
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
});

test('TasksProvider forwards registered openKanban and openNewTerminal through workspaceActions', () => {
  const registeredOpenKanban = vi.fn();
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
    fireEvent.click(screen.getByTestId('btn-new-terminal'));

    expect(registeredOpenKanban).toHaveBeenCalledTimes(1);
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
    expect(screen.getByTestId('active-drawer').textContent).toBe(`demo-app|/Users/dev/external/demo-app|${TEST_SELF_PEER_ID}`);

    // Clicking the same absolute path again toggles the drawer closed.
    fireEvent.click(screen.getByTestId('open-abs-unix'));
    expect(screen.getByTestId('active-drawer').textContent).toBe('none');

    // Remote Windows absolute path resolves directly without prepending workbenchRoot.
    fireEvent.click(screen.getByTestId('open-abs-win'));
    expect(screen.getByTestId('active-drawer').textContent).toBe('win-tool|D:/projects/win-tool|node-win');

    // Relative workbench repo continues to resolve against workbenchRoot / availableRepos.
    await vi.waitFor(() => {
      fireEvent.click(screen.getByTestId('open-rel'));
      expect(screen.getByTestId('active-drawer').textContent).toBe(`friday|/Users/dev/workbench/friday|${TEST_SELF_PEER_ID}`);
    });
  } finally {
    fetchSpy.mockRestore();
  }
});
