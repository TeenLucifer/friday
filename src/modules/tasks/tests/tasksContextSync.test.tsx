import assert from 'node:assert/strict';

import { StrictMode, useEffect } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { resolveRepoPath } from '@/modules/tasks/utils/taskBoardApi';
import {
  FRIDAY_NODE_UNPAIRED_EVENT,
  FRIDAY_SYNC_DELTA_EVENT,
  setCurrentSelfPeerId,
} from '@/shared/nodeRouting';
import type { WorkbenchTask } from '@/shared/types';

const PEER_MAC = 'peer-mac-self';

const wsListeners = new Set<(message: unknown) => void>();

const taskMocks = vi.hoisted(() => ({
  list: vi.fn(),
  listForNode: vi.fn(),
  openFolder: vi.fn(),
  browseFilesystem: vi.fn(),
  update: vi.fn(),
  renameSession: vi.fn(),
  gitStatus: vi.fn(),
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: (listener: (message: unknown) => void) => {
      wsListeners.add(listener);
      return () => wsListeners.delete(listener);
    },
  }),
}));

type MockNodeEntry = {
  id: string;
  displayName: string;
  isLocal: boolean;
  status: 'online' | 'offline';
};

const DEFAULT_MOCK_NODES: MockNodeEntry[] = [
  { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
];

const mockNodesState: {
  nodes: MockNodeEntry[];
  mirroredNodes: MockNodeEntry[];
  activeNodeId: string;
} = {
  nodes: [...DEFAULT_MOCK_NODES],
  mirroredNodes: [],
  activeNodeId: PEER_MAC,
};

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: PEER_MAC,
    nodes: mockNodesState.nodes,
    mirroredNodes: mockNodesState.mirroredNodes,
    registerMirroredNodes: (entries: Array<{ id: string; displayName?: string; status?: 'online' | 'offline' }>) => {
      for (const entry of entries) {
        if (!mockNodesState.mirroredNodes.some((item) => item.id === entry.id)) {
          mockNodesState.mirroredNodes = [
            ...mockNodesState.mirroredNodes,
            {
              id: entry.id,
              displayName: entry.displayName || entry.id,
              isLocal: false,
              status: entry.status ?? 'offline',
            },
          ];
        }
      }
    },
    onlineNodes: mockNodesState.nodes.filter((node) => node.isLocal || node.status === 'online'),
    activeNodeId: mockNodesState.activeNodeId,
    activeNode:
      mockNodesState.nodes.find((node) => node.id === mockNodesState.activeNodeId)
      ?? mockNodesState.mirroredNodes.find((node) => node.id === mockNodesState.activeNodeId)
      ?? mockNodesState.nodes[0]!,
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === PEER_MAC,
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === PEER_MAC) return false;
      const matched = mockNodesState.nodes.find((node) => node.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const actualApi = actual.api as Record<string, unknown>;
  const actualTasks = actualApi.tasks as Record<string, unknown>;
  const actualGit = actualApi.git as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...actualApi,
      tasks: {
        ...actualTasks,
        list: (...args: unknown[]) => taskMocks.list(...args),
        listForNode: (...args: unknown[]) => taskMocks.listForNode(...args),
        openFolder: (...args: unknown[]) => taskMocks.openFolder(...args),
        update: (...args: unknown[]) => taskMocks.update(...args),
        renameSession: (...args: unknown[]) => taskMocks.renameSession(...args),
      },
      browseFilesystem: (...args: unknown[]) => taskMocks.browseFilesystem(...args),
      git: {
        ...actualGit,
        status: (...args: unknown[]) => taskMocks.gitStatus(...args),
      },
      gitStatus: (...args: unknown[]) => taskMocks.gitStatus(...args),
    },
  };
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const ACTIVE_TASK: WorkbenchTask = {
  id: 'task-1',
  nodeId: PEER_MAC,
  title: '任务一',
  status: 'in_progress',
  priority: 'high',
  repos: [],
  sessions: [{ provider: 'agy', id: 'sess-1', label: 'Untitled AGY Session' }],
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
  checklist: { done: 0, total: 0 },
  taskDir: '/workbench/tasks/task-1',
  readmePath: '/workbench/tasks/task-1/README.md',
  files: [],
};

const ARCHIVED_TASK: WorkbenchTask = {
  ...ACTIVE_TASK,
  id: 'task-archived',
  title: '历史归档任务',
  status: 'archived',
  sessions: [],
};

beforeEach(() => {
  setCurrentSelfPeerId(PEER_MAC);
  wsListeners.clear();
  mockNodesState.nodes = [...DEFAULT_MOCK_NODES];
  mockNodesState.mirroredNodes = [];
  mockNodesState.activeNodeId = PEER_MAC;
  taskMocks.list.mockReset();
  taskMocks.listForNode.mockReset();
  taskMocks.update.mockReset();
  taskMocks.renameSession.mockReset();
  taskMocks.gitStatus.mockReset();
  taskMocks.listForNode.mockResolvedValue(
    jsonResponse({ tasks: [], availableRepos: [], workbenchRoot: '', workbenchProjectId: null }),
  );
  taskMocks.update.mockImplementation(async (taskId: string, patch: Record<string, unknown>) =>
    jsonResponse({ task: { ...ACTIVE_TASK, id: taskId, ...patch } }),
  );
  taskMocks.renameSession.mockImplementation(async (taskId: string) =>
    jsonResponse({ task: { ...ACTIVE_TASK, id: taskId } }),
  );
  taskMocks.gitStatus.mockResolvedValue(jsonResponse({ branch: 'main', files: [] }));
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
});

const { TasksProvider, useTasks } = await import('@/modules/tasks/context/TasksContext');
const { default: TaskFormModal } = await import('@/modules/tasks/TaskFormModal');

function TasksProbe({ onValue }: { onValue: (val: ReturnType<typeof useTasks>) => void }) {
  const val = useTasks();
  useEffect(() => {
    onValue(val);
  });
  return null;
}

test('TasksProvider performs a single local-first scope=all fetch, prevents stale responses from clobbering archived tasks, and updates session summaries', async () => {
  let resolveSlowInitial: ((res: Response) => void) | null = null;
  taskMocks.list.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveSlowInitial = resolve;
      }),
  );

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };

  render(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );

  // 1. Mount fires ONLY ONE initial local-first scope=all fetch (preloading archived tasks from local SQLite).
  assert.equal(taskMocks.list.mock.calls.length, 1);
  assert.deepEqual(taskMocks.list.mock.calls[0]?.[0], { scope: 'all', includeArchived: true });

  // 2. Newer archived fetch resolves BEFORE the slow initial non-archived fetch.
  taskMocks.list.mockResolvedValueOnce(
    jsonResponse({
      tasks: [ACTIVE_TASK, ARCHIVED_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb',
    }),
  );
  await act(async () => {
    await box.ctx!.loadArchivedTasks(PEER_MAC);
  });
  assert.equal(box.ctx!.tasks.length, 2);

  // Older non-archived request resolves late -> sequence guard must discard it!
  await act(async () => {
    resolveSlowInitial?.(
      jsonResponse({
        tasks: [ACTIVE_TASK],
        availableRepos: [],
        workbenchRoot: '/workbench',
        workbenchProjectId: 'wb',
      }),
    );
    await Promise.resolve();
  });
  assert.equal(box.ctx!.tasks.length, 2);
  assert.ok(box.ctx!.tasks.some((t) => t.id === 'task-archived'));

  // 3. Receiving session_upserted updates local session summary in-memory cleanly.
  act(() => {
    for (const listener of wsListeners) {
      listener({
        type: 'projects_updated',
        kind: 'session_upserted',
        sessionId: 'sess-1',
        session: { id: 'sess-1', summary: '前端性能优化' },
      });
    }
  });

  await waitFor(() => {
    assert.equal(box.ctx!.tasks.find((t) => t.id === 'task-1')?.sessions[0]?.label, '前端性能优化');
  });
});

test('TasksProvider updates local session summary cleanly under React StrictMode', async () => {
  taskMocks.list.mockImplementation(async () =>
    jsonResponse({
      tasks: [ACTIVE_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb',
    }),
  );

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };

  render(
    <StrictMode>
      <TasksProvider>
        <TasksProbe
          onValue={(val) => {
            box.ctx = val;
          }}
        />
      </TasksProvider>
    </StrictMode>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.tasks.length, 1);
  });

  act(() => {
    for (const listener of wsListeners) {
      listener({
        type: 'projects_updated',
        kind: 'session_upserted',
        sessionId: 'sess-1',
        session: { id: 'sess-1', summary: '严格模式标题同步' },
      });
    }
  });

  await waitFor(() => {
    assert.equal(box.ctx?.tasks[0]?.sessions[0]?.label, '严格模式标题同步');
  });
});

test('resolveRepoPath normalizes Windows backslash repo paths to forward slashes for cross-node Git requests', () => {
  assert.equal(
    resolveRepoPath(
      'maas-workflow',
      [{ name: 'maas-workflow', path: 'D:\\workbench\\maas-workflow', projectId: null }],
      'D:\\workbench',
    ),
    'D:/workbench/maas-workflow',
  );
  assert.equal(
    resolveRepoPath('sub-repo', [], 'D:\\workbench\\'),
    'D:/workbench/sub-repo',
  );
  assert.equal(
    resolveRepoPath('D:\\projects\\tool', [], 'D:\\workbench'),
    'D:/projects/tool',
  );
  assert.equal(
    resolveRepoPath('/Users/dev/workbench/friday', [], '/Users/dev/workbench'),
    '/Users/dev/workbench/friday',
  );
});

test('TasksProvider lazily hydrates remote Win workbench metadata on cross-node focus and sends normalized repo path to git status', async () => {
  const winTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'ai-image-gen',
    nodeId: 'node-win',
    title: 'ai出图项目',
    repos: ['maas-workflow'],
    sessions: [],
    taskDir: 'D:\\workbench\\tasks\\ai-image-gen',
    readmePath: 'D:\\workbench\\tasks\\ai-image-gen\\README.md',
  };

  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
  ];

  taskMocks.list.mockResolvedValue(
    jsonResponse({
      tasks: [ACTIVE_TASK, winTask],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    }),
  );

  taskMocks.listForNode.mockImplementation(async (nodeId: string) => {
    if (nodeId === 'node-win') {
      return jsonResponse({
        tasks: [winTask],
        availableRepos: [{ name: 'maas-workflow', path: 'D:\\workbench\\maas-workflow' }],
        workbenchRoot: 'D:\\workbench',
        workbenchProjectId: 'wb-win',
      });
    }
    return jsonResponse({ tasks: [], availableRepos: [], workbenchRoot: '', workbenchProjectId: null });
  });

  taskMocks.gitStatus.mockImplementation(async (projectId: string, _opts: unknown, repoPath?: string, nodeId?: string) => {
    if (projectId === 'wb-win' && repoPath === 'D:/workbench/maas-workflow' && nodeId === 'node-win') {
      return jsonResponse({
        branch: 'main',
        added: ['src/new.ts'],
        modified: ['src/app.ts'],
        untracked: ['src/extra.ts'],
        deleted: [],
      });
    }
    return jsonResponse({ branch: 'main', added: [], modified: [], untracked: [], deleted: [] });
  });

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };

  render(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.tasks.length, 1);
  });

  // Focusing the Win project task lazily hydrates node-win workbench metadata and fetches Git status
  act(() => {
    box.ctx!.setFocusedTask('ai-image-gen', 'node-win');
  });

  await waitFor(() => {
    const summary = box.ctx?.getNodeSnapshot('node-win').repoGitSummaries['maas-workflow'];
    assert.deepEqual(summary, {
      branch: 'main',
      added: 2,
      modified: 1,
      deleted: 0,
      total: 3,
    });
  });

  const winGitCall = taskMocks.gitStatus.mock.calls.find(
    (call) => call[0] === 'wb-win' && call[3] === 'node-win',
  );
  assert.ok(winGitCall, 'expected api.git.status to be called for node-win');
  assert.equal(winGitCall[2], 'D:/workbench/maas-workflow');
});

test('TasksProvider preserves remote node _friday task and routes _friday mutations to the target remote node', async () => {
  const localFriday: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: '_friday',
    nodeId: PEER_MAC,
    title: 'Mac 星期五',
    sessions: [{ provider: 'agy', id: 'mac-f-1', label: 'Mac high' }],
  };
  const winFriday: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: '_friday',
    nodeId: 'node-win',
    title: 'Win 星期五',
    sessions: [{ provider: 'agy', id: 'win-f-1', label: 'Win high' }],
    taskDir: 'D:\\workbench\\tasks\\_friday',
    readmePath: 'D:\\workbench\\tasks\\_friday\\README.md',
  };

  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
  ];

  taskMocks.list.mockResolvedValue(
    jsonResponse({
      tasks: [localFriday, winFriday],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    }),
  );
  taskMocks.renameSession.mockResolvedValue(jsonResponse({ task: winFriday }));

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };
  render(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.localFridayTask?.title, 'Mac 星期五');
  });

  act(() => {
    box.ctx!.setFocusedTask('_friday', 'node-win');
  });
  assert.equal(box.ctx?.focusedNodeId, 'node-win');

  const remoteFriday = box.ctx?.getNodeSnapshot('node-win').tasks.find((t) => t.id === '_friday');
  assert.equal(remoteFriday?.title, 'Win 星期五');

  await act(async () => {
    await box.ctx!.updateTask('_friday', { title: 'Win 星期五 2' }, 'node-win');
    await box.ctx!.renameSession('_friday', 'win-f-1', 'Win 主会话', 'agy', 'node-win');
  });

  assert.equal(taskMocks.update.mock.calls.at(-1)?.[2], 'node-win');
  assert.equal(taskMocks.renameSession.mock.calls.at(-1)?.[3], 'node-win');
});

test('TaskFormModal defaults PM to the active project node coordinator before falling back to local coordinator', () => {
  const macFriday = {
    id: 'friday-mac',
    nodeId: PEER_MAC,
    nodeName: 'MacBook',
    name: '星期五 · Mac',
    isCoordinator: true,
    provider: 'agy',
    sessionId: 'mac-sess',
    avatarPokemonId: 493,
    workspaceDir: '/workbench/tasks/_friday',
    launchCwd: '/workbench/tasks/_friday',
    status: 'active' as const,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const winFriday = {
    ...macFriday,
    id: '_friday',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    name: '星期五 · Win',
    sessionId: null,
    workspaceDir: 'D:/workbench/tasks/_friday',
    launchCwd: 'D:/workbench/tasks/_friday',
  };

  // 1. Creating a project on node-win selects node-win's coordinator by default
  const { unmount } = render(
    <TaskFormModal
      nodeId="node-win"
      availableRepos={[]}
      availableAgents={[macFriday, winFriday]}
      onClose={vi.fn()}
      onSubmit={vi.fn(async () => undefined)}
    />,
  );
  const winPmTrigger = screen.getByTestId('task-form-pm-select');
  assert.ok(winPmTrigger.textContent?.includes('星期五 · Win'));
  unmount();

  // 2. When node-linux has no coordinator yet, falls back to local coordinator
  render(
    <TaskFormModal
      nodeId="node-linux"
      availableRepos={[]}
      availableAgents={[macFriday, winFriday]}
      onClose={vi.fn()}
      onSubmit={vi.fn(async () => undefined)}
    />,
  );
  const fallbackPmTrigger = screen.getByTestId('task-form-pm-select');
  assert.ok(fallbackPmTrigger.textContent?.includes('星期五 · Mac'));
});

test('TasksProvider hydrates all paired nodes (including offline remote peers) in a single local-first GET /api/tasks?scope=all call without cross-node fan-out', async () => {
  const winTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'win-proj-1',
    nodeId: 'node-win',
    title: 'Win 项目',
    repos: [],
    sessions: [],
  };
  const linuxOfflineTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'linux-offline-proj-1',
    nodeId: 'node-linux',
    title: 'Linux 离线镜像项目',
    repos: [],
    sessions: [],
  };

  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
    { id: 'node-linux', displayName: 'Linux小新', isLocal: false, status: 'offline' },
  ];
  mockNodesState.activeNodeId = PEER_MAC;

  taskMocks.list.mockResolvedValue(
    jsonResponse({
      tasks: [ACTIVE_TASK, winTask, linuxOfflineTask],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    }),
  );

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };
  render(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.snapshotsByNode[PEER_MAC]?.tasks[0]?.id, 'task-1');
    assert.equal(box.ctx?.snapshotsByNode['node-win']?.tasks[0]?.id, 'win-proj-1');
    assert.equal(box.ctx?.snapshotsByNode['node-linux']?.tasks[0]?.id, 'linux-offline-proj-1');
  });

  // Single local mirror fetch (zero remote proxy listForNode fan-out!).
  assert.equal(taskMocks.list.mock.calls.length, 1);
  assert.equal(taskMocks.listForNode.mock.calls.length, 0);
  // Offline paired node is marked isOffline=true while keeping its mirrored tasks readable!
  assert.equal(box.ctx?.snapshotsByNode['node-linux']?.isOffline, true);
  assert.equal(box.ctx?.snapshotsByNode['node-win']?.isOffline, false);
});

test('TasksProvider loadAllArchivedTasks fetches archived tasks across all paired nodes in one local-first request and persists includeArchived', async () => {
  const winArchived: WorkbenchTask = {
    ...ARCHIVED_TASK,
    id: 'win-archived',
    nodeId: 'node-win',
    title: 'Win 已归档项目',
  };
  const offArchived: WorkbenchTask = {
    ...ARCHIVED_TASK,
    id: 'off-archived',
    nodeId: 'node-off',
    title: '离线节点归档项目',
  };

  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
    { id: 'node-off', displayName: '离线节点', isLocal: false, status: 'offline' },
  ];
  mockNodesState.activeNodeId = PEER_MAC;

  taskMocks.list.mockImplementation(async (opts?: { includeArchived?: boolean }) =>
    jsonResponse({
      tasks: opts?.includeArchived
        ? [ACTIVE_TASK, ARCHIVED_TASK, winArchived, offArchived]
        : [ACTIVE_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    }),
  );

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };
  render(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.snapshotsByNode[PEER_MAC]?.tasks.length, 2);
  });
  assert.equal(box.ctx?.includeArchived, true);
  assert.deepEqual(taskMocks.list.mock.calls[0]?.[0], { scope: 'all', includeArchived: true });

  taskMocks.list.mockClear();

  await act(async () => {
    await box.ctx!.loadAllArchivedTasks();
  });

  // Single local-first request returns archived projects across all nodes (including offline mirror).
  assert.equal(taskMocks.list.mock.calls.length, 1);
  assert.deepEqual(taskMocks.list.mock.calls[0]?.[0], { scope: 'all', includeArchived: true });
  assert.equal(box.ctx?.isLoadingArchived, false);
  assert.equal(box.ctx?.includeArchived, true);
  assert.ok(box.ctx?.snapshotsByNode[PEER_MAC]?.tasks.some((task) => task.id === 'task-archived'));
  assert.ok(box.ctx?.snapshotsByNode['node-win']?.tasks.some((task) => task.id === 'win-archived'));
  assert.ok(box.ctx?.snapshotsByNode['node-off']?.tasks.some((task) => task.id === 'off-archived'));

  // Subsequent refreshTasks preserves includeArchived: true.
  taskMocks.list.mockClear();
  await act(async () => {
    await box.ctx!.refreshTasks('node-win');
  });
  assert.deepEqual(taskMocks.list.mock.calls[0]?.[0], { scope: 'all', includeArchived: true });
});

test('TasksProvider keeps offline remote tasks readable, refreshes on reconnect & sync_delta, and cleans up on friday:node-unpaired', async () => {
  const winTaskV1: WorkbenchTask = { ...ACTIVE_TASK, id: 'win-1', nodeId: 'node-win', title: 'Win 任务 v1', repos: [] };
  const winTaskV2: WorkbenchTask = { ...ACTIVE_TASK, id: 'win-2', nodeId: 'node-win', title: 'Win 新任务 v2', repos: [] };
  let winPayload: WorkbenchTask[] = [winTaskV1];

  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
  ];
  mockNodesState.activeNodeId = PEER_MAC;

  taskMocks.list.mockImplementation(async () =>
    jsonResponse({
      tasks: [ACTIVE_TASK, ...winPayload],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    }),
  );

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };
  function Probe() {
    const ctx = useTasks();
    useEffect(() => {
      box.ctx = ctx;
    }, [ctx]);
    return (
      <div>
        <span data-testid="focused-node">{ctx.focusedNodeId}</span>
        <span data-testid="win-offline">{String(Boolean(ctx.snapshotsByNode['node-win']?.isOffline))}</span>
        <span data-testid="win-task-ids">{(ctx.snapshotsByNode['node-win']?.tasks ?? []).map((t) => t.id).join(',')}</span>
      </div>
    );
  }

  const { rerender } = render(
    <TasksProvider>
      <Probe />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId('win-task-ids').textContent, 'win-1');
    assert.equal(screen.getByTestId('win-offline').textContent, 'false');
  });

  // 1. node-win transitions online -> offline: marks isOffline=true while keeping mirrored tasks readable!
  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'offline' },
  ];
  rerender(
    <TasksProvider>
      <Probe />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId('win-offline').textContent, 'true');
    assert.equal(screen.getByTestId('win-task-ids').textContent, 'win-1');
  });

  // 2. sync_delta refreshes mirrored state from local SQLite; node-win coming back online clears isOffline.
  winPayload = [winTaskV1, winTaskV2];
  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
  ];
  rerender(
    <TasksProvider>
      <Probe />
    </TasksProvider>,
  );
  act(() => {
    window.dispatchEvent(new CustomEvent(FRIDAY_SYNC_DELTA_EVENT, { detail: { type: 'sync_delta', domains: ['task'], latestSeq: 8 } }));
  });

  await waitFor(() => {
    assert.equal(screen.getByTestId('win-offline').textContent, 'false');
    assert.equal(screen.getByTestId('win-task-ids').textContent, 'win-1,win-2');
  });

  // 3. Unpairing node-win removes its tasks after local mirror purge.
  winPayload = [];
  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
  ];
  rerender(
    <TasksProvider>
      <Probe />
    </TasksProvider>,
  );
  act(() => {
    window.dispatchEvent(new CustomEvent(FRIDAY_NODE_UNPAIRED_EVENT, { detail: { peerId: 'node-win' } }));
  });

  await waitFor(() => {
    assert.equal(screen.getByTestId('win-task-ids').textContent, '');
  });
});

test('R2-P1-2: TasksProvider keeps 2-hop mirrored node snapshots across direct nodes refresh and marks them isOffline=true', async () => {
  const gammaTask: WorkbenchTask & { nodeName?: string } = {
    ...ACTIVE_TASK,
    id: 'gamma-2hop-proj',
    nodeId: 'node-e2e-gamma',
    nodeName: 'Gamma 二跳机',
    title: 'Gamma 二跳项目',
    sessions: [],
  };

  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
  ];
  mockNodesState.activeNodeId = PEER_MAC;

  taskMocks.list.mockResolvedValue(
    jsonResponse({
      tasks: [ACTIVE_TASK, gammaTask],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    }),
  );

  function Probe() {
    const ctx = useTasks();
    return (
      <div>
        <span data-testid="gamma-offline">{String(Boolean(ctx.snapshotsByNode['node-e2e-gamma']?.isOffline))}</span>
        <span data-testid="gamma-task-ids">{(ctx.snapshotsByNode['node-e2e-gamma']?.tasks ?? []).map((t) => t.id).join(',')}</span>
      </div>
    );
  }

  const { rerender } = render(
    <TasksProvider>
      <Probe />
    </TasksProvider>,
  );

  // Initial fetch registers node-e2e-gamma into mirroredNodes and marks its snapshot offline (read-only).
  await waitFor(() => {
    assert.equal(screen.getByTestId('gamma-task-ids').textContent, 'gamma-2hop-proj');
    assert.equal(screen.getByTestId('gamma-offline').textContent, 'true');
  });

  // Subsequent direct `nodes` refresh (e.g. Win toggles offline/online) MUST NOT delete the 2-hop bucket!
  mockNodesState.nodes = [
    { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'offline' },
  ];
  rerender(
    <TasksProvider>
      <Probe />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId('gamma-task-ids').textContent, 'gamma-2hop-proj');
    assert.equal(screen.getByTestId('gamma-offline').textContent, 'true');
  });
});

test('v3.5.21 TasksProvider hydrates isLegacyWorkbench/mountedFolders, opens folders via POST /api/tasks/open-folder, and honors friday:open-folder-picker event', async () => {
  const shopTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'shop',
    nodeId: PEER_MAC,
    title: 'shop',
    repos: ['/Users/dev/Code/shop'],
  };

  taskMocks.list.mockResolvedValue(
    jsonResponse({
      tasks: [],
      availableRepos: [],
      workbenchRoot: '',
      workbenchProjectId: null,
      isLegacyWorkbench: false,
      tasksRoot: '/Users/dev/.friday/tasks',
      agentsRoot: '/Users/dev/.friday/agents',
      mountedFolders: [
        {
          path: '/Users/dev/Code/shop',
          name: 'shop',
          exists: true,
          projectId: 'proj-shop',
          taskId: 'shop',
          taskTitle: 'shop',
        },
      ],
    }),
  );
  taskMocks.openFolder.mockResolvedValue(
    jsonResponse({ ok: true, created: true, task: shopTask }, 201),
  );
  taskMocks.browseFilesystem.mockResolvedValue(
    jsonResponse({ path: '/Users/dev/Code/shop', suggestions: [] }),
  );

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };
  render(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.isLegacyWorkbench, false);
    assert.equal(box.ctx?.tasksRoot, '/Users/dev/.friday/tasks');
    assert.equal(box.ctx?.agentsRoot, '/Users/dev/.friday/agents');
    assert.equal(box.ctx?.mountedFolders.length, 1);
    assert.equal(box.ctx?.mountedFolders[0]?.path, '/Users/dev/Code/shop');
  });

  // Trigger global FolderPickerModal via window event (as dispatched from Files empty state).
  act(() => {
    window.dispatchEvent(new CustomEvent('friday:open-folder-picker', { detail: { nodeId: PEER_MAC } }));
  });
  await screen.findByTestId('folder-picker-modal');
  await waitFor(() => {
    assert.equal(screen.getByTestId('folder-picker-selected-path').textContent, '/Users/dev/Code/shop');
  });
  screen.getByTestId('folder-picker-confirm-btn').click();

  await waitFor(() => {
    assert.equal(taskMocks.openFolder.mock.calls.length, 1);
    assert.deepEqual(taskMocks.openFolder.mock.calls[0]?.[0], { folderPath: '/Users/dev/Code/shop' });
    assert.equal(box.ctx?.tasks.some((t) => t.id === 'shop'), true);
  });
});
