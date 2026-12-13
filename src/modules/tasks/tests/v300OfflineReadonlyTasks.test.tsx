import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

const PEER_MAC = 'peer-mac-self';
const PEER_WIN_OFFLINE = 'peer-win-offline';
const PEER_RELAYED_UNKNOWN = 'peer-relayed-unknown';

const mocks = vi.hoisted(() => ({
  nodes: [] as WorkbenchNodeInfo[],
  activeNodeId: 'peer-mac-self',
  tasksByNode: {} as Record<string, WorkbenchTask[]>,
  toggleRepoDrawer: vi.fn(),
  toggleRepoByName: vi.fn(),
  updateTask: vi.fn(),
  renameSession: vi.fn(),
  openTaskFile: vi.fn(),
  openTaskSession: vi.fn(),
  launchTaskTerminal: vi.fn(),
  syncSessionTabTitle: vi.fn(),
  setFocusedTask: vi.fn(),
  setSelectedTaskId: vi.fn(),
  refreshTasks: vi.fn(),
  deleteTask: vi.fn(),
  fetchAllAgents: vi.fn(),
}));

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node?: { isLocal?: boolean; status?: string } | null) =>
    Boolean(node && (node.isLocal || node.status === 'online')),
  NodePillSwitcher: () => null,
  useNodes: () => ({
    selfPeerId: PEER_MAC,
    nodes: mocks.nodes,
    onlineNodes: mocks.nodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: mocks.activeNodeId,
    activeNode: mocks.nodes.find((n) => n.id === mocks.activeNodeId) ?? mocks.nodes[0] ?? null,
    isLoading: false,
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === PEER_MAC,
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === PEER_MAC) return false;
      const matched = mocks.nodes.find((n) => n.id === nodeId);
      if (!matched) return mocks.nodes.length > 0;
      return !matched.isLocal && matched.status !== 'online';
    },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
    getNodeLabel: (id?: string | null) => mocks.nodes.find((n) => n.id === id)?.displayName ?? id ?? '本机',
  }),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    PokemonAvatar: ({ label }: { label?: string }) => <span data-testid="mock-pokemon-avatar">{label}</span>,
    PokemonAvatarPickerModal: () => null,
    ProjectAvatar: () => null,
    useGroupChatOptional: () => null,
  };
});

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => ({
    tasks: mocks.tasksByNode[mocks.activeNodeId] ?? [],
    localFridayTask: null,
    activeNodeId: mocks.activeNodeId,
    focusedNodeId: mocks.activeNodeId,
    availableRepos: [{ name: 'friday', path: '/workbench/friday' }],
    workbenchRoot: '/workbench',
    selectedTaskId: null,
    setSelectedTaskId: mocks.setSelectedTaskId,
    setFocusedTask: mocks.setFocusedTask,
    activeRepoDrawer: null,
    toggleRepoDrawer: mocks.toggleRepoDrawer,
    toggleRepoByName: mocks.toggleRepoByName,
    repoGitSummaries: {},
    updateTask: mocks.updateTask,
    renameSession: mocks.renameSession,
    deleteTask: mocks.deleteTask,
    refreshTasks: mocks.refreshTasks,
    snapshotsByNode: Object.fromEntries(
      Object.entries(mocks.tasksByNode).map(([nid, list]) => [
        nid,
        {
          tasks: list,
          availableRepos: [{ name: 'win-repo', path: 'D:/workbench/win-repo' }],
          workbenchRoot: nid === PEER_MAC ? '/workbench' : 'D:/workbench',
          repoGitSummaries: {},
          isLoading: false,
          error: null,
          isOffline: nid !== PEER_MAC,
        },
      ]),
    ),
    getNodeSnapshot: (nodeId?: string | null) => {
      const nid = nodeId || PEER_MAC;
      return {
        tasks: mocks.tasksByNode[nid] ?? [],
        availableRepos: [{ name: 'win-repo', path: 'D:/workbench/win-repo' }],
        workbenchRoot: nid === PEER_MAC ? '/workbench' : 'D:/workbench',
        repoGitSummaries: {},
        isLoading: false,
        error: null,
        isOffline: nid !== PEER_MAC,
      };
    },
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: mocks.openTaskFile,
      openTaskSession: mocks.openTaskSession,
      launchTaskTerminal: mocks.launchTaskTerminal,
      syncSessionTabTitle: mocks.syncSessionTabTitle,
    },
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/agents')) {
      return new Response(JSON.stringify({ agents: await mocks.fetchAllAgents() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ members: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return {
    ...actual,
    authenticatedFetch: fetchMock,
    api: {
      ...(actual.api as Record<string, unknown>),
      agents: {
        ...((actual.api as { agents: Record<string, unknown> }).agents),
        list: async () =>
          new Response(JSON.stringify({ agents: await mocks.fetchAllAgents() }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
    },
  };
});

const { SessionInlineRenameControl, TaskContextQuickActions } = await import(
  '@/modules/tasks/TaskContextQuickTools'
);
const { default: KanbanBoard } = await import('@/modules/tasks/KanbanBoard');
const { default: TaskDetailDrawer } = await import('@/modules/tasks/TaskDetailDrawer');

function makeOfflineTask(overrides: Partial<WorkbenchTask> = {}): WorkbenchTask {
  return {
    id: 'win-proj-1',
    title: '离线 Win 项目',
    status: 'in_progress',
    priority: 'medium',
    repos: ['win-repo'],
    sessions: [],
    checklist: { done: 0, total: 0 },
    taskDir: 'D:/workbench/tasks/win-proj-1',
    readmePath: 'D:/workbench/tasks/win-proj-1/README.md',
    files: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

describe('v3.0.0 offline read-only guards across tasks module', () => {
  beforeEach(() => {
    setCurrentSelfPeerId(PEER_MAC);
    vi.clearAllMocks();
    mocks.activeNodeId = PEER_MAC;
    mocks.fetchAllAgents.mockResolvedValue([
      {
        id: 'win-eng-1',
        nodeId: PEER_WIN_OFFLINE,
        nodeName: 'Win工作机',
        name: 'Win 工程 1 号',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-win-1',
        avatarPokemonId: 7,
        alive: true,
        busy: false,
      },
      {
        id: 'win-assignee-1',
        nodeId: PEER_WIN_OFFLINE,
        nodeName: 'Win工作机',
        name: 'Win 负责人',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-win-2',
        avatarPokemonId: 25,
        alive: true,
        busy: false,
      },
    ]);
    mocks.nodes = [
      { id: PEER_MAC, displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: PEER_WIN_OFFLINE, displayName: 'Win工作机', isLocal: false, status: 'offline', platform: 'win32' },
    ];
    mocks.tasksByNode = {
      [PEER_MAC]: [],
      [PEER_WIN_OFFLINE]: [
        makeOfflineTask({
          id: 'win-proj-members',
          title: '离线成员项目',
          members: [
            {
              projectId: 'win-proj-members',
              projectNodeId: PEER_WIN_OFFLINE,
              agentId: 'win-eng-1',
              agentNodeId: PEER_WIN_OFFLINE,
              memberRole: 'dev',
              joinedAt: '2026-12-10T00:00:00.000Z',
              agent: {
                id: 'win-eng-1',
                nodeId: PEER_WIN_OFFLINE,
                name: 'Win 工程 1 号',
                provider: 'codex',
                sessionId: 'sess-win-1',
                avatarPokemonId: 7,
                alive: true,
                busy: false,
              },
            },
          ],
        } as Partial<WorkbenchTask>),
        makeOfflineTask({
          id: 'win-proj-assignee',
          title: '离线负责人项目',
          assigneeAgentId: 'win-assignee-1',
          assigneeNodeId: PEER_WIN_OFFLINE,
        } as Partial<WorkbenchTask>),
      ],
    };
  });

  afterEach(() => {
    cleanup();
  });

  test('TaskContextQuickActions disables repo binding, repo removal, repo pills, project dir, and README when owning node is offline', () => {
    render(<TaskContextQuickActions taskId="win-proj-members" nodeId={PEER_WIN_OFFLINE} mode="project" />);

    const root = screen.getByTestId('task-context-quick-actions');
    assert.equal(root.getAttribute('data-node-offline'), 'true');

    const bindDirBtn = screen.getByRole('button', { name: '关联目录' }) as HTMLButtonElement;
    const repoBtn = screen.getByRole('button', { name: 'win-repo' }) as HTMLButtonElement;
    const removeBtn = screen.getByTestId('task-repo-remove-win-repo') as HTMLButtonElement;
    const dirBtn = screen.getByRole('button', { name: '项目目录' }) as HTMLButtonElement;
    const readmeBtn = screen.getByRole('button', { name: 'README' }) as HTMLButtonElement;

    assert.equal(bindDirBtn.disabled, true);
    assert.equal(repoBtn.disabled, true);
    assert.equal(removeBtn.disabled, true);
    assert.equal(dirBtn.disabled, true);
    assert.equal(readmeBtn.disabled, true);

    fireEvent.click(bindDirBtn);
    fireEvent.click(repoBtn);
    fireEvent.click(removeBtn);
    fireEvent.click(dirBtn);
    fireEvent.click(readmeBtn);

    assert.equal(mocks.updateTask.mock.calls.length, 0);
    assert.equal(mocks.toggleRepoByName.mock.calls.length, 0);
    assert.equal(mocks.toggleRepoDrawer.mock.calls.length, 0);
    assert.equal(mocks.openTaskFile.mock.calls.length, 0);
  });

  test('SessionInlineRenameControl blocks renaming when disabled prop is true or owning node is offline', () => {
    render(
      <>
        <SessionInlineRenameControl
          taskId="win-proj-members"
          nodeId={PEER_WIN_OFFLINE}
          sessionId="sess-win-1"
          currentLabel="离线员工"
          testIdPrefix="offline-node-rename"
        />
        <SessionInlineRenameControl
          taskId="local-proj"
          nodeId={PEER_MAC}
          sessionId="sess-local-1"
          currentLabel="显式禁用"
          disabled
          testIdPrefix="explicit-disabled-rename"
        />
      </>,
    );

    const offlineBtn = screen.getByTestId('offline-node-rename-trigger') as HTMLButtonElement;
    const explicitBtn = screen.getByTestId('explicit-disabled-rename-trigger') as HTMLButtonElement;
    assert.equal(offlineBtn.disabled, true);
    assert.equal(explicitBtn.disabled, true);

    fireEvent.click(offlineBtn);
    fireEvent.click(explicitBtn);
    assert.equal(Boolean(screen.queryByTestId('offline-node-rename-input')), false);
    assert.equal(Boolean(screen.queryByTestId('explicit-disabled-rename-input')), false);
    assert.equal(mocks.renameSession.mock.calls.length, 0);
  });

  test('KanbanBoard disables member and assignee avatar terminal clicks on offline remote project cards', async () => {
    mocks.activeNodeId = PEER_WIN_OFFLINE;
    render(<KanbanBoard />);

    const memberBadge = await screen.findByTestId('kanban-member-badge-win-proj-members-win-eng-1');
    const assigneeBadge = await screen.findByTestId('kanban-assignee-badge-win-proj-assignee');

    // Offline card badges render as non-clickable <span> instead of terminal-launching <button>.
    assert.equal(memberBadge.tagName, 'SPAN');
    assert.equal(assigneeBadge.tagName, 'SPAN');

    fireEvent.click(memberBadge);
    fireEvent.click(assigneeBadge);
    assert.equal(mocks.openTaskSession.mock.calls.length, 0);
  });

  test('TaskDetailDrawer delegates offline check to useNodes().isNodeOffline so unknown relayed peers are read-only', () => {
    const relayedTask = makeOfflineTask({
      id: 'relayed-proj-1',
      title: '第三方接力项目',
    });

    render(
      <TaskDetailDrawer
        task={relayedTask}
        subtasks={[]}
        availableAgents={[]}
        availableRepos={[]}
        workbenchRoot="/workbench"
        activeNodeId={PEER_RELAYED_UNKNOWN}
        activeRepoDrawer={null}
        repoGitSummaries={{}}
        busySessionIds={new Set()}
        workspaceActions={{
          openKanban: vi.fn(),
          openTaskFile: mocks.openTaskFile,
          openTaskSession: mocks.openTaskSession,
          launchTaskTerminal: mocks.launchTaskTerminal,
        }}
        onClose={vi.fn()}
        onSelectTask={vi.fn()}
        onToggleRepoByName={mocks.toggleRepoByName}
        onToggleRepoDrawer={mocks.toggleRepoDrawer}
        onUpdateTask={mocks.updateTask}
        onUpdateTaskStatus={vi.fn()}
        onCreateSubtask={vi.fn()}
        onRefreshTasks={mocks.refreshTasks}
      />,
    );

    assert.ok(screen.getByTestId('drawer-offline-readonly-banner'));
    assert.equal((screen.getByLabelText('编辑任务标题') as HTMLInputElement).disabled, true);
  });
});
