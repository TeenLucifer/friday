import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupMemberRecord, WorkbenchTask } from '@/shared/types';

type MockTasksContextValue = {
  tasks: WorkbenchTask[];
  activeNodeId?: string;
  availableRepos: Array<{ name: string; path: string; projectId: string | null }>;
  workbenchRoot: string;
  selectedTaskId: string | null;
  setSelectedTaskId: ReturnType<typeof vi.fn>;
  activeRepoDrawer: null;
  toggleRepoDrawer: ReturnType<typeof vi.fn>;
  toggleRepoByName: ReturnType<typeof vi.fn>;
  repoGitSummaries: Record<string, never>;
  isLoading: boolean;
  isLoadingArchived?: boolean;
  includeArchived?: boolean;
  error: string | null;
  refreshTasks: ReturnType<typeof vi.fn>;
  loadArchivedTasks?: ReturnType<typeof vi.fn>;
  createTask: ReturnType<typeof vi.fn>;
  updateTask: ReturnType<typeof vi.fn>;
  deleteTask: ReturnType<typeof vi.fn>;
  workspaceActions: {
    openKanban: ReturnType<typeof vi.fn>;
    openTaskFile: ReturnType<typeof vi.fn>;
    openTaskSession: ReturnType<typeof vi.fn>;
    launchTaskTerminal: ReturnType<typeof vi.fn>;
  };
};

let mockTasksContext: MockTasksContextValue;
let mockBusySessionIds = new Set<string>();
let mockGroupMembers: GroupMemberRecord[] = [];

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [
      { id: 'local', displayName: '测试用户的MacBook Air', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    onlineNodes: [
      { id: 'local', displayName: '测试用户的MacBook Air', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: '测试用户的MacBook Air', isLocal: true, status: 'online', platform: 'darwin' },
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === 'local',
    isNodeOffline: () => false,
    isLoading: false,
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => mockTasksContext,
}));

vi.mock('@/modules/tasks/TaskDetailDrawer', () => ({
  default: ({ task, onClose }: { task: { id: string; title: string }; onClose: () => void }) => (
    <aside data-testid="mock-task-detail-drawer" data-task-id={task.id}>
      <span>{task.title}</span>
      <button type="button" onClick={onClose}>
        关闭抽屉
      </button>
    </aside>
  ),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => mockBusySessionIds,
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      members: mockGroupMembers,
    }),
  };
});

const { default: KanbanBoard } = await import('@/modules/tasks/KanbanBoard');
const { default: TaskFormModal } = await import('@/modules/tasks/TaskFormModal');

function makeTask(
  overrides: Partial<WorkbenchTask>
    & Pick<WorkbenchTask, 'id' | 'title' | 'status'>
    & {
      avatar?: string | null;
      members?: Array<{
        agentId: string;
        agentNodeId: string;
        memberRole: string;
        unboundAt?: string | null;
        agent?: {
          id: string;
          nodeId: string;
          name: string;
          role: string;
          provider: string;
          sessionId: string | null;
          avatarPokemonId?: number | null;
          alive?: boolean;
          busy?: boolean;
        };
      }>;
    },
): WorkbenchTask {
  return {
    id: overrides.id,
    title: overrides.title,
    parentId: overrides.parentId,
    status: overrides.status,
    priority: overrides.priority ?? 'medium',
    repos: overrides.repos ?? ['claudecodeui'],
    sessions: overrides.sessions ?? [{ provider: 'codex', id: `sess-${overrides.id}`, label: '关联会话' }],
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    checklist: overrides.checklist ?? { done: 0, total: 0 },
    checklistItems: overrides.checklistItems,
    artifacts: overrides.artifacts,
    description: overrides.description,
    taskDir: `/Users/dev/workbench/tasks/${overrides.id}`,
    readmePath: `/Users/dev/workbench/tasks/${overrides.id}/README.md`,
    files: [],
    ...(overrides.avatar !== undefined ? { avatar: overrides.avatar } : {}),
    ...(overrides.members !== undefined ? { members: overrides.members } : {}),
  } as WorkbenchTask;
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
    refreshTasks: vi.fn(),
    loadArchivedTasks: vi.fn(async () => undefined),
    createTask: vi.fn(async (input) => ({ id: input.id || 'created-proj', ...input })),
    updateTask: vi.fn(async () => tasks[0]),
    deleteTask: vi.fn(),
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
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
  mockBusySessionIds = new Set<string>();
  mockGroupMembers = [];
});

test('KanbanBoard renders ultra-minimal 3-element project cards without card selects/edit/delete/repos/subtask-lists, opens detail drawer on click, and opens member terminal without bubbling', async () => {
  mockBusySessionIds = new Set(['sess-pm']);

  const projectWithMembers = makeTask({
    id: 'proj-alpha',
    title: 'FRIDAY 2.0 升级',
    status: 'in_progress',
    avatar: 'ball:ultra',
    description: '这段两行描述正文绝对不能出现在极简项目卡片上',
    artifacts: [
      { id: 21, path: '/Users/dev/workbench/tasks/proj-alpha/report.md', label: '验收报告.md', createdAt: '' },
    ],
    members: [
      {
        agentId: '_friday',
        agentNodeId: 'local',
        memberRole: 'pm',
        agent: {
          id: '_friday',
          nodeId: 'local',
          name: '星期五',
          role: '总控',
          provider: 'agy',
          sessionId: 'sess-pm',
          avatarPokemonId: 493,
          alive: true,
          busy: true,
        },
      },
      {
        agentId: 'agent-fe',
        agentNodeId: 'local',
        memberRole: 'member',
        agent: {
          id: 'agent-fe',
          nodeId: 'local',
          name: '前端同学',
          role: '工程全栈',
          provider: 'agy',
          sessionId: 'sess-fe',
          avatarPokemonId: 658,
          alive: true,
          busy: false,
        },
      },
    ],
  });
  const subDone = makeTask({ id: 'sub-1', title: '已完成子任务', status: 'done', parentId: 'proj-alpha' });
  const subTodo = makeTask({ id: 'sub-2', title: '待办子任务', status: 'in_progress', parentId: 'proj-alpha' });
  const simpleProject = makeTask({
    id: 'proj-simple',
    title: '无子任务独立项目',
    status: 'in_progress',
    description: '同样不应展示正文',
    sessions: [],
  });
  const legacyDoneProject = makeTask({ id: 'proj-legacy-done', title: '旧已完成项目', status: 'done' });
  const archivedProject = makeTask({ id: 'proj-arch', title: '历史归档项目', status: 'archived' });

  mockTasksContext = createContext([
    projectWithMembers,
    subDone,
    subTodo,
    simpleProject,
    legacyDoneProject,
    archivedProject,
  ]);
  const { container } = render(<KanbanBoard />);

  // 1. Topbar omits projectFilter, uses FridaySelect for member filter (zero native <select> on board), and renders soft "+ 新建项目" button.
  assert.equal(screen.queryByTestId('kanban-project-filter'), null);
  assert.equal(container.querySelectorAll('select').length, 0);
  const memberFilter = screen.getByTestId('kanban-member-filter');
  assert.equal(memberFilter.getAttribute('role'), 'combobox');
  const newProjBtn = screen.getByRole('button', { name: '新建项目' });
  assert.ok(newProjBtn.className.includes('rounded-lg'));
  assert.ok(newProjBtn.className.includes('bg-primary/15'));

  // 2. Flat project capsule grid renders without swimlanes on soft unified --surface-chat canvas.
  assert.ok(screen.getByTestId('kanban-canvas').className.includes('bg-[var(--surface-chat)]'));
  assert.equal(document.querySelectorAll('[data-kanban-column]').length, 0);
  assert.ok(screen.getByTestId('kanban-project-grid'));
  assert.equal(screen.getByTestId('kanban-card-status-proj-alpha').textContent?.trim(), '进行中');

  // 3. Project card keeps ONLY 3 elements:
  //    (a) custom ProjectAvatar + title + PixelBusyMatrix
  //    (b) horizontal member avatars (PM gold ring, hover name, click terminal w/o bubbling)
  //    (c) minimal subtask progress counter (only when subtasks exist)
  const alphaCard = document.querySelector('[data-kanban-card="proj-alpha"]');
  assert.ok(alphaCard);
  assert.ok(alphaCard?.className.includes('rounded-xl'));
  assert.ok(alphaCard?.className.includes('bg-[var(--surface-bubble)]'));
  assert.ok(screen.getByTestId('kanban-project-avatar-proj-alpha').querySelector('[data-project-avatar="ball:ultra"]'));
  assert.ok(screen.getByTestId('kanban-card-busy-proj-alpha').querySelector('[data-pixel-busy-matrix="true"]'));
  assert.equal(screen.getByTestId('kanban-subtask-progress-proj-alpha').textContent?.trim(), '1/2');
  assert.equal(screen.queryByTestId('kanban-subtask-progress-proj-simple'), null);

  // 4. Removed card-level clutter must NOT exist anywhere on project cards.
  assert.equal(alphaCard?.querySelector('select'), null);
  assert.equal(alphaCard?.querySelector('[data-kanban-status-toggle]'), null);
  assert.equal(screen.queryByRole('button', { name: '编辑「FRIDAY 2.0 升级」' }), null);
  assert.equal(screen.queryByRole('button', { name: '删除「FRIDAY 2.0 升级」' }), null);
  assert.equal(screen.queryByRole('button', { name: '归档「无子任务独立项目」' }), null);
  assert.equal(screen.queryByTestId('kanban-subtasks-proj-alpha'), null);
  assert.equal(screen.queryByTestId('kanban-artifacts-proj-alpha'), null);
  assert.equal(alphaCard?.textContent?.includes('这段两行描述正文'), false);
  assert.equal(alphaCard?.textContent?.includes('任务目录'), false);
  assert.equal(alphaCard?.textContent?.includes('claudecodeui'), false);
  assert.equal(alphaCard?.textContent?.includes('已完成子任务'), false);

  // 5. Clicking a member Pokémon avatar opens terminal without opening TaskDetailDrawer.
  const pmBadge = screen.getByTestId('kanban-member-badge-proj-alpha-_friday');
  assert.equal(pmBadge.getAttribute('data-member-role'), 'pm');
  assert.ok(pmBadge.className.includes('ring-amber-500'));
  assert.ok(pmBadge.getAttribute('title')?.includes('星期五 (PM)'));
  fireEvent.click(pmBadge);
  assert.equal(mockTasksContext.workspaceActions.openTaskSession.mock.calls.length, 1);
  assert.deepEqual(mockTasksContext.workspaceActions.openTaskSession.mock.calls[0], [
    { provider: 'agy', id: 'sess-pm', label: '星期五' },
    'claudecodeui',
    'proj-alpha',
    'local',
  ]);
  assert.equal(screen.queryByTestId('mock-task-detail-drawer'), null);

  // 6. Clicking project card opens right-side TaskDetailDrawer.
  fireEvent.click(alphaCard!);
  const drawer = screen.getByTestId('mock-task-detail-drawer');
  assert.equal(drawer.getAttribute('data-task-id'), 'proj-alpha');

  // 7. Filtering by member via FridaySelect isolates matching projects.
  fireEvent.click(memberFilter);
  fireEvent.click(screen.getByTestId('kanban-member-filter-option-agent-fe'));
  assert.ok(document.querySelector('[data-kanban-card="proj-alpha"]'));
  assert.equal(document.querySelector('[data-kanban-card="proj-simple"]'), null);

  fireEvent.click(memberFilter);
  fireEvent.click(screen.getByTestId('kanban-member-filter-option-all'));
  assert.ok(document.querySelector('[data-kanban-card="proj-simple"]'));

  // 8. Collapsible archived drawer at bottom loads archived tasks and supports restoring.
  const archivedToggle = screen.getByTestId('kanban-archived-toggle');
  assert.equal(archivedToggle.getAttribute('aria-expanded'), 'false');
  fireEvent.click(archivedToggle);
  assert.equal(archivedToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(mockTasksContext.loadArchivedTasks?.mock.calls.length, 1);
  assert.ok(screen.getByTestId('kanban-archived-card-proj-arch'));
  assert.ok(screen.getByTestId('kanban-archived-card-proj-legacy-done'));
  fireEvent.click(screen.getByRole('button', { name: '取消归档「历史归档项目」' }));
  await waitFor(() => {
    assert.deepEqual(mockTasksContext.updateTask.mock.calls[0], ['proj-arch', { status: 'in_progress' }, 'local']);
  });
});

test('TaskFormModal replaces all native <select> elements with FridaySelect and submits chosen status, parent, and PM', async () => {
  const onClose = vi.fn();
  const onSubmit = vi.fn<(values: Record<string, unknown>) => Promise<{ id: string }>>(async () => ({ id: 'new-proj' }));
  const parentProject = makeTask({ id: 'proj-parent', title: '父项目 Alpha', status: 'in_progress' });

  const { container } = render(
    <TaskFormModal
      defaultStatus="todo"
      parentCandidates={[parentProject]}
      availableRepos={[{ name: 'claudecodeui', path: '/Users/dev/workbench/claudecodeui', projectId: 'p1' }]}
      availableAgents={[
        {
          id: 'agent-win',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          name: '训练专家',
          role: '算法全栈',
          provider: 'codex',
          sessionId: 'sess-win',
          avatarPokemonId: 149,
          workspaceDir: 'D:\\workbench\\agents\\agent-win',
          launchCwd: 'D:\\workbench\\agents\\agent-win',
          status: 'active',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
        {
          id: 'agent-fe',
          nodeId: 'local',
          nodeName: '测试用户的MacBook Air',
          name: '前端同学',
          role: '工程全栈',
          provider: 'agy',
          sessionId: 'sess-fe',
          avatarPokemonId: 658,
          workspaceDir: '/Users/dev/workbench/agents/agent-fe',
          launchCwd: '/Users/dev/workbench/claudecodeui',
          status: 'active',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
        {
          id: '_friday',
          nodeId: 'local',
          nodeName: '测试用户的MacBook Air',
          name: '星期五',
          role: '总控',
          provider: 'agy',
          sessionId: 'sess-friday',
          avatarPokemonId: 493,
          workspaceDir: '/Users/dev/workbench/tasks/_friday',
          launchCwd: '/Users/dev/workbench/tasks/_friday',
          status: 'active',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
      ]}
      onClose={onClose}
      onSubmit={onSubmit}
    />,
  );

  // Zero native <select> elements anywhere in TaskFormModal.
  assert.equal(container.querySelectorAll('select').length, 0);

  const statusSelect = screen.getByTestId('task-form-status-select');
  const parentSelect = screen.getByTestId('task-form-parent-select');
  const pmSelect = screen.getByTestId('task-form-pm-select');
  assert.equal(statusSelect.getAttribute('role'), 'combobox');
  assert.equal(parentSelect.getAttribute('role'), 'combobox');
  assert.equal(pmSelect.getAttribute('role'), 'combobox');

  // Change status -> in_review via FridaySelect.
  fireEvent.click(statusSelect);
  fireEvent.click(screen.getByTestId('task-form-status-select-option-in_review'));
  assert.equal(statusSelect.getAttribute('data-value'), 'in_review');

  // Open PM FridaySelect: verifies MAC before WIN, canonical role order (总控 -> 工程全栈 -> 算法全栈), and right-side role badges.
  fireEvent.click(pmSelect);
  const pmMenu = screen.getByTestId('task-form-pm-select-menu');
  const pmGroups = Array.from(pmMenu.querySelectorAll('[data-select-group]')).map((el) =>
    el.getAttribute('data-select-group'),
  );
  assert.deepEqual(pmGroups, ['MAC · 测试用户的MacBook Air', 'WIN · Win工作机']);
  const pmOptionValues = Array.from(pmMenu.querySelectorAll('[role="option"]')).map((el) =>
    el.getAttribute('data-option-value'),
  );
  assert.deepEqual(pmOptionValues, ['', 'local:_friday', 'local:agent-fe', 'node-win:agent-win']);
  const fePmOption = screen.getByTestId('task-form-pm-select-option-local:agent-fe');
  assert.equal(fePmOption.querySelector('[data-option-badge]')?.textContent, '工程全栈');
  assert.equal(
    fePmOption.querySelector('[data-option-icon="true"] [data-pokemon-id]')?.getAttribute('data-pokemon-id'),
    '658',
  );
  fireEvent.click(fePmOption);
  assert.equal(pmSelect.getAttribute('data-value'), 'local:agent-fe');
  assert.equal(
    pmSelect.querySelector('[data-trigger-icon="true"] [data-pokemon-id]')?.getAttribute('data-pokemon-id'),
    '658',
  );

  // Fill title and submit.
  fireEvent.change(screen.getByPlaceholderText('项目名称'), { target: { value: '极简看板项目' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  });

  await waitFor(() => {
    assert.equal(onSubmit.mock.calls.length, 1);
  });
  assert.deepEqual(onSubmit.mock.calls[0]?.[0], {
    id: undefined,
    goal: undefined,
    parentId: null,
    title: '极简看板项目',
    status: 'in_review',
    repos: [],
  });
});
