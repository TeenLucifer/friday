import { useEffect } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import {
  FRIDAY_OPEN_FILES_WORKSPACE_EVENT,
  FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT,
  __resetFilesWorkspaceNavForTests,
  type RevealWorkspaceDirectoryRequest,
} from '@/shared/filesWorkspaceNav';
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
  __resetFilesWorkspaceNavForTests();
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
  __resetFilesWorkspaceNavForTests();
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

test('TasksProvider openRepoByName resolves both workbench repos and arbitrary absolute paths into Files workspace reveal requests', async () => {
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

  const revealed: RevealWorkspaceDirectoryRequest[] = [];
  let openWorkspaceCount = 0;
  const onReveal = (event: Event) => {
    const detail = (event as CustomEvent<RevealWorkspaceDirectoryRequest>).detail;
    if (detail) revealed.push(detail);
  };
  const onOpenWorkspace = () => {
    openWorkspaceCount += 1;
  };
  window.addEventListener(FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT, onReveal);
  window.addEventListener(FRIDAY_OPEN_FILES_WORKSPACE_EVENT, onOpenWorkspace);

  function RepoHarness() {
    const { openRepoByName } = useTasks();

    return (
      <div>
        <button type="button" data-testid="open-abs-unix" onClick={() => openRepoByName('/Users/dev/external/demo-app')}>
          open-abs-unix
        </button>
        <button type="button" data-testid="open-abs-win" onClick={() => openRepoByName('D:/projects/win-tool', 'node-win')}>
          open-abs-win
        </button>
        <button type="button" data-testid="open-rel" onClick={() => openRepoByName('friday')}>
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
    expect(revealed.at(-1)).toMatchObject({
      name: 'demo-app',
      path: '/Users/dev/external/demo-app',
      nodeId: TEST_SELF_PEER_ID,
    });
    expect(openWorkspaceCount).toBe(1);

    // Remote Windows absolute path resolves directly without prepending workbenchRoot.
    fireEvent.click(screen.getByTestId('open-abs-win'));
    expect(revealed.at(-1)).toMatchObject({
      name: 'win-tool',
      path: 'D:/projects/win-tool',
      nodeId: 'node-win',
    });

    // Relative workbench repo continues to resolve against workbenchRoot / availableRepos.
    await vi.waitFor(() => {
      fireEvent.click(screen.getByTestId('open-rel'));
      expect(revealed.at(-1)).toMatchObject({
        name: 'friday',
        path: '/Users/dev/workbench/friday',
        nodeId: TEST_SELF_PEER_ID,
      });
    });
  } finally {
    window.removeEventListener(FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT, onReveal);
    window.removeEventListener(FRIDAY_OPEN_FILES_WORKSPACE_EVENT, onOpenWorkspace);
    fetchSpy.mockRestore();
  }
});
