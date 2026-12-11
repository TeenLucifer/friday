import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import SidebarNodeSwitcherMenu, { formatUltraCompactNodeLabel } from '@/modules/sidebar/SidebarNodeSwitcherMenu';
import SidebarTaskList from '@/modules/sidebar/SidebarTaskList';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

const TEST_SELF_PEER_ID = 'peer-mac-local';

type MockNodesContext = {
  selfPeerId: string;
  nodes: WorkbenchNodeInfo[];
  onlineNodes: WorkbenchNodeInfo[];
  activeNodeId: string;
  activeNode: WorkbenchNodeInfo;
  setActiveNodeId: ReturnType<typeof vi.fn>;
  isLocalNodeId: (nodeId?: string | null) => boolean;
  isNodeOffline: (nodeId?: string | null) => boolean;
  isLoading: boolean;
  refreshNodes: ReturnType<typeof vi.fn>;
  getSelfPairingInfo: ReturnType<typeof vi.fn>;
  createNode: ReturnType<typeof vi.fn>;
  updateNode: ReturnType<typeof vi.fn>;
  deleteNode: ReturnType<typeof vi.fn>;
  testNode: ReturnType<typeof vi.fn>;
  getNodeLabel: (nodeId?: string | null) => string;
};

type MockTasksContext = {
  tasks: WorkbenchTask[];
  localFridayTask: WorkbenchTask | null;
  activeNodeId: string;
  focusedNodeId: string;
  availableRepos: Array<{ name: string; path: string; projectId: string | null }>;
  workbenchRoot: string;
  selectedTaskId: string | null;
  setSelectedTaskId: ReturnType<typeof vi.fn>;
  setFocusedTask: ReturnType<typeof vi.fn>;
  activeRepoDrawer: null;
  toggleRepoDrawer: ReturnType<typeof vi.fn>;
  toggleRepoByName: ReturnType<typeof vi.fn>;
  repoGitSummaries: Record<string, never>;
  isLoading: boolean;
  isActiveNodeOffline: boolean;
  error: string | null;
  refreshTasks: ReturnType<typeof vi.fn>;
  createTask: ReturnType<typeof vi.fn>;
  updateTask: ReturnType<typeof vi.fn>;
  workspaceActions: {
    openKanban: ReturnType<typeof vi.fn>;
    openTaskFile: ReturnType<typeof vi.fn>;
    openTaskSession: ReturnType<typeof vi.fn>;
    launchTaskTerminal: ReturnType<typeof vi.fn>;
  };
};

let mockNodesContext: MockNodesContext;
let mockTasksContext: MockTasksContext;

vi.mock('@/modules/nodes', () => ({
  useNodes: () => mockNodesContext,
  NodeManagerModal: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div data-testid="node-manager-modal" /> : null),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => mockTasksContext,
  TaskFormModal: () => null,
  TaskDetailDrawer: () => null,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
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

function setupContexts(options: {
  nodes: WorkbenchNodeInfo[];
  activeNodeId: string;
  tasks: WorkbenchTask[];
  localFridayTask: WorkbenchTask | null;
  isActiveNodeOffline?: boolean;
  error?: string | null;
}) {
  const activeNode = options.nodes.find((n) => n.id === options.activeNodeId) ?? options.nodes[0];
  mockNodesContext = {
    selfPeerId: TEST_SELF_PEER_ID,
    nodes: options.nodes,
    onlineNodes: options.nodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: options.activeNodeId,
    activeNode,
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === TEST_SELF_PEER_ID,
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === TEST_SELF_PEER_ID) return false;
      const matched = options.nodes.find((n) => n.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    isLoading: false,
    refreshNodes: vi.fn().mockResolvedValue(options.nodes),
    getSelfPairingInfo: vi.fn(),
    createNode: vi.fn(),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    testNode: vi.fn(),
    getNodeLabel: (nodeId?: string | null) =>
      options.nodes.find((n) => n.id === (nodeId || TEST_SELF_PEER_ID))?.displayName ?? '本机',
  };

  mockTasksContext = {
    tasks: options.tasks,
    localFridayTask: options.localFridayTask,
    activeNodeId: options.activeNodeId,
    focusedNodeId: options.activeNodeId,
    availableRepos: [],
    workbenchRoot: 'D:/workbench',
    selectedTaskId: options.tasks[0]?.id ?? null,
    setSelectedTaskId: vi.fn(),
    setFocusedTask: vi.fn(),
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {},
    isLoading: false,
    isActiveNodeOffline: Boolean(options.isActiveNodeOffline),
    error: options.error ?? null,
    refreshTasks: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
  };
}

beforeEach(() => {
  setCurrentSelfPeerId(TEST_SELF_PEER_ID);
  setupContexts({
    nodes: [{ id: TEST_SELF_PEER_ID, displayName: '本机', status: 'online', isLocal: true }],
    activeNodeId: TEST_SELF_PEER_ID,
    tasks: [],
    localFridayTask: null,
  });
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
});

test('renders machine switcher, omits legacy Friday shortcut row from project list, and routes remote tasks to their own nodeId', () => {
  const localFriday = makeTask({
    id: '_friday',
    title: '星期五',
    status: 'in_progress',
    sessions: [
      { provider: 'agy', id: 'local-friday-high', label: '星期五-high' },
      { provider: 'agy', id: 'local-friday-med', label: '星期五-medium' },
    ],
  });
  const remoteFriday = makeTask({
    id: '_friday',
    title: 'Win 星期五',
    status: 'in_progress',
    sessions: [{ provider: 'agy', id: 'remote-friday-sess', label: '星期五-high' }],
  });
  const remoteTask = makeTask({
    id: 'win-task-1',
    title: 'Windows 压测任务',
    status: 'in_progress',
    sessions: [{ provider: 'agy', id: 'win-sess-1', label: '远程压测会话' }],
  });

  setupContexts({
    nodes: [
      { id: TEST_SELF_PEER_ID, displayName: '测试用户的MacBook Air', machineName: '测试用户的MacBook Air', status: 'online', isLocal: true },
      { id: 'node-win', displayName: 'DESKTOP-TAC2FP7', remoteHostname: 'DESKTOP-TAC2FP7', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false, hasToken: true },
    ],
    activeNodeId: 'node-win',
    tasks: [remoteFriday, remoteTask],
    localFridayTask: localFriday,
  });

  render(
    <>
      <SidebarNodeSwitcherMenu />
      <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />
    </>,
  );

  // Top-bar dropdown capsule shows pixel red-white Poké Ball + ultra-compact machine label and reveals full machine list + manager on click.
  const trigger = screen.getByTestId('node-switcher-trigger');
  assert.ok(trigger.querySelector('[data-pixel-icon="pokeball"]'));
  assert.ok(trigger.textContent?.includes('Win'));
  assert.equal(screen.queryByTestId('node-switcher-menu'), null);
  fireEvent.click(trigger);

  const menu = screen.getByTestId('node-switcher-menu');
  assert.equal(menu.querySelectorAll('[data-pixel-icon="pokeball"]').length, 2);
  assert.ok(menu.textContent?.includes('测试用户的MacBook Air'));
  assert.ok(menu.textContent?.includes('DESKTOP-TAC2FP7'));
  const localMachineBtn = screen.getByRole('menuitemradio', { name: /测试用户的MacBook Air/ });
  const remoteMachineBtn = screen.getByRole('menuitemradio', { name: /DESKTOP-TAC2FP7/ });
  assert.ok(localMachineBtn.getAttribute('title')?.includes('测试用户的MacBook Air'));
  assert.ok(remoteMachineBtn.getAttribute('title')?.includes('DESKTOP-TAC2FP7'));

  fireEvent.click(screen.getByRole('menuitem', { name: /管理远程机器/ }));
  assert.ok(screen.getByTestId('node-manager-modal'));

  // Legacy Friday pinned shortcut row is removed from the project drawer (coordinators live in Team & Chat).
  assert.equal(screen.queryByTestId('sidebar-friday-row'), null);
  assert.equal(screen.queryByTestId('friday-session-pill-remote-friday-sess'), null);
  assert.equal(screen.queryByTestId('friday-session-pill-local-friday-high'), null);
  assert.equal(screen.queryByText('Win 星期五'), null);
  assert.ok(screen.getByText('Windows 压测任务'));

  // Remote project rows omit nested sessions and clicking the project focuses it on 'node-win'.
  assert.equal(screen.queryByRole('button', { name: '远程压测会话' }), null);
  fireEvent.click(screen.getByText('Windows 压测任务'));
  assert.deepEqual(mockTasksContext.setFocusedTask.mock.calls.at(-1), ['win-task-1', 'node-win']);
  assert.equal(mockTasksContext.workspaceActions.openKanban.mock.calls.length, 1);

  // Re-opening machine menu and picking Mac switches activeNodeId back to selfPeerId.
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitemradio', { name: /测试用户的MacBook Air/ }));
  assert.equal(mockNodesContext.setActiveNodeId.mock.calls.at(-1)?.[0], TEST_SELF_PEER_ID);
});

test('keeps paired offline remote machines visible in SidebarTaskList with an offline badge alongside online local machine', () => {
  setupContexts({
    nodes: [
      { id: TEST_SELF_PEER_ID, displayName: '本机', status: 'online', isLocal: true },
      { id: 'node-offline', displayName: '小新 Linux', url: 'http://10.10.24.99:3001', status: 'offline', isLocal: false, hasToken: true },
    ],
    activeNodeId: TEST_SELF_PEER_ID,
    tasks: [makeTask({ id: 'mac-active', title: '本机活跃项目', status: 'in_progress' })],
    localFridayTask: makeTask({ id: '_friday', title: '星期五', status: 'in_progress' }),
    isActiveNodeOffline: false,
    error: null,
  });

  render(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  // Paired offline remote machine remains visible in v3 local-first mirror with an explicit "离线" badge.
  assert.equal(screen.queryByTestId('sidebar-friday-row'), null);
  assert.ok(screen.getByTestId('projects-node-group-node-offline'));
  assert.ok(screen.getByText('小新 Linux'));
  assert.equal(screen.getByTestId('projects-node-offline-badge-node-offline').textContent?.trim(), '离线');
  assert.ok(screen.getByTestId(`projects-node-group-${TEST_SELF_PEER_ID}`));
  assert.ok(screen.getByText('本机活跃项目'));
});

test('rail variant renders only the centered pixel Poké Ball + status dot without M/W letter glyph', () => {
  setupContexts({
    nodes: [
      { id: TEST_SELF_PEER_ID, displayName: '测试用户的MacBook Air', machineName: '测试用户的MacBook Air', status: 'online', isLocal: true },
      { id: 'node-win', displayName: 'Win工作机', remoteHostname: 'DESKTOP-TAC2FP7', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false, hasToken: true },
    ],
    activeNodeId: TEST_SELF_PEER_ID,
    tasks: [],
    localFridayTask: null,
  });

  render(<SidebarNodeSwitcherMenu variant="rail" />);

  const trigger = screen.getByTestId('node-switcher-trigger');
  assert.ok(trigger.querySelector('[data-pixel-icon="pokeball"]'));
  assert.equal(trigger.textContent?.trim(), '');
  assert.ok(trigger.getAttribute('title')?.includes('测试用户的MacBook Air'));
  assert.equal(trigger.getAttribute('aria-label'), '切换机器：Mac');

  fireEvent.click(trigger);
  const menu = screen.getByTestId('node-switcher-menu');
  assert.equal(menu.querySelectorAll('[data-pixel-icon="pokeball"]').length, 2);
  assert.ok(menu.textContent?.includes('Win工作机'));
});

test('SidebarNodeSwitcherMenu keeps paired offline remote nodes visible with offline badge and formats platform labels symmetrically', () => {
  assert.equal(
    formatUltraCompactNodeLabel({ id: TEST_SELF_PEER_ID, displayName: '我的台式机', status: 'online', isLocal: true, platform: 'win32' }),
    'Win',
  );
  assert.equal(
    formatUltraCompactNodeLabel({ id: 'node-mac', displayName: '远端开发机', status: 'online', isLocal: false, platform: 'darwin' }),
    'Mac',
  );
  assert.equal(
    formatUltraCompactNodeLabel({ id: 'node-linux', displayName: '小新服务器', status: 'online', isLocal: false, platform: 'linux' }),
    'Linux',
  );

  setupContexts({
    nodes: [
      { id: TEST_SELF_PEER_ID, displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'node-offline', displayName: '小新 Linux', status: 'offline', isLocal: false, platform: 'linux' },
    ],
    activeNodeId: TEST_SELF_PEER_ID,
    tasks: [],
    localFridayTask: null,
  });

  render(<SidebarNodeSwitcherMenu />);
  fireEvent.click(screen.getByTestId('node-switcher-trigger'));
  const menu = screen.getByTestId('node-switcher-menu');
  assert.ok(menu.textContent?.includes('MacBook Air'));
  assert.ok(menu.textContent?.includes('Win工作机'));
  assert.ok(menu.textContent?.includes('小新 Linux'));
  assert.ok(menu.textContent?.includes('离线'));
});
