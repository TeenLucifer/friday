import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type * as TasksContextModule from '@/modules/tasks/context/TasksContext';
import {
  unbindTaskMember,
  type ExtendedWorkbenchTask,
  type TaskAgentRecord,
  type TaskProjectMemberRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { FRIDAY_SYNC_DELTA_EVENT, setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

const PEER_ALPHA = 'peer-e2e-alpha';

const mockAuthenticatedFetch = vi.fn();
const mockDeleteTask = vi.fn(async (_taskId: string, _nodeId?: string) => {});
const mockUpdateTask = vi.fn(async () => ({}));
const mockUpdateTaskStatus = vi.fn(async () => ({}));
const mockCreateSubtask = vi.fn(async () => ({}));
const mockRefreshTasks = vi.fn(async () => {});

let mockNodesState: WorkbenchNodeInfo[] = [];

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: PEER_ALPHA,
    nodes: mockNodesState,
    onlineNodes: mockNodesState.filter((node) => node.isLocal || node.status === 'online'),
    activeNodeId: PEER_ALPHA,
    activeNode: mockNodesState[0] ?? null,
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === PEER_ALPHA,
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === PEER_ALPHA) return false;
      const matched = mockNodesState.find((node) => node.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    isLoading: false,
    refreshNodes: vi.fn(),
    getNodeLabel: (id?: string | null) =>
      mockNodesState.find((node) => node.id === (id || PEER_ALPHA))?.displayName || id || PEER_ALPHA,
  }),
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: () => () => {},
  }),
}));

vi.mock('@/modules/group-chat', () => ({
  PokemonAvatar: ({ label }: { label?: string }) => <span data-testid="mock-pokemon-avatar">{label ?? ''}</span>,
  PokemonAvatarPickerModal: () => null,
  ProjectAvatar: ({ label }: { label?: string }) => <span data-testid="mock-project-avatar">{label ?? ''}</span>,
  useGroupChatOptional: () => null,
  AGENT_POKEMON_POOL: [],
  FRIDAY_POKEMON: { id: 493, name: '阿尔宙斯', sprite: '/avatars/pokemon/493.png' },
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const wrappedFetch = (...args: unknown[]) => mockAuthenticatedFetch(...args);
  return {
    ...actual,
    authenticatedFetch: wrappedFetch,
    api: createApi(wrappedFetch),
  };
});

vi.mock('@/modules/tasks/context/TasksContext', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useTasks: () => ({
      deleteTask: mockDeleteTask,
    }),
  };
});

const { default: TaskDetailDrawer } = await import('@/modules/tasks/TaskDetailDrawer');
const { TasksProvider, useTasks: useRealTasks } = await vi.importActual<typeof TasksContextModule>(
  '@/modules/tasks/context/TasksContext',
);

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeAgent(
  id: string,
  nodeId: string,
  name: string,
  isCoordinator: boolean,
  nodeName?: string,
): TaskAgentRecord {
  return {
    id,
    nodeId,
    nodeName,
    name,
    isCoordinator,
    provider: 'claude',
    sessionId: `sess-${nodeId}-${id}`,
    avatarPokemonId: id === '_friday' ? 493 : 25,
    workspaceDir: `/workbench/agents/${id}`,
    launchCwd: '/workbench',
    status: 'active',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    alive: true,
    busy: false,
  };
}

function makeMember(
  projectId: string,
  projectNodeId: string,
  agent: TaskAgentRecord,
  memberRole = 'member',
): TaskProjectMemberRecord {
  return {
    projectNodeId,
    projectId,
    agentId: agent.id,
    agentNodeId: agent.nodeId,
    memberRole,
    joinedAt: '2026-12-10T00:00:00.000Z',
    unboundAt: null,
    agent: {
      id: agent.id,
      nodeId: agent.nodeId,
      name: agent.name,
      isCoordinator: agent.isCoordinator,
      provider: agent.provider,
      sessionId: agent.sessionId,
      avatarPokemonId: agent.avatarPokemonId,
      workspaceDir: agent.workspaceDir,
      launchCwd: agent.launchCwd,
      status: agent.status,
      alive: agent.alive,
      busy: agent.busy,
    },
  };
}

function makeRemoteTask(overrides?: Partial<ExtendedWorkbenchTask>): ExtendedWorkbenchTask {
  return {
    id: 'shared-proj',
    title: '远端同名项目',
    status: 'in_progress',
    priority: 'medium',
    description: '',
    repos: [],
    sessions: [],
    checklist: { done: 0, total: 0 },
    artifacts: [],
    files: [],
    taskDir: '/remote/workbench/tasks/shared-proj',
    readmePath: '/remote/workbench/tasks/shared-proj/README.md',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

const DEFAULT_WORKSPACE_ACTIONS = {
  openKanban: vi.fn(),
  openTaskFile: vi.fn(),
  openTaskSession: vi.fn(),
  launchTaskTerminal: vi.fn(),
};

beforeEach(() => {
  setCurrentSelfPeerId(PEER_ALPHA);
  mockAuthenticatedFetch.mockReset();
  mockDeleteTask.mockClear();
  mockUpdateTask.mockClear();
  mockUpdateTaskStatus.mockClear();
  mockCreateSubtask.mockClear();
  mockRefreshTasks.mockClear();
  mockNodesState = [
    { id: PEER_ALPHA, name: 'Node A', displayName: 'MacBook A', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-e2e-beta', name: 'Node B', displayName: 'Win 节点 B', status: 'online', isLocal: false, platform: 'win32' },
    { id: 'node-e2e-gamma', name: 'Node C', displayName: 'Linux 节点 C', status: 'online', isLocal: false, platform: 'linux' },
  ];
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
});

test('B01 + B02: TaskDetailDrawer routes delete and close/archive to canonical activeNodeId without misrouting to local', async () => {
  const remoteTask = {
    ...makeRemoteTask({ id: 'same-id-proj', title: 'B 节点同名项目' }),
    nodeId: 'node-e2e-beta',
  } as ExtendedWorkbenchTask;

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/nodes/node-e2e-beta/proxy/api/tasks/same-id-proj/members' && method === 'GET') {
      return jsonResponse({ members: [] });
    }
    if (url === '/api/nodes/node-e2e-beta/proxy/api/tasks/same-id-proj/close' && method === 'POST') {
      return jsonResponse({
        task: { ...remoteTask, status: 'archived' },
        mode: 'archive_only',
        unboundMembers: [],
        notifyMembers: [],
      });
    }
    if (url.startsWith('/api/filesystem/browse')) {
      return jsonResponse({ suggestions: [] });
    }
    return jsonResponse({ error: `Unexpected ${method} ${url}` }, 404);
  });

  const onClose = vi.fn();
  const onTaskClosed = vi.fn();
  render(
    <TaskDetailDrawer
      task={remoteTask}
      subtasks={[]}
      availableAgents={[]}
      availableRepos={[]}
      workbenchRoot="/remote/workbench"
      activeNodeId="node-e2e-beta"
      activeRepoDrawer={null}
      repoGitSummaries={{}}
      busySessionIds={new Set()}
      workspaceActions={DEFAULT_WORKSPACE_ACTIONS}
      onClose={onClose}
      onSelectTask={vi.fn()}
      onToggleRepoByName={vi.fn()}
      onToggleRepoDrawer={vi.fn()}
      onUpdateTask={mockUpdateTask}
      onUpdateTaskStatus={mockUpdateTaskStatus}
      onCreateSubtask={mockCreateSubtask}
      onRefreshTasks={mockRefreshTasks}
      onTaskClosed={onTaskClosed}
    />,
  );

  // B02: Close & archive directly must hit /api/nodes/node-e2e-beta/proxy/api/tasks/same-id-proj/close, NOT /api/tasks/...
  fireEvent.click(screen.getByTestId('drawer-close-project-btn'));
  fireEvent.click(screen.getByTestId('drawer-close-archive-only'));

  await waitFor(() => {
    assert.equal(onTaskClosed.mock.calls.length, 1);
  });
  const closeCall = mockAuthenticatedFetch.mock.calls.find(
    ([url, init]) => String(url).includes('/close') && (init as RequestInit)?.method === 'POST',
  );
  assert.ok(closeCall);
  assert.equal(closeCall[0], '/api/nodes/node-e2e-beta/proxy/api/tasks/same-id-proj/close');

  // B01: 2-step delete (inside ⋯ overflow menu) must pass target nodeId = "node-e2e-beta".
  fireEvent.click(within(screen.getByTestId('drawer-close-confirm')).getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByTestId('task-detail-more-btn'));
  fireEvent.click(screen.getByTestId('drawer-delete-task-btn'));
  fireEvent.click(screen.getByTestId('drawer-delete-confirm-btn'));

  await waitFor(() => {
    assert.equal(mockDeleteTask.mock.calls.length, 1);
  });
  assert.deepEqual(mockDeleteTask.mock.calls[0], ['same-id-proj', 'node-e2e-beta']);
});

test('B03 + B09 + B17: unbind passes canonical agentNodeId query, duplicate peer 星期五 options show distinct machine labels, and subtask assignee sends composite nodeId + agentId', async () => {
  const fridayA = makeAgent('_friday', PEER_ALPHA, '星期五', true, 'MacBook A');
  const fridayB = makeAgent('_friday', 'node-e2e-beta', '星期五', true, 'Win 节点 B');
  const fridayC = makeAgent('_friday', 'node-e2e-gamma', '星期五', true, 'Linux 节点 C');

  let liveMembers: TaskProjectMemberRecord[] = [
    makeMember('cross-proj', PEER_ALPHA, fridayA, 'pm'),
    makeMember('cross-proj', PEER_ALPHA, fridayB, 'member'),
  ];

  const subtask = makeRemoteTask({
    id: 'sub-cross-1',
    parentId: 'cross-proj',
    title: '跨节点子任务',
    status: 'todo',
    assigneeAgentId: '_friday',
    assigneeNodeId: 'node-e2e-beta',
  });

  const project = makeRemoteTask({
    id: 'cross-proj',
    title: '跨机协同项目',
    nodeId: PEER_ALPHA,
    members: liveMembers,
  });

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/tasks/cross-proj/members' && method === 'GET') {
      return jsonResponse({ members: liveMembers });
    }
    if (url.startsWith('/api/agents') && method === 'GET') {
      return jsonResponse({ agents: [fridayA, fridayB, fridayC] });
    }
    if (url.startsWith('/api/tasks/cross-proj/members/_friday') && method === 'DELETE') {
      const parsed = new URL(url, 'http://localhost');
      const targetAgentNodeId = parsed.searchParams.get('agentNodeId');
      liveMembers = liveMembers.filter((m) => m.agentNodeId !== targetAgentNodeId);
      return jsonResponse({ removed: true, agentId: '_friday', task: { ...project, members: liveMembers } });
    }
    if (url.startsWith('/api/filesystem/browse')) {
      return jsonResponse({ suggestions: [] });
    }
    return jsonResponse({});
  });

  render(
    <TaskDetailDrawer
      task={project}
      subtasks={[subtask]}
      availableAgents={[fridayA, fridayB, fridayC]}
      availableRepos={[]}
      workbenchRoot="/workbench"
      activeNodeId={PEER_ALPHA}
      activeRepoDrawer={null}
      repoGitSummaries={{}}
      busySessionIds={new Set()}
      workspaceActions={DEFAULT_WORKSPACE_ACTIONS}
      onClose={vi.fn()}
      onSelectTask={vi.fn()}
      onToggleRepoByName={vi.fn()}
      onToggleRepoDrawer={vi.fn()}
      onUpdateTask={mockUpdateTask}
      onUpdateTaskStatus={mockUpdateTaskStatus}
      onCreateSubtask={mockCreateSubtask}
      onRefreshTasks={mockRefreshTasks}
    />,
  );

  // B09: Member rows distinguish duplicate 星期五 entries with node badges (inside 成员 tab).
  fireEvent.click(screen.getByTestId('task-summary-tab-members'));
  await waitFor(() => {
    assert.equal(screen.getByTestId(`drawer-member-node-badge-${PEER_ALPHA}-_friday`).textContent, 'MacBook A');
    assert.equal(screen.getByTestId('drawer-member-node-badge-node-e2e-beta-_friday').textContent, 'Win 节点 B');
  });

  // B09: Add-member picker shows machine label in option text for duplicate 星期五 (Node C).
  fireEvent.click(screen.getByTestId('drawer-add-member-toggle'));
  const addMenu = await screen.findByTestId('drawer-add-member-agent-select-menu');
  const gammaOption = within(addMenu).getByTestId('drawer-add-member-agent-select-option-node-e2e-gamma:_friday');
  assert.ok(gammaOption.textContent?.includes('星期五 (Linux 节点 C)'));
  fireEvent.keyDown(document, { key: 'Escape' });

  // P0-2 + B17: Subtask assignee select strictly lists ONLY bound project members (A & B), NEVER unbound Node C,
  // encodes composite nodeId:agentId, and distinguishes duplicate 星期五 with distinct machine labels.
  fireEvent.click(screen.getByTestId('task-summary-tab-progress'));
  const subAssigneeTrigger = screen.getByTestId('drawer-subtask-assignee-sub-cross-1');
  assert.equal(subAssigneeTrigger.getAttribute('data-value'), 'node-e2e-beta:_friday');
  assert.ok(subAssigneeTrigger.textContent?.includes('星期五 (Win 节点 B)'));

  fireEvent.click(subAssigneeTrigger);
  const subAssigneeMenu = screen.getByTestId('drawer-subtask-assignee-sub-cross-1-menu');
  assert.equal(
    within(subAssigneeMenu).queryByTestId('drawer-subtask-assignee-sub-cross-1-option-node-e2e-gamma:_friday'),
    null,
  );
  const alphaAssigneeOption = within(subAssigneeMenu).getByTestId(
    `drawer-subtask-assignee-sub-cross-1-option-${PEER_ALPHA}:_friday`,
  );
  assert.ok(alphaAssigneeOption.textContent?.includes('星期五 (MacBook A)'));
  fireEvent.click(alphaAssigneeOption);

  await waitFor(() => {
    assert.deepEqual(mockUpdateTask.mock.calls.at(-1), [
      'sub-cross-1',
      { assigneeAgentId: '_friday', assigneeNodeId: PEER_ALPHA },
    ]);
  });

  // B17: Creating a new subtask with B's _friday passes both assigneeAgentId and assigneeNodeId.
  fireEvent.change(screen.getByLabelText('新子任务标题'), { target: { value: '分给 B 节点星期五' } });
  fireEvent.click(screen.getByTestId('drawer-new-subtask-assignee-select'));
  fireEvent.click(screen.getByTestId('drawer-new-subtask-assignee-select-option-node-e2e-beta:_friday'));
  fireEvent.submit(screen.getByTestId('drawer-add-subtask-form'));

  await waitFor(() => {
    assert.deepEqual(mockCreateSubtask.mock.calls[0], [
      {
        title: '分给 B 节点星期五',
        parentId: 'cross-proj',
        status: 'todo',
        repos: [],
        assigneeAgentId: '_friday',
        assigneeNodeId: 'node-e2e-beta',
      },
    ]);
  });

  // B03: Unbinding Node B's _friday sends ?agentNodeId=node-e2e-beta and keeps local _friday bound!
  fireEvent.click(screen.getByTestId('task-summary-tab-members'));
  const betaRow = screen
    .getAllByTestId('drawer-member-row-_friday')
    .find((row) => row.getAttribute('data-member-node-id') === 'node-e2e-beta');
  assert.ok(betaRow);
  fireEvent.click(within(betaRow).getByRole('button', { name: '解绑「星期五」' }));

  await waitFor(() => {
    const deleteCall = mockAuthenticatedFetch.mock.calls.find(
      ([url, init]) => String(url).includes('/members/_friday') && (init as RequestInit)?.method === 'DELETE',
    );
    assert.ok(deleteCall);
    assert.equal(deleteCall[0], '/api/tasks/cross-proj/members/_friday?agentNodeId=node-e2e-beta');
  });

  await waitFor(() => {
    const remainingRows = screen.getAllByTestId('drawer-member-row-_friday');
    assert.equal(remainingRows.length, 1);
    assert.equal(remainingRows[0]!.getAttribute('data-member-node-id'), PEER_ALPHA);
  });
});

test('v3 canonical peerId: unbindTaskMember sends canonical agentNodeId verbatim without perspective translation', async () => {
  mockAuthenticatedFetch.mockResolvedValue(jsonResponse({ removed: true, agentId: '_friday' }));
  await unbindTaskMember('remote-proj', '_friday', 'node-e2e-beta', 'node-e2e-beta');
  assert.equal(
    mockAuthenticatedFetch.mock.calls[0]![0],
    '/api/nodes/node-e2e-beta/proxy/api/tasks/remote-proj/members/_friday?agentNodeId=node-e2e-beta',
  );
});

test('v3 local-first mirror: TasksProvider hydrates from GET /api/tasks?scope=all, refreshes on sync_delta, and keeps canonical assigneeNodeId', async () => {
  let betaVersion = 1;
  const createdPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchedUrls: string[] = [];

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    fetchedUrls.push(`${method} ${url}`);
    if (url.startsWith('/api/tasks?scope=all') && method === 'GET') {
      const taskList: WorkbenchTask[] =
        betaVersion === 1
          ? []
          : [
              {
                id: 'live-beta-proj',
                title: '远端实时新建项目',
                status: 'todo',
                priority: 'medium',
                repos: [],
                sessions: [],
                checklist: { done: 0, total: 0 },
                artifacts: [],
                files: [],
                taskDir: '/beta/wb/tasks/live-beta-proj',
                readmePath: '/beta/wb/tasks/live-beta-proj/README.md',
                createdAt: '2026-12-10T00:00:00.000Z',
                updatedAt: '2026-12-10T00:00:00.000Z',
                nodeId: 'node-e2e-beta',
                assigneeAgentId: '_friday',
                assigneeNodeId: 'node-e2e-beta',
              } as unknown as WorkbenchTask,
            ];
      return jsonResponse({
        tasks: taskList,
        availableRepos: [],
        workbenchRoot: '/local/wb',
        workbenchProjectId: 'wb-local',
      });
    }
    if (url === '/api/nodes/node-e2e-beta/proxy/api/tasks' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      createdPayloads.push({ url, body });
      return jsonResponse({
        task: {
          id: 'sub-created',
          title: String(body.title ?? ''),
          parentId: String(body.parentId ?? ''),
          status: 'todo',
          priority: 'medium',
          repos: [],
          sessions: [],
          checklist: [],
          artifacts: [],
          taskDir: '/beta/wb/tasks/sub-created',
          readmePath: '/beta/wb/tasks/sub-created/README.md',
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
          nodeId: 'node-e2e-beta',
          assigneeAgentId: body.assigneeAgentId ?? null,
          assigneeNodeId: body.assigneeNodeId ?? null,
        },
      });
    }
    return jsonResponse({});
  });

  const ctxHolder: { current: ReturnType<typeof useRealTasks> | null } = { current: null };
  function Probe() {
    const ctx = useRealTasks();
    useEffect(() => {
      ctxHolder.current = ctx;
    }, [ctx]);
    const betaTasks = ctx.snapshotsByNode['node-e2e-beta']?.tasks ?? [];
    return (
      <div data-testid="beta-tasks">
        {betaTasks.map((t) => {
          const ext = t as WorkbenchTask & { nodeId?: string; assigneeNodeId?: string | null };
          return (
            <span key={t.id} data-testid={`beta-task-${t.id}`} data-node={ext.nodeId} data-assignee-node={ext.assigneeNodeId ?? ''}>
              {t.title}
            </span>
          );
        })}
      </div>
    );
  }

  render(
    <TasksProvider>
      <Probe />
    </TasksProvider>,
  );

  await waitFor(() => {
    assert.ok(ctxHolder.current);
    assert.ok(fetchedUrls.some((entry) => entry.startsWith('GET /api/tasks?scope=all')));
  });

  // Zero cross-node HTTP fan-out for initial task listing!
  assert.equal(
    fetchedUrls.some((entry) => entry.startsWith('GET /api/nodes/')),
    false,
  );

  // Trigger sync_delta for tasks domain -> re-reads local SQLite mirror and shows remote peer's task immediately.
  betaVersion = 2;
  act(() => {
    window.dispatchEvent(new CustomEvent(FRIDAY_SYNC_DELTA_EVENT, { detail: { type: 'sync_delta', domains: ['task'], latestSeq: 5 } }));
  });

  const liveTaskEl = await screen.findByTestId('beta-task-live-beta-proj');
  assert.equal(liveTaskEl.textContent, '远端实时新建项目');
  assert.equal(liveTaskEl.getAttribute('data-node'), 'node-e2e-beta');
  assert.equal(liveTaskEl.getAttribute('data-assignee-node'), 'node-e2e-beta');

  // Creating a subtask on node-e2e-beta sends canonical assigneeNodeId verbatim (zero perspective translation).
  await act(async () => {
    await ctxHolder.current!.createTask(
      {
        title: 'B 节点子任务',
        parentId: 'live-beta-proj',
        status: 'todo',
        assigneeAgentId: '_friday',
        assigneeNodeId: 'node-e2e-beta',
      },
      'node-e2e-beta',
    );
  });

  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0]!.body.assigneeAgentId, '_friday');
  assert.equal(createdPayloads[0]!.body.assigneeNodeId, 'node-e2e-beta');
});

test('remote project memory opens on the owner and ignores late same-id responses from another node', async () => {
  const openTaskFile = vi.fn();
  const drawer = (nodeId: string) => (
    <TaskDetailDrawer
      task={makeRemoteTask({ nodeId, taskDir: '', readmePath: '' })}
      subtasks={[]}
      availableAgents={[]}
      availableRepos={[]}
      workbenchRoot=""
      activeNodeId={nodeId}
      activeRepoDrawer={null}
      repoGitSummaries={{}}
      busySessionIds={new Set()}
      workspaceActions={{ ...DEFAULT_WORKSPACE_ACTIONS, openTaskFile }}
      onClose={vi.fn()}
      onSelectTask={vi.fn()}
      onToggleRepoByName={vi.fn()}
      onToggleRepoDrawer={vi.fn()}
      onUpdateTask={mockUpdateTask}
      onUpdateTaskStatus={mockUpdateTaskStatus}
      onCreateSubtask={mockCreateSubtask}
      onRefreshTasks={mockRefreshTasks}
    />
  );
  const beta = 'node-e2e-beta';
  const gamma = 'node-e2e-gamma';
  const response = (nodeId: string, taskDir: string) => jsonResponse({
    task: makeRemoteTask({ nodeId, taskDir, files: [
      { name: 'memory.md', path: `${taskDir}/memory.md`, relativePath: 'memory.md' },
    ] }),
  });
  let release!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url === `/api/nodes/${beta}/proxy/api/tasks/shared-proj`) return pending;
    if (url === `/api/nodes/${gamma}/proxy/api/tasks/shared-proj`) return response(gamma, '/gamma/tasks/shared-proj');
    return jsonResponse({ members: [] });
  });
  const { rerender } = render(drawer(beta));
  assert.ok(mockAuthenticatedFetch.mock.calls.some(([url]) => url === `/api/nodes/${beta}/proxy/api/tasks/shared-proj`));
  rerender(drawer(gamma));
  const docs = await screen.findByTestId('drawer-overview-docs');
  await act(async () => { release(response(beta, 'D:/tasks/shared-proj')); });
  fireEvent.click(within(docs).getByTitle('memory.md'));
  fireEvent.click(screen.getByTestId('task-summary-tab-artifacts'));
  fireEvent.click(screen.getByTestId('drawer-task-file-memory.md'));
  assert.deepEqual(openTaskFile.mock.calls, [
    ['/gamma/tasks/shared-proj/memory.md', gamma],
    ['/gamma/tasks/shared-proj/memory.md', gamma],
  ]);
  assert.ok(!mockAuthenticatedFetch.mock.calls.some(([url]) => String(url).startsWith('/api/tasks/')));
});

test('v3 offline read-only: TaskDetailDrawer displays offline banner, disables mutations, and skips remote member fetch when owner peer is offline', async () => {
  mockNodesState = [
    { id: PEER_ALPHA, name: 'Node A', displayName: 'MacBook A', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-e2e-beta', name: 'Node B', displayName: 'Win 节点 B', status: 'offline', isLocal: false, platform: 'win32' },
  ];

  const offlineTask = makeRemoteTask({
    id: 'offline-proj',
    title: '离线节点只读项目',
    taskDir: '', readmePath: '',
    nodeId: 'node-e2e-beta',
    members: [
      makeMember('offline-proj', 'node-e2e-beta', makeAgent('_friday', 'node-e2e-beta', '星期五', true, 'Win 节点 B'), 'pm'),
    ],
  });

  render(
    <TaskDetailDrawer
      task={offlineTask}
      subtasks={[]}
      availableAgents={[]}
      availableRepos={[]}
      workbenchRoot=""
      activeNodeId="node-e2e-beta"
      activeRepoDrawer={null}
      repoGitSummaries={{}}
      busySessionIds={new Set()}
      workspaceActions={DEFAULT_WORKSPACE_ACTIONS}
      onClose={vi.fn()}
      onSelectTask={vi.fn()}
      onToggleRepoByName={vi.fn()}
      onToggleRepoDrawer={vi.fn()}
      onUpdateTask={mockUpdateTask}
      onUpdateTaskStatus={mockUpdateTaskStatus}
      onCreateSubtask={mockCreateSubtask}
      onRefreshTasks={mockRefreshTasks}
    />,
  );

  // Offline banner visible, cached mirror members rendered (in 成员 tab), and zero remote /api/nodes/.../members fetches issued.
  assert.ok(screen.getByTestId('drawer-offline-readonly-banner'));
  fireEvent.click(screen.getByTestId('task-summary-tab-members'));
  assert.ok(screen.getByTestId('drawer-member-row-_friday'));
  assert.equal(
    mockAuthenticatedFetch.mock.calls.some(([url]) => String(url).includes('/api/nodes/node-e2e-beta/')),
    false,
  );
  // Write controls disabled when owner peer is offline.
  assert.equal((screen.getByTestId('drawer-close-project-btn') as HTMLButtonElement).disabled, true);
  fireEvent.click(screen.getByTestId('task-detail-more-btn'));
  assert.equal((screen.getByTestId('drawer-delete-task-btn') as HTMLButtonElement).disabled, true);
});
