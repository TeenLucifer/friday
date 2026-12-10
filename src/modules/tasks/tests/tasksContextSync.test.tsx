import assert from 'node:assert/strict';

import { StrictMode, useEffect } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { resolveRepoPath } from '@/modules/tasks/utils/taskBoardApi';
import type { WorkbenchTask } from '@/shared/types';

const wsListeners = new Set<(message: unknown) => void>();

const taskMocks = vi.hoisted(() => ({
  list: vi.fn(),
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
  { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
];

const mockNodesState: {
  nodes: MockNodeEntry[];
  activeNodeId: string;
} = {
  nodes: [...DEFAULT_MOCK_NODES],
  activeNodeId: 'local',
};

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockNodesState.nodes,
    activeNodeId: mockNodesState.activeNodeId,
    activeNode:
      mockNodesState.nodes.find((node) => node.id === mockNodesState.activeNodeId)
      ?? mockNodesState.nodes[0]!,
    setActiveNodeId: vi.fn(),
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
        update: (...args: unknown[]) => taskMocks.update(...args),
        renameSession: (...args: unknown[]) => taskMocks.renameSession(...args),
      },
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
  wsListeners.clear();
  mockNodesState.nodes = [...DEFAULT_MOCK_NODES];
  mockNodesState.activeNodeId = 'local';
  taskMocks.list.mockReset();
  taskMocks.update.mockReset();
  taskMocks.renameSession.mockReset();
  taskMocks.gitStatus.mockReset();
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
});

const { TasksProvider, useTasks } = await import('@/modules/tasks/context/TasksContext');
const { TaskContextQuickActions } = await import('@/modules/tasks/TaskContextQuickTools');
const { default: TaskFormModal } = await import('@/modules/tasks/TaskFormModal');

function TasksProbe({ onValue }: { onValue: (val: ReturnType<typeof useTasks>) => void }) {
  const val = useTasks();
  useEffect(() => {
    onValue(val);
  });
  return null;
}

test('TasksProvider performs a single initial local fetch, prevents stale responses from clobbering archived tasks, and reliably persists session title bindings', async () => {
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

  // 1. Mount with activeNodeId='local' fires ONLY ONE initial local fetch (no duplicate fetch).
  assert.equal(taskMocks.list.mock.calls.length, 1);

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
    await box.ctx!.loadArchivedTasks('local');
  });
  assert.equal(box.ctx!.tasks.length, 2);

  // Now the older non-archived request resolves late -> per-node sequence guard must discard it!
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

  // 3. Receiving session_upserted with a real title updates the local session summary in-memory cleanly.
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

test('TasksProvider hydrates remote Win snapshot on cross-node focus, sends normalized repo path to git status, and renders Git change badge in TaskContextQuickActions', async () => {
  const winTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'ai-image-gen',
    title: 'ai出图项目',
    repos: ['maas-workflow'],
    sessions: [],
    taskDir: 'D:\\workbench\\tasks\\ai-image-gen',
    readmePath: 'D:\\workbench\\tasks\\ai-image-gen\\README.md',
  };

  taskMocks.list.mockImplementation(async (nodeId?: string) => {
    if (nodeId === 'node-win') {
      return jsonResponse({
        tasks: [winTask],
        availableRepos: [{ name: 'maas-workflow', path: 'D:\\workbench\\maas-workflow' }],
        workbenchRoot: 'D:\\workbench',
        workbenchProjectId: 'wb-win',
      });
    }
    return jsonResponse({
      tasks: [ACTIVE_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    });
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
      <TaskContextQuickActions taskId="ai-image-gen" nodeId="node-win" mode="project" />
    </TasksProvider>,
  );

  // Wait for initial local bootstrap while activeNodeId remains 'local'
  await waitFor(() => {
    assert.equal(box.ctx?.tasks.length, 1);
  });

  // Focusing the Win project task (as GroupChatSidebar does on opening a Win project group) hydrates node-win and fetches Git status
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

  // Verify git.status received normalized forward-slash Windows path and target remote nodeId
  const winGitCall = taskMocks.gitStatus.mock.calls.find(
    (call) => call[0] === 'wb-win' && call[3] === 'node-win',
  );
  assert.ok(winGitCall, 'expected api.git.status to be called for node-win');
  assert.equal(winGitCall[2], 'D:/workbench/maas-workflow');

  // Verify TaskContextQuickActions renders the Win repo button with live Git count badge "3"
  const quickActions = await screen.findByTestId('task-context-quick-actions');
  assert.ok(quickActions.textContent?.includes('maas-workflow'));
  assert.ok(quickActions.textContent?.includes('3'));
});

test('TasksProvider preserves remote node _friday task and routes _friday mutations to the target remote node', async () => {
  const localFriday: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: '_friday',
    title: 'Mac 星期五',
    sessions: [{ provider: 'agy', id: 'mac-f-1', label: 'Mac high' }],
  };
  const winFriday: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: '_friday',
    title: 'Win 星期五',
    sessions: [{ provider: 'agy', id: 'win-f-1', label: 'Win high' }],
    taskDir: 'D:\\workbench\\tasks\\_friday',
    readmePath: 'D:\\workbench\\tasks\\_friday\\README.md',
  };

  taskMocks.list.mockImplementation(async (nodeId?: string) => {
    if (nodeId === 'node-win') {
      return jsonResponse({
        tasks: [winFriday],
        availableRepos: [],
        workbenchRoot: 'D:\\workbench',
        workbenchProjectId: 'wb-win',
      });
    }
    return jsonResponse({
      tasks: [localFriday],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    });
  });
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

  // Focusing remote _friday keeps focusedNodeId='node-win' and hydrates remote _friday without filtering it out
  act(() => {
    box.ctx!.setFocusedTask('_friday', 'node-win');
  });
  assert.equal(box.ctx?.focusedNodeId, 'node-win');

  await waitFor(() => {
    const remoteFriday = box.ctx?.getNodeSnapshot('node-win').tasks.find((t) => t.id === '_friday');
    assert.equal(remoteFriday?.title, 'Win 星期五');
  });

  // Mutations on remote _friday must target 'node-win', never forced to 'local'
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
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '星期五 · Mac',
    role: '总控',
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

test('TasksProvider refreshes cached remote node snapshot once when focusing a newly created remote project absent from cache', async () => {
  const oldWinTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'old-win-project',
    title: '旧 Win 项目',
    repos: ['old-repo'],
    sessions: [],
    taskDir: 'D:\\workbench\\tasks\\old-win-project',
    readmePath: 'D:\\workbench\\tasks\\old-win-project\\README.md',
  };
  const newWinTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'new-remote-project',
    title: '跨机新建项目',
    repos: ['fresh-repo'],
    sessions: [],
    taskDir: 'D:\\workbench\\tasks\\new-remote-project',
    readmePath: 'D:\\workbench\\tasks\\new-remote-project\\README.md',
  };

  let winFetchCount = 0;
  taskMocks.list.mockImplementation(async (nodeId?: string) => {
    if (nodeId === 'node-win') {
      winFetchCount += 1;
      return jsonResponse({
        tasks: winFetchCount === 1 ? [oldWinTask] : [oldWinTask, newWinTask],
        availableRepos: [
          { name: 'old-repo', path: 'D:\\workbench\\old-repo', projectId: null },
          { name: 'fresh-repo', path: 'D:\\workbench\\fresh-repo', projectId: null },
        ],
        workbenchRoot: 'D:\\workbench',
        workbenchProjectId: 'wb-win',
      });
    }
    return jsonResponse({
      tasks: [ACTIVE_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    });
  });

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };
  render(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
      <TaskContextQuickActions taskId="new-remote-project" nodeId="node-win" mode="project" />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.tasks.length, 1);
  });

  // 1. Prime node-win cache with only oldWinTask
  act(() => {
    box.ctx!.setFocusedTask('old-win-project', 'node-win');
  });
  await waitFor(() => {
    assert.equal(box.ctx?.getNodeSnapshot('node-win').tasks.length, 1);
  });
  assert.equal(winFetchCount, 1);

  // 2. Switching focus to a newly created remote project triggers a single refresh and resolves its repo/docs
  act(() => {
    box.ctx!.setFocusedTask('new-remote-project', 'node-win');
  });
  await waitFor(() => {
    const fetched = box.ctx?.getNodeSnapshot('node-win').tasks.find((t) => t.id === 'new-remote-project');
    assert.equal(fetched?.title, '跨机新建项目');
  });
  assert.equal(winFetchCount, 2);

  const quickActions = await screen.findByTestId('task-context-quick-actions');
  assert.ok(quickActions.textContent?.includes('fresh-repo'));
});

test('TasksProvider does not loop repeatedly when a focused remote taskId still does not exist after refresh', async () => {
  const oldWinTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'old-win-project',
    title: '旧 Win 项目',
    repos: [],
    sessions: [],
    taskDir: 'D:\\workbench\\tasks\\old-win-project',
    readmePath: 'D:\\workbench\\tasks\\old-win-project\\README.md',
  };

  let winFetchCount = 0;
  taskMocks.list.mockImplementation(async (nodeId?: string) => {
    if (nodeId === 'node-win') {
      winFetchCount += 1;
      return jsonResponse({
        tasks: [oldWinTask],
        availableRepos: [],
        workbenchRoot: 'D:\\workbench',
        workbenchProjectId: 'wb-win',
      });
    }
    return jsonResponse({
      tasks: [ACTIVE_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    });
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

  // Prime cache with oldWinTask
  act(() => {
    box.ctx!.setFocusedTask('old-win-project', 'node-win');
  });
  await waitFor(() => {
    assert.equal(winFetchCount, 1);
  });

  // Focus a non-existent taskId -> refreshes exactly once, never loops even if re-focused within cooldown
  act(() => {
    box.ctx!.setFocusedTask('missing-ghost-project', 'node-win');
  });
  await waitFor(() => {
    assert.equal(winFetchCount, 2);
  });

  act(() => {
    box.ctx!.setFocusedTask('old-win-project', 'node-win');
  });
  act(() => {
    box.ctx!.setFocusedTask('missing-ghost-project', 'node-win');
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(winFetchCount, 2);
});

test('TasksProvider auto-preloads online remote nodes once, skips offline nodes until online, and exposes reactive snapshotsByNode', async () => {
  const winTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'win-proj-1',
    title: 'Win 项目',
    repos: [],
    sessions: [],
  };
  const linuxTask: WorkbenchTask = {
    ...ACTIVE_TASK,
    id: 'linux-proj-1',
    title: 'Linux 项目',
    repos: [],
    sessions: [],
  };

  mockNodesState.nodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
    { id: 'node-linux', displayName: 'Linux小新', isLocal: false, status: 'offline' },
  ];
  mockNodesState.activeNodeId = 'local';

  taskMocks.list.mockImplementation(async (nodeId?: string) => {
    if (nodeId === 'node-win') {
      return jsonResponse({
        tasks: [winTask],
        availableRepos: [],
        workbenchRoot: 'D:\\workbench',
        workbenchProjectId: 'wb-win',
      });
    }
    if (nodeId === 'node-linux') {
      return jsonResponse({
        tasks: [linuxTask],
        availableRepos: [],
        workbenchRoot: '/home/dev/workbench',
        workbenchProjectId: 'wb-linux',
      });
    }
    return jsonResponse({
      tasks: [ACTIVE_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    });
  });

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };
  const { rerender } = render(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.snapshotsByNode.local?.tasks[0]?.id, 'task-1');
    assert.equal(box.ctx?.snapshotsByNode['node-win']?.tasks[0]?.id, 'win-proj-1');
  });

  // Only local + online node-win are fetched once; offline node-linux is NOT fetched.
  const fetchedNodeIds = taskMocks.list.mock.calls.map((call) => call[0]);
  assert.deepEqual(fetchedNodeIds.sort(), ['local', 'node-win']);
  assert.equal(box.ctx?.snapshotsByNode['node-linux'], undefined);

  // Re-rendering with a new nodes array reference does NOT re-fetch already cached nodes.
  mockNodesState.nodes = mockNodesState.nodes.map((node) => ({ ...node }));
  rerender(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(taskMocks.list.mock.calls.length, 2);

  // When node-linux comes online, it is automatically preloaded once and appears in snapshotsByNode.
  mockNodesState.nodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
    { id: 'node-linux', displayName: 'Linux小新', isLocal: false, status: 'online' },
  ];
  rerender(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.snapshotsByNode['node-linux']?.tasks[0]?.id, 'linux-proj-1');
  });
  assert.equal(taskMocks.list.mock.calls.filter((call) => call[0] === 'node-linux').length, 1);
  assert.equal(taskMocks.list.mock.calls.length, 3);
});

test('TasksProvider does not double-fetch activeNodeId when activeNodeId is an online remote node', async () => {
  mockNodesState.nodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
    { id: 'node-linux', displayName: 'Linux小新', isLocal: false, status: 'online' },
  ];
  mockNodesState.activeNodeId = 'node-win';

  taskMocks.list.mockImplementation(async (nodeId?: string) =>
    jsonResponse({
      tasks: [{ ...ACTIVE_TASK, id: `task-${nodeId ?? 'local'}` }],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: `wb-${nodeId ?? 'local'}`,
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
    assert.equal(box.ctx?.snapshotsByNode.local?.tasks[0]?.id, 'task-local');
    assert.equal(box.ctx?.snapshotsByNode['node-win']?.tasks[0]?.id, 'task-node-win');
    assert.equal(box.ctx?.snapshotsByNode['node-linux']?.tasks[0]?.id, 'task-node-linux');
  });

  const fetchedNodeIds = taskMocks.list.mock.calls.map((call) => call[0]);
  assert.deepEqual(fetchedNodeIds.sort(), ['local', 'node-linux', 'node-win']);
});

test('TasksProvider loadAllArchivedTasks fetches archived tasks across all online nodes in parallel and persists includeArchivedByNode', async () => {
  const winArchived: WorkbenchTask = {
    ...ARCHIVED_TASK,
    id: 'win-archived',
    title: 'Win 已归档项目',
  };

  mockNodesState.nodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
    { id: 'node-off', displayName: '离线节点', isLocal: false, status: 'offline' },
  ];
  mockNodesState.activeNodeId = 'local';

  taskMocks.list.mockImplementation(async (nodeId?: string, opts?: { includeArchived?: boolean }) => {
    if (nodeId === 'node-win') {
      return jsonResponse({
        tasks: opts?.includeArchived ? [ACTIVE_TASK, winArchived] : [ACTIVE_TASK],
        availableRepos: [],
        workbenchRoot: 'D:\\workbench',
        workbenchProjectId: 'wb-win',
      });
    }
    return jsonResponse({
      tasks: opts?.includeArchived ? [ACTIVE_TASK, ARCHIVED_TASK] : [ACTIVE_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
    });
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
    assert.equal(box.ctx?.snapshotsByNode.local?.tasks.length, 1);
    assert.equal(box.ctx?.snapshotsByNode['node-win']?.tasks.length, 1);
  });

  taskMocks.list.mockClear();

  await act(async () => {
    await box.ctx!.loadAllArchivedTasks();
  });

  // Fetches archived tasks for online nodes only (local + node-win), skipping offline node-off.
  const archivedCalls = taskMocks.list.mock.calls.map(([nodeId, opts]) => ({
    nodeId,
    includeArchived: Boolean((opts as { includeArchived?: boolean } | undefined)?.includeArchived),
  }));
  assert.deepEqual(
    archivedCalls.sort((a, b) => String(a.nodeId).localeCompare(String(b.nodeId))),
    [
      { nodeId: 'local', includeArchived: true },
      { nodeId: 'node-win', includeArchived: true },
    ],
  );
  assert.equal(box.ctx?.isLoadingArchived, false);
  assert.equal(box.ctx?.includeArchived, true);
  assert.ok(box.ctx?.snapshotsByNode.local?.tasks.some((task) => task.id === 'task-archived'));
  assert.ok(box.ctx?.snapshotsByNode['node-win']?.tasks.some((task) => task.id === 'win-archived'));

  // Subsequent refreshTasks('node-win') preserves includeArchivedByNode['node-win'] = true.
  taskMocks.list.mockClear();
  await act(async () => {
    await box.ctx!.refreshTasks('node-win');
  });
  assert.deepEqual(taskMocks.list.mock.calls[0], ['node-win', { includeArchived: true }]);
});

test('TasksProvider marks remote node offline + falls back focusedNodeId on disconnect, and unconditionally refetches on reconnect', async () => {
  const { TasksProvider, useTasks } = await import('@/modules/tasks/context/TasksContext');
  const winTaskV1: WorkbenchTask = { ...ACTIVE_TASK, id: 'win-1', title: 'Win 任务 v1', repos: ['repo-win'] };
  const winTaskV2: WorkbenchTask = { ...ACTIVE_TASK, id: 'win-2', title: 'Win 新任务 v2', repos: ['repo-win'] };
  let winPayload: WorkbenchTask[] = [winTaskV1];

  mockNodesState.nodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
  ];
  mockNodesState.activeNodeId = 'local';

  taskMocks.list.mockImplementation(async (nodeId: string) => {
    if (nodeId === 'node-win') {
      return jsonResponse({ tasks: winPayload, availableRepos: [], workbenchRoot: 'D:/workbench' });
    }
    return jsonResponse({ tasks: [ACTIVE_TASK], availableRepos: [], workbenchRoot: '/workbench' });
  });
  taskMocks.gitStatus.mockImplementation(async () => jsonResponse({ branch: 'main', modified: [] }));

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

  // Focus a task on node-win.
  act(() => {
    box.ctx!.setFocusedTask('win-1', 'node-win');
  });
  await waitFor(() => {
    assert.equal(screen.getByTestId('focused-node').textContent, 'node-win');
  });

  // 1. node-win transitions online -> offline: immediately marks snapshot offline and resets focusedNodeId to local.
  mockNodesState.nodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'offline' },
  ];
  rerender(
    <TasksProvider>
      <Probe />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId('win-offline').textContent, 'true');
    assert.equal(screen.getByTestId('focused-node').textContent, 'local');
  });

  // 2. node-win transitions offline -> online: unconditionally refetches even though node-win was previously fetched!
  taskMocks.list.mockClear();
  winPayload = [winTaskV1, winTaskV2];
  mockNodesState.nodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' },
  ];
  rerender(
    <TasksProvider>
      <Probe />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId('win-offline').textContent, 'false');
    assert.equal(screen.getByTestId('win-task-ids').textContent, 'win-1,win-2');
    assert.ok(taskMocks.list.mock.calls.some(([nid]) => nid === 'node-win'));
  });
});
