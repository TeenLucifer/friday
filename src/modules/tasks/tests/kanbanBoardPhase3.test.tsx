import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  isFridayAgent,
  type ExtendedWorkbenchTask,
  type TaskAgentRecord,
  type TaskProjectMemberRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchTask } from '@/shared/types';

type CapturedDndProps = {
  onDragEnd?: (event: {
    active: { id: string };
    over: { id: string; data: { current?: { columnStatus?: string } } } | null;
  }) => void;
};

let capturedDndProps: CapturedDndProps = {};

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    DndContext: (props: CapturedDndProps & { children: React.ReactNode }) => {
      capturedDndProps = props;
      return <div data-testid="mock-dnd-context">{props.children}</div>;
    },
    DragOverlay: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  };
});

type MockTasksContextValue = {
  tasks: WorkbenchTask[];
  activeNodeId: string;
  availableRepos: Array<{ name: string; path: string; projectId: string | null }>;
  workbenchRoot: string;
  selectedTaskId: string | null;
  setSelectedTaskId: ReturnType<typeof vi.fn>;
  activeRepoDrawer: null;
  toggleRepoDrawer: ReturnType<typeof vi.fn>;
  toggleRepoByName: ReturnType<typeof vi.fn>;
  repoGitSummaries: Record<string, never>;
  isLoading: boolean;
  isLoadingArchived: boolean;
  includeArchived: boolean;
  error: string | null;
  refreshTasks: ReturnType<typeof vi.fn>;
  loadArchivedTasks: ReturnType<typeof vi.fn>;
  createTask: ReturnType<typeof vi.fn>;
  updateTask: ReturnType<typeof vi.fn>;
  updateTaskStatus: ReturnType<typeof vi.fn>;
  deleteTask: ReturnType<typeof vi.fn>;
  workspaceActions: {
    openKanban: ReturnType<typeof vi.fn>;
    openTaskFile: ReturnType<typeof vi.fn>;
    openTaskSession: ReturnType<typeof vi.fn>;
    launchTaskTerminal: ReturnType<typeof vi.fn>;
  };
};

let mockTasksContext: MockTasksContextValue;
const mockStartDmChannel = vi.fn(async (_target?: unknown) => ({ id: 'dm:test-channel' }));
const mockOpenGroupChat = vi.fn();
const mockAuthenticatedFetch = vi.fn();
const mockSetActiveNodeId = vi.fn();
let mockNodesList: Array<{
  id: string;
  name: string;
  displayName: string;
  status: 'online' | 'offline';
  isLocal: boolean;
  platform?: string;
}> = [
  { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
];

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  NodePillSwitcher: ({
    selectedNodeId,
    onSelectNode,
    containerTestId = 'node-pill-switcher',
    testIdPrefix = 'node-pill-tab',
  }: {
    selectedNodeId: string;
    onSelectNode: (id: string) => void;
    containerTestId?: string;
    testIdPrefix?: string;
  }) => {
    const ordered = [...mockNodesList].sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return (a.displayName || a.id).localeCompare(b.displayName || b.id, 'zh-CN');
    });
    if (ordered.length <= 1) return null;
    return (
      <div role="group" data-testid={containerTestId}>
        {ordered.map((node) => (
          <button
            key={node.id}
            type="button"
            data-testid={`${testIdPrefix}-${node.id}`}
            aria-pressed={selectedNodeId === node.id}
            onClick={() => onSelectNode(node.id)}
          >
            {node.displayName}
          </button>
        ))}
      </div>
    );
  },
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: mockNodesList,
    onlineNodes: mockNodesList.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: mockTasksContext?.activeNodeId ?? 'local',
    activeNode: mockNodesList.find((n) => n.id === (mockTasksContext?.activeNodeId ?? 'local')) ?? mockNodesList[0]!,
    setActiveNodeId: mockSetActiveNodeId,
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === 'local',
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === 'local') return false;
      const matched = mockNodesList.find((n) => n.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    isLoading: false,
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => mockTasksContext,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(['sess-dev-1']),
}));

vi.mock('@/modules/group-chat/context/GroupChatContext', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      members: [],
      startDmChannel: mockStartDmChannel,
      openGroupChat: mockOpenGroupChat,
    }),
  };
});

vi.mock('@/modules/group-chat/PokemonAvatarPickerModal', () => ({
  PokemonAvatarPickerModal: (props: {
    open: boolean;
    mode: string;
    currentProjectAvatar?: string | null;
    onSelectProjectAvatar?: (avatar: string) => void | Promise<void>;
    onClose: () => void;
  }) => {
    if (!props.open) return null;
    return (
      <div
        data-testid="mock-project-avatar-picker"
        data-mode={props.mode}
        data-current-project-avatar={props.currentProjectAvatar ?? ''}
      >
        <button
          type="button"
          data-testid="mock-picker-select-project-avatar"
          onClick={() => void props.onSelectProjectAvatar?.('pokemon:150')}
        >
          选择超梦
        </button>
        <button type="button" onClick={props.onClose}>
          关闭
        </button>
      </div>
    );
  },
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

const { default: KanbanBoard } = await import('@/modules/tasks/KanbanBoard');
const { default: TaskFormModal } = await import('@/modules/tasks/TaskFormModal');

const SAMPLE_AGENTS: TaskAgentRecord[] = [
  {
    id: '_friday',
    nodeId: 'local',
    name: '星期五',
    isCoordinator: true,
    provider: 'agy',
    sessionId: 'sess-friday',
    avatarPokemonId: 493,
    workspaceDir: '/Users/dev/workbench/tasks/_friday',
    launchCwd: '/Users/dev/workbench',
    status: 'active',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    alive: true,
    busy: false,
  },
  {
    id: 'agent-dev',
    nodeId: 'local',
    name: '小火龙前端',
    isCoordinator: false,
    provider: 'claude',
    sessionId: 'sess-dev-1',
    avatarPokemonId: 4,
    workspaceDir: '/Users/dev/workbench/agents/agent-dev',
    launchCwd: '/Users/dev/workbench',
    status: 'active',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    alive: true,
    busy: true,
  },
  {
    id: 'agent-qa',
    nodeId: 'local',
    name: '杰尼龟验收',
    isCoordinator: false,
    provider: 'codex',
    sessionId: 'sess-qa-1',
    avatarPokemonId: 7,
    workspaceDir: '/Users/dev/workbench/agents/agent-qa',
    launchCwd: '/Users/dev/workbench',
    status: 'active',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    alive: true,
    busy: false,
  },
  {
    id: 'agent-new',
    nodeId: 'local',
    name: '妙蛙种子新兵',
    isCoordinator: false,
    provider: 'agy',
    sessionId: null,
    avatarPokemonId: 1,
    workspaceDir: '/Users/dev/workbench/agents/agent-new',
    launchCwd: '/Users/dev/workbench',
    status: 'active',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    alive: false,
    busy: false,
  },
];

function makeMember(
  projectId: string,
  agent: TaskAgentRecord,
  memberRole: string,
): TaskProjectMemberRecord {
  return {
    projectNodeId: 'local',
    projectId,
    agentId: agent.id,
    agentNodeId: agent.nodeId,
    memberRole,
    joinedAt: '2026-12-05T00:00:00.000Z',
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

function makeBoardTask(
  overrides: Partial<ExtendedWorkbenchTask> & Pick<ExtendedWorkbenchTask, 'id' | 'title' | 'status'>,
): WorkbenchTask {
  const full: ExtendedWorkbenchTask = {
    id: overrides.id,
    title: overrides.title,
    parentId: overrides.parentId,
    status: overrides.status,
    priority: overrides.priority ?? 'medium',
    description: overrides.description,
    assigneeAgentId: overrides.assigneeAgentId ?? null,
    members: overrides.members,
    repos: overrides.repos ?? ['claudecodeui'],
    sessions: overrides.sessions ?? [],
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    checklist: overrides.checklist ?? { done: 0, total: 0 },
    artifacts: overrides.artifacts,
    taskDir: `/Users/dev/workbench/tasks/${overrides.id}`,
    readmePath: `/Users/dev/workbench/tasks/${overrides.id}/README.md`,
    files: overrides.files ?? [],
  };
  return full as unknown as WorkbenchTask;
}

function selectFridayOption(testId: string, optionValue: string) {
  fireEvent.click(screen.getByTestId(testId));
  fireEvent.click(screen.getByTestId(`${testId}-option-${optionValue}`));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createContext(tasks: WorkbenchTask[]): MockTasksContextValue {
  return {
    tasks,
    activeNodeId: 'local',
    availableRepos: [{ name: 'claudecodeui', path: '/Users/dev/workbench/claudecodeui', projectId: 'p1' }],
    workbenchRoot: '/Users/dev/workbench',
    selectedTaskId: null,
    setSelectedTaskId: vi.fn(),
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {},
    isLoading: false,
    isLoadingArchived: false,
    includeArchived: false,
    error: null,
    refreshTasks: vi.fn(async () => undefined),
    loadArchivedTasks: vi.fn(async () => undefined),
    createTask: vi.fn(async (input) => makeBoardTask({ id: 'created-task', title: input.title, status: input.status ?? 'todo' })),
    updateTask: vi.fn(async () => tasks[0]),
    updateTaskStatus: vi.fn(async () => tasks[0]),
    deleteTask: vi.fn(async () => undefined),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
  };
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  capturedDndProps = {};
  mockStartDmChannel.mockReset();
  mockStartDmChannel.mockResolvedValue({ id: 'dm:test-channel' });
  mockOpenGroupChat.mockReset();
  mockAuthenticatedFetch.mockReset();
  mockSetActiveNodeId.mockReset();
  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
  ];
  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.startsWith('/api/agents')) {
      return jsonResponse({ agents: SAMPLE_AGENTS });
    }
    if (url.includes('/members') && method === 'GET') {
      return jsonResponse({
        members: [
          makeMember('proj-alpha', SAMPLE_AGENTS[0], 'pm'),
          makeMember('proj-alpha', SAMPLE_AGENTS[1], 'dev'),
          makeMember('proj-alpha', SAMPLE_AGENTS[3], 'member'),
        ],
      });
    }
    if (url.includes('/members') && method === 'POST') {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { agentId: string; memberRole?: string };
      const agent = SAMPLE_AGENTS.find((a) => a.id === parsed.agentId) ?? SAMPLE_AGENTS[2];
      return jsonResponse({ member: makeMember('proj-alpha', agent, parsed.memberRole ?? 'member') }, 201);
    }
    if (url.includes('/members/') && method === 'DELETE') {
      return jsonResponse({ removed: true, agentId: 'agent-dev' });
    }
    if (url.endsWith('/close') && method === 'POST') {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { mode: 'summarize_and_archive' | 'archive_only' };
      return jsonResponse({
        task: makeBoardTask({ id: 'proj-alpha', title: 'Alpha 项目', status: 'archived' }),
        mode: parsed.mode,
        unboundMembers: [],
        notifyMembers: [],
      });
    }
    return jsonResponse({});
  });
});

afterEach(() => {
  cleanup();
});

test('KanbanBoard renders flat project capsule grid (no swimlanes) with status pills, folds legacy done projects into archived drawer, and supports embedded workbench mode', async () => {
  const projTodo = makeBoardTask({
    id: 'proj-todo',
    title: '待规划需求',
    status: 'todo',
    members: [makeMember('proj-todo', SAMPLE_AGENTS[2], 'member')],
  });
  const projAlpha = makeBoardTask({
    id: 'proj-alpha',
    title: 'Alpha 项目',
    files: [
      {
        name: 'DESIGN.md',
        path: '/Users/dev/workbench/tasks/proj-alpha/DESIGN.md',
        relativePath: 'DESIGN.md',
      },
      {
        name: 'AGENTS.md',
        path: '/Users/dev/workbench/tasks/proj-alpha/AGENTS.md',
        relativePath: 'AGENTS.md',
      },
      {
        name: 'README.md',
        path: '/Users/dev/workbench/tasks/proj-alpha/README.md',
        relativePath: 'README.md',
      },
      {
        name: 'task.yaml',
        path: '/Users/dev/workbench/tasks/proj-alpha/task.yaml',
        relativePath: 'task.yaml',
      },
      {
        name: 'poc.md',
        path: '/Users/dev/workbench/tasks/proj-alpha/sandbox/poc.md',
        relativePath: 'sandbox/poc.md',
      },
    ],
    artifacts: [
      {
        id: 101,
        path: '/Users/dev/workbench/tasks/proj-alpha/README.md',
        label: 'README.md',
        createdAt: '2026-12-05T00:00:00.000Z',
      },
      {
        id: 102,
        path: '/Users/dev/workbench/tasks/proj-alpha/sandbox/report.md',
        label: 'report.md',
        createdAt: '2026-12-05T00:00:00.000Z',
      },
    ],
    status: 'in_progress',
    members: [
      makeMember('proj-alpha', SAMPLE_AGENTS[0], 'pm'),
      makeMember('proj-alpha', SAMPLE_AGENTS[1], 'dev'),
    ],
  });
  const subReview = makeBoardTask({
    id: 'sub-review',
    title: '看板联调验收',
    status: 'in_review',
    parentId: 'proj-alpha',
    assigneeAgentId: 'agent-qa',
  });
  const subDone = makeBoardTask({
    id: 'sub-done',
    title: '安装 dnd-kit',
    status: 'done',
    parentId: 'proj-alpha',
    assigneeAgentId: 'agent-dev',
  });
  const legacyDoneProj = makeBoardTask({
    id: 'proj-legacy-done',
    title: '历史已完成项目',
    status: 'done',
  });
  mockTasksContext = createContext([projTodo, projAlpha, legacyDoneProj, subReview, subDone]);

  render(<KanbanBoard />);

  // 1. Flat project capsule grid renders without swimlane column boxes; legacy 'done' top-level project folds into bottom archived drawer.
  assert.equal(document.querySelectorAll('[data-kanban-column]').length, 0);
  const projectGrid = screen.getByTestId('kanban-project-grid');
  assert.ok(projectGrid.className.includes('lg:grid-cols-2'));
  assert.equal(screen.getByTestId('kanban-card-status-proj-alpha').textContent?.trim(), '进行中');
  assert.equal(screen.getByTestId('kanban-card-status-proj-todo').textContent?.trim(), '待办');
  assert.equal(document.querySelector('[data-kanban-card="proj-legacy-done"]'), null);
  const archivedToggle = screen.getByTestId('kanban-archived-toggle');
  assert.ok(archivedToggle.textContent?.includes('1'));
  fireEvent.click(archivedToggle);
  assert.ok(screen.getByTestId('kanban-archived-card-proj-legacy-done'));
  fireEvent.click(archivedToggle);

  // 2. Project card displays compact horizontal avatar-only member row (PM highlighted with gold ring, no text name) + subtask progress counter (1/2).
  const membersRow = screen.getByTestId('kanban-members-proj-alpha');
  assert.ok(membersRow.className.includes('flex-wrap'));
  assert.ok(membersRow.className.includes('gap-2.5'));
  const pmBadge = screen.getByTestId('kanban-member-badge-proj-alpha-_friday');
  assert.equal(pmBadge.getAttribute('data-member-role'), 'pm');
  assert.equal(pmBadge.getAttribute('title'), '星期五 (PM) · 点击打开终端');
  assert.equal(pmBadge.textContent?.trim(), '');
  assert.equal(screen.getByTestId('kanban-subtask-progress-proj-alpha').textContent, '1/2');

  // 2b. Cards with >8 members render 8 avatars + compact "+N" overflow pixel badge.
  const manyMembers = Array.from({ length: 10 }, (_, idx) =>
    makeMember(
      'proj-todo',
      {
        ...SAMPLE_AGENTS[2],
        id: `agent-many-${idx}`,
        name: `成员${idx}`,
        sessionId: `sess-many-${idx}`,
      },
      idx === 0 ? 'pm' : 'member',
    ),
  );
  cleanup();
  mockTasksContext = createContext([
    makeBoardTask({ id: 'proj-todo', title: '大项目', status: 'todo', members: manyMembers }),
    projAlpha,
    subReview,
    subDone,
  ]);
  render(<KanbanBoard />);
  assert.equal(screen.getByTestId('kanban-member-overflow-proj-todo').textContent, '+2');
  assert.equal(screen.queryByTestId('kanban-member-badge-proj-todo-agent-many-8'), null);

  // 3. Filtering by member via FridaySelect narrows project cards to projects with matching members or subtask assignees.
  fireEvent.click(screen.getByTestId('kanban-member-filter'));
  fireEvent.click(await screen.findByTestId('kanban-member-filter-option-agent-qa'));
  assert.ok(document.querySelector('[data-kanban-card="proj-alpha"]'));
  assert.equal(document.querySelector('[data-kanban-card="proj-todo"]'), null);

  selectFridayOption('kanban-member-filter', 'all');
  assert.ok(document.querySelector('[data-kanban-card="proj-todo"]'));

  // 4. Embedded mode drops topbar & independent scroll, renders compact "项目" header + count, and filters via externalSearchQuery / externalSelectedNodeIds.
  cleanup();
  render(
    <KanbanBoard
      embedded
      externalSearchQuery="Alpha"
      externalSelectedNodeIds={['local']}
    />,
  );
  const embeddedBoard = screen.getByTestId('kanban-board');
  assert.equal(embeddedBoard.getAttribute('data-embedded'), 'true');
  assert.equal(embeddedBoard.className.includes('h-full'), false);
  assert.equal(screen.queryByTestId('kanban-member-filter'), null);
  assert.ok(screen.getByTestId('kanban-embedded-header'));
  assert.equal(screen.getByTestId('kanban-embedded-count').textContent?.trim(), '1');
  assert.ok(document.querySelector('[data-kanban-card="proj-alpha"]'));
  assert.equal(document.querySelector('[data-kanban-card="proj-todo"]'), null);
});

test('TaskDetailDrawer uses FridaySelect everywhere, normalizes 添加成员 copy, manages members/subtasks/repos/docs, and supports close & 2-step delete', async () => {
  const projAlpha = makeBoardTask({
    id: 'proj-alpha',
    title: 'Alpha 项目',
    files: [
      {
        name: 'memory.md',
        path: '/Users/dev/workbench/tasks/proj-alpha/memory.md',
        relativePath: 'memory.md',
      },
      {
        name: 'DESIGN.md',
        path: '/Users/dev/workbench/tasks/proj-alpha/DESIGN.md',
        relativePath: 'DESIGN.md',
      },
      {
        name: 'AGENTS.md',
        path: '/Users/dev/workbench/tasks/proj-alpha/AGENTS.md',
        relativePath: 'AGENTS.md',
      },
      {
        name: 'README.md',
        path: '/Users/dev/workbench/tasks/proj-alpha/README.md',
        relativePath: 'README.md',
      },
      {
        name: 'task.yaml',
        path: '/Users/dev/workbench/tasks/proj-alpha/task.yaml',
        relativePath: 'task.yaml',
      },
      {
        name: 'poc.md',
        path: '/Users/dev/workbench/tasks/proj-alpha/sandbox/poc.md',
        relativePath: 'sandbox/poc.md',
      },
    ],
    artifacts: [
      {
        id: 101,
        path: '/Users/dev/workbench/tasks/proj-alpha/README.md',
        label: 'README.md',
        createdAt: '2026-12-05T00:00:00.000Z',
      },
      {
        id: 102,
        path: '/Users/dev/workbench/tasks/proj-alpha/sandbox/report.md',
        label: 'report.md',
        createdAt: '2026-12-05T00:00:00.000Z',
      },
    ],
    status: 'in_progress',
    description: '初始项目说明',
    sessions: [
      { provider: 'claude', id: 'sess-dev-1', label: '旧会话芯片不应重复出现' },
    ],
    members: [
      makeMember('proj-alpha', SAMPLE_AGENTS[0], 'pm'),
      makeMember('proj-alpha', SAMPLE_AGENTS[1], 'dev'),
      makeMember('proj-alpha', SAMPLE_AGENTS[3], 'member'),
    ],
  });
  const subOne = makeBoardTask({
    id: 'sub-1',
    title: '写前端单测',
    status: 'todo',
    parentId: 'proj-alpha',
    assigneeAgentId: 'agent-dev',
  });
  const subOrphan = makeBoardTask({
    id: 'sub-orphan',
    title: '待分配子任务',
    status: 'todo',
    parentId: 'proj-alpha',
    assigneeAgentId: null,
    sessions: [],
  });
  mockTasksContext = createContext([projAlpha, subOne, subOrphan]);

  render(<KanbanBoard />);

  // 0. Legacy duplicate session pills row is NOT rendered; clicking member badge with sessionId opens terminal without opening drawer.
  assert.equal(screen.queryByTestId('kanban-session-pill-sess-dev-1'), null);
  const devCardBadge = screen.getByTestId('kanban-member-badge-proj-alpha-agent-dev');
  fireEvent.click(devCardBadge);
  assert.equal(screen.queryByTestId('task-detail-drawer'), null);
  assert.equal(mockTasksContext.workspaceActions.openTaskSession.mock.calls.length, 1);
  assert.deepEqual(mockTasksContext.workspaceActions.openTaskSession.mock.calls[0], [
    { provider: 'claude', id: 'sess-dev-1', label: '小火龙前端' },
    'claudecodeui',
    'proj-alpha',
    'local',
  ]);

  // Clicking member avatar WITHOUT sessionId does NOT launch terminal and does NOT bubble to open drawer.
  const newMemberBadge = screen.getByTestId('kanban-member-badge-proj-alpha-agent-new');
  assert.equal(newMemberBadge.getAttribute('title'), '妙蛙种子新兵');
  fireEvent.click(newMemberBadge);
  assert.equal(screen.queryByTestId('task-detail-drawer'), null);
  assert.equal(mockTasksContext.workspaceActions.openTaskSession.mock.calls.length, 1);
  assert.equal(mockTasksContext.workspaceActions.launchTaskTerminal.mock.calls.length, 0);

  // Clicking the project card itself opens the right-side TaskDetailDrawer.
  const card = document.querySelector('[data-kanban-card="proj-alpha"]') as HTMLElement;
  fireEvent.click(card);

  const drawer = await screen.findByTestId('task-detail-drawer');
  assert.equal(drawer.getAttribute('data-summary-page'), 'project');

  const overviewDocs = within(drawer).getByTestId('drawer-overview-docs');
  assert.deepEqual(within(overviewDocs).getAllByRole('button').map((btn) => btn.title),
    ['README.md', 'memory.md', 'DESIGN.md']);
  fireEvent.click(within(overviewDocs).getByRole('button', { name: /memory\.md/ }));
  assert.deepEqual(mockTasksContext.workspaceActions.openTaskFile.mock.calls.at(-1),
    ['/Users/dev/workbench/tasks/proj-alpha/memory.md', 'local']);

  // Zero native <select> elements and zero legacy "拉人进组" copy remain inside TaskDetailDrawer.
  assert.equal(drawer.querySelectorAll('select').length, 0);
  assert.equal(drawer.textContent?.includes('拉人进组'), false);

  // Top-level project status dropdown offers 3 active states + archived (no 'done'), while subtasks keep all 4 states including 'done'.
  fireEvent.click(screen.getByTestId('drawer-status-select'));
  assert.ok(screen.getByTestId('drawer-status-select-option-todo'));
  assert.ok(screen.getByTestId('drawer-status-select-option-in_progress'));
  assert.ok(screen.getByTestId('drawer-status-select-option-in_review'));
  assert.ok(screen.getByTestId('drawer-status-select-option-archived'));
  assert.equal(screen.queryByTestId('drawer-status-select-option-done'), null);
  fireEvent.click(screen.getByTestId('drawer-status-select-option-in_review'));
  assert.deepEqual(mockTasksContext.updateTaskStatus.mock.calls[0], ['proj-alpha', 'in_review', 'local']);

  selectFridayOption('drawer-priority-select', 'high');
  assert.deepEqual(mockTasksContext.updateTask.mock.calls[0], ['proj-alpha', { priority: 'high' }, 'local']);

  // Inline description edit on default 说明 tab (click description block directly; save button labeled 保存).
  const descSection = screen.getByTestId('drawer-description-section');
  fireEvent.click(within(descSection).getByRole('button'));
  fireEvent.change(screen.getByLabelText('编辑任务描述'), { target: { value: '更新后的验收标准' } });
  fireEvent.click(within(descSection).getByRole('button', { name: '保存' }));
  await waitFor(() => {
    assert.deepEqual(mockTasksContext.updateTask.mock.calls.at(-1), ['proj-alpha', { description: '更新后的验收标准' }, 'local']);
  });

  // Switch to 成员 tab: verify PM + real role badges, add member, terminal/DM/unbind actions.
  fireEvent.click(screen.getByTestId('task-summary-tab-members'));
  assert.equal(screen.getByTestId('drawer-add-member-toggle').textContent, '添加成员');
  await waitFor(() => {
    assert.ok(screen.getByTestId('drawer-member-row-agent-dev'));
  });
  assert.equal(screen.getByTestId('drawer-member-pm-badge-_friday').textContent, 'PM');
  assert.ok(within(screen.getByTestId('drawer-member-row-_friday')).getByText('总控'));
  assert.equal(Boolean(screen.queryByTestId('drawer-member-pm-badge-agent-dev')), false);
  assert.equal(screen.queryByTestId('drawer-member-role-badge-agent-dev'), null);

  fireEvent.click(screen.getByTestId('drawer-add-member-toggle'));
  const addMemberForm = await screen.findByTestId('drawer-add-member-form');
  assert.equal(addMemberForm.querySelectorAll('select').length, 0);
  assert.ok(screen.getByTestId('drawer-add-member-agent-select'));
  assert.equal(Boolean(screen.queryByTestId('drawer-add-member-role-select')), false);
  assert.equal(Boolean(within(addMemberForm).queryByRole('button', { name: '确认' })), false);

  // Menu auto-opens via defaultOpen: clicking an option immediately binds the member and closes the picker.
  const autoOpenedMenu = screen.getByTestId('drawer-add-member-agent-select-menu');
  const qaOption = within(autoOpenedMenu).getByTestId('drawer-add-member-agent-select-option-local:agent-qa');
  assert.ok(qaOption.querySelector('[data-option-icon="true"] [data-avatar-kind="pokemon"]'));
  fireEvent.click(qaOption);

  await waitFor(() => {
    const postCall = mockAuthenticatedFetch.mock.calls.find(
      ([url, init]) => String(url).includes('/api/tasks/proj-alpha/members') && (init as RequestInit)?.method === 'POST',
    );
    assert.ok(postCall);
    const body = JSON.parse(String((postCall[1] as RequestInit).body));
    assert.equal(body.agentId, 'agent-qa');
    assert.equal(body.memberRole, 'member');
    assert.equal(Boolean(screen.queryByTestId('drawer-add-member-form')), false);
  });

  // Member terminal & DM quick buttons inside 成员 tab.
  const drawerOpenDevBtn = within(drawer).getByRole('button', { name: '打开「小火龙前端」终端' });
  fireEvent.click(drawerOpenDevBtn);
  assert.equal(mockTasksContext.workspaceActions.openTaskSession.mock.calls.length, 2);

  // Member WITHOUT sessionId has terminal button disabled with guidance tooltip and never calls launchTaskTerminal.
  const drawerDisabledNewBtn = within(drawer).getByRole('button', { name: '打开「妙蛙种子新兵」终端' }) as HTMLButtonElement;
  assert.equal(drawerDisabledNewBtn.disabled, true);
  assert.equal(drawerDisabledNewBtn.getAttribute('title'), '请先启动该人员终端');

  fireEvent.click(screen.getByRole('button', { name: '单聊「小火龙前端」' }));
  await waitFor(() => {
    assert.equal(mockStartDmChannel.mock.calls.length, 1);
    assert.equal(mockOpenGroupChat.mock.calls.length, 1);
  });

  // Unbind member calls DELETE /api/tasks/proj-alpha/members/agent-dev.
  fireEvent.click(screen.getByRole('button', { name: '解绑「小火龙前端」' }));
  await waitFor(() => {
    const deleteCall = mockAuthenticatedFetch.mock.calls.find(
      ([url, init]) => String(url).includes('/api/tasks/proj-alpha/members/agent-dev') && (init as RequestInit)?.method === 'DELETE',
    );
    assert.ok(deleteCall);
  });

  // Switch to 进度 tab: subtasks terminal button, FridaySelect status/assignee, inline create.
  fireEvent.click(screen.getByTestId('task-summary-tab-progress'));
  fireEvent.click(within(drawer).getByRole('button', { name: '打开子任务「写前端单测」终端' }));
  assert.equal(mockTasksContext.workspaceActions.openTaskSession.mock.calls.length, 3);
  assert.equal(within(drawer).queryByRole('button', { name: '打开子任务「待分配子任务」终端' }), null);
  assert.equal(within(drawer).queryByRole('button', { name: '启动子任务「待分配子任务」终端' }), null);
  assert.equal(mockTasksContext.workspaceActions.launchTaskTerminal.mock.calls.length, 0);

  selectFridayOption('drawer-subtask-status-sub-1', 'in_progress');
  assert.deepEqual(mockTasksContext.updateTaskStatus.mock.calls.at(-1), ['sub-1', 'in_progress', 'local']);

  selectFridayOption('drawer-subtask-assignee-sub-1', 'local:agent-new');
  assert.deepEqual(mockTasksContext.updateTask.mock.calls.at(-1), [
    'sub-1',
    { assigneeAgentId: 'agent-new', assigneeNodeId: 'local' },
    'local',
  ]);

  // Inline "+ 添加子任务" creates a new subtask under proj-alpha.
  fireEvent.change(screen.getByLabelText('新子任务标题'), { target: { value: '补齐抽屉文档入口' } });
  fireEvent.submit(screen.getByTestId('drawer-add-subtask-form'));
  await waitFor(() => {
    assert.deepEqual(mockTasksContext.createTask.mock.calls[0], [
      {
        title: '补齐抽屉文档入口',
        parentId: 'proj-alpha',
        status: 'todo',
        repos: ['claudecodeui'],
        assigneeAgentId: null,
        assigneeNodeId: null,
      },
      'local',
    ]);
  });

  // Switch to 产物 tab: linked repos manager & project docs.
  fireEvent.click(screen.getByTestId('task-summary-tab-artifacts'));
  fireEvent.click(screen.getByTestId('drawer-edit-repos-toggle'));
  fireEvent.click(screen.getByTestId('drawer-repo-option-claudecodeui'));
  await waitFor(() => {
    assert.deepEqual(mockTasksContext.updateTask.mock.calls.at(-1), ['proj-alpha', { repos: [] }, 'local']);
  });

  // Project docs dynamically render real root files (README.md first, then sorted; excludes task.yaml, sandbox/*, non-existent SUMMARY.md, and legacy AGENTS.md on normal projects).
  const rootDocsBar = within(drawer).getByTestId('drawer-root-docs-bar');
  assert.equal(within(rootDocsBar).queryByRole('button', { name: 'AGENTS.md' }), null);
  assert.equal(within(rootDocsBar).queryByRole('button', { name: 'SUMMARY.md' }), null);
  assert.equal(within(rootDocsBar).queryByRole('button', { name: 'task.yaml' }), null);
  assert.equal(within(rootDocsBar).queryByRole('button', { name: 'poc.md' }), null);
  const rootDocLabels = within(rootDocsBar)
    .getAllByRole('button')
    .map((btn) => btn.textContent?.trim());
  assert.deepEqual(rootDocLabels, ['README.md', 'memory.md', 'DESIGN.md', '项目目录']);

  // Duplicate artifact matching root README.md is deduplicated; non-root artifact remains visible.
  const artifactsBar = within(drawer).getByTestId('drawer-artifacts-bar');
  assert.equal(within(artifactsBar).queryByRole('button', { name: 'README.md' }), null);
  assert.ok(within(artifactsBar).getByRole('button', { name: 'report.md' }));

  fireEvent.click(within(rootDocsBar).getByRole('button', { name: 'README.md' }));
  fireEvent.click(within(rootDocsBar).getByRole('button', { name: 'memory.md' }));
  fireEvent.click(within(rootDocsBar).getByRole('button', { name: 'DESIGN.md' }));
  assert.deepEqual(mockTasksContext.workspaceActions.openTaskFile.mock.calls, [
    ['/Users/dev/workbench/tasks/proj-alpha/memory.md', 'local'],
    ['/Users/dev/workbench/tasks/proj-alpha/README.md', 'local'],
    ['/Users/dev/workbench/tasks/proj-alpha/memory.md', 'local'],
    ['/Users/dev/workbench/tasks/proj-alpha/DESIGN.md', 'local'],
  ]);

  // Overflow "⋯ -> 删除项目" opens 2-step confirmation; cancel dismisses without deleting.
  fireEvent.click(screen.getByTestId('task-detail-more-btn'));
  fireEvent.click(screen.getByTestId('drawer-delete-task-btn'));
  assert.ok(screen.getByTestId('drawer-delete-confirm'));
  fireEvent.click(screen.getByTestId('drawer-delete-cancel'));
  assert.equal(screen.queryByTestId('drawer-delete-confirm'), null);
  assert.equal(mockTasksContext.deleteTask.mock.calls.length, 0);

  // Standalone "归档" triggers POST /api/tasks/proj-alpha/close with summarize_and_archive.
  fireEvent.click(screen.getByTestId('drawer-close-project-btn'));
  fireEvent.click(screen.getByTestId('drawer-close-summarize'));
  await waitFor(() => {
    const closeCall = mockAuthenticatedFetch.mock.calls.find(
      ([url, init]) => String(url).includes('/api/tasks/proj-alpha/close') && (init as RequestInit)?.method === 'POST',
    );
    assert.ok(closeCall);
    assert.deepEqual(JSON.parse(String((closeCall[1] as RequestInit).body)), {
      mode: 'summarize_and_archive',
    });
  });
});

test('TaskDetailDrawer confirms project deletion via useTasks().deleteTask and closes drawer', async () => {
  const projAlpha = makeBoardTask({
    id: 'proj-del',
    title: '待删项目',
    status: 'todo',
  });
  mockTasksContext = createContext([projAlpha]);

  render(<KanbanBoard />);

  fireEvent.click(document.querySelector('[data-kanban-card="proj-del"]') as HTMLElement);
  const drawer = await screen.findByTestId('task-detail-drawer');
  fireEvent.click(within(drawer).getByTestId('task-detail-more-btn'));
  fireEvent.click(within(drawer).getByTestId('drawer-delete-task-btn'));
  fireEvent.click(screen.getByTestId('drawer-delete-confirm-btn'));

  await waitFor(() => {
    assert.deepEqual(mockTasksContext.deleteTask.mock.calls, [['proj-del', 'local']]);
    assert.equal(Boolean(screen.queryByTestId('task-detail-drawer')), false);
  });
});

test('TaskFormModal pre-selects Friday as PM, simplifies top-level project statuses (no done) while keeping 4-state subtasks, and binds members on creation', async () => {
  const onClose = vi.fn();
  const onMembersBound = vi.fn();
  const onSubmit = vi.fn(async (values) =>
    makeBoardTask({ id: 'new-friday-proj', title: values.title, status: values.status }),
  );

  render(
    <TaskFormModal
      defaultStatus="todo"
      availableRepos={[{ name: 'claudecodeui', path: '/Users/dev/workbench/claudecodeui', projectId: 'p1' }]}
      availableAgents={SAMPLE_AGENTS}
      onMembersBound={onMembersBound}
      onClose={onClose}
      onSubmit={onSubmit}
    />,
  );

  // PM defaults to Friday (_friday) via FridaySelect.
  const pmSelect = screen.getByTestId('task-form-pm-select');
  assert.equal(pmSelect.getAttribute('data-value'), 'local:_friday');

  // Top-level project status select omits 'done' and includes 'archived'.
  fireEvent.click(screen.getByTestId('task-form-status-select'));
  assert.ok(screen.getByTestId('task-form-status-select-option-todo'));
  assert.ok(screen.getByTestId('task-form-status-select-option-in_progress'));
  assert.ok(screen.getByTestId('task-form-status-select-option-in_review'));
  assert.ok(screen.getByTestId('task-form-status-select-option-archived'));
  assert.equal(screen.queryByTestId('task-form-status-select-option-done'), null);
  fireEvent.click(screen.getByTestId('task-form-status-select-option-in_review'));

  // Fill title, select an initial member, and submit.
  fireEvent.change(screen.getByPlaceholderText('项目名称'), { target: { value: 'FRIDAY 2.0 看板升级' } });
  fireEvent.click(screen.getByTestId('task-form-member-chip-agent-dev'));
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));

  await waitFor(() => {
    assert.equal(onSubmit.mock.calls.length, 1);
    assert.equal(onSubmit.mock.calls[0][0].title, 'FRIDAY 2.0 看板升级');
    assert.equal(onSubmit.mock.calls[0][0].status, 'in_review');
  });

  await waitFor(() => {
    const memberPosts = mockAuthenticatedFetch.mock.calls
      .filter(([url, init]) => String(url).includes('/api/tasks/new-friday-proj/members') && (init as RequestInit)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { agentId: string; memberRole: string });
    assert.deepEqual(memberPosts, [
      { agentId: '_friday', agentNodeId: 'local', memberRole: 'pm' },
      { agentId: 'agent-dev', agentNodeId: 'local', memberRole: 'member' },
    ]);
    assert.equal(onMembersBound.mock.calls.length, 1);
    assert.equal(onClose.mock.calls.length, 1);
  });

  // Subtask form modal (with defaultParentId) preserves all 4 active statuses including 'done'.
  cleanup();
  render(
    <TaskFormModal
      defaultStatus="todo"
      defaultParentId="new-friday-proj"
      parentCandidates={[makeBoardTask({ id: 'new-friday-proj', title: 'FRIDAY 2.0 看板升级', status: 'in_progress' })]}
      availableRepos={[]}
      availableAgents={SAMPLE_AGENTS}
      onClose={vi.fn()}
      onSubmit={vi.fn(async () => undefined)}
    />,
  );
  fireEvent.click(screen.getByTestId('task-form-status-select'));
  assert.ok(screen.getByTestId('task-form-status-select-option-done'));
});

test('KanbanBoard shows xs ProjectAvatar on all top-level projects for baseline alignment, and TaskDetailDrawer updates project avatar via PATCH /api/tasks/:id', async () => {
  const projectWithAvatar = {
    ...(makeBoardTask({
      id: 'proj-avatar',
      title: '头像联调项目',
      status: 'in_progress',
      members: [makeMember('proj-avatar', SAMPLE_AGENTS[1]!, 'dev')],
    }) as unknown as Record<string, unknown>),
    avatar: 'ball:master',
  } as unknown as WorkbenchTask;

  const projectWithoutAvatar = makeBoardTask({
    id: 'proj-plain',
    title: '普通项目',
    status: 'todo',
  });

  const childSubtask = {
    ...(makeBoardTask({
      id: 'sub-child',
      parentId: 'proj-avatar',
      title: '子任务不展示项目头像',
      status: 'todo',
    }) as unknown as Record<string, unknown>),
    avatar: 'pokemon:25',
  } as unknown as WorkbenchTask;

  mockTasksContext = createContext([projectWithAvatar, projectWithoutAvatar, childSubtask]);
  mockTasksContext.activeNodeId = 'node-win';

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/agents?scope=all' && method === 'GET') {
      return new Response(JSON.stringify({ agents: SAMPLE_AGENTS }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === '/api/nodes/node-win/proxy/api/tasks/proj-avatar/members' && method === 'GET') {
      return new Response(JSON.stringify({ members: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === '/api/nodes/node-win/proxy/api/tasks/proj-avatar' && method === 'PATCH') {
      return new Response(JSON.stringify({ task: { id: 'proj-avatar', avatar: 'pokemon:150' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  render(<KanbanBoard />);

  // Decluttered GBA KanbanBoard cards omit redundant left ProjectAvatar badges; ProjectAvatar lives in full-page TaskDetailDrawer.
  assert.equal(screen.queryByTestId('kanban-project-avatar-proj-avatar'), null);
  assert.equal(screen.queryByTestId('kanban-project-avatar-proj-plain'), null);
  assert.equal(Boolean(screen.queryByTestId('kanban-project-avatar-sub-child')), false);

  // Open top-level project summary -> click ProjectAvatar -> pick "pokemon:150" -> PATCH & refresh.
  fireEvent.click(document.querySelector('[data-kanban-card="proj-avatar"]') as HTMLElement);
  const drawer = screen.getByTestId('task-detail-drawer');
  const changeAvatarBtn = within(drawer).getByTestId('task-detail-change-avatar');
  assert.equal(changeAvatarBtn.getAttribute('title'), '点击更换项目/项目群头像');

  fireEvent.click(changeAvatarBtn);
  const picker = screen.getByTestId('mock-project-avatar-picker');
  assert.equal(picker.getAttribute('data-mode'), 'project');
  assert.equal(picker.getAttribute('data-current-project-avatar'), 'ball:master');

  fireEvent.click(screen.getByTestId('mock-picker-select-project-avatar'));

  await waitFor(() => {
    const patchCall = mockAuthenticatedFetch.mock.calls.find(
      ([url, init]) =>
        url === '/api/nodes/node-win/proxy/api/tasks/proj-avatar'
        && (init as RequestInit)?.method === 'PATCH',
    );
    assert.ok(patchCall);
    assert.deepEqual(JSON.parse(String((patchCall[1] as RequestInit).body)), {
      avatar: 'pokemon:150',
    });
    assert.equal(Boolean(screen.queryByTestId('mock-project-avatar-picker')), false);
    assert.equal(mockTasksContext.refreshTasks.mock.calls.length, 1);
  });

  const updatedPokemonAvatar = changeAvatarBtn.querySelector('[data-pokemon-id]');
  assert.equal(updatedPokemonAvatar?.getAttribute('data-pokemon-id'), '150');

  // Navigating to a subtask from 进度 tab hides the project avatar picker button.
  fireEvent.click(within(drawer).getByTestId('task-summary-tab-progress'));
  fireEvent.click(within(drawer).getByText('子任务不展示项目头像'));
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('task-detail-change-avatar')), false);
  });
});

test('KanbanBoard member filter and TaskDetailDrawer add-member / assignee FridaySelect group members by node (MAC before WIN) with role badges', async () => {
  const multiNodeAgents: TaskAgentRecord[] = [
    {
      id: 'agent-win-algo',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      name: '训练专家',
      isCoordinator: false,
      provider: 'codex',
      sessionId: 'sess-win-1',
      avatarPokemonId: 149,
      workspaceDir: 'D:\\workbench\\agents\\win-algo',
      launchCwd: 'D:\\workbench\\agents\\win-algo',
      status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
    {
      id: 'agent-mac-qa',
      nodeId: 'local',
      nodeName: '测试用户的MacBook Air',
      name: '验收同学',
      isCoordinator: false,
      provider: 'agy',
      sessionId: 'sess-mac-qa',
      avatarPokemonId: 133,
      workspaceDir: '/Users/dev/workbench/agents/mac-qa',
      launchCwd: '/Users/dev/workbench/agents/mac-qa',
      status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
    {
      id: 'agent-mac-fe',
      nodeId: 'local',
      nodeName: '测试用户的MacBook Air',
      name: '前端同学',
      isCoordinator: false,
      provider: 'agy',
      sessionId: 'sess-mac-fe',
      avatarPokemonId: 658,
      workspaceDir: '/Users/dev/workbench/agents/mac-fe',
      launchCwd: '/Users/dev/workbench/agents/mac-fe',
      status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
  ];

  const proj = makeBoardTask({
    id: 'proj-group-select',
    title: '分组选人测试项目',
    status: 'in_progress',
    members: [],
  });
  mockNodesList = [
    { id: 'local', name: '测试用户的MacBook Air', displayName: '测试用户的MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];
  mockTasksContext = createContext([proj]);
  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/agents?scope=all' && method === 'GET') {
      return new Response(JSON.stringify({ agents: multiNodeAgents }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === '/api/tasks/proj-group-select/members' && method === 'GET') {
      return new Response(JSON.stringify({ members: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  render(<KanbanBoard />);

  // Wait for /api/agents?scope=all hydration, then open KanbanBoard member filter dropdown.
  await waitFor(() => {
    assert.ok(
      mockAuthenticatedFetch.mock.calls.some(([url]) => url === '/api/agents?scope=all'),
    );
  });

  const memberFilter = screen.getByTestId('kanban-member-filter');
  fireEvent.click(memberFilter);
  const filterMenu = screen.getByTestId('kanban-member-filter-menu');
  const filterGroups = Array.from(filterMenu.querySelectorAll('[data-select-group]')).map((el) =>
    el.getAttribute('data-select-group'),
  );
  assert.deepEqual(filterGroups, ['MAC · 测试用户的MacBook Air', 'WIN · Win工作机']);
  const filterOptions = Array.from(filterMenu.querySelectorAll('[role="option"]')).map((el) =>
    el.getAttribute('data-option-value'),
  );
  // Group by node, without employee categories.
  assert.deepEqual(filterOptions, ['all', 'agent-mac-fe', 'agent-mac-qa', 'agent-win-algo']);
  const winFilterOption = within(filterMenu).getByTestId('kanban-member-filter-option-agent-win-algo');
  assert.equal(winFilterOption.querySelector('[data-option-badge]'), null);
  assert.equal(
    winFilterOption.querySelector('[data-option-icon="true"] [data-pokemon-id]')?.getAttribute('data-pokemon-id'),
    '149',
  );
  fireEvent.keyDown(document, { key: 'Escape' });

  // Open project summary -> 成员 tab -> click「添加成员」-> dropdown auto-opens (defaultOpen) with MAC before WIN.
  fireEvent.click(document.querySelector('[data-kanban-card="proj-group-select"]') as HTMLElement);
  const drawer = screen.getByTestId('task-detail-drawer');
  fireEvent.click(within(drawer).getByTestId('task-summary-tab-members'));
  fireEvent.click(within(drawer).getByTestId('drawer-add-member-toggle'));

  await within(drawer).findByTestId('drawer-add-member-agent-select');
  assert.equal(within(drawer).queryByTestId('drawer-add-member-role-select'), null);
  const addMenu = screen.getByTestId('drawer-add-member-agent-select-menu');
  const addGroups = Array.from(addMenu.querySelectorAll('[data-select-group]')).map((el) =>
    el.getAttribute('data-select-group'),
  );
  assert.deepEqual(addGroups, ['MAC · 测试用户的MacBook Air', 'WIN · Win工作机']);
  const addOptionValues = Array.from(addMenu.querySelectorAll('[role="option"]')).map((el) =>
    el.getAttribute('data-option-value'),
  );
  assert.deepEqual(addOptionValues, ['local:agent-mac-fe', 'local:agent-mac-qa', 'node-win:agent-win-algo']);
  const macFeOption = within(addMenu).getByTestId('drawer-add-member-agent-select-option-local:agent-mac-fe');
  assert.equal(macFeOption.querySelector('[data-option-badge]'), null);
  assert.equal(
    macFeOption.querySelector('[data-option-icon="true"] [data-pokemon-id]')?.getAttribute('data-pokemon-id'),
    '658',
  );
  fireEvent.keyDown(document, { key: 'Escape' });

  // P0-2: With 0 bound members, subtask assignee dropdown MUST NOT leak unbound global agents!
  fireEvent.click(within(drawer).getByTestId('task-summary-tab-progress'));
  fireEvent.click(within(drawer).getByTestId('drawer-new-subtask-assignee-select'));
  const emptyAssigneeMenu = screen.getByTestId('drawer-new-subtask-assignee-select-menu');
  const emptyAssigneeValues = Array.from(emptyAssigneeMenu.querySelectorAll('[role="option"]')).map((el) =>
    el.getAttribute('data-option-value'),
  );
  assert.deepEqual(emptyAssigneeValues, ['']);
  fireEvent.keyDown(document, { key: 'Escape' });
});

test('TaskDetailDrawer crown button promotes a member to PM (auto-demoting previous PM) and toggles PM off cleanly', async () => {
  const fridayWithCtrlRole: TaskAgentRecord = { ...SAMPLE_AGENTS[0]!, isCoordinator: true };
  const pmTestAgents: TaskAgentRecord[] = [fridayWithCtrlRole, SAMPLE_AGENTS[1]!];
  let liveMembers: TaskProjectMemberRecord[] = [
    makeMember('proj-pm', fridayWithCtrlRole, 'pm'),
    makeMember('proj-pm', SAMPLE_AGENTS[1]!, 'member'),
  ];
  const postPayloads: Array<{ agentId: string; agentNodeId?: string; memberRole?: string }> = [];

  const proj = makeBoardTask({
    id: 'proj-pm',
    title: 'PM 切换测试项目',
    status: 'in_progress',
    members: liveMembers,
  });
  mockNodesList = [
    { id: 'local', name: '测试用户的MacBook Air', displayName: '测试用户的MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];
  mockTasksContext = createContext([proj]);
  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.startsWith('/api/agents') && method === 'GET') {
      return jsonResponse({ agents: pmTestAgents });
    }
    if (url === '/api/tasks/proj-pm/members' && method === 'GET') {
      return jsonResponse({ members: liveMembers });
    }
    if (url === '/api/tasks/proj-pm/members' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        agentId: string;
        agentNodeId?: string;
        memberRole?: string;
      };
      postPayloads.push(body);
      const agent = pmTestAgents.find((a) => a.id === body.agentId) ?? SAMPLE_AGENTS[1]!;
      const updated = makeMember('proj-pm', agent, body.memberRole ?? 'member');
      liveMembers = liveMembers.map((m) => (m.agentId === body.agentId ? updated : m));
      return jsonResponse({ member: updated }, 201);
    }
    return jsonResponse({});
  });

  render(<KanbanBoard />);
  fireEvent.click(document.querySelector('[data-kanban-card="proj-pm"]') as HTMLElement);
  const drawer = await screen.findByTestId('task-detail-drawer');
  fireEvent.click(within(drawer).getByTestId('task-summary-tab-members'));

  // Initial state: _friday is PM (shows both PM + 总控 badges), agent-dev is regular member (only 前端开发 badge).
  const fridayPmBtn = await within(drawer).findByTestId('drawer-toggle-pm-_friday');
  const devPmBtn = within(drawer).getByTestId('drawer-toggle-pm-agent-dev');
  assert.equal(fridayPmBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(fridayPmBtn.getAttribute('title'), '当前项目 PM（点击取消）');
  assert.equal(devPmBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(devPmBtn.getAttribute('title'), '设为项目 PM');
  assert.equal(within(drawer).getByTestId('drawer-member-pm-badge-_friday').textContent, 'PM');
  assert.ok(within(screen.getByTestId('drawer-member-row-_friday')).getByText('总控'));
  assert.equal(Boolean(within(drawer).queryByTestId('drawer-member-pm-badge-agent-dev')), false);
  assert.equal(within(drawer).queryByTestId('drawer-member-role-badge-agent-dev'), null);

  // 1. Click crown on agent-dev -> promotes agent-dev to PM AND auto-demotes previous PM (_friday) to member.
  fireEvent.click(devPmBtn);
  await waitFor(() => {
    assert.equal(within(drawer).getByTestId('drawer-toggle-pm-agent-dev').getAttribute('aria-pressed'), 'true');
    assert.equal(within(drawer).getByTestId('drawer-toggle-pm-_friday').getAttribute('aria-pressed'), 'false');
    assert.equal(within(drawer).getByTestId('drawer-member-pm-badge-agent-dev').textContent, 'PM');
    assert.equal(within(drawer).queryByTestId('drawer-member-role-badge-agent-dev'), null);
    assert.equal(Boolean(within(drawer).queryByTestId('drawer-member-pm-badge-_friday')), false);
  });
  assert.deepEqual(
    postPayloads.map((p) => [p.agentId, p.memberRole]),
    [
      ['agent-dev', 'pm'],
      ['_friday', 'member'],
    ],
  );
  assert.ok(mockTasksContext.refreshTasks.mock.calls.length >= 1);

  // 2. Click crown on agent-dev again -> demotes agent-dev back to regular member.
  postPayloads.length = 0;
  fireEvent.click(within(drawer).getByTestId('drawer-toggle-pm-agent-dev'));
  await waitFor(() => {
    assert.equal(within(drawer).getByTestId('drawer-toggle-pm-agent-dev').getAttribute('aria-pressed'), 'false');
    assert.equal(Boolean(within(drawer).queryByTestId('drawer-member-pm-badge-agent-dev')), false);
  });
  assert.deepEqual(
    postPayloads.map((p) => [p.agentId, p.memberRole]),
    [['agent-dev', 'member']],
  );
});

test('KanbanBoard renders compact node switcher capsule when multiple nodes exist and switches active node on click', () => {
  const proj = makeBoardTask({ id: 'proj-node', title: '跨机项目', status: 'todo' });
  mockTasksContext = createContext([proj]);

  // Single node -> switcher stays hidden.
  const { rerender } = render(<KanbanBoard />);
  assert.equal(Boolean(screen.queryByTestId('kanban-node-switcher')), false);

  // Multiple nodes -> renders MAC + WIN capsule; clicking WIN calls setActiveNodeId('node-win').
  mockNodesList = [
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
  ];
  rerender(<KanbanBoard />);

  const switcher = screen.getByTestId('kanban-node-switcher');
  const tabs = within(switcher).getAllByRole('button');
  assert.deepEqual(
    tabs.map((btn) => btn.getAttribute('data-testid')),
    ['kanban-node-tab-local', 'kanban-node-tab-node-win'],
  );
  assert.equal(screen.getByTestId('kanban-node-tab-local').getAttribute('aria-pressed'), 'true');
  assert.equal(screen.getByTestId('kanban-node-tab-node-win').getAttribute('aria-pressed'), 'false');

  fireEvent.click(screen.getByTestId('kanban-node-tab-node-win'));
  assert.deepEqual(mockSetActiveNodeId.mock.calls, [['node-win']]);
});

test('isFridayAgent and TaskFormModal use only the coordinator flag', async () => {
  // 1. Direct unit checks for isFridayAgent:
  assert.equal(isFridayAgent({ isCoordinator: true }), true);
  assert.equal(isFridayAgent({ isCoordinator: false }), false);

  // A custom name must not affect coordinator selection.
  const customAgents: TaskAgentRecord[] = [
    {
      id: 'friday-desktop-056fdd',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      name: '星期五桌面端工程 4 号',
      isCoordinator: false,
      provider: 'codex',
      sessionId: 'sess-win-4',
      avatarPokemonId: 123,
      workspaceDir: 'D:/workbench/agents/friday-desktop-056fdd',
      launchCwd: 'D:/workbench/agents/friday-desktop-056fdd',
      status: 'active',
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    },
    {
      id: 'chief-01',
      nodeId: 'local',
      nodeName: '本机',
      name: '大管家',
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'sess-chief',
      avatarPokemonId: 493,
      workspaceDir: '/Users/dev/workbench/tasks/_friday',
      launchCwd: '/Users/dev/workbench',
      status: 'active',
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    },
  ];

  render(
    <TaskFormModal
      defaultStatus="todo"
      availableRepos={[]}
      availableAgents={customAgents}
      onClose={() => undefined}
      onSubmit={async () => makeBoardTask({ id: 'tmp', title: 'tmp', status: 'todo' })}
    />,
  );

  const pmSelect = screen.getByTestId('task-form-pm-select');
  assert.equal(pmSelect.getAttribute('data-value'), 'local:chief-01');
});

test('TaskDetailDrawer isolates cross-node members sharing the same agentId by composite key and forwards toAgentId on DM', async () => {
  const sameIdMac: TaskAgentRecord = {
    id: 'shared-eng',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: 'Mac 同名工程',
    isCoordinator: false,
    provider: 'agy',
    sessionId: 'sess-mac-shared',
    avatarPokemonId: 7,
    workspaceDir: '/Users/dev/workbench/agents/shared-eng',
    launchCwd: '/Users/dev/workbench/friday',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
  };
  const sameIdWin: TaskAgentRecord = {
    id: 'shared-eng',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: 'Win 同名工程',
    isCoordinator: false,
    provider: 'agy',
    sessionId: null,
    avatarPokemonId: 25,
    workspaceDir: 'D:/workbench/agents/shared-eng',
    launchCwd: 'D:/workbench/friday',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
  };

  const initialMembers: TaskProjectMemberRecord[] = [
    {
      projectNodeId: 'local',
      projectId: 'proj-cross',
      agentId: 'shared-eng',
      agentNodeId: 'local',
      memberRole: 'pm',
      joinedAt: '2026-12-07T00:00:00.000Z',
      unboundAt: null,
      agent: sameIdMac,
    },
  ];
  const projectTask = makeBoardTask({
    id: 'proj-cross',
    title: '跨机同名验证',
    status: 'in_progress',
    members: initialMembers,
  });

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.includes('/api/tasks/proj-cross/members') && method === 'GET') {
      return jsonResponse({ members: initialMembers });
    }
    if (url.includes('/api/tasks/proj-cross/members') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { agentId: string; agentNodeId?: string; memberRole?: string };
      return jsonResponse({
        member: {
          projectNodeId: 'local',
          projectId: 'proj-cross',
          agentId: body.agentId,
          agentNodeId: body.agentNodeId ?? 'local',
          memberRole: body.memberRole ?? 'member',
          joinedAt: '2026-12-07T00:00:00.000Z',
          unboundAt: null,
          agent: body.agentNodeId === 'node-win' ? sameIdWin : sameIdMac,
        },
      });
    }
    if (url.includes('/api/agents')) {
      return jsonResponse({ agents: [sameIdMac, sameIdWin] });
    }
    return jsonResponse({});
  });

  const { default: TaskDetailDrawerComponent } = await import('@/modules/tasks/TaskDetailDrawer');

  render(
    <TaskDetailDrawerComponent
      task={projectTask as unknown as ExtendedWorkbenchTask}
      subtasks={[]}
      availableAgents={[sameIdMac, sameIdWin]}
      availableRepos={[]}
      workbenchRoot="/Users/dev/workbench"
      activeNodeId="local"
      activeRepoDrawer={null}
      repoGitSummaries={{}}
      busySessionIds={new Set()}
      workspaceActions={mockTasksContext.workspaceActions}
      onClose={() => undefined}
      onSelectTask={() => undefined}
      onToggleRepoByName={() => undefined}
      onToggleRepoDrawer={() => undefined}
      onUpdateTask={async () => undefined}
      onUpdateTaskStatus={async () => undefined}
      onCreateSubtask={async () => undefined}
      onRefreshTasks={async () => undefined}
    />,
  );

  // Switch to 成员 tab: even though `local:shared-eng` is already bound, `node-win:shared-eng` MUST still appear in unbound add-member list.
  fireEvent.click(screen.getByTestId('task-summary-tab-members'));
  fireEvent.click(screen.getByTestId('drawer-add-member-toggle'));
  const menu = await screen.findByTestId('drawer-add-member-agent-select-menu');
  const winOption = within(menu).getByTestId('drawer-add-member-agent-select-option-node-win:shared-eng');
  fireEvent.click(winOption);

  // After binding `node-win:shared-eng`, both rows coexist without clobbering each other.
  await screen.findByRole('button', { name: '单聊「Win 同名工程」' });
  fireEvent.click(screen.getByRole('button', { name: '单聊「Win 同名工程」' }));

  await waitFor(() => {
    assert.equal(mockStartDmChannel.mock.calls.length, 1);
  });
  assert.deepEqual(mockStartDmChannel.mock.calls[0]?.[0], {
    toTaskId: 'proj-cross',
    toNodeId: 'node-win',
    toAgentId: 'shared-eng',
    toSessionId: undefined,
  });
});

test('Kanban archived drawer cards display 已结项 badge and dimmed project avatar', async () => {
  const archivedTask: ExtendedWorkbenchTask & { avatar?: string | null } = {
    id: 'archived-proj',
    title: '美西独享代理部署',
    status: 'archived',
    priority: 'medium',
    avatar: 'badge:cascade',
    repos: [],
    sessions: [],
    members: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: '/Users/dev/workbench/tasks/archived-proj',
    readmePath: '/Users/dev/workbench/tasks/archived-proj/README.md',
    files: [],
  };

  mockTasksContext = {
    ...mockTasksContext,
    tasks: [archivedTask as unknown as WorkbenchTask],
    includeArchived: true,
  };

  render(<KanbanBoard />);
  fireEvent.click(screen.getByTestId('kanban-archived-toggle'));

  const card = await screen.findByTestId('kanban-archived-card-archived-proj');
  assert.ok(card.className.includes('friday-gba-card'));
  // Decluttered GBA archived cards omit redundant 已结项 badge & left project avatar.
  assert.equal(within(card).queryByTestId('kanban-archived-badge-archived-proj'), null);
  assert.equal(card.querySelector('[data-avatar-archived="true"]'), null);
});

test('KanbanBoard renders remote-node projects by canonical nodeId including offline paired nodes', () => {
  const winProjA = {
    ...(makeBoardTask({
      id: 'win-proj-alpha',
      title: 'Win 训练流水线',
      status: 'in_progress',
    }) as unknown as Record<string, unknown>),
    nodeId: 'win-1',
  } as unknown as WorkbenchTask;

  const winProjB = {
    ...(makeBoardTask({
      id: 'win-proj-beta',
      title: 'Win 模型推理验证',
      status: 'todo',
    }) as unknown as Record<string, unknown>),
    nodeId: 'win-1',
  } as unknown as WorkbenchTask;

  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'win-1', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];

  mockTasksContext = {
    ...createContext([winProjA, winProjB]),
    activeNodeId: 'win-1',
  };

  const { rerender } = render(
    <KanbanBoard embedded externalSelectedNodeIds={['win-1']} />,
  );

  assert.equal(screen.getByTestId('kanban-embedded-count').textContent, '2');
  assert.ok(document.querySelector('[data-kanban-card="win-proj-alpha"]'));
  assert.ok(document.querySelector('[data-kanban-card="win-proj-beta"]'));

  const localProj = {
    ...(makeBoardTask({
      id: 'mac-proj',
      title: 'Mac 本地项目',
      status: 'in_progress',
    }) as unknown as Record<string, unknown>),
    nodeId: 'local',
  } as unknown as WorkbenchTask;

  mockTasksContext = {
    ...createContext([localProj]),
    activeNodeId: 'local',
    getNodeSnapshot: (nodeId: string) =>
      nodeId === 'win-1'
        ? { tasks: [winProjA, winProjB] }
        : { tasks: [localProj] },
  } as MockTasksContextValue;

  rerender(<KanbanBoard embedded externalSelectedNodeIds={['win-1']} />);

  assert.equal(screen.getByTestId('kanban-embedded-count').textContent, '2');
  assert.ok(document.querySelector('[data-kanban-card="win-proj-alpha"]'));
  assert.ok(document.querySelector('[data-kanban-card="win-proj-beta"]'));
  assert.equal(document.querySelector('[data-kanban-card="mac-proj"]'), null);
});

test('TaskDetailDrawer subtasks section supports "仅看未完成" toggle to hide done subtasks', async () => {
  const parentProj = makeBoardTask({
    id: 'proj-subfilter',
    title: '子任务筛选测试项目',
    status: 'in_progress',
  });
  const subTodo = makeBoardTask({
    id: 'sub-open',
    parentId: 'proj-subfilter',
    title: '未完成子任务',
    status: 'todo',
  });
  const subDone = makeBoardTask({
    id: 'sub-closed',
    parentId: 'proj-subfilter',
    title: '已完成子任务',
    status: 'done',
  });

  mockTasksContext = createContext([parentProj, subTodo, subDone]);
  render(<KanbanBoard />);

  fireEvent.click(document.querySelector('[data-kanban-card="proj-subfilter"]') as HTMLElement);
  const drawer = screen.getByTestId('task-detail-drawer');
  fireEvent.click(within(drawer).getByTestId('task-summary-tab-progress'));
  assert.ok(within(drawer).getByTestId('drawer-subtask-row-sub-open'));
  assert.ok(within(drawer).getByTestId('drawer-subtask-row-sub-closed'));

  const filterToggle = within(drawer).getByTestId('subtasks-filter-incomplete');
  assert.equal(filterToggle.getAttribute('aria-pressed'), 'false');
  assert.ok(filterToggle.textContent?.includes('隐藏已完成'));
  assert.ok(filterToggle.textContent?.includes('1'));

  fireEvent.click(filterToggle);
  assert.equal(filterToggle.getAttribute('aria-pressed'), 'true');
  assert.ok(within(drawer).getByTestId('drawer-subtask-row-sub-open'));
  assert.equal(Boolean(within(drawer).queryByTestId('drawer-subtask-row-sub-closed')), false);
});

test('KanbanBoard opens project summary on friday:open-workbench-detail and dispatches friday:workbench-detail-return when returning', async () => {
  const proj = makeBoardTask({
    id: 'proj-cross-jump',
    title: '跨页跳转项目',
    status: 'in_progress',
  });
  mockTasksContext = createContext([proj]);
  const returnEvents: unknown[] = [];
  const onReturn = (event: Event) => {
    returnEvents.push((event as CustomEvent).detail);
  };
  window.addEventListener('friday:workbench-detail-return', onReturn);

  try {
    render(<KanbanBoard embedded />);

    window.dispatchEvent(
      new CustomEvent('friday:open-workbench-detail', {
        detail: {
          kind: 'project',
          id: 'proj-cross-jump',
          nodeId: 'local',
          returnTo: { panel: 'chat' },
        },
      }),
    );

    const drawer = await screen.findByTestId('task-detail-drawer');
    assert.equal(drawer.getAttribute('data-summary-page'), 'project');

    fireEvent.click(within(drawer).getByTestId('task-detail-back-btn'));
    assert.equal(screen.queryByTestId('task-detail-drawer'), null);
    assert.deepEqual(returnEvents, [{ returnTo: { panel: 'chat' } }]);
  } finally {
    window.removeEventListener('friday:workbench-detail-return', onReturn);
  }
});

test('P0-2 + C09: subtask detail assignee dropdown strictly lists only bound parent project members and KanbanBoard supports keyboard Enter/Space + toolbar portal', async () => {
  const boundMember = makeMember('proj-p02', SAMPLE_AGENTS[0]!, 'pm');
  const proj = makeBoardTask({
    id: 'proj-p02',
    title: 'P0-2 验证项目',
    status: 'in_progress',
    members: [boundMember],
  });
  const sub = makeBoardTask({
    id: 'sub-p02',
    parentId: 'proj-p02',
    title: '校验指派边界',
    status: 'todo',
  });
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (String(url).includes('/api/tasks/proj-p02/members')) {
      return jsonResponse({ members: [boundMember] });
    }
    if (String(url).includes('/api/agents')) {
      return jsonResponse({ agents: SAMPLE_AGENTS });
    }
    return jsonResponse({});
  });
  mockTasksContext = createContext([proj, sub]);

  render(
    <div data-testid="workbench-dock-panel">
      <div id="friday-workbench-toolbar-actions" data-testid="kanban-portal-slot" />
      <div data-testid="workbench-projects-board-section" data-active="true">
        <KanbanBoard embedded />
      </div>
    </div>,
  );

  // C09: + 新建项目 portaled into #friday-workbench-toolbar-actions when active.
  const slot = screen.getByTestId('kanban-portal-slot');
  assert.ok(within(slot).getByRole('button', { name: '新建项目' }));

  // C09: Keyboard Enter on focusable project card opens detail.
  const card = document.querySelector('[data-kanban-card="proj-p02"]') as HTMLElement;
  assert.equal(card.getAttribute('tabindex'), '0');
  fireEvent.keyDown(card, { key: 'Enter' });

  const drawer = await screen.findByTestId('task-detail-drawer');
  fireEvent.click(within(drawer).getByTestId('task-summary-tab-progress'));
  fireEvent.click(within(drawer).getByRole('button', { name: '校验指派边界' }));

  // P0-2: Inside subtask detail (`042`), assignee dropdown MUST contain only 未指派 + bound member (_friday), NEVER unbound agent-dev / agent-qa / agent-new.
  const assigneeTrigger = await screen.findByTestId('drawer-task-assignee-select');
  fireEvent.click(assigneeTrigger);
  const menu = screen.getByTestId('drawer-task-assignee-select-menu');
  const optionValues = Array.from(menu.querySelectorAll('[role="option"]')).map((el) =>
    el.getAttribute('data-option-value'),
  );
  assert.deepEqual(optionValues, ['', 'local:_friday']);
});

test('P0-2 cross-node isolation: preserves bound remote nodeId when global pool only has same-ID local agent, and distinguishes same-ID members across nodes in both 034 and 042', async () => {
  // Case 1: Only `node-remote:_friday` is bound (no `member.agent` metadata), while global pool ONLY has `local:_friday` + unbound `local:agent-dev`.
  const remoteOnlyMember: TaskProjectMemberRecord = {
    projectNodeId: 'local',
    projectId: 'proj-remote-only',
    agentId: '_friday',
    agentNodeId: 'node-remote',
    memberRole: 'member',
    joinedAt: '2026-04-01T00:00:00.000Z',
    unboundAt: null,
  };
  const projRemoteOnly = makeBoardTask({
    id: 'proj-remote-only',
    title: '远端单绑定项目',
    status: 'in_progress',
    members: [remoteOnlyMember],
  });
  const subRemoteOnly = makeBoardTask({
    id: 'sub-remote-only',
    parentId: 'proj-remote-only',
    title: '远端成员子任务',
    status: 'todo',
  });

  // Case 2: Both `local:_friday` AND `node-remote:_friday` (same ID, different nodes) are bound on a project,
  // with same-node `member.agent` metadata on the remote binding, while global pool ONLY has local agents.
  const localFridayMember = makeMember('proj-dual-id', SAMPLE_AGENTS[0]!, 'pm');
  const remoteFridayMember: TaskProjectMemberRecord = {
    projectNodeId: 'local',
    projectId: 'proj-dual-id',
    agentId: '_friday',
    agentNodeId: 'node-remote',
    memberRole: 'member',
    joinedAt: '2026-04-01T00:00:00.000Z',
    unboundAt: null,
    agent: {
      id: '_friday',
      nodeId: 'node-remote',
      name: '远端星期五',
      isCoordinator: true,
      provider: 'codex',
      sessionId: 'sess-remote-friday',
      avatarPokemonId: 386,
      workspaceDir: 'D:/workbench/_friday',
      launchCwd: 'D:/workbench/_friday',
      status: 'active',
    },
  };
  const projDual = makeBoardTask({
    id: 'proj-dual-id',
    title: '同ID跨节点项目',
    status: 'in_progress',
    members: [localFridayMember, remoteFridayMember],
  });
  const subDual = makeBoardTask({
    id: 'sub-dual-id',
    parentId: 'proj-dual-id',
    title: '同ID双节点子任务',
    status: 'todo',
  });

  const updateTaskMock = vi.fn(async () => undefined);
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    const raw = String(url);
    if (raw.includes('/api/tasks/proj-remote-only/members')) {
      return jsonResponse({ members: [remoteOnlyMember] });
    }
    if (raw.includes('/api/tasks/proj-dual-id/members')) {
      return jsonResponse({ members: [localFridayMember, remoteFridayMember] });
    }
    if (raw.includes('/api/agents')) {
      // Global pool intentionally has ONLY local agents (including `local:_friday`), NO `node-remote:_friday`.
      return jsonResponse({ agents: [SAMPLE_AGENTS[0]!, SAMPLE_AGENTS[1]!] });
    }
    return jsonResponse({});
  });
  mockTasksContext = {
    ...createContext([projRemoteOnly, subRemoteOnly, projDual, subDual]),
    updateTask: updateTaskMock,
  };

  const { unmount } = render(<KanbanBoard embedded />);

  // --- Verify Case 1 in `034` (project progress) ---
  fireEvent.click(document.querySelector('[data-kanban-card="proj-remote-only"]') as HTMLElement);
  const drawer1 = await screen.findByTestId('task-detail-drawer');
  fireEvent.click(within(drawer1).getByTestId('task-summary-tab-progress'));

  const rowSelect1 = await within(drawer1).findByTestId('drawer-subtask-assignee-sub-remote-only');
  fireEvent.click(rowSelect1);
  const rowMenu1 = screen.getByTestId('drawer-subtask-assignee-sub-remote-only-menu');
  const rowOptions1 = Array.from(rowMenu1.querySelectorAll('[role="option"]'));
  assert.deepEqual(
    rowOptions1.map((el) => el.getAttribute('data-option-value')),
    ['', 'node-remote:_friday'],
  );
  // Metadata fallback MUST NOT pull local `星期五` name; falls back to `_friday` ID.
  assert.ok(rowOptions1[1]?.textContent?.includes('_friday'));
  assert.equal(rowOptions1[1]?.textContent?.includes('星期五'), false);

  // Selecting the remote member in `034` submits `assigneeNodeId: 'node-remote'`.
  fireEvent.click(rowOptions1[1]!);
  assert.deepEqual(updateTaskMock.mock.calls.at(-1), [
    'sub-remote-only',
    { assigneeAgentId: '_friday', assigneeNodeId: 'node-remote' },
    'local',
  ]);

  // --- Verify Case 1 in `042` (subtask detail) ---
  fireEvent.click(within(drawer1).getByRole('button', { name: '远端成员子任务' }));
  const detailSelect1 = await screen.findByTestId('drawer-task-assignee-select');
  fireEvent.click(detailSelect1);
  const detailMenu1 = screen.getByTestId('drawer-task-assignee-select-menu');
  const detailOptions1 = Array.from(detailMenu1.querySelectorAll('[role="option"]'));
  assert.deepEqual(
    detailOptions1.map((el) => el.getAttribute('data-option-value')),
    ['', 'node-remote:_friday'],
  );
  assert.ok(detailOptions1[1]?.textContent?.includes('_friday'));
  assert.equal(detailOptions1[1]?.textContent?.includes('星期五'), false);

  fireEvent.click(detailOptions1[1]!);
  assert.deepEqual(updateTaskMock.mock.calls.at(-1), [
    'sub-remote-only',
    { assigneeAgentId: '_friday', assigneeNodeId: 'node-remote' },
    'local',
  ]);

  unmount();

  // --- Verify Case 2 (same ID `_friday` on both `local` and `node-remote`) in `034` & `042` ---
  render(<KanbanBoard embedded />);
  fireEvent.click(document.querySelector('[data-kanban-card="proj-dual-id"]') as HTMLElement);
  const drawer2 = await screen.findByTestId('task-detail-drawer');
  fireEvent.click(within(drawer2).getByTestId('task-summary-tab-progress'));

  const rowSelect2 = await within(drawer2).findByTestId('drawer-subtask-assignee-sub-dual-id');
  fireEvent.click(rowSelect2);
  const rowMenu2 = screen.getByTestId('drawer-subtask-assignee-sub-dual-id-menu');
  const rowOptions2 = Array.from(rowMenu2.querySelectorAll('[role="option"]'));
  assert.deepEqual(
    rowOptions2.map((el) => el.getAttribute('data-option-value')),
    ['', 'local:_friday', 'node-remote:_friday'],
  );
  assert.ok(rowOptions2[1]?.textContent?.includes('星期五'));
  assert.ok(rowOptions2[2]?.textContent?.includes('远端星期五'));
  fireEvent.click(rowOptions2[2]!);
  assert.deepEqual(updateTaskMock.mock.calls.at(-1), [
    'sub-dual-id',
    { assigneeAgentId: '_friday', assigneeNodeId: 'node-remote' },
    'local',
  ]);

  fireEvent.click(within(drawer2).getByRole('button', { name: '同ID双节点子任务' }));
  const detailSelect2 = await screen.findByTestId('drawer-task-assignee-select');
  fireEvent.click(detailSelect2);
  const detailMenu2 = screen.getByTestId('drawer-task-assignee-select-menu');
  const detailOptions2 = Array.from(detailMenu2.querySelectorAll('[role="option"]'));
  assert.deepEqual(
    detailOptions2.map((el) => el.getAttribute('data-option-value')),
    ['', 'local:_friday', 'node-remote:_friday'],
  );
  assert.ok(detailOptions2[1]?.textContent?.includes('星期五'));
  assert.ok(detailOptions2[2]?.textContent?.includes('远端星期五'));
});
