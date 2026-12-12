import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import type { GroupChannelSummary, GroupMemberRecord, WorkbenchTask } from '@/shared/types';

const mockBrowseFilesystem = vi.fn();
const mockGetFiles = vi.fn();
const mockGitStatus = vi.fn();
const mockGitBranches = vi.fn();
const mockGitCheckout = vi.fn();
const mockListChannels = vi.fn();
const mockListMembers = vi.fn();
const mockListMessages = vi.fn();
const mockMarkRead = vi.fn();
const mockOpenTaskFile = vi.fn();
const mockToggleRepoDrawer = vi.fn();
const mockToggleRepoByName = vi.fn();

const SINGLE_ROOT_TASK: WorkbenchTask = {
  id: 'solo-proj',
  title: '单目录项目',
  status: 'in_progress',
  priority: 'medium',
  repos: [],
  sessions: [],
  taskDir: '/workbench/tasks/solo-proj',
  readmePath: '/workbench/tasks/solo-proj/README.md',
  createdAt: '2026-12-10T10:00:00.000Z',
  updatedAt: '2026-12-12T10:00:00.000Z',
  checklist: { done: 0, total: 0 },
  files: [],
};

const MULTI_ROOT_TASK: WorkbenchTask = {
  id: 'task-management',
  title: 'Agent 任务管理系统',
  status: 'in_progress',
  priority: 'high',
  repos: ['friday'],
  sessions: [],
  taskDir: '/workbench/tasks/task-management',
  readmePath: '/workbench/tasks/task-management/README.md',
  createdAt: '2026-12-10T10:00:00.000Z',
  updatedAt: '2026-12-12T10:00:00.000Z',
  checklist: { done: 0, total: 0 },
  files: [],
};

let mockTasksState: WorkbenchTask[] = [MULTI_ROOT_TASK, SINGLE_ROOT_TASK];
let mockActiveRepoDrawer: { name: string; path: string; nodeId?: string } | null = null;

const mockSetFocusedTask = vi.fn();
const mockUpdateTask = vi.fn();
const mockOpenRepoDrawer = vi.fn();
const mockOpenTaskSession = vi.fn();
const mockOpenSettings = vi.fn();
const STABLE_NODES = [
  { id: 'local', name: 'MacBook', displayName: 'MacBook', platform: 'darwin', isLocal: true, status: 'online' },
];
const STABLE_AVAILABLE_REPOS = [{ name: 'friday', path: '/workbench/friday', isGitRepo: true }];
const STABLE_REPO_GIT_SUMMARIES = {};
const STABLE_SNAPSHOTS_BY_NODE = {};
const STABLE_WORKSPACE_ACTIONS = {
  openTaskSession: mockOpenTaskSession,
  openTaskFile: mockOpenTaskFile,
  openSettings: mockOpenSettings,
};
const STABLE_AUTH = {
  isLoading: false,
  user: { id: 1, username: '黄皮耗子', displayName: '黄皮耗子' },
  token: 'test-token',
  needsSetup: false,
  error: null,
};
const STABLE_NODES_CTX = {
  nodes: STABLE_NODES,
  onlineNodes: STABLE_NODES,
  selfPeerId: 'local',
  isLoading: false,
  isNodeOffline: () => false,
  getNodeLabel: () => 'MacBook',
};
const getStableNodeSnapshot = () => ({
  tasks: mockTasksState,
  availableRepos: STABLE_AVAILABLE_REPOS,
  workbenchRoot: '/workbench',
  workbenchProjectId: 'proj-workbench',
  repoGitSummaries: STABLE_REPO_GIT_SUMMARIES,
  isOffline: false,
});

vi.mock('@/modules/auth', () => ({
  useAuth: () => STABLE_AUTH,
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => STABLE_NODES_CTX,
  isNodeOnline: () => true,
}));

vi.mock('@/modules/tasks', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/modules/tasks');
  return {
    ...actual,
    useTasks: () => ({
      tasks: mockTasksState,
      localFridayTask: null,
      activeNodeId: 'local',
      focusedNodeId: 'local',
      selectedTaskId: 'task-management',
      availableRepos: STABLE_AVAILABLE_REPOS,
      workbenchRoot: '/workbench',
      workbenchProjectId: 'proj-workbench',
      repoGitSummaries: STABLE_REPO_GIT_SUMMARIES,
      snapshotsByNode: STABLE_SNAPSHOTS_BY_NODE,
      getNodeSnapshot: getStableNodeSnapshot,
      setFocusedTask: mockSetFocusedTask,
      updateTask: mockUpdateTask,
      activeRepoDrawer: mockActiveRepoDrawer,
      openRepoDrawer: mockOpenRepoDrawer,
      toggleRepoDrawer: mockToggleRepoDrawer,
      toggleRepoByName: mockToggleRepoByName,
      workspaceActions: STABLE_WORKSPACE_ACTIONS,
    }),
  };
});

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => ({
    tasks: mockTasksState,
    localFridayTask: null,
    activeNodeId: 'local',
    focusedNodeId: 'local',
    selectedTaskId: 'task-management',
    availableRepos: STABLE_AVAILABLE_REPOS,
    workbenchRoot: '/workbench',
    workbenchProjectId: 'proj-workbench',
    repoGitSummaries: STABLE_REPO_GIT_SUMMARIES,
    snapshotsByNode: STABLE_SNAPSHOTS_BY_NODE,
    getNodeSnapshot: getStableNodeSnapshot,
    setFocusedTask: mockSetFocusedTask,
    updateTask: mockUpdateTask,
    activeRepoDrawer: mockActiveRepoDrawer,
    openRepoDrawer: mockOpenRepoDrawer,
    toggleRepoDrawer: mockToggleRepoDrawer,
    toggleRepoByName: mockToggleRepoByName,
    workspaceActions: STABLE_WORKSPACE_ACTIONS,
  }),
}));

vi.mock('@/modules/agents', () => ({
  useAgentsOptional: () => null,
  SidebarAgentsPanel: () => <div data-testid="mock-sidebar-agents-panel" />,
  getFreshAgentsSnapshot: () => [],
  subscribeAgentsSnapshot: () => () => undefined,
}));

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({ openFileInEditor: vi.fn() }),
}));

vi.mock('@/modules/sidebar/SidebarRepoFilesPanel', () => ({
  default: () => <div data-repo-files-panel data-testid="mock-left-floating-repo-panel" />,
}));

vi.mock('@/modules/sidebar/SidebarTaskList', () => ({
  default: () => <div data-testid="mock-sidebar-task-list" />,
}));

vi.mock('@/modules/sidebar/SidebarAgentsPanel', () => ({
  default: () => <div data-testid="mock-sidebar-agents-panel" />,
}));

const EMPTY_BUSY_SET = new Set<string>();
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => EMPTY_BUSY_SET,
}));

const EMPTY_AGENTS: unknown[] = [];
vi.mock('@/shared/api', () => ({
  getFreshAgentsSnapshot: () => EMPTY_AGENTS,
  subscribeAgentsSnapshot: () => () => undefined,
  api: {
    browseFilesystem: (...args: unknown[]) => mockBrowseFilesystem(...args),
    getFiles: (...args: unknown[]) => mockGetFiles(...args),
    agents: {
      list: vi.fn(async () => makeJsonResponse({ agents: [] })),
    },
    git: {
      status: (...args: unknown[]) => mockGitStatus(...args),
      branches: (...args: unknown[]) => mockGitBranches(...args),
      checkout: (...args: unknown[]) => mockGitCheckout(...args),
    },
    groupChat: {
      listChannels: (...args: unknown[]) => mockListChannels(...args),
      listMembers: (...args: unknown[]) => mockListMembers(...args),
      listMessages: (...args: unknown[]) => mockListMessages(...args),
      sendMessage: vi.fn(async () => makeJsonResponse({ ok: true })),
      markRead: (...args: unknown[]) => mockMarkRead(...args),
      ensureDmChannel: vi.fn(async () => makeJsonResponse({ ok: true })),
      resumeAutoWakeup: vi.fn(async () => makeJsonResponse({ ok: true })),
      wsUrl: () => null,
    },
    assets: {
      uploadImages: vi.fn(),
      image: vi.fn(),
    },
    projects: {
      list: vi.fn(async () => makeJsonResponse([])),
    },
  },
  fetchDeduplicatedGitStatus: async (
    projectId: string,
    path?: string,
    nodeId?: string,
  ) => {
    const resp = await mockGitStatus(projectId, {}, path, nodeId);
    if (!resp || !resp.ok) return null;
    return resp.json();
  },
  authenticatedFetch: vi.fn(async () => makeJsonResponse({ ok: true })),
  readApiErrorMessage: (payload: unknown) =>
    payload && typeof payload === 'object' && 'error' in payload
      ? String((payload as { error?: unknown }).error ?? '')
      : null,
  readApiJson: async (response: Response) => response.json(),
}));

vi.mock('@/shared/authToken', () => ({
  expireAuthSession: vi.fn(),
  isAuthTokenExpired: () => false,
}));

const {
  GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY,
  GroupChatProvider,
  useGroupChat,
} = await import('@/modules/group-chat/context/GroupChatContext');
const { GroupChatPanel } = await import('@/modules/group-chat/GroupChatSidebar');
const { GroupChatMembersSidebar } = await import('@/modules/group-chat/GroupChatMembersSidebar');
const { GroupChatChannelSidebar } = await import('@/modules/group-chat/GroupChatChannelSidebar');
const { resolveNodeMachineBadge } = await import('@/modules/group-chat/structuredMentions');

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const PROJECT_CHANNEL: GroupChannelSummary = {
  id: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
  kind: 'group',
  title: 'Agent 任务管理系统 · 项目群',
  projectNodeId: 'local',
  projectId: 'task-management',
  participants: [
    { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
    {
      key: 'agent:local:eng-3',
      kind: 'task',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-management',
      agentId: 'eng-3',
      label: '工程 3 号',
    },
  ],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-12T10:00:00.000Z',
  lastMessageSortKey: null,
  lastMessagePreview: null,
  lastMessageAt: null,
  lastSenderName: null,
  unreadCount: 0,
};

const SOLO_PROJECT_CHANNEL: GroupChannelSummary = {
  ...PROJECT_CHANNEL,
  id: 'project:solo-proj-uuid',
  title: '单目录项目 · 项目群',
  projectId: 'solo-proj',
};

const MAIN_GROUP_CHANNEL: GroupChannelSummary = {
  id: 'group',
  kind: 'group',
  title: '总工作群',
  participants: [],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-12T10:00:00.000Z',
  lastMessageSortKey: null,
  lastMessagePreview: null,
  lastMessageAt: null,
  lastSenderName: null,
  unreadCount: 0,
};

const SAMPLE_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'local:task-management:sess-3',
    role: 'member',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    taskStatus: 'in_progress',
    sessionId: 'sess-3',
    sessionLabel: '工程 3 号',
    mentionHandle: '工程 3 号',
    provider: 'agy',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 0,
    repos: ['friday'],
  },
];

describe('FRIDAY v3.1.0 Track 3B: right-hand Members | Files minimalist drawer', () => {
  const nowMs = Date.now();
  const recent22mIso = new Date(nowMs - 22 * 60_000).toISOString();
  const yesterdayIso = new Date(nowMs - 24 * 3_600_000).toISOString();
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    window.localStorage.clear();
    globalThis.WebSocket = class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      send() {}
      close() {
        this.readyState = 3;
      }
    } as unknown as typeof WebSocket;
    mockTasksState = [MULTI_ROOT_TASK, SINGLE_ROOT_TASK];
    mockActiveRepoDrawer = null;
    mockBrowseFilesystem.mockReset();
    mockGetFiles.mockReset();
    mockGitStatus.mockReset();
    mockGitBranches.mockReset();
    mockGitCheckout.mockReset();
    mockListChannels.mockReset();
    mockListMembers.mockReset();
    mockListMessages.mockReset();
    mockMarkRead.mockReset();
    mockOpenTaskFile.mockReset();
    mockToggleRepoDrawer.mockReset();
    mockToggleRepoByName.mockReset();

    mockBrowseFilesystem.mockImplementation(async (dirPath: string) => {
      if (dirPath === '/workbench/tasks/task-management') {
        return makeJsonResponse({
          path: dirPath,
          suggestions: [
            { name: 'README.md', path: `${dirPath}/README.md`, type: 'file', modified: yesterdayIso },
            { name: 'V310_CHAT_ACL_SPEC.md', path: `${dirPath}/V310_CHAT_ACL_SPEC.md`, type: 'file', modified: recent22mIso },
            { name: 'sandbox', path: `${dirPath}/sandbox`, type: 'directory' },
          ],
        });
      }
      if (dirPath === '/workbench/tasks/solo-proj') {
        return makeJsonResponse({
          path: dirPath,
          suggestions: [
            { name: 'notes.md', path: `${dirPath}/notes.md`, type: 'file', modified: recent22mIso },
          ],
        });
      }
      if (dirPath === '/workbench/friday') {
        return makeJsonResponse({
          path: dirPath,
          suggestions: [
            { name: 'src', path: `${dirPath}/src`, type: 'directory' },
            { name: 'package.json', path: `${dirPath}/package.json`, type: 'file', modified: yesterdayIso },
          ],
        });
      }
      return makeJsonResponse({ path: dirPath, suggestions: [] });
    });

    mockGitStatus.mockImplementation(async (_projectId: string, _opts: unknown, targetPath?: string) => {
      if (targetPath === '/workbench/friday') {
        return makeJsonResponse({
          branch: 'main',
          repositoryRoot: '/workbench/friday',
          modified: ['src/modules/group-chat/GroupChatMembersSidebar.tsx'],
          added: [],
          untracked: ['src/modules/group-chat/GroupChatProjectFilesPanel.tsx'],
          deleted: [],
        });
      }
      return makeJsonResponse({ notGitRepository: true, error: 'Not a git repository' });
    });

    mockGitBranches.mockImplementation(async () =>
      makeJsonResponse({
        localBranches: ['main', 'feat/v310'],
        remoteBranches: ['main'],
      }),
    );

    mockListChannels.mockImplementation(async () =>
      makeJsonResponse({
        channels: [MAIN_GROUP_CHANNEL, PROJECT_CHANNEL],
        totalUnreadCount: 0,
      }),
    );
    mockListMembers.mockImplementation(async () =>
      makeJsonResponse({
        members: SAMPLE_MEMBERS,
        unassignedTasks: [],
        nodes: [{ nodeId: 'local', nodeName: 'MacBook', platform: 'darwin', reachable: true, isLocal: true }],
        queriedAt: '2026-12-12T10:00:00.000Z',
      }),
    );
    mockListMessages.mockImplementation(async () =>
      makeJsonResponse({
        channelId: PROJECT_CHANNEL.id,
        messages: [],
        hasMore: false,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );
    mockMarkRead.mockImplementation(async () => makeJsonResponse({ ok: true }));
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    globalThis.WebSocket = originalWebSocket;
    vi.restoreAllMocks();
  });

  test('1. hides Files tab on non-project channels; renders frameless underline tabs and single-root plain label vs multi-root dropdown', async () => {
    // Non-project (main group): NO Files tab
    const { rerender } = render(
      <GroupChatMembersSidebar
        activeChannel={MAIN_GROUP_CHANNEL}
        members={SAMPLE_MEMBERS}
        unassignedTasks={[]}
        nodes={[]}
        isLoading={false}
        onStartDm={async () => null}
        onFocusTask={() => undefined}
        onCollapse={() => undefined}
      />,
    );
    assert.equal(screen.queryByTestId('group-chat-right-tab-files'), null);
    assert.equal(screen.queryByTestId('group-chat-files-refresh'), null);

    // Single-root project group: shows 成员 (1) | 文件, and in Files tab renders plain label without fake dropdown arrow
    rerender(
      <GroupChatMembersSidebar
        activeChannel={SOLO_PROJECT_CHANNEL}
        members={SAMPLE_MEMBERS}
        unassignedTasks={[]}
        nodes={[]}
        isLoading={false}
        onStartDm={async () => null}
        onFocusTask={() => undefined}
        onCollapse={() => undefined}
      />,
    );
    assert.equal(screen.getByTestId('project-group-members-heading').textContent, '成员 1');
    assert.ok(screen.getByTestId('group-chat-right-tab-files'));
    // Refresh icon only shows in Files tab
    assert.equal(screen.queryByTestId('group-chat-files-refresh'), null);

    fireEvent.click(screen.getByTestId('group-chat-right-tab-files'));
    await screen.findByText('notes.md');
    assert.ok(screen.getByTestId('group-chat-files-refresh'));
    assert.equal(screen.getByTestId('chat-files-root-label').textContent, '项目目录');
    assert.equal(screen.queryByTestId('chat-files-root-switcher'), null);
    // No Git strip for non-Git project dir
    assert.equal(screen.queryByTestId('chat-files-git-strip'), null);
    // No nested `tasks/solo-proj` header row
    assert.equal(screen.queryByText('tasks/solo-proj'), null);

    // Clicking manual refresh re-fetches non-Git project dir
    const callsBeforeRefresh = mockBrowseFilesystem.mock.calls.length;
    fireEvent.click(screen.getByTestId('group-chat-files-refresh'));
    await waitFor(() => {
      assert.ok(mockBrowseFilesystem.mock.calls.length > callsBeforeRefresh);
    });
  });

  test('2. project group header buttons open right Files tab & switch root directly without calling left floating drawer; search, recent/name sort, Git strip, hover quote/copy, and Esc close work', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    window.localStorage.setItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY, PROJECT_CHANNEL.id);

    render(
      <GroupChatProvider>
        <GroupChatPanel isActive />
      </GroupChatProvider>,
    );

    // Collapse right sidebar first to prove header Files icon expands it into Files tab
    await screen.findByTestId('group-chat-members-sidebar');
    fireEvent.click(screen.getByTestId('group-chat-members-sidebar-collapse'));
    assert.equal(screen.queryByTestId('group-chat-members-sidebar'), null);

    // v3.2.0: project group header must NOT render any Feishu group-sync trigger button
    assert.equal(screen.queryByTestId('feishu-sync-trigger'), null);
    assert.equal(screen.queryByText(/同步飞书/), null);
    assert.equal(screen.queryByText(/飞书已连/), null);

    // Click single topbar `⋯` button -> expands right sidebar, then click `文件` tab without touching toggleRepoDrawer
    fireEvent.click(screen.getByTestId('chat-header-more-menu-trigger'));
    const rightSidebar = await screen.findByTestId('group-chat-members-sidebar');
    fireEvent.click(within(rightSidebar).getByTestId('group-chat-right-tab-files'));
    assert.equal(rightSidebar.getAttribute('data-active-tab'), 'files');
    const projectActions = within(rightSidebar).getByTestId('task-context-quick-actions');
    assert.equal(mockToggleRepoDrawer.mock.calls.length, 0);
    assert.equal(mockToggleRepoByName.mock.calls.length, 0);

    // Default sort for 项目目录 is `最近`, placing 22m-ago spec BEFORE yesterday README.md
    await waitFor(() => {
      const rows = within(rightSidebar).getAllByTestId('chat-file-row');
      assert.equal(rows.length, 3);
      assert.equal(rows[0].getAttribute('data-file-path'), '/workbench/tasks/task-management/V310_CHAT_ACL_SPEC.md');
    });
    assert.equal(within(rightSidebar).getByTestId('chat-files-sort-recent').getAttribute('aria-pressed'), 'true');
    assert.equal(within(rightSidebar).getAllByTestId('chat-file-mtime')[0].textContent, '22m');

    // Switch sort to `名称` -> directory `sandbox` comes first, then alphabetical files
    fireEvent.click(within(rightSidebar).getByTestId('chat-files-sort-name'));
    const rowsByName = within(rightSidebar).getAllByTestId('chat-file-row');
    assert.equal(rowsByName[0].getAttribute('data-file-path'), '/workbench/tasks/task-management/sandbox');
    assert.equal(rowsByName[1].getAttribute('data-file-path'), '/workbench/tasks/task-management/README.md');

    // Live filename search filters rows in real time
    const searchInput = within(rightSidebar).getByTestId('chat-files-search-input');
    fireEvent.change(searchInput, { target: { value: 'ACL' } });
    const filteredRows = within(rightSidebar).getAllByTestId('chat-file-row');
    assert.equal(filteredRows.length, 1);
    assert.equal(filteredRows[0].getAttribute('data-file-path'), '/workbench/tasks/task-management/V310_CHAT_ACL_SPEC.md');

    // Clicking file row opens via existing openTaskFile capability
    fireEvent.click(within(filteredRows[0]).getByText('V310_CHAT_ACL_SPEC.md'));
    assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
      '/workbench/tasks/task-management/V310_CHAT_ACL_SPEC.md',
      'local',
    ]);

    // Hover action 1: Quote to chat inserts file path into composer
    fireEvent.click(within(filteredRows[0]).getByTestId('chat-file-quote-btn'));
    await waitFor(() => {
      const editor = screen.getByTestId('group-chat-tiptap-editor');
      assert.ok(editor.textContent?.includes('/workbench/tasks/task-management/V310_CHAT_ACL_SPEC.md'));
    });

    // Hover action 2: Copy path writes full path to clipboard
    fireEvent.click(within(filteredRows[0]).getByTestId('chat-file-copy-btn'));
    await waitFor(() => {
      assert.equal(writeText.mock.calls.at(-1)?.[0], '/workbench/tasks/task-management/V310_CHAT_ACL_SPEC.md');
    });

    // Click topbar repo pill `friday` -> switches root to Git repo & renders frameless Git strip
    fireEvent.click(within(projectActions).getByRole('button', { name: /friday/ }));
    assert.equal(mockToggleRepoByName.mock.calls.length, 0);
    await waitFor(() => {
      assert.equal(
        within(rightSidebar).getByTestId('chat-files-panel').getAttribute('data-active-root-path'),
        '/workbench/friday',
      );
      assert.ok(within(rightSidebar).getByTestId('chat-files-git-strip'));
    });
    assert.equal(within(rightSidebar).getByTestId('chat-files-root-switcher').textContent, 'friday');
    assert.equal(within(rightSidebar).getByTestId('chat-files-git-scope-changes').textContent, '变更(2)');

    // Switch to `变更(2)` scope
    fireEvent.click(within(rightSidebar).getByTestId('chat-files-git-scope-changes'));
    assert.ok(within(rightSidebar).getByText('GroupChatMembersSidebar.tsx'));
    assert.ok(within(rightSidebar).getByText('GroupChatProjectFilesPanel.tsx'));

    // Multi-root dropdown switches back to 项目目录
    fireEvent.click(within(rightSidebar).getByTestId('chat-files-root-switcher'));
    const rootMenu = within(rightSidebar).getByTestId('chat-files-root-menu');
    fireEvent.click(within(rootMenu).getByTestId('chat-files-root-option-project-dir'));
    await waitFor(() => {
      assert.equal(
        within(rightSidebar).getByTestId('chat-files-panel').getAttribute('data-active-root-path'),
        '/workbench/tasks/task-management',
      );
    });

    // Pressing Esc in Files tab collapses right sidebar
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      assert.equal(screen.queryByTestId('group-chat-members-sidebar'), null);
    });
  });

  test('3. Track C (P1-11, P1-12, P1-10, UX-03, UX-04): Esc respects isPanelActive, agentId matches online without sessionId, stale dir responses cannot pollute new root, missing README CTA works, and UX-03 removes navigator.platform fallback & empty projects', async () => {
    // P1-11: Esc must NOT collapse right sidebar when Dockview chat tab is inactive (`isPanelActive={false}`)
    const onCollapse = vi.fn();
    const { rerender } = render(
      <GroupChatMembersSidebar
        activeChannel={SOLO_PROJECT_CHANNEL}
        members={[{ ...SAMPLE_MEMBERS[0], agentId: 'eng-3' } as GroupMemberRecord & { agentId: string }]}
        unassignedTasks={[]}
        nodes={[]}
        isLoading={false}
        activeTab="files"
        isPanelActive={false}
        onStartDm={async () => null}
        onFocusTask={() => undefined}
        onCollapse={onCollapse}
      />,
    );
    await screen.findByText('notes.md');
    // UX-04: Solo project has no README.md -> shows frameless one-click "新建 README.md" CTA
    assert.ok(screen.getByTestId('chat-files-create-readme-btn'));

    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(onCollapse.mock.calls.length, 0);

    // Once chat tab is active again, Esc collapses cleanly
    rerender(
      <GroupChatMembersSidebar
        activeChannel={SOLO_PROJECT_CHANNEL}
        members={[{ ...SAMPLE_MEMBERS[0], agentId: 'eng-3' } as GroupMemberRecord & { agentId: string }]}
        unassignedTasks={[]}
        nodes={[]}
        isLoading={false}
        activeTab="files"
        isPanelActive
        onStartDm={async () => null}
        onFocusTask={() => undefined}
        onCollapse={onCollapse}
      />,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(onCollapse.mock.calls.length, 1);

    // P1-12: Participant with stripped `sessionId: null` matches live member by `(nodeId, agentId)` and stays online (idle)
    rerender(
      <GroupChatMembersSidebar
        activeChannel={PROJECT_CHANNEL}
        members={[{ ...SAMPLE_MEMBERS[0], agentId: 'eng-3', alive: true, busy: false } as GroupMemberRecord & { agentId: string }]}
        unassignedTasks={[]}
        nodes={[]}
        isLoading={false}
        activeTab="members"
        isPanelActive
        onStartDm={async () => null}
        onFocusTask={() => undefined}
        onCollapse={onCollapse}
      />,
    );
    const memberRow = screen.getByTestId('chat-member-row-local-task-management-sess-3');
    assert.equal(memberRow.getAttribute('data-member-status'), 'idle');

    // UX-03: resolveNodeMachineBadge NEVER falls back to browser navigator.platform (prevents Linux host mislabeled MAC)
    assert.notEqual(resolveNodeMachineBadge('local', 'friday-node-alpha', []), 'MAC');

    // UX-03: `+ 发起单聊` renders wide 400px portal dialog and excludes agentless empty projects from unassignedTasks
    cleanup();
    render(
      <GroupChatChannelSidebar
        channels={[MAIN_GROUP_CHANNEL]}
        activeChannelId="group"
        members={SAMPLE_MEMBERS}
        unassignedTasks={[
          {
            nodeId: 'local',
            nodeName: 'MacBook',
            role: 'member',
            taskId: 'empty-proj',
            taskTitle: '空项目不应出现',
            taskStatus: 'in_progress',
            mentionHandle: '空项目不应出现',
            repos: [],
          },
        ]}
        nodes={[]}
        onlineMemberCount={1}
        onSelectChannel={() => undefined}
        onStartDm={async () => null}
      />,
    );
    fireEvent.click(screen.getByTestId('chat-new-dm-button'));
    const dmDialog = screen.getByTestId('chat-new-dm-popover');
    assert.ok(dmDialog.className.includes('w-[400px]'));
    assert.ok(dmDialog.className.split(/\s+/).includes('bg-popover'));
    assert.equal(dmDialog.className.includes('/98'), false);
    assert.equal(dmDialog.textContent?.includes('空项目不应出现'), false);
    assert.ok(dmDialog.textContent?.includes('工程 3 号'));
  });

  test('4. R2-P1-1 & oversight offline polish: requestChatFilesDrawer retains selected repo & ad-hoc root after pending request clears; oversight DM never shows offline badge', async () => {
    window.localStorage.setItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY, 'group');

    function DrawerRequestTriggers() {
      const { requestChatFilesDrawer } = useGroupChat();
      return (
        <div>
          <button
            type="button"
            data-testid="trigger-project-repo-drawer"
            onClick={() =>
              requestChatFilesDrawer?.({
                channelId: PROJECT_CHANNEL.id,
                mode: 'project',
                path: '/workbench/friday',
                nodeId: 'local',
                label: 'friday',
              })
            }
          >
            open project repo
          </button>
          <button
            type="button"
            data-testid="trigger-adhoc-drawer"
            onClick={() =>
              requestChatFilesDrawer?.({
                channelId: 'group',
                mode: 'ad-hoc',
                path: '/workbench/tasks/solo-proj',
                nodeId: 'local',
                label: 'solo-proj',
              })
            }
          >
            open adhoc dir
          </button>
        </div>
      );
    }

    render(
      <GroupChatProvider>
        <DrawerRequestTriggers />
        <GroupChatPanel isActive />
      </GroupChatProvider>,
    );

    await screen.findByTestId('group-chat-members-sidebar');

    // Cross-channel project repo request: switches to PROJECT_CHANNEL and opens `/workbench/friday`
    fireEvent.click(screen.getByTestId('trigger-project-repo-drawer'));
    await waitFor(() => {
      const panel = screen.getByTestId('chat-files-panel');
      assert.equal(panel.getAttribute('data-active-root-path'), '/workbench/friday');
      assert.ok(screen.getByText('package.json'));
    });

    // Cross-channel ad-hoc directory request back to main group: keeps ad-hoc root open after pending request clears
    fireEvent.click(screen.getByTestId('trigger-adhoc-drawer'));
    await waitFor(() => {
      const sidebar = screen.getByTestId('group-chat-members-sidebar');
      assert.equal(sidebar.getAttribute('data-active-tab'), 'files');
      assert.equal(screen.getByTestId('chat-files-panel').getAttribute('data-active-root-path'), '/workbench/tasks/solo-proj');
      assert.ok(screen.getByText('notes.md'));
    });

    // Oversight (Agent <-> Agent) DM never renders offline badge even if ownerOffline is flagged
    cleanup();
    const oversightChannel: GroupChannelSummary = {
      id: 'dm:agent:local:eng-1__agent:local:eng-3',
      kind: 'dm',
      title: '工程 1 号 ↔ 工程 3 号',
      ownerOffline: true,
      participants: [
        {
          key: 'agent:local:eng-1',
          kind: 'task',
          nodeId: 'local',
          taskId: 'task-management',
          agentId: 'eng-1',
          label: '工程 1 号',
        },
        {
          key: 'agent:local:eng-3',
          kind: 'task',
          nodeId: 'local',
          taskId: 'task-management',
          agentId: 'eng-3',
          label: '工程 3 号',
        },
      ],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-12T10:00:00.000Z',
      lastMessageSortKey: '1797048000000_0000_local:0001',
      lastMessagePreview: '我们对齐一下接口',
      lastMessageAt: '2026-12-12T10:00:00.000Z',
      lastSenderName: '工程 1 号',
      unreadCount: 0,
    };
    render(
      <GroupChatChannelSidebar
        channels={[MAIN_GROUP_CHANNEL, oversightChannel]}
        activeChannelId="group"
        members={SAMPLE_MEMBERS}
        unassignedTasks={[]}
        nodes={[]}
        onlineMemberCount={1}
        onSelectChannel={() => undefined}
        onStartDm={async () => null}
      />,
    );
    fireEvent.click(screen.getByTestId('chat-oversight-toggle'));
    const oversightRow = await screen.findByTestId('chat-channel-item-dm:agent:local:eng-1__agent:local:eng-3');
    assert.equal(within(oversightRow).queryByText('离线'), null);
  });

  test('5. applies Git decorations (buildGitDecorations) to modified/untracked files and bubbled parent directories in All scope', async () => {
    mockBrowseFilesystem.mockImplementation(async (dirPath: string) => {
      if (dirPath === '/workbench/friday') {
        return makeJsonResponse({
          path: dirPath,
          suggestions: [
            { name: 'src', path: '/workbench/friday/src', type: 'directory' },
            { name: 'package.json', path: '/workbench/friday/package.json', type: 'file', modified: yesterdayIso },
          ],
        });
      }
      if (dirPath === '/workbench/friday/src') {
        return makeJsonResponse({
          path: dirPath,
          suggestions: [
            { name: 'index.ts', path: '/workbench/friday/src/index.ts', type: 'file', modified: recent22mIso },
            { name: 'newFile.ts', path: '/workbench/friday/src/newFile.ts', type: 'file', modified: recent22mIso },
          ],
        });
      }
      return makeJsonResponse({ path: dirPath, suggestions: [] });
    });

    mockGitStatus.mockImplementation(async (_projectId: string, _opts: unknown, targetPath?: string) => {
      if (targetPath === '/workbench/friday') {
        return makeJsonResponse({
          branch: 'main',
          repositoryRoot: '/workbench/friday',
          modified: ['src/index.ts'],
          added: [],
          untracked: ['src/newFile.ts'],
          deleted: [],
        });
      }
      return makeJsonResponse({ notGitRepository: true, error: 'Not a git repository' });
    });

    render(
      <GroupChatMembersSidebar
        activeChannel={PROJECT_CHANNEL}
        members={SAMPLE_MEMBERS}
        unassignedTasks={[]}
        nodes={[]}
        isLoading={false}
        activeTab="files"
        selectedFilesRootPath="/workbench/friday"
        onStartDm={async () => null}
        onFocusTask={() => undefined}
        onCollapse={() => undefined}
      />,
    );

    const srcRow = await waitFor(() => {
      const rows = screen.getAllByTestId('chat-file-row');
      const found = rows.find((el) => el.getAttribute('data-file-path') === '/workbench/friday/src');
      assert.ok(found);
      assert.equal(found.getAttribute('data-git-status'), 'M');
      return found;
    });
    // Parent directory `src` bubbles up `M` amber decoration + dot indicator
    assert.ok(within(srcRow).getByText('src').className.includes('text-amber-'));
    assert.equal(within(srcRow).getByTestId('chat-file-git-badge').textContent, '●');

    // Clean `package.json` carries no Git decoration
    const pkgRow = screen
      .getAllByTestId('chat-file-row')
      .find((el) => el.getAttribute('data-file-path') === '/workbench/friday/package.json');
    assert.ok(pkgRow);
    assert.equal(pkgRow.getAttribute('data-git-status'), null);
    assert.equal(within(pkgRow).queryByTestId('chat-file-git-badge'), null);

    // Expanding `src` colors modified file amber (`M`) and untracked file emerald (`U`)
    fireEvent.click(within(srcRow).getByText('src'));
    await waitFor(() => {
      const rows = screen.getAllByTestId('chat-file-row');
      const modifiedRow = rows.find((el) => el.getAttribute('data-file-path') === '/workbench/friday/src/index.ts');
      const untrackedRow = rows.find((el) => el.getAttribute('data-file-path') === '/workbench/friday/src/newFile.ts');
      assert.ok(modifiedRow);
      assert.ok(untrackedRow);
      assert.equal(modifiedRow.getAttribute('data-git-status'), 'M');
      assert.ok(within(modifiedRow).getByText('index.ts').className.includes('text-amber-'));
      assert.equal(within(modifiedRow).getByTestId('chat-file-git-badge').textContent, 'M');
      assert.equal(untrackedRow.getAttribute('data-git-status'), 'U');
      assert.ok(within(untrackedRow).getByText('newFile.ts').className.includes('text-emerald-'));
      assert.equal(within(untrackedRow).getByTestId('chat-file-git-badge').textContent, 'U');
    });
  });
});
