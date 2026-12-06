import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import WorkspaceTaskContextBar from '@/modules/project-workspace/WorkspaceTaskContextBar';
import type { RepoGitSummary } from '@/modules/tasks';
import type { WorkbenchTask } from '@/shared/types';

type MockTasksContext = {
  tasks: WorkbenchTask[];
  localFridayTask?: WorkbenchTask | null;
  activeNodeId?: string;
  focusedNodeId?: string;
  getNodeSnapshot?: (nodeId?: string | null) => {
    tasks: WorkbenchTask[];
    availableRepos: Array<{ name: string; path: string; projectId: string | null }>;
    workbenchRoot: string;
    workbenchProjectId: string | null;
    repoGitSummaries: Record<string, RepoGitSummary>;
    isLoading: boolean;
    error: string | null;
    isOffline: boolean;
  };
  availableRepos: Array<{ name: string; path: string; projectId: string | null }>;
  workbenchRoot: string;
  selectedTaskId: string | null;
  setSelectedTaskId: ReturnType<typeof vi.fn>;
  setFocusedTask?: ReturnType<typeof vi.fn>;
  activeRepoDrawer: { name: string; path: string; nodeId?: string } | null;
  toggleRepoDrawer: ReturnType<typeof vi.fn>;
  toggleRepoByName: ReturnType<typeof vi.fn>;
  repoGitSummaries: Record<string, RepoGitSummary>;
  updateTask: ReturnType<typeof vi.fn>;
  renameSession: ReturnType<typeof vi.fn>;
  workspaceActions: {
    openKanban: ReturnType<typeof vi.fn>;
    openTaskFile: ReturnType<typeof vi.fn>;
    openTaskSession: ReturnType<typeof vi.fn>;
    launchTaskTerminal: ReturnType<typeof vi.fn>;
    syncSessionTabTitle: ReturnType<typeof vi.fn>;
  };
};

let mockTasksContext: MockTasksContext;

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => mockTasksContext,
}));

function makeTask(overrides: Partial<WorkbenchTask> & Pick<WorkbenchTask, 'id' | 'title' | 'status'>): WorkbenchTask {
  return {
    priority: 'medium',
    repos: ['claudecodeui'],
    sessions: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: `D:/workbench/tasks/${overrides.id}`,
    readmePath: `D:/workbench/tasks/${overrides.id}/README.md`,
    files: [],
    ...overrides,
  };
}

function createContext(
  tasks: WorkbenchTask[],
  selectedTaskId: string | null = tasks[0]?.id ?? null,
  overrides: Partial<MockTasksContext> = {},
): MockTasksContext {
  return {
    tasks,
    availableRepos: [
      { name: 'claudecodeui', path: 'D:/workbench/claudecodeui', projectId: 'p1' },
      { name: 'maas-workflow', path: 'D:/workbench/maas-workflow', projectId: 'p2' },
      { name: 'fast_flux2', path: 'D:/workbench/fast_flux2', projectId: 'p3' },
    ],
    workbenchRoot: 'D:/workbench',
    selectedTaskId,
    setSelectedTaskId: vi.fn(),
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {
      claudecodeui: { branch: 'main', added: 1, modified: 2, deleted: 0, total: 3 },
    },
    updateTask: vi.fn(),
    renameSession: vi.fn(async (taskId: string, sessionId: string, label: string, provider: 'agy' | 'codex' | 'claude' | 'cursor') => ({
      ...(tasks.find((t) => t.id === taskId) ?? makeTask({ id: taskId, title: taskId, status: 'in_progress' })),
      sessions: [{ id: sessionId, provider, label }],
    })),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
      syncSessionTabTitle: vi.fn(),
    },
    ...overrides,
  };
}

beforeEach(() => {
  if (typeof window.localStorage?.clear !== 'function') {
    const store = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => { store.clear(); },
      },
    });
  } else {
    window.localStorage.clear();
  }
  mockTasksContext = createContext([]);
});

afterEach(() => {
  cleanup();
});

test('renders active normal task repos with git badge, folder and README actions', () => {
  const task = makeTask({ id: 'task-1', title: '任务管理工作台', status: 'in_progress', repos: ['claudecodeui'] });
  mockTasksContext = createContext([task], 'task-1', {
    activeRepoDrawer: { name: 'claudecodeui', path: 'D:/workbench/claudecodeui' },
  });

  render(<WorkspaceTaskContextBar />);

  assert.ok(screen.getByText('任务管理工作台'));
  const repoBtn = screen.getByRole('button', { name: /claudecodeui/ });
  assert.ok(repoBtn.textContent?.includes('3'));
  assert.ok(repoBtn.className.includes('border-primary'));

  fireEvent.click(repoBtn);
  assert.equal(mockTasksContext.toggleRepoByName.mock.calls.at(-1)?.[0], 'claudecodeui');

  fireEvent.click(screen.getByRole('button', { name: '任务目录' }));
  assert.deepEqual(mockTasksContext.toggleRepoDrawer.mock.calls.at(-1)?.[0], {
    name: 'tasks/task-1',
    path: 'D:/workbench/tasks/task-1',
  });

  fireEvent.click(screen.getByRole('button', { name: 'AGENTS.md' }));
  assert.equal(mockTasksContext.workspaceActions.openTaskFile.mock.calls.at(-1)?.[0], 'D:/workbench/tasks/task-1/AGENTS.md');

  fireEvent.click(screen.getByRole('button', { name: 'README' }));
  assert.equal(mockTasksContext.workspaceActions.openTaskFile.mock.calls.at(-1)?.[0], 'D:/workbench/tasks/task-1/README.md');
});

test('renders parent/subtask breadcrumb, inherits and deduplicates parent repos, and switches back to parent on click', () => {
  const parent = makeTask({
    id: 'parent-1',
    title: '全景图美化优化',
    status: 'in_progress',
    repos: ['maas-workflow', 'fast_flux2'],
  });
  const emptyRepoSub = makeTask({
    id: 'sub-empty-repo',
    title: '压测子任务',
    status: 'in_progress',
    parentId: 'parent-1',
    repos: [],
  });
  const extraRepoSub = makeTask({
    id: 'sub-extra-repo',
    title: '联合调优子任务',
    status: 'in_progress',
    parentId: 'parent-1',
    repos: ['claudecodeui', 'maas-workflow'],
  });

  mockTasksContext = createContext([parent, emptyRepoSub, extraRepoSub], 'sub-empty-repo');
  const { rerender } = render(<WorkspaceTaskContextBar />);

  // Breadcrumb renders parent button + subtask title.
  const parentCrumb = screen.getByRole('button', { name: '全景图美化优化' });
  assert.ok(screen.getByText('压测子任务'));
  // Empty subtask repos inherit parent repos automatically.
  assert.ok(screen.getByRole('button', { name: /maas-workflow/ }));
  assert.ok(screen.getByRole('button', { name: /fast_flux2/ }));

  fireEvent.click(parentCrumb);
  assert.equal(mockTasksContext.setSelectedTaskId.mock.calls.at(-1)?.[0], 'parent-1');

  // Subtask with own repos merges and deduplicates with parent repos.
  mockTasksContext = createContext([parent, emptyRepoSub, extraRepoSub], 'sub-extra-repo');
  rerender(<WorkspaceTaskContextBar />);
  assert.equal(screen.getAllByRole('button', { name: /maas-workflow/ }).length, 1);
  assert.ok(screen.getByRole('button', { name: /claudecodeui/ }));
  assert.ok(screen.getByRole('button', { name: /fast_flux2/ }));
});

test('renders _friday dedicated AGENTS.md and memory shortcuts without README', () => {
  const friday = makeTask({ id: '_friday', title: '星期五', status: 'in_progress', repos: [] });
  mockTasksContext = createContext([friday], '_friday');

  render(<WorkspaceTaskContextBar />);

  assert.ok(screen.getByText('星期五'));
  assert.equal(screen.queryByRole('button', { name: 'README' }), null);

  fireEvent.click(screen.getByRole('button', { name: 'AGENTS.md' }));
  assert.equal(mockTasksContext.workspaceActions.openTaskFile.mock.calls.at(-1)?.[0], 'D:/workbench/tasks/_friday/AGENTS.md');

  fireEvent.click(screen.getByRole('button', { name: 'memory' }));
  assert.equal(mockTasksContext.workspaceActions.openTaskFile.mock.calls.at(-1)?.[0], 'D:/workbench/tasks/_friday/memory.md');
});

test('places + folder button on the far left, binds arbitrary folders via FolderBrowserModal, and removes pills via hover X', async () => {
  const fetchRequests: string[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    fetchRequests.push(url);
    return new Response(
      JSON.stringify({
        path: 'D:/external',
        suggestions: [
          { name: 'demo-app', path: 'D:/external/demo-app', type: 'directory' },
          { name: 'claudecodeui', path: 'D:/workbench/claudecodeui', type: 'directory' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });

  try {
    const task = makeTask({
      id: 'task-1',
      title: '任务管理工作台',
      status: 'in_progress',
      repos: ['claudecodeui', '/Users/alice/projects/custom-lib'],
    });
    mockTasksContext = createContext([task], 'task-1', {
      activeRepoDrawer: { name: 'custom-lib', path: '/Users/alice/projects/custom-lib' },
    });

    render(<WorkspaceTaskContextBar />);

    const addBtn = screen.getByRole('button', { name: '关联目录' });
    const firstRepoBtn = screen.getByRole('button', { name: /claudecodeui/ });
    // `+` button is pinned to the far left, before all linked repo pills.
    assert.ok(
      Boolean(addBtn.compareDocumentPosition(firstRepoBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
      'expected `+` 关联目录 button to appear before linked directory pills',
    );

    // Arbitrary absolute path renders basename label, full path tooltip, and active border highlight.
    const customRepoBtn = screen.getByRole('button', { name: /custom-lib/ });
    assert.ok(customRepoBtn.getAttribute('title')?.includes('/Users/alice/projects/custom-lib'));
    assert.ok(customRepoBtn.className.includes('border-primary'));

    // Clicking `+` opens FolderBrowserModal initialized to workbenchRoot on the task's node.
    fireEvent.click(addBtn);
    const dialog = await screen.findByRole('dialog', { name: '选择关联目录' });
    await waitFor(() => {
      assert.ok(within(dialog).getByText('demo-app'));
    });
    assert.ok(fetchRequests.some((url) => url.includes('/api/file-tree/browse-filesystem?path=D%3A%2Fworkbench')));

    // Selecting an arbitrary folder outside workbench appends its full absolute path.
    const demoRow = within(dialog).getByText('demo-app').closest('div')!;
    fireEvent.click(within(demoRow).getByRole('button', { name: /Select|folderBrowser\.select/i }));
    assert.deepEqual(mockTasksContext.updateTask.mock.calls.at(-1), [
      'task-1',
      { repos: ['claudecodeui', '/Users/alice/projects/custom-lib', 'D:/external/demo-app'] },
    ]);
    assert.equal(Boolean(screen.queryByRole('dialog', { name: '选择关联目录' })), false);

    // Re-opening and picking an already-linked directory deduplicates cleanly without calling updateTask.
    const callsBeforeDedup = mockTasksContext.updateTask.mock.calls.length;
    fireEvent.click(addBtn);
    const dialogAgain = await screen.findByRole('dialog', { name: '选择关联目录' });
    await waitFor(() => {
      assert.ok(within(dialogAgain).getByText('claudecodeui'));
    });
    const dupRow = within(dialogAgain).getByText('claudecodeui').closest('div')!;
    fireEvent.click(within(dupRow).getByRole('button', { name: /Select|folderBrowser\.select/i }));
    assert.equal(mockTasksContext.updateTask.mock.calls.length, callsBeforeDedup);

    // Clicking hover `×` removes the repo without triggering toggleRepoByName.
    const toggleCallsBefore = mockTasksContext.toggleRepoByName.mock.calls.length;
    fireEvent.click(screen.getByTestId('task-repo-remove-claudecodeui'));
    assert.equal(mockTasksContext.toggleRepoByName.mock.calls.length, toggleCallsBefore);
    assert.deepEqual(mockTasksContext.updateTask.mock.calls.at(-1), [
      'task-1',
      { repos: ['/Users/alice/projects/custom-lib'] },
    ]);

    // Task working folder button is clearly labeled "任务目录".
    const taskDirBtn = screen.getByRole('button', { name: '任务目录' });
    assert.ok(taskDirBtn.getAttribute('title')?.includes('打开任务工作目录'));
  } finally {
    fetchSpy.mockRestore();
  }
});

test('collapses and expands cleanly while persisting state in localStorage', () => {
  const task = makeTask({ id: 'task-1', title: '任务管理工作台', status: 'in_progress', repos: ['claudecodeui'] });
  mockTasksContext = createContext([task], 'task-1');

  render(<WorkspaceTaskContextBar />);

  fireEvent.click(screen.getByRole('button', { name: '收起任务上下文条' }));
  assert.equal(window.localStorage.getItem('cloudcli.workspaceTaskContextBar.collapsed'), '1');
  assert.equal(screen.queryByRole('button', { name: 'README' }), null);

  fireEvent.click(screen.getByRole('button', { name: '展开任务上下文条' }));
  assert.equal(window.localStorage.getItem('cloudcli.workspaceTaskContextBar.collapsed'), '0');
  assert.ok(screen.getByRole('button', { name: 'README' }));
});

test('renders independent task context bars for explicit taskId/nodeId props without cross-talk and hides when taskId is null', async () => {
  const localTask = makeTask({
    id: 'task-mac',
    title: 'Mac 前端任务',
    status: 'in_progress',
    repos: ['claudecodeui'],
    taskDir: '/Users/wangjintao/workbench/tasks/task-mac',
    readmePath: '/Users/wangjintao/workbench/tasks/task-mac/README.md',
  });
  const remoteTask = makeTask({
    id: 'task-win',
    title: 'Win 训练任务',
    status: 'in_progress',
    repos: ['fast_flux2'],
    taskDir: 'D:/workbench/tasks/task-win',
    readmePath: 'D:/workbench/tasks/task-win/README.md',
  });

  mockTasksContext = createContext([localTask], 'task-mac', {
    activeNodeId: 'local',
    focusedNodeId: 'local',
    getNodeSnapshot: (nodeId?: string | null) => {
      if (nodeId === 'node-win') {
        return {
          tasks: [remoteTask],
          availableRepos: [{ name: 'fast_flux2', path: 'D:/workbench/fast_flux2', projectId: 'p-win' }],
          workbenchRoot: 'D:/workbench',
          workbenchProjectId: 'win-wb',
          repoGitSummaries: {
            fast_flux2: { branch: 'dev', added: 2, modified: 5, deleted: 0, total: 7 },
          } as Record<string, RepoGitSummary>,
          isLoading: false,
          error: null,
          isOffline: false,
        };
      }
      return {
        tasks: [localTask],
        availableRepos: [{ name: 'claudecodeui', path: '/Users/wangjintao/workbench/claudecodeui', projectId: 'p-mac' }],
        workbenchRoot: '/Users/wangjintao/workbench',
        workbenchProjectId: 'mac-wb',
        repoGitSummaries: {
          claudecodeui: { branch: 'main', added: 1, modified: 1, deleted: 0, total: 2 },
        } as Record<string, RepoGitSummary>,
        isLoading: false,
        error: null,
        isOffline: false,
      };
    },
  });

  render(
    <div>
      <div data-testid="pane-mac">
        <WorkspaceTaskContextBar taskId="task-mac" nodeId="local" />
      </div>
      <div data-testid="pane-win">
        <WorkspaceTaskContextBar taskId="task-win" nodeId="node-win" />
      </div>
      <div data-testid="pane-plain">
        <WorkspaceTaskContextBar taskId={null} nodeId="local" />
      </div>
    </div>,
  );

  const macPane = screen.getByTestId('pane-mac');
  const winPane = screen.getByTestId('pane-win');
  const plainPane = screen.getByTestId('pane-plain');

  assert.equal(within(plainPane).queryByTestId('workspace-task-context-bar'), null);

  assert.ok(within(macPane).getByText('Mac 前端任务'));
  assert.ok(within(macPane).getByRole('button', { name: /claudecodeui/ }).textContent?.includes('2'));
  assert.equal(within(macPane).queryByText('Win 训练任务'), null);

  assert.ok(within(winPane).getByText('Win 训练任务'));
  assert.ok(within(winPane).getByRole('button', { name: /fast_flux2/ }).textContent?.includes('7'));
  assert.equal(within(winPane).queryByText('Mac 前端任务'), null);

  fireEvent.click(within(winPane).getByRole('button', { name: 'AGENTS.md' }));
  assert.deepEqual(mockTasksContext.workspaceActions.openTaskFile.mock.calls.at(-1), [
    'D:/workbench/tasks/task-win/AGENTS.md',
    'node-win',
  ]);

  // Remote node `+` 关联目录 opens FolderBrowserModal proxying through node-win with D:/workbench as initialPath.
  const remoteBrowseUrls: string[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    remoteBrowseUrls.push(url);
    return new Response(
      JSON.stringify({
        path: 'D:/workbench',
        suggestions: [{ name: 'win-extra', path: 'D:/code/win-extra', type: 'directory' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  try {
    fireEvent.click(within(winPane).getByRole('button', { name: '关联目录' }));
    const remoteDialog = await screen.findByRole('dialog', { name: '选择关联目录' });
    await waitFor(() => {
      assert.ok(within(remoteDialog).getByText('win-extra'));
    });
    assert.ok(
      remoteBrowseUrls.some((url) => url.includes('/api/nodes/node-win/proxy/api/file-tree/browse-filesystem?path=D%3A%2Fworkbench')),
    );
    const extraRow = within(remoteDialog).getByText('win-extra').closest('div')!;
    fireEvent.click(within(extraRow).getByRole('button', { name: /Select|folderBrowser\.select/i }));
    assert.deepEqual(mockTasksContext.updateTask.mock.calls.at(-1), [
      'task-win',
      { repos: ['fast_flux2', 'D:/code/win-extra'] },
      'node-win',
    ]);
  } finally {
    fetchSpy.mockRestore();
  }
});

test('supports breadcrumb inline session renaming with IME protection and uses unified neutral/indigo styling for _friday', async () => {
  const friday = makeTask({
    id: '_friday',
    title: '星期五',
    status: 'in_progress',
    repos: [],
    sessions: [{ provider: 'agy', id: 'f-high', label: 'high' }],
  });
  mockTasksContext = createContext([friday], '_friday', { localFridayTask: friday });

  render(<WorkspaceTaskContextBar taskId="_friday" nodeId="local" sessionId="f-high" sessionProvider="agy" />);

  // 1. Unified neutral/indigo bar styling for _friday (no legacy warm amber/red gradient).
  const bar = screen.getByTestId('workspace-task-context-bar');
  assert.equal(bar.className.includes('bg-gradient-to-r'), false);
  assert.equal(bar.className.includes('amber-500'), false);

  // 2. Breadcrumb `/ high` trigger enters inline edit mode; Escape cancels cleanly.
  const trigger = screen.getByTestId('context-bar-session-rename-trigger');
  assert.equal(trigger.textContent, 'high');
  fireEvent.click(trigger);

  const input = screen.getByTestId('context-bar-session-rename-input') as HTMLInputElement;
  assert.equal(input.value, 'high');
  fireEvent.change(input, { target: { value: '临时取消' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  assert.equal(screen.queryByTestId('context-bar-session-rename-input'), null);
  assert.equal(mockTasksContext.renameSession.mock.calls.length, 0);

  // 3. IME composition Enter does not commit early; real Enter calls renameSession + syncSessionTabTitle.
  fireEvent.click(screen.getByTestId('context-bar-session-rename-trigger'));
  const editInput = screen.getByTestId('context-bar-session-rename-input') as HTMLInputElement;
  fireEvent.compositionStart(editInput);
  fireEvent.change(editInput, { target: { value: '高配统筹' } });
  fireEvent.keyDown(editInput, { key: 'Enter', keyCode: 229 });
  assert.equal(mockTasksContext.renameSession.mock.calls.length, 0);

  fireEvent.compositionEnd(editInput);
  fireEvent.keyDown(editInput, { key: 'Enter' });

  await waitFor(() => {
    assert.equal(mockTasksContext.renameSession.mock.calls.length, 1);
  });
  assert.deepEqual(mockTasksContext.renameSession.mock.calls[0], ['_friday', 'f-high', '高配统筹', 'agy', 'local']);
  assert.deepEqual(mockTasksContext.workspaceActions.syncSessionTabTitle.mock.calls[0], [{
    sessionId: 'f-high',
    title: '高配统筹',
    provider: 'agy',
    nodeId: 'local',
  }]);
});

test('renders restrained stop-background-process button when onStopProcess is provided', () => {
  const onStopProcess = vi.fn();
  const task = makeTask({ id: 'task-1', title: '任务管理工作台', status: 'in_progress', repos: ['claudecodeui'] });
  mockTasksContext = createContext([task], 'task-1');

  render(<WorkspaceTaskContextBar taskId="task-1" nodeId="local" onStopProcess={onStopProcess} />);

  const stopBtn = screen.getByTestId('context-bar-stop-process-button');
  assert.equal(stopBtn.getAttribute('title'), '停止后台 CLI 进程并关闭');
  fireEvent.click(stopBtn);
  assert.equal(onStopProcess.mock.calls.length, 1);
});
