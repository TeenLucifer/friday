import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ExtendedWorkbenchTask, TaskAgentRecord } from '@/modules/tasks/utils/taskBoardApi';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchTask } from '@/shared/types';

const mockUpdateTask = vi.fn(async () => undefined);
const mockUpdateTaskStatus = vi.fn(async () => undefined);
const mockCreateTask = vi.fn(async () => undefined);
const mockDeleteTask = vi.fn(async () => undefined);
const mockRefreshTasks = vi.fn(async () => undefined);
const mockOpenTaskSession = vi.fn();
const mockLaunchTaskTerminal = vi.fn();
const mockOpenTaskFile = vi.fn();
const mockSetFocusedTask = vi.fn();
const mockAuthenticatedFetch = vi.fn();

let mockTasksList: WorkbenchTask[] = [];
let mockNodeSnapshots: Record<string, WorkbenchTask[]> = {};

const SAMPLE_AGENTS: TaskAgentRecord[] = [
  {
    id: 'agent-eng-1',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '工程 1 号',
    isCoordinator: false,
    provider: 'claude',
    sessionId: 'sess-eng-1',
    avatarPokemonId: 9,
    workspaceDir: '/Users/dev/workbench/agents/eng-1',
    launchCwd: '/Users/dev/workbench',
    status: 'active',
    alive: true,
    busy: false,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  },
  {
    id: 'agent-idle',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '未启动成员',
    isCoordinator: false,
    provider: 'codex',
    sessionId: null,
    avatarPokemonId: 1,
    workspaceDir: '/Users/dev/workbench/agents/idle',
    launchCwd: '/Users/dev/workbench',
    status: 'active',
    alive: false,
    busy: false,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: () => true,
  NodePillSwitcher: () => null,
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: [{ id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' }],
    mirroredNodes: [],
    onlineNodes: [{ id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' }],
    setActiveNodeId: vi.fn(),
    isNodeOffline: () => false,
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => ({
    tasks: mockTasksList,
    activeNodeId: 'local',
    getNodeSnapshot: (nodeId?: string) => ({
      tasks: (nodeId && mockNodeSnapshots[nodeId]) ? mockNodeSnapshots[nodeId]! : mockTasksList,
      availableRepos: [],
      workbenchRoot: '/Users/dev/workbench',
      repoGitSummaries: {},
    }),
    availableRepos: [{ name: 'friday', path: '/Users/dev/workbench/friday', projectId: 'p1' }],
    workbenchRoot: '/Users/dev/workbench',
    selectedTaskId: null,
    setSelectedTaskId: vi.fn(),
    setFocusedTask: mockSetFocusedTask,
    openRepoByName: vi.fn(),
    repoGitSummaries: {},
    isLoading: false,
    isLoadingArchived: false,
    includeArchived: true,
    error: null,
    refreshTasks: mockRefreshTasks,
    loadArchivedTasks: vi.fn(async () => undefined),
    createTask: mockCreateTask,
    updateTask: mockUpdateTask,
    updateTaskStatus: mockUpdateTaskStatus,
    deleteTask: mockDeleteTask,
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: mockOpenTaskFile,
      openTaskSession: mockOpenTaskSession,
      launchTaskTerminal: mockLaunchTaskTerminal,
    },
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      channels: [],
      startDmChannel: vi.fn(),
      openGroupChat: vi.fn(),
    }),
  };
});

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

function makeTask(
  overrides: Partial<ExtendedWorkbenchTask> & Pick<ExtendedWorkbenchTask, 'id' | 'title' | 'status'>,
): WorkbenchTask {
  return {
    priority: 'medium',
    description: '初始项目说明',
    repos: ['friday'],
    sessions: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: `/Users/dev/workbench/tasks/${overrides.id}`,
    readmePath: `/Users/dev/workbench/tasks/${overrides.id}/README.md`,
    files: [],
    ...overrides,
  } as unknown as WorkbenchTask;
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  mockTasksList = [];
  mockNodeSnapshots = {};
  mockUpdateTask.mockReset();
  mockUpdateTaskStatus.mockReset();
  mockCreateTask.mockReset();
  mockDeleteTask.mockReset();
  mockRefreshTasks.mockReset();
  mockOpenTaskSession.mockReset();
  mockLaunchTaskTerminal.mockReset();
  mockOpenTaskFile.mockReset();
  mockSetFocusedTask.mockReset();
  mockAuthenticatedFetch.mockReset();
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url.includes('/api/agents')) return jsonResponse({ agents: SAMPLE_AGENTS });
    if (url.includes('/members')) {
      return jsonResponse({
        members: [
          {
            projectId: 'proj-main',
            projectNodeId: 'local',
            agentId: 'agent-eng-1',
            agentNodeId: 'local',
            memberRole: 'dev',
            joinedAt: '2026-12-10T00:00:00.000Z',
            unboundAt: null,
            agent: SAMPLE_AGENTS[0],
          },
          {
            projectId: 'proj-main',
            projectNodeId: 'local',
            agentId: 'agent-idle',
            agentNodeId: 'local',
            memberRole: 'member',
            joinedAt: '2026-12-10T00:00:00.000Z',
            unboundAt: null,
            agent: SAMPLE_AGENTS[1],
          },
        ],
      });
    }
    return jsonResponse({});
  });
});

afterEach(() => {
  cleanup();
});

describe('v3.5.20 Track 3: Projects list, Progress filter, Subtask return stack & UX guards', () => {
  test('UX-01/02/NAV-02: subtask back & parent link return to parent Progress tab, highlight original row, preserve filter & draft, and second back returns to Chat', async () => {
    const parentProj = makeTask({
      id: 'proj-main',
      title: 'Agent 任务管理系统',
      status: 'in_progress',
      members: [
        {
          projectId: 'proj-main',
          projectNodeId: 'local',
          agentId: 'agent-eng-1',
          agentNodeId: 'local',
          memberRole: 'dev',
          joinedAt: '2026-12-10T00:00:00.000Z',
          unboundAt: null,
          agent: SAMPLE_AGENTS[0],
        },
      ],
    });
    const subOpen = makeTask({
      id: 'sub-open-1',
      parentId: 'proj-main',
      title: '修复返回栈状态保留',
      status: 'in_progress',
      assigneeAgentId: 'agent-eng-1',
      assigneeNodeId: 'local',
    });
    const subDone = makeTask({
      id: 'sub-done-1',
      parentId: 'proj-main',
      title: '历史已完成任务',
      status: 'done',
    });
    mockTasksList = [parentProj, subOpen, subDone];

    const returnEvents: unknown[] = [];
    const onReturn = (event: Event) => returnEvents.push((event as CustomEvent).detail);
    window.addEventListener('friday:workbench-detail-return', onReturn);

    try {
      render(<KanbanBoard embedded />);

      // Open project from Chat via friday:open-workbench-detail with returnTo.
      act(() => {
        window.dispatchEvent(
          new CustomEvent('friday:open-workbench-detail', {
            detail: {
              kind: 'project',
              id: 'proj-main',
              nodeId: 'local',
              returnTo: { panel: 'chat', channelId: 'project:local:proj-main' },
            },
          }),
        );
      });

      const drawer = await screen.findByTestId('task-detail-drawer');
      // Opened from Chat (`returnTo.panel === 'chat'`) -> top-left back button shows `返回群聊` (NAV-01).
      expect(within(drawer).getByTestId('task-detail-back-btn').textContent).toContain('返回群聊');
      // Switch to 进度 tab -> filter 未完成 -> type unsubmitted draft subtask title.
      fireEvent.click(within(drawer).getByTestId('task-summary-tab-progress'));
      fireEvent.click(within(drawer).getByTestId('subtasks-filter-incomplete'));
      expect(within(drawer).getByTestId('subtasks-filter-incomplete').getAttribute('aria-pressed')).toBe('true');

      const draftInput = within(drawer).getByLabelText('新子任务标题') as HTMLInputElement;
      fireEvent.change(draftInput, { target: { value: '草稿子任务标题' } });

      // Drill down into subtask `sub-open-1`.
      fireEvent.click(within(drawer).getByText('修复返回栈状态保留'));
      const subtaskDrawer = await screen.findByTestId('task-detail-drawer');
      expect(within(subtaskDrawer).getByTestId('task-detail-back-btn').textContent).toContain('项目进度');

      // Subtask 「查看终端」 opens companion terminal in place without closing subtask detail.
      const termBtn = within(subtaskDrawer).getByTestId('drawer-subtask-companion-terminal');
      expect(termBtn.textContent).toContain('查看终端');
      fireEvent.click(termBtn);
      expect(mockOpenTaskSession).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('task-detail-drawer')).toBeTruthy();

      // First back (`← 项目进度`) MUST return to parent project's Progress tab (NOT jump back to Chat!).
      fireEvent.click(within(subtaskDrawer).getByTestId('task-detail-back-btn'));
      expect(returnEvents).toHaveLength(0);

      const parentDrawer = await screen.findByTestId('task-detail-drawer');
      expect(within(parentDrawer).getByTestId('task-summary-tab-progress').getAttribute('aria-selected')).toBe('true');
      expect(within(parentDrawer).getByTestId('subtasks-filter-incomplete').getAttribute('aria-pressed')).toBe('true');
      expect((within(parentDrawer).getByLabelText('新子任务标题') as HTMLInputElement).value).toBe('草稿子任务标题');
      expect(within(parentDrawer).getByTestId('drawer-subtask-row-sub-open-1').getAttribute('data-focused-subtask')).toBe('true');

      // Enter subtask again and click parent project breadcrumb link -> also returns to parent Progress tab.
      fireEvent.click(within(parentDrawer).getByText('修复返回栈状态保留'));
      fireEvent.click(screen.getByTestId('task-detail-parent-breadcrumb'));
      expect(returnEvents).toHaveLength(0);
      expect(screen.getByTestId('task-summary-tab-progress').getAttribute('aria-selected')).toBe('true');

      // Second back (`← 返回群聊`) closes drawer and returns to Chat.
      expect(screen.getByTestId('task-detail-back-btn').textContent).toContain('返回群聊');
      fireEvent.click(screen.getByTestId('task-detail-back-btn'));
      expect(screen.queryByTestId('task-detail-drawer')).toBeNull();
      expect(returnEvents).toEqual([{ returnTo: { panel: 'chat', channelId: 'project:local:proj-main' } }]);
    } finally {
      window.removeEventListener('friday:workbench-detail-return', onReturn);
    }
  });

  test('UX-03/04: subtask filter survives tab switches and auto-switches from 未完成 back to 全部 when last incomplete subtask completes', async () => {
    const parentProj = makeTask({ id: 'proj-main', title: '筛选项目', status: 'in_progress' });
    const subOnly = makeTask({ id: 'sub-last', parentId: 'proj-main', title: '最后一项', status: 'todo' });
    const subDone = makeTask({ id: 'sub-done', parentId: 'proj-main', title: '早期已完成', status: 'done' });
    mockTasksList = [parentProj, subOnly, subDone];

    const { rerender } = render(<KanbanBoard embedded />);
    fireEvent.click(document.querySelector('[data-kanban-card="proj-main"]') as HTMLElement);
    const drawer = await screen.findByTestId('task-detail-drawer');

    fireEvent.click(within(drawer).getByTestId('task-summary-tab-progress'));
    fireEvent.click(within(drawer).getByTestId('subtasks-filter-incomplete'));
    expect(within(drawer).queryByTestId('drawer-subtask-row-sub-done')).toBeNull();

    // Switch to 说明 tab and back to 进度 -> filter stays on 未完成.
    fireEvent.click(within(drawer).getByTestId('task-summary-tab-overview'));
    fireEvent.click(within(drawer).getByTestId('task-summary-tab-progress'));
    expect(within(drawer).getByTestId('subtasks-filter-incomplete').getAttribute('aria-pressed')).toBe('true');

    // Mark the last remaining incomplete subtask as done -> UX-04 auto-switches filter back to 全部!
    mockTasksList = [
      parentProj,
      makeTask({ id: 'sub-last', parentId: 'proj-main', title: '最后一项', status: 'done' }),
      subDone,
    ];
    rerender(<KanbanBoard embedded />);

    await waitFor(() => {
      expect(screen.getByTestId('subtasks-filter-all').getAttribute('aria-pressed')).toBe('true');
    });
    expect(screen.getByTestId('drawer-subtask-row-sub-last')).toBeTruthy();
    expect(screen.getByTestId('drawer-subtask-row-sub-done')).toBeTruthy();
  });

  test('UX-05: pressing Escape while editing project description protects unsaved edits instead of silently closing drawer', async () => {
    const proj = makeTask({ id: 'proj-main', title: '说明草稿保护项目', status: 'in_progress', description: '原始说明' });
    mockTasksList = [proj];

    render(<KanbanBoard embedded />);
    fireEvent.click(document.querySelector('[data-kanban-card="proj-main"]') as HTMLElement);
    await screen.findByTestId('task-detail-drawer');

    fireEvent.click(screen.getByTestId('drawer-edit-project-btn'));
    const textarea = screen.getByLabelText('编辑任务描述') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '刚写了一半的重要说明' } });

    // IME composing Escape must be ignored.
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    expect(screen.queryByTestId('drawer-description-discard-confirm')).toBeNull();
    expect(screen.getByTestId('task-detail-drawer')).toBeTruthy();

    // Normal Escape with unsaved edits asks confirmation and keeps drawer + draft intact.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('drawer-description-discard-confirm')).toBeTruthy();
    expect(screen.getByTestId('task-detail-drawer')).toBeTruthy();
    expect((screen.getByLabelText('编辑任务描述') as HTMLTextAreaElement).value).toBe('刚写了一半的重要说明');

    // Keep editing dismisses prompt cleanly.
    fireEvent.click(screen.getByTestId('drawer-description-keep-editing'));
    expect(screen.queryByTestId('drawer-description-discard-confirm')).toBeNull();
    expect((screen.getByLabelText('编辑任务描述') as HTMLTextAreaElement).value).toBe('刚写了一半的重要说明');

    // Confirm discard exits edit mode without closing the drawer.
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('drawer-description-confirm-discard'));
    expect(screen.queryByLabelText('编辑任务描述')).toBeNull();
    expect(screen.getByTestId('task-detail-drawer')).toBeTruthy();

    // Next Escape (outside edit mode) closes the drawer.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('task-detail-drawer')).toBeNull();
  });

  test('UX-14/15/06: shows 未归档项目 heading, surfaces search-matched subtask rows under card clickable straight into Progress row, and hints on sessionless member avatar', async () => {
    const proj = makeTask({
      id: 'proj-main',
      title: '核心系统',
      status: 'in_progress',
      members: [
        {
          projectId: 'proj-main',
          projectNodeId: 'local',
          agentId: 'agent-idle',
          agentNodeId: 'local',
          memberRole: 'member',
          joinedAt: '2026-12-10T00:00:00.000Z',
          unboundAt: null,
          agent: SAMPLE_AGENTS[1],
        },
      ],
    });
    const matchedSub = makeTask({
      id: 'sub-dark-contrast',
      parentId: 'proj-main',
      title: '修复暗色蓝底对比度',
      status: 'done',
    });
    mockTasksList = [proj, matchedSub];

    render(<KanbanBoard embedded externalSearchQuery="暗色蓝底" />);

    // UX-14: Heading reads 未归档项目.
    expect(screen.getByTestId('kanban-embedded-header').textContent).toContain('未归档项目');
    expect(screen.getByTestId('kanban-embedded-count').textContent).toBe('1');

    // UX-06: Clicking sessionless member avatar displays clear non-intrusive hint without launching terminal.
    fireEvent.click(screen.getByTestId('kanban-member-badge-proj-main-agent-idle'));
    expect(screen.getByTestId('kanban-member-hint-proj-main').textContent).toContain('暂无活跃终端会话');
    expect(mockOpenTaskSession).not.toHaveBeenCalled();

    // UX-15: Search-matched subtask row appears under card and clicking jumps straight to Progress tab focused on that row!
    const matchedBtn = screen.getByTestId('kanban-matched-subtask-sub-dark-contrast');
    expect(matchedBtn.textContent).toContain('修复暗色蓝底对比度');
    fireEvent.click(matchedBtn);

    const drawer = await screen.findByTestId('task-detail-drawer');
    expect(within(drawer).getByTestId('task-summary-tab-progress').getAttribute('aria-selected')).toBe('true');
    expect(within(drawer).getByTestId('drawer-subtask-row-sub-dark-contrast').getAttribute('data-focused-subtask')).toBe('true');
  });

  test('TaskSubtasksSection auto-clears target subtask highlight after 1800ms even after parent clears focusSubtaskId', () => {
    vi.useFakeTimers();
    try {
      const parentProj = makeTask({ id: 'proj-timer', title: '高亮定时项目', status: 'in_progress' });
      const subOne = makeTask({ id: 'sub-timer-1', parentId: 'proj-timer', title: '验证高亮自动消退', status: 'in_progress' });
      mockTasksList = [parentProj, subOne];

      render(<KanbanBoard embedded />);
      fireEvent.click(document.querySelector('[data-kanban-card="proj-timer"]') as HTMLElement);
      // Opened directly from Kanban list -> top-left back button shows `工作台`.
      expect(screen.getByTestId('task-detail-back-btn').textContent).toContain('工作台');
      fireEvent.click(screen.getByTestId('task-summary-tab-progress'));
      fireEvent.click(screen.getByText('验证高亮自动消退'));

      // Return to parent Progress tab -> row highlights immediately (even though parent clears focusSubtaskId synchronously).
      fireEvent.click(screen.getByTestId('task-detail-back-btn'));
      expect(screen.getByTestId('drawer-subtask-row-sub-timer-1').getAttribute('data-focused-subtask')).toBe('true');

      // Advance 1700ms -> still highlighted; advance past 1800ms -> highlight cleanly auto-clears!
      act(() => {
        vi.advanceTimersByTime(1700);
      });
      expect(screen.getByTestId('drawer-subtask-row-sub-timer-1').getAttribute('data-focused-subtask')).toBe('true');

      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.getByTestId('drawer-subtask-row-sub-timer-1').getAttribute('data-focused-subtask')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  test('cross-node NAV-03/04 jump to remote project preserves parent breadcrumb & sidebar parent link when drilling into a subtask', async () => {
    const remoteParent = makeTask({
      id: 'proj-remote-win',
      nodeId: 'node-win',
      title: 'Windows 远端项目',
      status: 'in_progress',
    });
    const remoteSub = makeTask({
      id: 'sub-remote-1',
      nodeId: 'node-win',
      parentId: 'proj-remote-win',
      title: '远端子任务一',
      status: 'todo',
    });
    mockTasksList = [];
    mockNodeSnapshots = { 'node-win': [remoteParent, remoteSub] };

    render(<KanbanBoard embedded />);
    act(() => {
      window.dispatchEvent(
        new CustomEvent('friday:open-workbench-detail', {
          detail: { kind: 'project', id: 'proj-remote-win', nodeId: 'node-win' },
        }),
      );
    });

    const parentDrawer = await screen.findByTestId('task-detail-drawer');
    fireEvent.click(within(parentDrawer).getByTestId('task-summary-tab-progress'));
    fireEvent.click(within(parentDrawer).getByText('远端子任务一'));

    // Both parent breadcrumb and back button to parent Progress MUST resolve via drawerSnapshot fallback!
    const subDrawer = await screen.findByTestId('task-detail-drawer');
    expect(within(subDrawer).getByTestId('task-detail-back-btn').textContent).toContain('项目进度');
    expect(within(subDrawer).getByTestId('task-detail-parent-breadcrumb').textContent).toContain('Windows 远端项目');

    // Clicking parent breadcrumb returns to remote parent Progress tab focused on `sub-remote-1`.
    fireEvent.click(within(subDrawer).getByTestId('task-detail-parent-breadcrumb'));
    expect(screen.getByTestId('task-summary-tab-progress').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('drawer-subtask-row-sub-remote-1').getAttribute('data-focused-subtask')).toBe('true');
  });
});
