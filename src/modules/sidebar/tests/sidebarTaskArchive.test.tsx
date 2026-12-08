import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import SidebarTaskList from '@/modules/sidebar/SidebarTaskList';
import type { GroupMemberRecord, WorkbenchTask } from '@/shared/types';

type MockTasksContext = {
  tasks: WorkbenchTask[];
  availableRepos: Array<{ name: string; path: string; projectId: string | null }>;
  workbenchRoot: string;
  selectedTaskId: string | null;
  setSelectedTaskId: ReturnType<typeof vi.fn>;
  activeRepoDrawer: null;
  toggleRepoDrawer: ReturnType<typeof vi.fn>;
  toggleRepoByName: ReturnType<typeof vi.fn>;
  repoGitSummaries: Record<string, never>;
  isLoading: boolean;
  createTask: ReturnType<typeof vi.fn>;
  updateTask: ReturnType<typeof vi.fn>;
  bindSession: ReturnType<typeof vi.fn>;
  unbindSession: ReturnType<typeof vi.fn>;
  workspaceActions: {
    openKanban: ReturnType<typeof vi.fn>;
    openTaskFile: ReturnType<typeof vi.fn>;
    openTaskSession: ReturnType<typeof vi.fn>;
    launchTaskTerminal: ReturnType<typeof vi.fn>;
  };
};

let mockTasksContext: MockTasksContext;
let mockBusySessionIds = new Set<string>();
let mockGroupMembers: GroupMemberRecord[] | null = null;

vi.mock('@/modules/tasks', () => ({
  useTasks: () => mockTasksContext,
  TaskFormModal: () => null,
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => (mockGroupMembers ? { members: mockGroupMembers } : null),
  };
});

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => mockBusySessionIds,
}));

vi.mock('@/shared/ui', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    LLMProviderLogo: ({ provider }: { provider: string }) => <span data-provider={provider} />,
  };
});

function makeTask(overrides: Partial<WorkbenchTask> & Pick<WorkbenchTask, 'id' | 'title' | 'status'>): WorkbenchTask {
  return {
    priority: 'medium',
    repos: ['claudecodeui'],
    sessions: [{ provider: 'agy', id: `${overrides.id}-session`, label: `${overrides.title} 会话` }],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: `D:/workbench/tasks/${overrides.id}`,
    readmePath: `D:/workbench/tasks/${overrides.id}/README.md`,
    files: [],
    ...overrides,
  };
}

function createContext(tasks: WorkbenchTask[], selectedTaskId: string | null = tasks[0]?.id ?? null): MockTasksContext {
  return {
    tasks,
    availableRepos: [{ name: 'claudecodeui', path: 'D:/workbench/claudecodeui', projectId: 'p1' }],
    workbenchRoot: 'D:/workbench',
    selectedTaskId,
    setSelectedTaskId: vi.fn(),
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {},
    isLoading: false,
    createTask: vi.fn(),
    updateTask: vi.fn(),
    bindSession: vi.fn(),
    unbindSession: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
  };
}

beforeEach(() => {
  mockTasksContext = createContext([]);
  mockBusySessionIds = new Set<string>();
});

afterEach(() => {
  cleanup();
});

test('omits the archived section when no tasks are done', () => {
  mockTasksContext = createContext([
    makeTask({ id: '_friday', title: '星期五', status: 'in_progress' }),
    makeTask({ id: 'active-1', title: '进行中任务', status: 'in_progress' }),
  ]);

  render(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  assert.ok(screen.getByText('星期五'));
  assert.ok(screen.getByText('进行中任务'));
  assert.equal(screen.queryByRole('button', { name: /已归档/ }), null);
});

test('groups done tasks under a default-collapsed archive section and navigates cleanly to Kanban on project click', () => {
  mockTasksContext = createContext([
    makeTask({ id: '_friday', title: '星期五', status: 'in_progress' }),
    makeTask({ id: 'active-1', title: '进行中任务', status: 'in_progress' }),
    makeTask({ id: 'done-1', title: '已完成任务A', status: 'done' }),
    makeTask({ id: 'done-2', title: '已完成任务B', status: 'done' }),
  ], 'active-1');

  render(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  // Project rows stay clean: no nested session list under projects (sessions live in Team drawer).
  assert.ok(screen.getByText('进行中任务'));
  assert.equal(Boolean(screen.queryByText('进行中任务 会话')), false);

  // Archived section is present with count 2 and collapsed by default.
  const archiveToggle = screen.getByRole('button', { name: /已归档/ });
  assert.equal(archiveToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(archiveToggle.textContent?.includes('2'));
  assert.equal(Boolean(screen.queryByText('已完成任务A')), false);

  // Expanding the archived section reveals compact done project rows without nested sessions.
  fireEvent.click(archiveToggle);
  assert.equal(archiveToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByText('已完成任务A'));
  assert.ok(screen.getByText('已完成任务B'));
  assert.equal(Boolean(screen.queryByText('已完成任务A 会话')), false);

  // Clicking the task title focuses the task and jumps to the Kanban board to inspect it.
  fireEvent.click(screen.getByRole('button', { name: '已完成任务A' }));
  assert.equal(mockTasksContext.setSelectedTaskId.mock.calls.at(-1)?.[0], 'done-1');
  assert.equal(mockTasksContext.workspaceActions.openKanban.mock.calls.length, 1);
});

test('temporarily expands the archived section when search matches a done task and restores collapse when cleared', () => {
  mockTasksContext = createContext([
    makeTask({ id: 'active-1', title: '终端改造', status: 'in_progress' }),
    makeTask({ id: 'done-1', title: '历史归档排查', status: 'done' }),
  ], 'active-1');

  const { rerender } = render(
    <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />,
  );

  // Initially collapsed.
  assert.equal(screen.queryByText('历史归档排查'), null);

  // Search hits the archived task -> archived section auto-opens.
  rerender(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="历史归档" />);
  const archiveToggle = screen.getByRole('button', { name: /已归档/ });
  assert.equal(archiveToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByText('历史归档排查'));

  // Clearing search restores the prior collapsed state.
  rerender(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);
  assert.equal(screen.getByRole('button', { name: /已归档/ }).getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByText('历史归档排查'), null);
});

test('marking the currently selected active task as done moves it into the collapsed archive without popping open', () => {
  const active = makeTask({ id: 'task-x', title: '即将完成', status: 'in_progress' });
  mockTasksContext = createContext([active], 'task-x');

  const { rerender } = render(
    <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />,
  );
  assert.ok(screen.getByText('即将完成'));
  assert.equal(screen.queryByRole('button', { name: /已归档/ }), null);

  // Flip status to done while selectedTaskId remains 'task-x'.
  mockTasksContext = createContext([{ ...active, status: 'done' }], 'task-x');
  rerender(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  const archiveToggle = screen.getByRole('button', { name: /已归档/ });
  assert.equal(archiveToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByText('即将完成'), null);
});

test('actively switching selectedTaskId to an archived task reveals it in the archive section', () => {
  const tasks = [
    makeTask({ id: 'active-1', title: '进行中', status: 'in_progress' }),
    makeTask({ id: 'done-1', title: '看板跳回的归档任务', status: 'done' }),
  ];
  mockTasksContext = createContext(tasks, 'active-1');

  const { rerender } = render(
    <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />,
  );
  assert.equal(screen.queryByText('看板跳回的归档任务'), null);

  // Switch selection from active-1 to done-1 (e.g. clicked from Kanban board).
  mockTasksContext = createContext(tasks, 'done-1');
  rerender(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  assert.equal(screen.getByRole('button', { name: /已归档/ }).getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByText('看板跳回的归档任务'));
});

test('keeps clean 1-level project rows with subtask progress count and omits nested session rows', () => {
  const parent = makeTask({ id: 'parent-1', title: '全景图美化优化', status: 'in_progress', repos: ['claudecodeui'] });
  const activeSub = makeTask({ id: 'sub-active', title: '子任务进行中', status: 'in_progress', parentId: 'parent-1', repos: ['claudecodeui'] });
  const emptySub = makeTask({ id: 'sub-empty', title: '空会话子任务', status: 'in_progress', parentId: 'parent-1', repos: ['claudecodeui'], sessions: [] });
  const doneSub = makeTask({ id: 'sub-done', title: '子任务已完成', status: 'done', parentId: 'parent-1', repos: ['claudecodeui'] });
  mockTasksContext = createContext([parent, activeSub, emptySub, doneSub], 'parent-1');

  const { container, rerender } = render(
    <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />,
  );

  // Done subtask stays under active parent -> no bottom "已归档" section should appear.
  assert.equal(Boolean(screen.queryByRole('button', { name: /已归档/ })), false);
  assert.ok(screen.getByText('全景图美化优化'));
  assert.ok(screen.getByText('1/3'));

  // No standalone subtask rows, no nested session rows, no repo/README pills, no member avatar stack.
  assert.equal(Boolean(container.querySelector('[data-subtasks-of="parent-1"]')), false);
  assert.equal(Boolean(container.querySelector('[data-sidebar-session-row]')), false);
  assert.equal(Boolean(screen.queryByTestId('project-member-avatars-parent-1')), false);
  assert.equal(Boolean(screen.queryByText('空会话子任务')), false);
  assert.equal(Boolean(screen.queryByRole('button', { name: 'claudecodeui' })), false);
  assert.equal(Boolean(screen.queryByRole('button', { name: 'README' })), false);

  // Marking parent as done moves the parent (and its subtasks) into the bottom collapsed archive section.
  mockTasksContext = createContext([{ ...parent, status: 'done' }, activeSub, emptySub, doneSub], 'parent-1');
  rerender(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);
  const archiveToggle = screen.getByRole('button', { name: /已归档/ });
  assert.equal(archiveToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(archiveToggle.textContent?.includes('1'));

  // Searching a subtask keyword still auto-opens the archived section and reveals the parent project.
  rerender(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="子任务进行中" />);
  assert.equal(screen.getByRole('button', { name: /已归档/ }).getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByText('全景图美化优化'));
});

test('removes AGY/Codex/Claude session-launch buttons from projects and Friday row while preserving project hover actions', () => {
  const friday = makeTask({ id: '_friday', title: '星期五', status: 'in_progress', sessions: [] });
  const withSession = makeTask({ id: 'task-with-session', title: '已有会话任务', status: 'in_progress' });
  const emptyTask = makeTask({ id: 'task-empty', title: '新建空任务', status: 'in_progress', sessions: [] });
  mockTasksContext = createContext([friday, withSession, emptyTask], 'task-with-session');

  const { container } = render(
    <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />,
  );

  // Friday row has no "+" new-terminal launch button (session creation moved to Team drawer).
  assert.equal(Boolean(screen.queryByRole('button', { name: '为「星期五」启动 AGY' })), false);

  // Project hover actions stay hidden when idle and omit AGY/Codex/Claude launch buttons.
  const parentActions = container.querySelector('[data-task-actions="task-with-session"]');
  const emptyTaskActions = container.querySelector('[data-task-actions="task-empty"]');
  assert.ok(parentActions);
  assert.ok(emptyTaskActions);
  assert.ok(parentActions.className.includes('hidden'));
  assert.ok(parentActions.className.includes('group-hover:flex'));

  // Without groupChat/agents providers in this isolated test, active project exposes [✓][+ 子任务][编辑] (3 buttons).
  assert.equal(parentActions.querySelectorAll('button').length, 3);
  assert.equal(emptyTaskActions.querySelectorAll('button').length, 3);
  assert.equal(Boolean(screen.queryByRole('button', { name: /启动 AGY/ })), false);
  assert.equal(Boolean(screen.queryByRole('button', { name: /启动 Codex/ })), false);
  assert.equal(Boolean(screen.queryByRole('button', { name: /启动 Claude/ })), false);
  assert.equal(container.querySelectorAll('[data-empty-quick-launch]').length, 0);
});

test('shows task-level busy pixel indicator on project rows and preserves pinned Friday Arceus row', () => {
  const friday = makeTask({
    id: '_friday',
    title: '星期五',
    status: 'in_progress',
    sessions: [{ provider: 'agy', id: 'friday-run', label: '星期五-high' }],
  });
  const parent = makeTask({
    id: 'parent-1',
    title: '主任务',
    status: 'in_progress',
    sessions: [{ provider: 'codex', id: 'parent-run', label: '主任务运行中' }],
  });
  const subtask = makeTask({
    id: 'sub-1',
    title: '子任务',
    status: 'in_progress',
    parentId: 'parent-1',
    sessions: [{ provider: 'agy', id: 'sub-run', label: '子任务运行中' }],
  });

  mockBusySessionIds = new Set(['friday-run', 'parent-run', 'sub-run']);
  mockTasksContext = createContext([friday, parent, subtask], 'parent-1');

  const { container } = render(
    <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />,
  );

  // Pinned Friday row keeps its pixel Arceus avatar and busy session pill.
  const fridayRow = screen.getByTestId('sidebar-friday-row');
  assert.ok(fridayRow.querySelector('[data-avatar-kind="pokemon"][data-pokemon-id="493"]'));
  assert.ok(container.querySelector('[data-running-indicator="session:friday-run"]'));

  // Project row displays compact 4-cell pixel busy indicator directly without rendering nested session rows.
  assert.ok(container.querySelector('[data-running-indicator="task:parent-1"]'));
  assert.equal(Boolean(container.querySelector('[data-sidebar-session-row]')), false);
  mockGroupMembers = null;
});

test('renders minimalist 已结项 badge for archived tasks in sidebar archive list without marking done tasks', () => {
  mockTasksContext = createContext([
    makeTask({ id: 'active-1', title: '进行中项目', status: 'in_progress' }),
    makeTask({ id: 'done-1', title: '已完成项目', status: 'done' }),
    makeTask({ id: 'archived-1', title: '已结项项目', status: 'archived' }),
  ], 'active-1');

  render(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  fireEvent.click(screen.getByRole('button', { name: /已归档/ }));
  const badge = screen.getByTestId('sidebar-task-archived-badge-archived-1');
  assert.equal(badge.textContent, '已结项');
  assert.equal(screen.queryByTestId('sidebar-task-archived-badge-done-1'), null);
  assert.equal(screen.queryByTestId('sidebar-task-archived-badge-active-1'), null);
});
