import assert from 'node:assert/strict';

import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { AgentRecord, ProjectMemberRecord } from '@/modules/agents/types';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import { FridaySelect } from '@/shared/ui';

const mockAgentsList = vi.fn();
const mockAgentsCreate = vi.fn();
const mockAgentsUpdate = vi.fn();
const mockAgentsResetSession = vi.fn();
const mockAgentsDelete = vi.fn();
const mockAgentsAvailableProviders = vi.fn();
const mockProvidersAvailable = vi.fn();
const mockAuthenticatedFetch = vi.fn();
const mockTaskListMembers = vi.fn();
const mockTaskAddMember = vi.fn();
const mockTaskRemoveMember = vi.fn();
const mockTaskClose = vi.fn();

const mockOpenTaskSession = vi.fn();
const mockLaunchTaskTerminal = vi.fn();
const mockOpenTaskFile = vi.fn();
const mockOpenRepoDrawer = vi.fn();
const mockOpenKanban = vi.fn();
const mockSetFocusedTask = vi.fn();
const mockStartDmChannel = vi.fn();

const mockDetailDrawerProps = vi.fn();
const mockTemplatesModalProps = vi.fn();

let mockBusySessionIds = new Set<string>();
const DEFAULT_MOCK_NODES = [
  { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' as const, platform: 'darwin' },
  { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online' as const, platform: 'win32' },
];
let mockNodesState: Array<{
  id: string;
  displayName: string;
  isLocal: boolean;
  status: 'online' | 'offline';
  platform: string;
}> = [...DEFAULT_MOCK_NODES];

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    user: { id: 'u1', username: 'boss' },
    token: 'tok',
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => mockBusySessionIds,
  useBusySessionIdSetOptional: () => mockBusySessionIds,
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const wrappedFetch = (...args: unknown[]) => mockAuthenticatedFetch(...args);
  const proxiedApi = createApi(wrappedFetch);
  const proxiedAgents = proxiedApi.agents as Record<string, unknown>;
  const proxiedTasks = proxiedApi.tasks as Record<string, unknown>;
  return {
    ...actual,
    authenticatedFetch: wrappedFetch,
    api: {
      ...proxiedApi,
      agents: {
        ...proxiedAgents,
        list: (...args: unknown[]) => mockAgentsList(...args),
        get: vi.fn(),
        create: (...args: unknown[]) => mockAgentsCreate(...args),
        update: (...args: unknown[]) => mockAgentsUpdate(...args),
        resetSession: (...args: unknown[]) => mockAgentsResetSession(...args),
        delete: (...args: unknown[]) => mockAgentsDelete(...args),
        availableProviders: (...args: unknown[]) => mockAgentsAvailableProviders(...args),
        remove: vi.fn(),
      },
      providers: {
        available: (...args: unknown[]) => mockProvidersAvailable(...args),
      },
      tasks: {
        ...proxiedTasks,
        listMembers: (...args: unknown[]) => mockTaskListMembers(...args),
        addMember: (...args: unknown[]) => mockTaskAddMember(...args),
        removeMember: (...args: unknown[]) => mockTaskRemoveMember(...args),
        close: (...args: unknown[]) => mockTaskClose(...args),
      },
    },
  };
});

vi.mock('@/modules/agents/AgentDetailDrawer', () => ({
  default: (props: Record<string, unknown>) => {
    mockDetailDrawerProps(props);
    if (!props.open) return null;
    const agent = props.agent as AgentRecord | null;
    return (
      <div data-testid="mock-agent-detail-drawer" data-agent-id={agent?.id ?? ''}>
        {agent?.name ?? ''}
        {agent && typeof props.onOpenTerminal === 'function' && (
          <button
            type="button"
            data-testid="mock-drawer-terminal-btn"
            onClick={() => (props.onOpenTerminal as (target: AgentRecord) => void)(agent)}
          >
            终端
          </button>
        )}
        {agent && typeof props.onOpenDm === 'function' && (
          <button
            type="button"
            data-testid="mock-drawer-dm-btn"
            onClick={() => (props.onOpenDm as (target: AgentRecord) => void)(agent)}
          >
            单聊
          </button>
        )}
        {agent && typeof props.onOpenFile === 'function' && (
          <>
            <button
              type="button"
              data-testid="mock-drawer-agents-md-btn"
              onClick={() => (props.onOpenFile as (target: AgentRecord, filename: string) => void)(agent, 'AGENTS.md')}
            >
              AGENTS.md
            </button>
            <button
              type="button"
              data-testid="mock-drawer-memory-md-btn"
              onClick={() => (props.onOpenFile as (target: AgentRecord, filename: string) => void)(agent, 'memory.md')}
            >
              memory.md
            </button>
          </>
        )}
        {agent && typeof props.onOpenWorkspace === 'function' && (
          <button
            type="button"
            data-testid="mock-drawer-workspace-btn"
            onClick={() => (props.onOpenWorkspace as (target: AgentRecord) => void)(agent)}
          >
            目录
          </button>
        )}
        {agent && typeof props.onEditAgent === 'function' && (
          <button
            type="button"
            data-testid="mock-drawer-edit-btn"
            onClick={() => (props.onEditAgent as (target: AgentRecord) => void)(agent)}
          >
            编辑
          </button>
        )}
        {typeof props.onClose === 'function' && (
          <button
            type="button"
            data-testid="mock-drawer-close-btn"
            onClick={() => (props.onClose as () => void)()}
          >
            返回
          </button>
        )}
      </div>
    );
  },
}));

vi.mock('@/modules/agents/AgentTemplatesModal', () => ({
  default: (props: Record<string, unknown>) => {
    mockTemplatesModalProps(props);
    if (!props.open) return null;
    return (
      <div
        data-testid="mock-agent-templates-modal"
        data-initial-tab={String(props.initialTab ?? '')}
        data-initial-role={String(props.initialRoleName ?? '')}
        data-initial-creating-role={String(Boolean(props.initialCreatingRole))}
      />
    );
  },
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockNodesState,
    onlineNodes: mockNodesState.filter((node) => node.isLocal || node.status === 'online'),
    activeNodeId: 'local',
    activeNode: mockNodesState[0],
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
  NodeManagerModal: () => null,
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [
      {
        id: 'proj-alpha',
        title: 'FRIDAY 2.0 升级',
        status: 'in_progress',
        priority: 'high',
        repos: ['claudecodeui'],
        sessions: [],
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
        checklist: { done: 0, total: 0 },
        taskDir: '/Users/dev/workbench/tasks/proj-alpha',
        readmePath: '/Users/dev/workbench/tasks/proj-alpha/README.md',
        files: [],
      },
    ],
    localFridayTask: null,
    activeNodeId: 'local',
    focusedNodeId: 'local',
    availableRepos: [{ name: 'claudecodeui', path: '/Users/dev/workbench/claudecodeui', projectId: 'p1' }],
    workbenchRoot: '/Users/dev/workbench',
    workbenchProjectId: 'p1',
    selectedTaskId: 'proj-alpha',
    setSelectedTaskId: vi.fn(),
    setFocusedTask: mockSetFocusedTask,
    getNodeSnapshot: vi.fn(),
    activeRepoDrawer: null,
    openRepoDrawer: mockOpenRepoDrawer,
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {},
    isLoading: false,
    isLoadingArchived: false,
    includeArchived: false,
    isActiveNodeOffline: false,
    error: null,
    refreshTasks: vi.fn(),
    loadArchivedTasks: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(),
    renameSession: vi.fn(),
    workspaceActions: {
      openKanban: mockOpenKanban,
      openNewTerminal: vi.fn(),
      openTaskFile: mockOpenTaskFile,
      openTaskSession: mockOpenTaskSession,
      launchTaskTerminal: mockLaunchTaskTerminal,
    },
    registerWorkspaceActions: vi.fn(() => () => undefined),
  }),
  TaskFormModal: () => null,
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    PokemonAvatarPickerModal: (props: {
      open: boolean;
      mode: string;
      defaultBaseFormOnly?: boolean;
      hideRandom?: boolean;
      currentPokemonId?: number | null;
      onSelectPokemon?: (id: number) => void | Promise<void>;
      onClose: () => void;
    }) => {
      if (!props.open) return null;
      return (
        <div
          data-testid="mock-pokemon-avatar-picker"
          data-mode={props.mode}
          data-base-form-only={String(Boolean(props.defaultBaseFormOnly))}
          data-hide-random={String(Boolean(props.hideRandom))}
          data-current-pokemon-id={String(props.currentPokemonId ?? '')}
        >
          <button
            type="button"
            data-testid="mock-picker-select-squirtle"
            onClick={() => void props.onSelectPokemon?.(7)}
          >
            选择杰尼龟
          </button>
          <button
            type="button"
            data-testid="mock-picker-select-eevee"
            onClick={() => void props.onSelectPokemon?.(133)}
          >
            选择伊布
          </button>
          <button type="button" onClick={props.onClose}>
            关闭
          </button>
        </div>
      );
    },
    useGroupChatOptional: () => ({
      isOpen: false,
      channels: [],
      activeChannelId: 'group',
      members: [],
      unassignedTasks: [],
      totalUnreadCount: 0,
      startDmChannel: mockStartDmChannel,
      openGroupChat: vi.fn(),
    }),
  };
});

const {
  AgentsProvider,
  AgentCreateModal,
  AgentEditModal,
  ProjectMembersPopover,
  SidebarAgentsPanel,
  TeamBoard,
  useAgents,
} = await import('@/modules/agents');

const SAMPLE_TEMPLATES_RESPONSE = {
  globalTemplate: {
    id: 'global',
    kind: 'global' as const,
    roleName: '__global__',
    content: '## 通用团队规范\n严格区分讨论与执行，不擅自 commit。',
    sortOrder: 0,
  },
  roleTemplates: [
    {
      id: 'tpl-ctrl',
      kind: 'role' as const,
      roleName: '总控',
      content: '## 总控职能规范\n负责跨机并行调度与项目统筹。',
      sortOrder: 1,
      agentCount: 1,
    },
    {
      id: 'tpl-eng',
      kind: 'role' as const,
      roleName: '工程全栈',
      content: '## 工程全栈职能规范\n遵循 React + TypeScript + Node 工程规范。',
      sortOrder: 2,
      agentCount: 1,
    },
    {
      id: 'tpl-algo',
      kind: 'role' as const,
      roleName: '算法全栈',
      content: '## 算法全栈职能规范\n复现指标前先记录基线与实验配置。',
      sortOrder: 3,
      agentCount: 1,
    },
    {
      id: 'tpl-qa',
      kind: 'role' as const,
      roleName: '项目验收',
      content: '## 项目验收职能规范\n按验收标准完成端到端回归测试。',
      sortOrder: 4,
      agentCount: 0,
    },
  ],
};

const SAMPLE_AGENTS: AgentRecord[] = [
  {
    id: '_friday',
    nodeId: 'local',
    nodeName: 'MacBook',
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
    alive: true,
    busy: false,
    ptyState: 'idle',
    projects: [
      {
        projectId: 'proj-alpha',
        projectNodeId: 'local',
        projectTitle: 'FRIDAY 2.0 升级',
        projectStatus: 'in_progress',
        memberRole: 'pm',
        joinedAt: '2026-12-05T00:00:00.000Z',
      },
    ],
  },
  {
    id: 'agent-fe',
    nodeId: 'local',
    nodeName: 'MacBook',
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
    alive: true,
    busy: false,
    ptyState: 'idle',
    projects: [
      {
        projectId: 'proj-alpha',
        projectNodeId: 'local',
        projectTitle: 'FRIDAY 2.0 升级',
        projectStatus: 'in_progress',
        memberRole: 'member',
        joinedAt: '2026-12-05T00:00:00.000Z',
      },
    ],
  },
  {
    id: 'agent-gpu',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '训练专家',
    role: '算法全栈',
    provider: 'codex',
    sessionId: null,
    avatarPokemonId: 149,
    workspaceDir: 'D:\\workbench\\agents\\agent-gpu',
    launchCwd: 'D:\\workbench\\agents\\agent-gpu',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    alive: false,
    busy: false,
    ptyState: 'exited',
    projects: [],
  },
];

beforeEach(() => {
  setCurrentSelfPeerId('local');
  try {
    window.localStorage?.removeItem?.('friday.v3.sidebar.agentNodeExpanded');
  } catch {
    // Ignore environments without localStorage.
  }
  mockBusySessionIds = new Set();
  mockNodesState = [...DEFAULT_MOCK_NODES];
  mockAgentsList.mockReset();
  mockAgentsCreate.mockReset();
  mockAgentsUpdate.mockReset();
  mockAgentsResetSession.mockReset();
  mockAgentsDelete.mockReset();
  mockAgentsAvailableProviders.mockReset();
  mockAgentsAvailableProviders.mockImplementation(async (nodeId?: string) =>
    makeJsonResponse({
      nodeId: nodeId || 'local',
      defaultProvider: 'agy',
      providers: [
        { id: 'agy', label: 'AGY', installed: true, supported: true },
        { id: 'codex', label: 'Codex', installed: true, supported: true },
        { id: 'claude', label: 'Claude Code', installed: true, supported: true },
      ],
    }),
  );
  mockAuthenticatedFetch.mockReset();
  mockAuthenticatedFetch.mockImplementation(async () => makeJsonResponse(SAMPLE_TEMPLATES_RESPONSE));
  mockTaskListMembers.mockReset();
  mockTaskAddMember.mockReset();
  mockTaskRemoveMember.mockReset();
  mockTaskClose.mockReset();
  mockOpenTaskSession.mockReset();
  mockLaunchTaskTerminal.mockReset();
  mockOpenTaskFile.mockReset();
  mockOpenRepoDrawer.mockReset();
  mockOpenKanban.mockReset();
  mockSetFocusedTask.mockReset();
  mockStartDmChannel.mockReset();
  mockDetailDrawerProps.mockReset();
  mockTemplatesModalProps.mockReset();
});

afterEach(() => {
  cleanup();
});

test('AgentsProvider tolerates 404 gracefully before backend restarts without throwing', async () => {
  mockAgentsList.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

  function Probe() {
    const { agents, isLoading } = useAgents();
    return <div data-testid="probe">{isLoading ? 'loading' : `count:${agents.length}`}</div>;
  }

  render(
    <AgentsProvider>
      <Probe />
    </AgentsProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId('probe').textContent, 'count:0');
  });
});

test('SidebarAgentsPanel groups agents by machine department then fixed roles, omits inline role rename, overlays live busy status, and wires quick actions', async () => {
  mockBusySessionIds = new Set(['sess-fe']);
  mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: SAMPLE_AGENTS }));

  render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );

  await screen.findByTestId('agent-row-_friday');

  // First level groups by machine node department (local Mac first, remote Win second).
  const depts = screen.getAllByTestId(/^agents-dept-(?!toggle-)/);
  assert.deepEqual(
    depts.map((el) => el.getAttribute('data-testid')),
    ['agents-dept-local', 'agents-dept-node-win'],
  );

  // Inside local department, roles appear in canonical order: 总控 -> 工程全栈.
  const localRoles = within(screen.getByTestId('agents-dept-local')).getAllByTestId(/^agents-role-group-/);
  assert.deepEqual(
    localRoles.map((el) => el.getAttribute('data-role-name')),
    ['总控', '工程全栈'],
  );
  // Inline role rename buttons must NOT exist on fixed role headers.
  assert.equal(screen.queryByTestId('agents-role-rename-工程全栈'), null);
  assert.equal(screen.queryByTestId('agents-role-rename-总控'), null);

  // Live status overlay: sess-fe is in busySessionIds -> busy! _friday -> idle; agent-gpu -> offline.
  assert.equal(screen.getByTestId('agent-row-agent-fe').getAttribute('data-agent-status'), 'busy');
  assert.equal(screen.getByTestId('agent-row-_friday').getAttribute('data-agent-status'), 'idle');
  assert.equal(screen.getByTestId('agent-row-agent-gpu').getAttribute('data-agent-status'), 'offline');

  // Department headers can collapse and re-expand cleanly.
  const winDeptToggle = screen.getByTestId('agents-dept-toggle-node-win');
  assert.equal(winDeptToggle.getAttribute('aria-expanded'), 'true');
  fireEvent.click(winDeptToggle);
  assert.equal(winDeptToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByTestId('agent-row-agent-gpu'), null);
  fireEvent.click(winDeptToggle);
  assert.ok(screen.getByTestId('agent-row-agent-gpu'));

  // Project tags are omitted from compact single-line agent rows (bound projects stay in hover tooltip).
  assert.equal(screen.queryByTestId('agent-project-tag-_friday-proj-alpha'), null);
  assert.ok(
    screen
      .getByTestId('agent-row-open-_friday')
      .getAttribute('title')
      ?.includes('FRIDAY 2.0 升级 (PM)'),
  );

  // Row stays minimalist: zero inline hover action bars (all actions live inside AgentDetailDrawer).
  assert.equal(screen.queryByTestId('agent-row-actions-agent-fe'), null);
  assert.equal(screen.queryByTestId('agent-action-terminal-agent-fe'), null);
  assert.equal(screen.queryByTestId('agent-action-dm-agent-fe'), null);
  assert.equal(screen.queryByTestId('agent-action-edit-agent-fe'), null);

  // Clicking an agent row opens AgentDetailDrawer (aligned with TeamBoard card click) without launching a terminal.
  fireEvent.click(screen.getByTestId('agent-row-open-agent-fe'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 0);
  assert.equal(mockLaunchTaskTerminal.mock.calls.length, 0);
  const detailDrawer = screen.getByTestId('mock-agent-detail-drawer');
  assert.equal(detailDrawer.getAttribute('data-agent-id'), 'agent-fe');

  // Drawer callbacks open terminal, DM, docs, and workspace folder.
  fireEvent.click(screen.getByTestId('mock-drawer-terminal-btn'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 1);
  assert.equal(mockOpenTaskSession.mock.calls[0]?.[0]?.id, 'sess-fe');
  assert.equal(mockOpenTaskSession.mock.calls[0]?.[1], 'claudecodeui');

  fireEvent.click(screen.getByTestId('mock-drawer-dm-btn'));
  assert.equal(mockStartDmChannel.mock.calls.length, 1);
  assert.equal(mockStartDmChannel.mock.calls[0]?.[0]?.toSessionId, 'sess-fe');

  fireEvent.click(screen.getByTestId('mock-drawer-memory-md-btn'));
  assert.equal(mockOpenTaskFile.mock.calls[0]?.[0], '/Users/dev/workbench/agents/agent-fe/memory.md');
  assert.equal(mockOpenTaskFile.mock.calls[0]?.[1], 'local');

  fireEvent.click(screen.getByTestId('mock-drawer-workspace-btn'));
  assert.equal(mockOpenRepoDrawer.mock.calls[0]?.[0]?.path, '/Users/dev/workbench/agents/agent-fe');

  // Clicking a sessionless remote agent row opens its drawer and routes terminal / docs to the remote node.
  fireEvent.click(screen.getByTestId('agent-row-open-agent-gpu'));
  fireEvent.click(screen.getByTestId('mock-drawer-terminal-btn'));
  assert.equal(mockLaunchTaskTerminal.mock.calls.length, 1);
  assert.deepEqual(mockLaunchTaskTerminal.mock.calls[0]?.[0], {
    taskId: 'agent-gpu',
    provider: 'codex',
    nodeId: 'node-win',
    agentId: 'agent-gpu',
    cwd: 'D:\\workbench\\agents\\agent-gpu',
    label: '训练专家',
  });

  fireEvent.click(screen.getByTestId('mock-drawer-agents-md-btn'));
  assert.equal(mockOpenTaskFile.mock.calls[1]?.[0], 'D:\\workbench\\agents\\agent-gpu\\AGENTS.md');
  assert.equal(mockOpenTaskFile.mock.calls[1]?.[1], 'node-win');
});

test('AgentCreateModal restricts roles to DB templates, defaults to 工程全栈, previews AGENTS.md, and submits extraInstructions', async () => {
  mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: SAMPLE_AGENTS }));
  const createdAgent: AgentRecord = {
    id: 'agent-qa',
    nodeId: 'node-win',
    name: '验收同学',
    role: '项目验收',
    provider: 'codex',
    sessionId: null,
    avatarPokemonId: 133,
    workspaceDir: 'D:\\workbench\\agents\\agent-qa',
    launchCwd: 'D:\\workbench\\agents\\agent-qa',
    status: 'active',
    createdAt: '2026-12-05T09:00:00.000Z',
    updatedAt: '2026-12-05T09:00:00.000Z',
  };
  mockAgentsCreate.mockResolvedValueOnce(makeJsonResponse({ agent: createdAgent }, 201));

  const onClose = vi.fn();
  const onCreated = vi.fn();

  render(
    <AgentsProvider>
      <AgentCreateModal open onClose={onClose} defaultNodeId="node-win" defaultProjectId="proj-alpha" onCreated={onCreated} />
    </AgentsProvider>,
  );

  // Wait for DB templates to hydrate: defaults to 工程全栈 and removes redundant template badge & custom role input toggle.
  fireEvent.click(screen.getByTestId('agent-create-preview-toggle'));
  await waitFor(() => {
    const preview = screen.getByTestId('agent-create-preview-content');
    assert.ok(preview.textContent?.includes('通用团队规范'));
    assert.ok(preview.textContent?.includes('工程全栈职能规范'));
  });
  assert.equal(screen.queryByTestId('agent-create-role-template-badge'), null);
  assert.equal(screen.queryByTestId('agent-create-toggle-custom-role'), null);
  assert.equal(screen.queryByTestId('agent-create-role-input'), null);
  const roleSelect = screen.getByTestId('agent-create-role-select');
  assert.equal(roleSelect.getAttribute('role'), 'combobox');
  assert.equal(roleSelect.getAttribute('data-value'), '工程全栈');

  // Submit button is disabled until a starter partner Pokémon is hand-picked (no random blind box).
  const submitBtn = screen.getByTestId('agent-create-submit') as HTMLButtonElement;
  assert.equal(submitBtn.disabled, true);
  assert.equal(mockAgentsCreate.mock.calls.length, 0);

  // Unselected state omits verbose helper copy; clicking placeholder Poké Ball opens full-Pokédex picker (hideRandom).
  const starterSection = screen.getByTestId('agent-create-starter-section');
  assert.equal(starterSection.textContent?.includes('尚未挑选初始伙伴'), false);
  assert.equal(starterSection.textContent?.includes('亲手挑选'), false);
  fireEvent.click(screen.getByTestId('agent-create-starter-placeholder'));
  const picker = screen.getByTestId('mock-pokemon-avatar-picker');
  assert.equal(picker.getAttribute('data-mode'), 'pokemon-only');
  assert.equal(picker.getAttribute('data-base-form-only'), 'false');
  assert.equal(picker.getAttribute('data-hide-random'), 'true');
  fireEvent.click(screen.getByTestId('mock-picker-select-squirtle'));
  assert.equal(Boolean(screen.queryByTestId('mock-pokemon-avatar-picker')), false);
  assert.equal(screen.getByTestId('agent-create-starter-name').textContent, '杰尼龟');
  assert.equal(screen.queryByTestId('agent-create-starter-evolution-preview'), null);
  assert.equal(submitBtn.disabled, false);

  // Submitting empty name after picking starter shows inline validation error.
  fireEvent.click(submitBtn);
  assert.ok(screen.getByTestId('agent-create-error').textContent?.includes('姓名'));
  assert.equal(mockAgentsCreate.mock.calls.length, 0);

  // Select DB role 项目验收 via FridaySelect, Codex provider, personal extraInstructions (host node inherited from defaultNodeId="node-win").
  fireEvent.change(screen.getByTestId('agent-create-name-input'), { target: { value: '验收同学' } });
  fireEvent.click(roleSelect);
  fireEvent.click(screen.getByTestId('agent-create-role-select-option-项目验收'));
  fireEvent.click(screen.getByTestId('agent-create-provider-codex'));
  assert.equal(screen.queryByTestId('agent-create-node-select'), null);
  assert.equal(screen.getByTestId('agent-create-host-node-badge').textContent, 'Win工作机');
  assert.equal(screen.queryByTestId('agent-create-agents-md-input'), null);
  fireEvent.click(screen.getByTestId('agent-create-advanced-toggle'));
  fireEvent.change(screen.getByTestId('agent-create-agents-md-input'), { target: { value: '负责回归测试' } });
  assert.ok(screen.getByTestId('agent-create-preview-content').textContent?.includes('项目验收职能规范'));
  assert.ok(screen.getByTestId('agent-create-preview-content').textContent?.includes('负责回归测试'));

  await act(async () => {
    fireEvent.click(screen.getByTestId('agent-create-submit'));
  });

  await waitFor(() => {
    assert.equal(mockAgentsCreate.mock.calls.length, 1);
  });
  assert.deepEqual(mockAgentsCreate.mock.calls[0]?.[0], {
    name: '验收同学',
    role: '项目验收',
    provider: 'codex',
    avatarPokemonId: 7,
    initialProjects: [{ projectId: 'proj-alpha', projectNodeId: 'local', memberRole: 'member' }],
    extraInstructions: '负责回归测试',
  });
  assert.equal(mockAgentsCreate.mock.calls[0]?.[1], 'node-win');
  assert.equal(onCreated.mock.calls.length, 1);
  assert.equal(onClose.mock.calls.length, 1);
});

test('ProjectMembersPopover binds/unbinds team members, toggles PM role, and launches create callback', async () => {
  mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: SAMPLE_AGENTS }));
  const updatedMembersAfterAdd: ProjectMemberRecord[] = [
    {
      projectNodeId: 'local',
      projectId: 'proj-alpha',
      agentId: '_friday',
      agentNodeId: 'local',
      memberRole: 'pm',
      joinedAt: '2026-12-05T00:00:00.000Z',
      unboundAt: null,
    },
    {
      projectNodeId: 'local',
      projectId: 'proj-alpha',
      agentId: 'agent-fe',
      agentNodeId: 'local',
      memberRole: 'member',
      joinedAt: '2026-12-05T00:00:00.000Z',
      unboundAt: null,
    },
    {
      projectNodeId: 'local',
      projectId: 'proj-alpha',
      agentId: 'agent-gpu',
      agentNodeId: 'node-win',
      memberRole: 'member',
      joinedAt: '2026-12-05T00:00:00.000Z',
      unboundAt: null,
    },
  ];
  mockTaskAddMember.mockResolvedValueOnce(makeJsonResponse({ members: updatedMembersAfterAdd }));
  mockTaskRemoveMember.mockResolvedValueOnce(
    makeJsonResponse({ members: updatedMembersAfterAdd.filter((m) => m.agentId !== 'agent-fe') }),
  );
  const onClose = vi.fn();
  const onOpenCreateAgent = vi.fn();

  render(
    <AgentsProvider>
      <ProjectMembersPopover
        projectId="proj-alpha"
        projectTitle="FRIDAY 2.0 升级"
        projectNodeId="local"
        open
        onClose={onClose}
        onOpenCreateAgent={onOpenCreateAgent}
      />
    </AgentsProvider>,
  );

  const popover = await screen.findByTestId('project-members-popover-proj-alpha');
  const gpuRow = await within(popover).findByTestId('project-member-option-agent-gpu');
  assert.equal(gpuRow.getAttribute('data-bound'), 'false');

  // Bind agent-gpu into proj-alpha.
  await act(async () => {
    fireEvent.click(within(gpuRow).getByRole('button'));
  });
  assert.equal(mockTaskAddMember.mock.calls.length, 1);
  assert.deepEqual(mockTaskAddMember.mock.calls[0]?.[1], {
    agentId: 'agent-gpu',
    agentNodeId: 'node-win',
    memberRole: 'member',
  });

  // Unbind agent-fe from proj-alpha.
  const feRow = within(popover).getByTestId('project-member-option-agent-fe');
  await act(async () => {
    fireEvent.click(within(feRow).getAllByRole('button')[0]!);
  });
  assert.equal(mockTaskRemoveMember.mock.calls.length, 1);
  assert.equal(mockTaskRemoveMember.mock.calls[0]?.[1], 'agent-fe');

  // Clicking "+ 新建人员" closes popover and invokes onOpenCreateAgent with projectId.
  fireEvent.click(screen.getByTestId('project-members-create-agent-proj-alpha'));
  assert.equal(onClose.mock.calls.length, 1);
  assert.equal(onOpenCreateAgent.mock.calls[0]?.[0], 'proj-alpha');
});

test('ProjectMembersPopover renders safely standalone when closed', () => {
  const { container } = render(
    <ProjectMembersPopover
      projectId="p1"
      projectTitle="测试项目"
      open={false}
      onClose={vi.fn()}
    />,
  );
  assert.equal(container.innerHTML, '');
});

test('SidebarAgentsPanel supports single-agent edit modal (name, role, archive) and collapsible archived restore', async () => {
  const archivedInitial: AgentRecord = {
    ...SAMPLE_AGENTS[2]!,
    id: 'agent-old',
    name: '历史顾问',
    role: '调研文档',
    status: 'archived',
  };
  let currentAgents: AgentRecord[] = [...SAMPLE_AGENTS, archivedInitial];
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: currentAgents }));
  mockAgentsUpdate.mockImplementation(async (agentId: string, patch: Partial<AgentRecord>) => {
    currentAgents = currentAgents.map((item) => (item.id === agentId ? { ...item, ...patch } : item));
    return makeJsonResponse({ agent: currentAgents.find((item) => item.id === agentId) });
  });

  render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );

  await screen.findByTestId('agent-row-agent-fe');

  // 1. Node-scoped archived section is collapsed by default inside its owning node (`node-win`, count 1) while `local` (0 archived) has none; expanding allows one-click restore.
  assert.equal(Boolean(screen.queryByTestId('agents-archived-toggle')), false);
  assert.equal(Boolean(screen.queryByTestId('agents-node-archived-toggle-local')), false);
  const winDept = screen.getByTestId('agents-dept-node-win');
  const archivedToggle = within(winDept).getByTestId('agents-node-archived-toggle-node-win');
  assert.equal(archivedToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(archivedToggle.textContent?.includes('已归档 (1)'));
  assert.equal(Boolean(screen.queryByTestId('agent-archived-row-agent-old')), false);

  fireEvent.click(archivedToggle);
  assert.ok(screen.getByTestId('agent-archived-row-agent-old'));
  await act(async () => {
    fireEvent.click(screen.getByTestId('agent-restore-agent-old'));
  });
  await waitFor(() => {
    assert.ok(screen.getByTestId('agent-row-agent-old'));
  });

  // 2. Clicking row opens AgentDetailDrawer -> clicking edit opens AgentEditModal -> change name, category, archive -> saves cleanly.
  fireEvent.click(screen.getByTestId('agent-row-open-agent-fe'));
  fireEvent.click(screen.getByTestId('mock-drawer-edit-btn'));
  const modal = screen.getByTestId('agent-edit-modal');
  fireEvent.change(within(modal).getByTestId('agent-edit-name-input'), { target: { value: '资深前端' } });
  fireEvent.change(within(modal).getByTestId('agent-edit-role-input'), { target: { value: '体验架构' } });
  assert.equal(within(modal).queryByTestId('agent-edit-archive-toggle'), null);
  fireEvent.click(within(modal).getByTestId('agent-edit-advanced-toggle'));
  fireEvent.click(within(modal).getByTestId('agent-edit-archive-toggle'));

  await act(async () => {
    fireEvent.click(within(modal).getByTestId('agent-edit-submit'));
  });

  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('agent-edit-modal')), false);
    assert.ok(screen.getByTestId('agents-node-archived-section-local'));
  });
  const lastUpdateCall = mockAgentsUpdate.mock.calls.at(-1);
  assert.equal(lastUpdateCall?.[0], 'agent-fe');
  assert.deepEqual(lastUpdateCall?.[1], {
    name: '资深前端',
    role: '体验架构',
    status: 'archived',
  });
});

test('AgentsProvider auto-refreshes when friday:agents-changed event fires', async () => {
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: SAMPLE_AGENTS }));

  render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );

  await screen.findByTestId('agent-row-_friday');
  const callsBefore = mockAgentsList.mock.calls.length;

  await act(async () => {
    window.dispatchEvent(new CustomEvent('friday:agents-changed', { detail: { agentId: 'agent-gpu' } }));
  });

  await waitFor(() => {
    assert.ok(mockAgentsList.mock.calls.length > callsBefore);
  });
});

test('v3.5.2: AgentsProvider drops out-of-order stale refreshAgents response so old AGY roster never overwrites newer Codex state', async () => {
  const staleAgent: AgentRecord = {
    ...SAMPLE_AGENTS[1]!,
    provider: 'agy',
    sessionId: 'old-agy',
  };
  const freshAgent: AgentRecord = {
    ...SAMPLE_AGENTS[1]!,
    provider: 'codex',
    sessionId: 'new-codex',
  };

  let callIndex = 0;
  let releaseHeldStale: ((res: Response) => void) | null = null;
  mockAgentsList.mockImplementation(async () => {
    callIndex += 1;
    if (callIndex === 1) {
      return makeJsonResponse({ agents: [SAMPLE_AGENTS[0]!, staleAgent] });
    }
    if (callIndex === 2) {
      return new Promise<Response>((resolve) => {
        releaseHeldStale = resolve;
      });
    }
    return makeJsonResponse({ agents: [SAMPLE_AGENTS[0]!, freshAgent] });
  });

  function ProbeAgentState() {
    const { agents } = useAgents();
    const target = agents.find((a) => a.id === staleAgent.id);
    return (
      <div data-testid="race-probe-state">
        {target ? `${target.provider}/${target.sessionId ?? ''}` : 'missing'}
      </div>
    );
  }

  render(
    <AgentsProvider>
      <ProbeAgentState />
    </AgentsProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId('race-probe-state').textContent, 'agy/old-agy');
  });

  // Trigger held request #2 (unrelated invalidation while server still had old AGY).
  await act(async () => {
    window.dispatchEvent(new CustomEvent('friday:agents-changed', { detail: { agentId: 'other-agent' } }));
  });
  await waitFor(() => {
    assert.ok(releaseHeldStale !== null);
  });

  // Trigger newer request #3 (after engine switch to Codex) -> resolves FIRST!
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('friday:agents-changed', {
        detail: {
          nodeId: 'local',
          agentId: staleAgent.id,
          provider: 'codex',
          sessionId: 'new-codex',
          previousSessionId: 'old-agy',
        },
      }),
    );
  });
  await waitFor(() => {
    assert.equal(screen.getByTestId('race-probe-state').textContent, 'codex/new-codex');
  });

  // Release held stale request #2 late -> MUST be dropped so roster stays on `codex/new-codex`!
  await act(async () => {
    releaseHeldStale?.(makeJsonResponse({ agents: [SAMPLE_AGENTS[0]!, staleAgent] }));
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(screen.getByTestId('race-probe-state').textContent, 'codex/new-codex');
});

test('v3.5.2: in-flight refreshAgents merges another member progression update without losing switched session or sticking isLoading=true', async () => {
  const agentA: AgentRecord = {
    ...SAMPLE_AGENTS[0]!,
    exp: 100,
  };
  const agentB: AgentRecord = {
    ...SAMPLE_AGENTS[1]!,
    provider: 'agy',
    sessionId: 'old-agy',
  };

  let releaseRefresh: ((res: Response) => void) | null = null;
  const capturedBox: { current: ReturnType<typeof useAgents> | null } = { current: null };

  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: [agentA, agentB] }));

  function Probe({ onCtx }: { onCtx: (val: ReturnType<typeof useAgents>) => void }) {
    const val = useAgents();
    useEffect(() => {
      onCtx(val);
    });
    return null;
  }

  render(
    <AgentsProvider>
      <Probe
        onCtx={(val) => {
          capturedBox.current = val;
        }}
      />
    </AgentsProvider>,
  );

  await waitFor(() => {
    assert.ok(capturedBox.current?.agents.some((item) => item.id === agentB.id));
    assert.equal(capturedBox.current?.isLoading, false);
  });

  mockAgentsList.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        releaseRefresh = resolve;
      }),
  );

  let refreshPromise: Promise<AgentRecord[]> | null = null;
  await act(async () => {
    refreshPromise = capturedBox.current!.refreshAgents();
  });

  // While full roster refresh is in flight:
  // 1) Agent A gains exp=732;
  // 2) A late progression push for the SAME switching agent B arrives carrying stale `sessionId: 'old-agy'` + exp=888.
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('friday:agent-progression-updated', {
        detail: { nodeId: agentA.nodeId, agentId: agentA.id, exp: 732 },
      }),
    );
    window.dispatchEvent(
      new CustomEvent('friday:agent-progression-updated', {
        detail: { nodeId: agentB.nodeId, agentId: agentB.id, sessionId: 'old-agy', exp: 888 },
      }),
    );
  });

  // Full roster refresh returns with old exp for A and switched Codex session for B.
  await act(async () => {
    releaseRefresh?.(
      makeJsonResponse({
        agents: [agentA, { ...agentB, provider: 'codex', sessionId: 'new-codex', exp: 500 }],
      }),
    );
    await refreshPromise;
  });

  assert.equal(capturedBox.current!.isLoading, false);
  assert.equal(capturedBox.current!.agents.find((item) => item.id === agentA.id)?.exp, 732);
  assert.equal(capturedBox.current!.agents.find((item) => item.id === agentB.id)?.provider, 'codex');
  assert.equal(capturedBox.current!.agents.find((item) => item.id === agentB.id)?.sessionId, 'new-codex');
  assert.equal(capturedBox.current!.agents.find((item) => item.id === agentB.id)?.exp, 888);

  // Even AFTER refresh completes, late progression frames for B carrying stale `old-agy` or `null`
  // MUST update progression fields ONLY and NEVER overwrite `sessionId: 'new-codex'`.
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('friday:agent-progression-updated', {
        detail: { nodeId: agentB.nodeId, agentId: agentB.id, sessionId: 'old-agy', exp: 910 },
      }),
    );
    window.dispatchEvent(
      new CustomEvent('friday:agent-progression-updated', {
        detail: { nodeId: agentB.nodeId, agentId: agentB.id, sessionId: null, exp: 920 },
      }),
    );
  });
  assert.equal(capturedBox.current!.agents.find((item) => item.id === agentB.id)?.provider, 'codex');
  assert.equal(capturedBox.current!.agents.find((item) => item.id === agentB.id)?.sessionId, 'new-codex');
  assert.equal(capturedBox.current!.agents.find((item) => item.id === agentB.id)?.exp, 920);
});

test('TeamBoard renders minimalist single-row toolbar, department/role headers without empty banners, and slimmed agent cards', async () => {
  mockBusySessionIds = new Set(['sess-fe']);
  const enrichedAgents: AgentRecord[] = [
    {
      ...SAMPLE_AGENTS[1]!,
      projects: [
        ...(SAMPLE_AGENTS[1]!.projects ?? []),
        {
          projectId: 'proj-stale-archived',
          projectNodeId: 'local',
          projectTitle: '已归档历史项目',
          projectStatus: 'archived',
          memberRole: 'member',
          joinedAt: '2026-11-01T00:00:00.000Z',
        },
      ],
      archivedProjects: [
        {
          projectId: 'proj-old',
          projectNodeId: 'local',
          projectTitle: '历史项目一',
          projectStatus: 'archived',
          memberRole: 'member',
          joinedAt: '2026-11-01T00:00:00.000Z',
          unboundAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      assignedTasks: [
        {
          id: 'sub-1',
          nodeId: 'local',
          parentId: 'proj-alpha',
          parentTitle: 'FRIDAY 2.0 升级',
          title: '实现团队看板',
          status: 'in_progress',
          priority: 'high',
          updatedAt: '2026-12-05T10:00:00.000Z',
        },
      ],
    },
    {
      ...SAMPLE_AGENTS[2]!,
      projects: [],
      archivedProjects: [],
      assignedTasks: [],
    },
    {
      ...SAMPLE_AGENTS[2]!,
      id: 'agent-retired',
      name: '已归档老兵',
      role: '工程全栈',
      status: 'archived',
    },
  ];
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: enrichedAgents }));

  render(
    <AgentsProvider>
      <TeamBoard />
    </AgentsProvider>,
  );

  await screen.findByTestId('team-agent-card-agent-fe');

  // First level separates local MacBook department and remote Win工作机 department with MAC/WIN badge on dept header.
  const deptSections = screen.getAllByTestId(/^team-dept-section-/);
  assert.deepEqual(
    deptSections.map((el) => el.getAttribute('data-testid')),
    ['team-dept-section-local', 'team-dept-section-node-win'],
  );
  assert.equal(screen.getByTestId('team-dept-node-local').textContent, 'MAC');
  assert.equal(screen.getByTestId('team-dept-node-node-win').textContent, 'WIN');

  // Redundant department / role action buttons and empty role banners are removed.
  assert.equal(screen.queryByTestId('team-dept-add-local'), null);
  assert.equal(screen.queryByTestId('team-role-section-项目验收'), null);
  assert.equal(screen.queryByTestId('team-role-empty-项目验收'), null);
  assert.equal(screen.queryByTestId('team-role-template-工程全栈'), null);
  assert.equal(screen.queryByTestId('team-role-add-工程全栈'), null);
  assert.equal(screen.queryByText('模板已配'), null);
  assert.equal(screen.queryByText('本机部门'), null);
  assert.equal(screen.queryByText('远程部门'), null);

  // Slimmed GBA agent card omits duplicate MAC/WIN badge, 12px provider icon, placeholder text, zero counts, and 4 footer buttons.
  assert.equal(screen.queryByTestId('team-card-node-agent-fe'), null);
  assert.equal(screen.queryByTestId('team-card-node-agent-gpu'), null);
  assert.equal(screen.queryByTestId('team-card-detail-agent-fe'), null);
  assert.equal(screen.queryByTestId('team-card-edit-agent-fe'), null);
  assert.equal(screen.queryByTestId('team-card-provider-agent-fe'), null);
  assert.equal(screen.queryByText('暂未绑定活跃项目'), null);

  // Subtask / archived project metrics footer row is omitted from TeamBoard cards.
  assert.equal(screen.queryByTestId('team-card-subtasks-agent-fe'), null);
  assert.equal(screen.queryByTestId('team-card-history-agent-fe'), null);
  assert.equal(screen.queryByTestId('team-card-subtasks-agent-gpu'), null);
  assert.equal(screen.queryByTestId('team-card-history-agent-gpu'), null);
  // Active agent cards never show archived project badges.
  assert.equal(screen.queryByTestId('team-card-project-agent-fe-proj-stale-archived'), null);
  assert.equal(screen.queryByTestId('team-card-project-agent-fe-proj-old'), null);
  assert.ok(screen.getByTestId('team-card-project-agent-fe-proj-alpha'));

  // Top-bar "模板" button opens AgentTemplatesModal on global tab; duplicate "+ 职能" button is omitted.
  assert.equal(screen.queryByTestId('team-board-create-role-btn'), null);
  fireEvent.click(screen.getByTestId('team-board-templates-button'));
  const globalTplModal = screen.getByTestId('mock-agent-templates-modal');
  assert.equal(globalTplModal.getAttribute('data-initial-tab'), 'global');
  assert.equal(globalTplModal.getAttribute('data-initial-creating-role'), 'false');

  // Top-bar "+ 人员" button opens AgentCreateModal with existing roles available.
  fireEvent.click(screen.getByTestId('team-board-create-button'));
  const createModal = screen.getByTestId('agent-create-modal');
  assert.ok(createModal);
  fireEvent.click(within(createModal).getByRole('button', { name: '关闭新建人员弹窗' }));

  // Hover icon-only terminal & DM actions work without opening AgentDetailDrawer.
  fireEvent.click(screen.getByTestId('team-card-terminal-agent-fe'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 1);
  assert.equal(screen.queryByTestId('mock-agent-detail-drawer'), null);

  fireEvent.click(screen.getByTestId('team-card-dm-agent-fe'));
  assert.equal(mockStartDmChannel.mock.calls.length, 1);
  assert.equal(screen.queryByTestId('mock-agent-detail-drawer'), null);

  // Clicking a project tag jumps to project Kanban without opening AgentDetailDrawer.
  fireEvent.click(screen.getByTestId('team-card-project-agent-fe-proj-alpha'));
  assert.deepEqual(mockSetFocusedTask.mock.calls.at(-1), ['proj-alpha', 'local']);
  assert.equal(mockOpenKanban.mock.calls.length, 1);
  assert.equal(screen.queryByTestId('mock-agent-detail-drawer'), null);

  // Clicking card blank area opens right-hand AgentDetailDrawer.
  fireEvent.click(screen.getByTestId('team-agent-card-agent-fe'));
  assert.equal(screen.getByTestId('mock-agent-detail-drawer').getAttribute('data-agent-id'), 'agent-fe');

  // Department filter (Win工作机) focuses remote department and hides MacBook agents.
  fireEvent.click(screen.getByTestId('team-filter-dept-node-win'));
  assert.equal(screen.queryByTestId('team-dept-section-local'), null);
  assert.ok(screen.getByTestId('team-dept-section-node-win'));
  assert.equal(screen.queryByTestId('team-agent-card-agent-fe'), null);
  assert.ok(screen.getByTestId('team-agent-card-agent-gpu'));

  // Back to all departments, compact status FridaySelect isolates busy agents.
  fireEvent.click(screen.getByTestId('team-filter-dept-all'));
  fireEvent.click(screen.getByTestId('team-filter-status-select'));
  fireEvent.click(screen.getByTestId('team-filter-status-select-option-busy'));
  assert.ok(screen.getByTestId('team-agent-card-agent-fe'));
  assert.equal(screen.queryByTestId('team-agent-card-agent-gpu'), null);

  // AgentsProvider always fetches cross-node agents including archived ones.
  assert.deepEqual(mockAgentsList.mock.calls[0]?.[0], { scope: 'all', includeArchived: true });

  // Top-right toolbar omits redundant archived toggle button (moved to bottom collapsible bar).
  assert.equal(screen.queryByTestId('team-board-archived-toggle'), null);

  // Reset status filter and verify bottom archived bar is collapsed by default, then expands on click.
  fireEvent.click(screen.getByTestId('team-filter-status-select'));
  fireEvent.click(screen.getByTestId('team-filter-status-select-option-all'));
  const bottomArchivedToggle = screen.getByTestId('team-archived-toggle');
  assert.equal(bottomArchivedToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(bottomArchivedToggle.textContent?.includes('已归档'));
  assert.ok(bottomArchivedToggle.textContent?.includes('1'));
  assert.equal(screen.queryByTestId('team-archived-section'), null);

  fireEvent.click(bottomArchivedToggle);
  assert.equal(bottomArchivedToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByTestId('team-archived-section'));
  assert.ok(screen.getByTestId('team-agent-card-agent-retired'));
  assert.ok(screen.getByTestId('team-card-restore-agent-retired'));

  // Dispatching friday:agent-templates-changed auto-refreshes templates.
  const tplCallsBefore = mockAuthenticatedFetch.mock.calls.length;
  await act(async () => {
    window.dispatchEvent(new CustomEvent('friday:agent-templates-changed'));
  });
  await waitFor(() => {
    assert.ok(mockAuthenticatedFetch.mock.calls.length > tplCallsBefore);
  });
});

test('AgentEditModal keeps partner Pokémon read-only (lifetime binding) and never submits avatarPokemonId on save', async () => {
  const mutableAgents = SAMPLE_AGENTS.map((item) => ({ ...item }));
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: mutableAgents }));
  mockAgentsUpdate.mockImplementation(async (agentId: string, patch: Record<string, unknown>) => {
    const idx = mutableAgents.findIndex((item) => item.id === agentId);
    if (idx >= 0) {
      mutableAgents[idx] = { ...mutableAgents[idx]!, ...patch };
    }
    return makeJsonResponse({ agent: mutableAgents[idx] });
  });

  render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );

  await screen.findByTestId('agent-row-agent-fe');
  fireEvent.click(screen.getByTestId('agent-row-open-agent-fe'));
  fireEvent.click(screen.getByTestId('mock-drawer-edit-btn'));

  const modal = screen.getByTestId('agent-edit-modal');
  assert.equal(Boolean(within(modal).queryByTestId('agent-edit-change-avatar')), false);
  const partnerCard = within(modal).getByTestId('agent-edit-partner-readonly');
  assert.match(partnerCard.textContent ?? '', /NO\.\d{4}/);
  assert.equal(partnerCard.textContent?.includes('终身绑定'), false);

  await act(async () => {
    fireEvent.click(within(modal).getByTestId('agent-edit-submit'));
  });

  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('agent-edit-modal')), false);
  });

  const lastUpdateCall = mockAgentsUpdate.mock.calls.at(-1);
  assert.equal(lastUpdateCall?.[0], 'agent-fe');
  assert.deepEqual(lastUpdateCall?.[1], {
    name: '前端同学',
    role: '工程全栈',
    status: 'active',
  });
});

test('FridaySelect portals listbox to document.body, supports keyboard navigation, outside click, Escape isolation, disabled options, and upward auto-flip', () => {
  const onParentEscape = vi.fn();

  function SelectHarness() {
    const [val, setVal] = useState('all');
    return (
      <div
        data-testid="clipped-drawer"
        className="overflow-hidden"
        onKeyDown={(event) => {
          if (event.key === 'Escape') onParentEscape();
        }}
      >
        <FridaySelect
          ariaLabel="状态筛选"
          data-testid="demo-select"
          size="xs"
          value={val}
          onChange={setVal}
          options={[
            { value: 'all', label: '全部状态' },
            { value: 'busy', label: '干活中' },
            { value: 'locked', label: '已锁定', disabled: true },
            { value: 'offline', label: '离线' },
          ]}
        />
        <button type="button" data-testid="outside-btn">
          外部区域
        </button>
      </div>
    );
  }

  render(<SelectHarness />);

  const trigger = screen.getByTestId('demo-select');
  assert.equal(trigger.getAttribute('role'), 'combobox');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'listbox');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.ok(trigger.className.includes('h-6'));
  assert.equal(screen.queryByTestId('demo-select-menu'), null);

  // 1. Open menu -> portaled directly under document.body (outside clipped-drawer) above modal overlay (z >= 10050).
  fireEvent.click(trigger);
  const menu = screen.getByTestId('demo-select-menu');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(menu.parentElement, document.body);
  assert.equal(menu.style.position, 'fixed');
  assert.ok(Number(menu.style.zIndex) >= 10050);
  assert.equal(within(menu).getByTestId('demo-select-option-all').getAttribute('aria-selected'), 'true');

  // 2. Escape closes menu without propagating to parent modal/drawer.
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(screen.queryByTestId('demo-select-menu'), null);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(onParentEscape.mock.calls.length, 0);

  // 3. Keyboard open with ArrowDown, skip disabled option ('locked'), and commit 'offline' on Enter.
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  assert.ok(screen.getByTestId('demo-select-menu'));
  fireEvent.keyDown(document, { key: 'ArrowDown' }); // -> busy (index 1)
  fireEvent.keyDown(document, { key: 'ArrowDown' }); // -> skips disabled locked (index 2) -> offline (index 3)
  fireEvent.keyDown(document, { key: 'Enter' });
  assert.equal(screen.queryByTestId('demo-select-menu'), null);
  assert.equal(trigger.getAttribute('data-value'), 'offline');
  assert.ok(trigger.textContent?.includes('离线'));

  // 4. Outside click closes menu cleanly.
  fireEvent.click(trigger);
  assert.ok(screen.getByTestId('demo-select-menu'));
  fireEvent.mouseDown(screen.getByTestId('outside-btn'));
  assert.equal(screen.queryByTestId('demo-select-menu'), null);

  // 5. Auto-flips upward when trigger sits near viewport bottom with ample space above.
  const origRect = trigger.getBoundingClientRect;
  const origInnerHeight = window.innerHeight;
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
  trigger.getBoundingClientRect = () =>
    ({
      top: 560,
      bottom: 588,
      left: 120,
      right: 260,
      width: 140,
      height: 28,
      x: 120,
      y: 560,
      toJSON: () => ({}),
    }) as DOMRect;

  try {
    fireEvent.click(trigger);
    const flippedMenu = screen.getByTestId('demo-select-menu');
    assert.equal(flippedMenu.getAttribute('data-placement'), 'top');
    assert.ok(Boolean(flippedMenu.style.bottom));
  } finally {
    trigger.getBoundingClientRect = origRect;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight });
  }
});

test('AgentsProvider normalizes self-relative local nodeIds returned by remote create/update/toggleEverstone/evolve responses', async () => {
  const buildRemoteAgent = (overrides: Partial<AgentRecord> = {}): AgentRecord => ({
    id: 'win-qa-2',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: 'Win 验收 2 号',
    role: '项目验收',
    provider: 'agy',
    sessionId: 'ee190bd5-3322-4a3a-bf0c-4189f12df6ae',
    avatarPokemonId: 7,
    workspaceDir: 'D:/workbench/agents/win-qa-2',
    launchCwd: 'D:/workbench/friday',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    everstone: false,
    ...overrides,
  });

  const initialRemoteAgent = buildRemoteAgent();

  mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: [initialRemoteAgent] }));

  mockAgentsCreate.mockResolvedValue(
    makeJsonResponse({
      agent: buildRemoteAgent({
        id: 'win-dev-3',
        nodeId: '',
        nodeName: undefined,
        name: 'Win 工程 3 号',
        projects: [
          {
            projectId: 'win-proj-1',
            projectNodeId: 'node-win',
            projectTitle: 'Win 项目',
            projectStatus: 'in_progress',
            memberRole: 'dev',
            joinedAt: '2026-12-07T00:00:00.000Z',
          },
        ],
      }),
    }),
  );

  mockAgentsUpdate.mockImplementation(
    async (_agentId: string, patchPayload?: { name?: string; everstone?: boolean }) =>
      makeJsonResponse({
        agent: buildRemoteAgent({
          id: 'win-qa-2',
          nodeId: '',
          nodeName: undefined,
          name: patchPayload?.name ?? 'Win 验收 2 号（已改名）',
          ...(typeof patchPayload?.everstone === 'boolean' ? { everstone: patchPayload.everstone } : {}),
        }),
      }),
  );

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/agents/templates') {
      return makeJsonResponse({ globalTemplate: null, roleTemplates: [] });
    }
    if (url === '/api/nodes/node-win/proxy/api/agents/win-qa-2' && method === 'PATCH') {
      return makeJsonResponse({
        agent: buildRemoteAgent({
          id: 'win-qa-2',
          nodeId: '',
          nodeName: undefined,
          name: 'Win 验收 2 号（已改名）',
          everstone: true,
        }),
      });
    }
    if (url === '/api/nodes/node-win/proxy/api/agents/win-qa-2/evolve' && method === 'POST') {
      return makeJsonResponse({
        ok: true,
        fromPokemonId: 7,
        toPokemonId: 8,
        agent: buildRemoteAgent({
          id: 'win-qa-2',
          nodeId: '',
          nodeName: undefined,
          name: 'Win 验收 2 号（已改名）',
          avatarPokemonId: 8,
          everstone: false,
        }),
      });
    }
    return makeJsonResponse({});
  });

  const ctxHolder: { current: ReturnType<typeof useAgents> | null } = { current: null };
  function RemoteOpsHarness() {
    const ctx = useAgents();
    useEffect(() => {
      ctxHolder.current = ctx;
    }, [ctx]);
    return <div data-testid="remote-agent-count">{ctx.agents.length}</div>;
  }

  render(
    <AgentsProvider>
      <RemoteOpsHarness />
    </AgentsProvider>,
  );

  await waitFor(() => {
    assert.equal(ctxHolder.current?.agents.length, 1);
  });

  // Pause background refreshAgents from clobbering optimistic updates during assertions.
  let createdAgent!: AgentRecord;
  let updatedAgent!: AgentRecord;
  let everstoneAgent!: AgentRecord;
  let evolvedResult!: Awaited<ReturnType<ReturnType<typeof useAgents>['evolveAgent']>>;

  mockAgentsList.mockImplementation(
    () => new Promise(() => undefined),
  );

  await act(async () => {
    createdAgent = await ctxHolder.current!.createAgent(
      { name: 'Win 工程 3 号', role: '工程全栈', provider: 'agy' },
      'node-win',
    );
  });
  assert.equal(createdAgent.nodeId, 'node-win');
  assert.equal(createdAgent.projects?.[0]?.projectNodeId, 'node-win');

  await act(async () => {
    updatedAgent = await ctxHolder.current!.updateAgent(
      'win-qa-2',
      { name: 'Win 验收 2 号（已改名）' },
      'node-win',
    );
  });
  assert.equal(updatedAgent.nodeId, 'node-win');

  await act(async () => {
    everstoneAgent = await ctxHolder.current!.toggleEverstone('win-qa-2', true, 'node-win');
  });
  assert.equal(everstoneAgent.nodeId, 'node-win');
  assert.equal(everstoneAgent.everstone, true);

  await act(async () => {
    evolvedResult = await ctxHolder.current!.evolveAgent('win-qa-2', 8, 'node-win');
  });
  assert.equal(evolvedResult.agent.nodeId, 'node-win');
  assert.equal(evolvedResult.agent.avatarPokemonId, 8);

  const storedQa = ctxHolder.current!.agents.find((a) => a.id === 'win-qa-2');
  const storedDev = ctxHolder.current!.agents.find((a) => a.id === 'win-dev-3');
  assert.equal(storedQa?.nodeId, 'node-win');
  assert.equal(storedQa?.nodeName, 'Win工作机');
  assert.equal(storedQa?.avatarPokemonId, 8);
  assert.equal(storedDev?.nodeId, 'node-win');
  assert.equal(storedDev?.projects?.[0]?.projectNodeId, 'node-win');
});

test('AgentsProvider translates outbound agentNodeId and normalizes remote member responses for same-node and Hub-borrowed bindings', async () => {
  mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: [] }));
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url === '/api/agents/templates') {
      return makeJsonResponse({ globalTemplate: null, roleTemplates: [] });
    }
    return makeJsonResponse({});
  });

  mockTaskAddMember.mockImplementation(
    async (_projectId: string, body: { agentId: string; agentNodeId?: string; memberRole?: string }) =>
      makeJsonResponse({
        members: [
          {
            projectNodeId: 'node-win',
            projectId: 'app-core',
            agentId: body.agentId,
            agentNodeId: body.agentNodeId ?? 'node-win',
            memberRole: body.memberRole ?? 'member',
            joinedAt: '2026-12-07T00:00:00.000Z',
            unboundAt: null,
            agent: {
              id: body.agentId,
              nodeId: body.agentNodeId ?? 'node-win',
              name: body.agentId,
              role: '项目验收',
              provider: 'agy',
              sessionId: 'sess-1',
              avatarPokemonId: 7,
              workspaceDir: 'D:/workbench/agents/x',
              launchCwd: 'D:/workbench/friday',
              status: 'active',
            },
          },
        ],
      }),
  );

  mockTaskListMembers.mockResolvedValue(
    makeJsonResponse({
      members: [
        {
          projectNodeId: 'node-win',
          projectId: 'app-core',
          agentId: 'win-qa-2',
          agentNodeId: 'node-win',
          memberRole: 'pm',
          joinedAt: '2026-12-07T00:00:00.000Z',
          unboundAt: null,
          agent: {
            id: 'win-qa-2',
            nodeId: 'node-win',
            name: 'Win 验收 2 号',
            role: '项目验收',
            provider: 'agy',
            sessionId: 'sess-win',
            avatarPokemonId: 7,
            workspaceDir: 'D:/workbench/agents/win-qa-2',
            launchCwd: 'D:/workbench/friday',
            status: 'active',
          },
        },
        {
          projectNodeId: 'node-win',
          projectId: 'app-core',
          agentId: 'mac-eng-1',
          agentNodeId: 'local',
          memberRole: 'dev',
          joinedAt: '2026-12-07T00:00:00.000Z',
          unboundAt: null,
          agent: {
            id: 'mac-eng-1',
            nodeId: 'local',
            name: '工程 1 号',
            role: '工程全栈',
            provider: 'agy',
            sessionId: 'sess-mac',
            avatarPokemonId: 7,
            workspaceDir: '/Users/dev/workbench/agents/mac-eng-1',
            launchCwd: '/Users/dev/workbench/friday',
            status: 'active',
          },
        },
      ],
    }),
  );

  const ctxHolder: { current: ReturnType<typeof useAgents> | null } = { current: null };
  function MemberPerspectiveHarness() {
    const ctx = useAgents();
    useEffect(() => {
      ctxHolder.current = ctx;
    }, [ctx]);
    return <div data-testid="member-harness" />;
  }

  render(
    <AgentsProvider>
      <MemberPerspectiveHarness />
    </AgentsProvider>,
  );

  await waitFor(() => {
    assert.ok(ctxHolder.current !== null);
  });

  // 1. Same-node binding: sends canonical agentNodeId ('node-win') directly without v2 perspective translation.
  let sameNodeResult!: ProjectMemberRecord[];
  await act(async () => {
    sameNodeResult = await ctxHolder.current!.addProjectMember(
      'app-core',
      { agentId: 'win-qa-2', agentNodeId: 'node-win', memberRole: 'pm' },
      'node-win',
    );
  });
  assert.deepEqual(mockTaskAddMember.mock.calls[0], [
    'app-core',
    { agentId: 'win-qa-2', agentNodeId: 'node-win', memberRole: 'pm' },
    'node-win',
  ]);
  assert.equal(sameNodeResult[0]?.projectNodeId, 'node-win');
  assert.equal(sameNodeResult[0]?.agentNodeId, 'node-win');
  assert.equal(sameNodeResult[0]?.agent?.nodeId, 'node-win');

  // 2. Cross-node binding: sends canonical agentNodeId ('local') directly without rewriting to 'hub'.
  let borrowedHubResult!: ProjectMemberRecord[];
  await act(async () => {
    borrowedHubResult = await ctxHolder.current!.addProjectMember(
      'app-core',
      { agentId: 'mac-eng-1', agentNodeId: 'local', memberRole: 'dev' },
      'node-win',
    );
  });
  assert.deepEqual(mockTaskAddMember.mock.calls[1], [
    'app-core',
    { agentId: 'mac-eng-1', agentNodeId: 'local', memberRole: 'dev' },
    'node-win',
  ]);
  assert.equal(borrowedHubResult[0]?.projectNodeId, 'node-win');
  assert.equal(borrowedHubResult[0]?.agentNodeId, 'local');
  assert.equal(borrowedHubResult[0]?.agent?.nodeId, 'local');

  // 3. refreshProjectMembers restores both local (remote self) and hub (Mac Hub) rows accurately.
  let refreshed!: ProjectMemberRecord[];
  await act(async () => {
    refreshed = await ctxHolder.current!.refreshProjectMembers('app-core', 'node-win');
  });
  assert.deepEqual(
    refreshed.map((m) => ({
      agentId: m.agentId,
      projectNodeId: m.projectNodeId,
      agentNodeId: m.agentNodeId,
      nestedNodeId: m.agent?.nodeId,
    })),
    [
      { agentId: 'win-qa-2', projectNodeId: 'node-win', agentNodeId: 'node-win', nestedNodeId: 'node-win' },
      { agentId: 'mac-eng-1', projectNodeId: 'node-win', agentNodeId: 'local', nestedNodeId: 'local' },
    ],
  );
});

test('resolveAgentPokemonSpec honors explicit avatarPokemonId and falls back to FRIDAY_POKEMON for unset _friday', async () => {
  const { resolveAgentPokemonSpec } = await import('@/modules/agents/types');
  const { FRIDAY_POKEMON } = await import('@/modules/group-chat');

  const fridayFallback = resolveAgentPokemonSpec({
    id: '_friday',
    nodeId: 'local',
    name: '星期五',
    avatarPokemonId: null,
  });
  assert.equal(fridayFallback, FRIDAY_POKEMON);

  const fridayCustom = resolveAgentPokemonSpec({
    id: '_friday',
    nodeId: 'node-win',
    name: '星期五 · Win',
    avatarPokemonId: 7,
  });
  assert.notEqual(fridayCustom, FRIDAY_POKEMON);
  assert.equal(fridayCustom.id, 7);

  const regularWith493 = resolveAgentPokemonSpec({
    id: 'regular-eng',
    nodeId: 'local',
    name: '普通工程',
    avatarPokemonId: 493,
  });
  assert.notEqual(regularWith493, FRIDAY_POKEMON);
  assert.equal(regularWith493.id, 493);
});

test('SidebarAgentsPanel and TeamBoard route remote coordinator agents (role=总控) to taskId=_friday with remote nodeId for both terminal and DM', async () => {
  const remoteCoordinator: AgentRecord = {
    id: 'friday-win',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '星期五 · Win',
    role: '总控',
    provider: 'agy',
    sessionId: null,
    avatarPokemonId: 493,
    workspaceDir: 'D:/workbench/tasks/_friday',
    launchCwd: 'D:/workbench/tasks/_friday',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    alive: false,
    busy: false,
    projects: [],
  };

  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: [SAMPLE_AGENTS[0], remoteCoordinator] }));
  mockStartDmChannel.mockClear();
  mockLaunchTaskTerminal.mockClear();

  // 1. SidebarAgentsPanel: click row -> AgentDetailDrawer -> remote coordinator terminal + DM
  const sidebarRender = render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );

  fireEvent.click(await screen.findByTestId('agent-row-open-friday-win'));
  fireEvent.click(screen.getByTestId('mock-drawer-dm-btn'));
  assert.deepEqual(mockStartDmChannel.mock.calls.at(-1)?.[0], {
    toTaskId: '_friday',
    toNodeId: 'node-win',
    toAgentId: 'friday-win',
  });

  fireEvent.click(screen.getByTestId('mock-drawer-terminal-btn'));
  assert.equal(mockLaunchTaskTerminal.mock.calls.at(-1)?.[0]?.taskId, '_friday');
  assert.equal(mockLaunchTaskTerminal.mock.calls.at(-1)?.[0]?.nodeId, 'node-win');
  assert.equal(mockLaunchTaskTerminal.mock.calls.at(-1)?.[0]?.agentId, 'friday-win');
  sidebarRender.unmount();

  // 2. TeamBoard: remote coordinator terminal + DM
  mockStartDmChannel.mockClear();
  mockLaunchTaskTerminal.mockClear();
  render(
    <AgentsProvider>
      <TeamBoard />
    </AgentsProvider>,
  );

  fireEvent.click(await screen.findByTestId('team-filter-dept-node-win'));
  const boardCard = await screen.findByTestId('team-agent-card-friday-win');
  fireEvent.click(within(boardCard).getByRole('button', { name: '发起单聊' }));
  assert.deepEqual(mockStartDmChannel.mock.calls.at(-1)?.[0], {
    toTaskId: '_friday',
    toNodeId: 'node-win',
    toAgentId: 'friday-win',
  });

  fireEvent.click(within(boardCard).getByRole('button', { name: '启动终端' }));
  assert.equal(mockLaunchTaskTerminal.mock.calls.at(-1)?.[0]?.taskId, '_friday');
  assert.equal(mockLaunchTaskTerminal.mock.calls.at(-1)?.[0]?.nodeId, 'node-win');
  assert.equal(mockLaunchTaskTerminal.mock.calls.at(-1)?.[0]?.agentId, 'friday-win');
});

test('AgentEditModal reset session requires two-step confirmation, calls resetSession API, and hides button when no sessionId', async () => {
  const activeWithSession: AgentRecord = {
    ...SAMPLE_AGENTS[1]!,
    id: 'agent-fe',
    nodeId: 'node-win',
    sessionId: 'sess-fe-live',
  };
  const resetResult: AgentRecord = {
    ...activeWithSession,
    sessionId: null,
    alive: false,
    busy: false,
  };
  let currentAgents: AgentRecord[] = [activeWithSession];
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: currentAgents }));
  mockAgentsResetSession.mockImplementation(async () => {
    currentAgents = [resetResult];
    return makeJsonResponse({ ok: true, agent: resetResult });
  });

  const { rerender } = render(
    <AgentsProvider>
      <AgentEditModal open agent={activeWithSession} onClose={vi.fn()} />
    </AgentsProvider>,
  );

  // Active agent folds session reset & archive under「更多管理选项」by default; expanding shows reset button without archived delete section.
  assert.equal(screen.queryByTestId('agent-edit-reset-session-btn'), null);
  fireEvent.click(screen.getByTestId('agent-edit-advanced-toggle'));
  const resetBtn = await screen.findByTestId('agent-edit-reset-session-btn');
  assert.equal(screen.queryByTestId('agent-edit-delete-section'), null);

  // Step 1: clicking opens inline confirmation without calling API yet.
  fireEvent.click(resetBtn);
  const confirmBox = await screen.findByTestId('agent-edit-reset-confirm');
  assert.ok(within(confirmBox).getByTestId('agent-edit-reset-confirm-btn'));
  assert.equal(mockAgentsResetSession.mock.calls.length, 0);

  // Cancelling hides confirmation and does not call API.
  fireEvent.click(screen.getByTestId('agent-edit-reset-cancel-btn'));
  assert.equal(screen.queryByTestId('agent-edit-reset-confirm'), null);
  assert.equal(mockAgentsResetSession.mock.calls.length, 0);

  // Step 2: confirm calls POST /api/agents/:id/reset-session with nodeId and refreshes list.
  fireEvent.click(screen.getByTestId('agent-edit-reset-session-btn'));
  fireEvent.click(await screen.findByTestId('agent-edit-reset-confirm-btn'));

  await waitFor(() => {
    assert.deepEqual(mockAgentsResetSession.mock.calls, [['agent-fe', 'node-win']]);
  });
  await waitFor(() => {
    assert.equal(screen.queryByTestId('agent-edit-reset-session-btn'), null);
  });

  // Agent without sessionId never shows the reset button.
  rerender(
    <AgentsProvider>
      <AgentEditModal open agent={resetResult} onClose={vi.fn()} />
    </AgentsProvider>,
  );
  assert.equal(screen.queryByTestId('agent-edit-reset-session-btn'), null);
});

test('Archived agent permanent delete requires two-step confirmation in both AgentEditModal and TeamBoard', async () => {
  const archivedAgent: AgentRecord = {
    ...SAMPLE_AGENTS[2]!,
    id: 'agent-retired',
    nodeId: 'node-win',
    name: '退休训练师',
    status: 'archived',
    sessionId: null,
  };
  let currentAgents: AgentRecord[] = [SAMPLE_AGENTS[0]!, archivedAgent];
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: currentAgents }));
  mockAgentsDelete.mockImplementation(async () => {
    currentAgents = [SAMPLE_AGENTS[0]!];
    return makeJsonResponse({ ok: true, agentId: 'agent-retired' });
  });

  // 1. AgentEditModal: archived agent shows delete button -> 2-step confirmation -> DELETE API + onDeleted + onClose.
  const onClose = vi.fn();
  const onDeleted = vi.fn();
  const editRender = render(
    <AgentsProvider>
      <AgentEditModal open agent={archivedAgent} onClose={onClose} onDeleted={onDeleted} />
    </AgentsProvider>,
  );

  const editDeleteBtn = await screen.findByTestId('agent-edit-delete-btn');
  fireEvent.click(editDeleteBtn);
  const editConfirmBox = await screen.findByTestId('agent-edit-delete-confirm');
  assert.ok(editConfirmBox.textContent?.includes('永久移除员工记录'));
  assert.equal(mockAgentsDelete.mock.calls.length, 0);

  fireEvent.click(screen.getByTestId('agent-edit-delete-confirm-btn'));
  await waitFor(() => {
    assert.deepEqual(mockAgentsDelete.mock.calls, [['agent-retired', 'node-win']]);
  });
  assert.equal(onDeleted.mock.calls.length, 1);
  assert.equal(onClose.mock.calls.length, 1);
  editRender.unmount();

  // 2. TeamBoard: archived card delete button -> confirmation dialog -> DELETE API.
  currentAgents = [SAMPLE_AGENTS[0]!, archivedAgent];
  mockAgentsDelete.mockClear();

  render(
    <AgentsProvider>
      <TeamBoard />
    </AgentsProvider>,
  );

  // Expand bottom collapsible archived agents section.
  fireEvent.click(await screen.findByTestId('team-archived-toggle'));
  const cardDeleteBtn = await screen.findByTestId('team-card-delete-agent-retired');
  fireEvent.click(cardDeleteBtn);

  const modal = await screen.findByTestId('agent-context-confirm-modal');
  assert.ok(modal.textContent?.includes('永久移除'));
  assert.equal(mockAgentsDelete.mock.calls.length, 0);

  fireEvent.click(screen.getByTestId('agent-context-confirm-modal-confirm'));
  await waitFor(() => {
    assert.deepEqual(mockAgentsDelete.mock.calls, [['agent-retired', 'node-win']]);
  });
  await waitFor(() => {
    assert.equal(screen.queryByTestId('agent-context-confirm-modal'), null);
  });
});

test('Unpicked coordinator (avatarPokemonId=null) can pick first Pokemon in AgentEditModal and AgentCreateModal allows free Pokemon choice for 总控', async () => {
  const unpickedCoordinator: AgentRecord = {
    ...SAMPLE_AGENTS[0]!,
    id: '_friday',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '星期五 · Win',
    role: '总控',
    avatarPokemonId: null,
    sessionId: null,
  };
  let currentAgents: AgentRecord[] = [unpickedCoordinator];
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: currentAgents }));
  mockAgentsUpdate.mockImplementation(async (_id: string, patch: { avatarPokemonId?: number }) => {
    const updated: AgentRecord = { ...unpickedCoordinator, avatarPokemonId: patch.avatarPokemonId ?? 7 };
    currentAgents = [updated];
    return makeJsonResponse({ agent: updated });
  });

  // 1. AgentEditModal allows first-time selection when avatarPokemonId is null, then locks after pick.
  const editRender = render(
    <AgentsProvider>
      <AgentEditModal open agent={unpickedCoordinator} onClose={vi.fn()} />
    </AgentsProvider>,
  );

  const pickBtn = await screen.findByTestId('agent-edit-pick-pokemon-btn');
  fireEvent.click(pickBtn);
  assert.ok(await screen.findByTestId('mock-pokemon-avatar-picker'));
  fireEvent.click(screen.getByTestId('mock-picker-select-squirtle'));

  await waitFor(() => {
    assert.deepEqual(mockAgentsUpdate.mock.calls, [['_friday', { avatarPokemonId: 7 }, 'node-win']]);
  });
  await waitFor(() => {
    assert.equal(screen.queryByTestId('agent-edit-pick-pokemon-btn'), null);
  });
  editRender.unmount();

  // 2. AgentCreateModal lets a new 总控 freely choose a non-493 Pokemon.
  mockAgentsCreate.mockImplementation(async (payload: Record<string, unknown>) =>
    makeJsonResponse({
      agent: {
        ...unpickedCoordinator,
        id: 'friday-linux',
        name: String(payload.name ?? '星期五 · Linux'),
        role: String(payload.role ?? '总控'),
        avatarPokemonId: Number(payload.avatarPokemonId ?? 7),
      },
    }),
  );

  render(
    <AgentsProvider>
      <AgentCreateModal open onClose={vi.fn()} />
    </AgentsProvider>,
  );

  await screen.findByTestId('agent-create-modal');
  // Select 总控 role.
  const roleSelectTrigger = screen.getByTestId('agent-create-role-select');
  fireEvent.click(roleSelectTrigger);
  fireEvent.click(await screen.findByRole('option', { name: '总控' }));

  // Open avatar picker and choose Squirtle (#7) instead of locked #493.
  fireEvent.click(screen.getByTestId('agent-create-pick-starter'));
  fireEvent.click(await screen.findByTestId('mock-picker-select-squirtle'));

  // Fill name and submit.
  fireEvent.change(screen.getByTestId('agent-create-name-input'), { target: { value: '星期五 · Linux' } });
  fireEvent.click(screen.getByTestId('agent-create-submit'));

  await waitFor(() => {
    assert.equal(mockAgentsCreate.mock.calls.length, 1);
  });
  const createPayload = mockAgentsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
  assert.equal(createPayload.role, '总控');
  assert.equal(createPayload.avatarPokemonId, 7);
});

test('AgentCreateModal probes available providers per node, auto-switches to claude on claude-only node, ignores stale responses, and degrades gracefully on error', async () => {
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: SAMPLE_AGENTS }));
  mockAgentsCreate.mockImplementation(async (payload: Record<string, unknown>, nodeId?: string) =>
    makeJsonResponse({
      agent: {
        ...SAMPLE_AGENTS[1]!,
        id: 'linux-eng-1',
        nodeId: nodeId || 'local',
        name: String(payload.name ?? 'Linux 工程'),
        provider: String(payload.provider ?? 'claude'),
      },
    }),
  );

  // Slow response for 'local' to verify race protection when user switches node quickly.
  let resolveSlowLocal!: (res: Response) => void;
  const slowLocalPromise = new Promise<Response>((resolve) => {
    resolveSlowLocal = resolve;
  });

  mockProvidersAvailable.mockImplementation(async (nodeId?: string) => {
    if (!nodeId || nodeId === 'local') {
      return slowLocalPromise;
    }
    if (nodeId === 'node-win') {
      return makeJsonResponse({
        success: true,
        data: {
          probedAt: '2026-12-12T10:00:00.000Z',
          cached: false,
          providers: [
            { provider: 'agy', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'codex', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'claude', installed: true, binaryPath: '/usr/bin/claude', version: '2.1.0', supportsManagedAgent: true },
            { provider: 'opencode', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'pi', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'gemini', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
          ],
        },
      });
    }
    return new Response('Not Found', { status: 404 });
  });

  const firstRender = render(
    <AgentsProvider>
      <AgentCreateModal open defaultNodeId="local" onClose={vi.fn()} />
    </AgentsProvider>,
  );

  await screen.findByTestId('agent-create-modal');
  // Redundant host-node dropdown is removed; target node inherits outer selection and shows a light badge next to title.
  assert.equal(screen.queryByTestId('agent-create-node-select'), null);
  assert.ok(screen.getByTestId('agent-create-host-node-badge'));

  // Re-render targeting remote claude-only node ('node-win') before slow 'local' response resolves.
  firstRender.rerender(
    <AgentsProvider>
      <AgentCreateModal open defaultNodeId="node-win" onClose={vi.fn()} />
    </AgentsProvider>,
  );
  assert.equal(screen.getByTestId('agent-create-host-node-badge').textContent, 'Win工作机');

  // Auto-switches from default 'agy' to 'claude', disables agy/codex and labels them 未安装.
  await waitFor(() => {
    assert.equal(screen.getByTestId('agent-create-provider-claude').getAttribute('aria-pressed'), 'true');
  });
  const agyBtn = screen.getByTestId('agent-create-provider-agy') as HTMLButtonElement;
  const codexBtn = screen.getByTestId('agent-create-provider-codex') as HTMLButtonElement;
  const claudeBtn = screen.getByTestId('agent-create-provider-claude') as HTMLButtonElement;
  assert.equal(agyBtn.disabled, true);
  assert.equal(codexBtn.disabled, true);
  assert.equal(claudeBtn.disabled, false);
  assert.equal(screen.getByTestId('agent-create-provider-uninstalled-agy').textContent, '未安装');
  assert.equal(screen.getByTestId('agent-create-provider-uninstalled-codex').textContent, '未安装');
  assert.equal(screen.queryByTestId('agent-create-provider-uninstalled-claude'), null);

  // Now resolve the stale slow 'local' response -> must NOT overwrite remote claude-only state.
  await act(async () => {
    resolveSlowLocal(
      makeJsonResponse({
        success: true,
        data: {
          probedAt: '2026-12-12T10:00:00.000Z',
          cached: false,
          providers: [
            { provider: 'agy', installed: true, binaryPath: '/usr/local/bin/agy', version: '1.0.0', supportsManagedAgent: true },
            { provider: 'codex', installed: true, binaryPath: '/usr/local/bin/codex', version: '1.0.0', supportsManagedAgent: true },
            { provider: 'claude', installed: true, binaryPath: '/usr/local/bin/claude', version: '2.1.0', supportsManagedAgent: true },
            { provider: 'opencode', installed: true, binaryPath: '/usr/local/bin/opencode', version: '0.5.0', supportsManagedAgent: true },
            { provider: 'pi', installed: true, binaryPath: '/usr/local/bin/pi', version: '0.3.0', supportsManagedAgent: true },
            { provider: 'gemini', installed: true, binaryPath: '/usr/local/bin/gemini', version: '0.9.0', supportsManagedAgent: true },
          ],
        },
      }),
    );
    await Promise.resolve();
  });
  assert.equal((screen.getByTestId('agent-create-provider-agy') as HTMLButtonElement).disabled, true);
  assert.equal(screen.getByTestId('agent-create-provider-claude').getAttribute('aria-pressed'), 'true');

  // Submitting sends provider='claude' to 'node-win'.
  fireEvent.click(screen.getByTestId('agent-create-pick-starter'));
  fireEvent.click(await screen.findByTestId('mock-picker-select-squirtle'));
  fireEvent.change(screen.getByTestId('agent-create-name-input'), { target: { value: '小新前端' } });
  fireEvent.click(screen.getByTestId('agent-create-submit'));

  await waitFor(() => {
    assert.equal(mockAgentsCreate.mock.calls.length, 1);
  });
  const submittedPayload = mockAgentsCreate.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
  assert.equal(submittedPayload?.provider, 'claude');
  assert.equal(mockAgentsCreate.mock.calls[0]?.[1], 'node-win');
  firstRender.unmount();

  // Graceful degradation when endpoint errors / returns 404 on older or offline node: all buttons remain enabled.
  mockProvidersAvailable.mockRejectedValueOnce(new Error('node offline'));
  render(
    <AgentsProvider>
      <AgentCreateModal open onClose={vi.fn()} />
    </AgentsProvider>,
  );
  await screen.findByTestId('agent-create-modal');
  await act(async () => {
    await Promise.resolve();
  });
  assert.equal((screen.getByTestId('agent-create-provider-agy') as HTMLButtonElement).disabled, false);
  assert.equal((screen.getByTestId('agent-create-provider-codex') as HTMLButtonElement).disabled, false);
  assert.equal((screen.getByTestId('agent-create-provider-claude') as HTMLButtonElement).disabled, false);
});

test('AgentEditModal displays read-only 6-engine badge and never bypasses switch-provider via PATCH', async () => {
  const remoteAgentWithGemini: AgentRecord = {
    ...SAMPLE_AGENTS[1]!,
    id: 'agent-xiaoxin-1',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '小新全栈',
    provider: 'gemini',
    sessionId: null,
  };
  let currentAgents: AgentRecord[] = [remoteAgentWithGemini];
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: currentAgents }));
  mockAgentsUpdate.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
    const updated = { ...remoteAgentWithGemini, ...patch };
    currentAgents = [updated];
    return makeJsonResponse({ agent: updated });
  });

  const onClose = vi.fn();
  render(
    <AgentsProvider>
      <AgentEditModal open agent={remoteAgentWithGemini} onClose={onClose} />
    </AgentsProvider>,
  );

  // When onRequestSwitchProvider is not supplied, the read-only provider placeholder block is hidden, and PATCH never submits provider.
  assert.equal(screen.queryByTestId('agent-edit-provider-readonly'), null);
  assert.equal(screen.queryByTestId('agent-edit-provider-claude'), null);

  fireEvent.click(screen.getByTestId('agent-edit-submit'));
  await waitFor(() => {
    assert.equal(mockAgentsUpdate.mock.calls.length, 1);
  });
  assert.deepEqual(mockAgentsUpdate.mock.calls[0], [
    'agent-xiaoxin-1',
    {
      name: '小新全栈',
      role: '工程全栈',
      status: 'active',
    },
    'node-win',
  ]);
  assert.equal(onClose.mock.calls.length, 1);
});

test('Clicking edit inside AgentDetailDrawer closes the drawer immediately and opens AgentEditModal above drawer z-index via portal', async () => {
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: SAMPLE_AGENTS }));

  // 1. SidebarAgentsPanel: open drawer -> click edit -> drawer closes, edit modal renders on document.body with z-[9900].
  const sidebarRender = render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );

  fireEvent.click(await screen.findByTestId('agent-row-open-agent-fe'));
  assert.ok(screen.getByTestId('mock-agent-detail-drawer'));

  fireEvent.click(screen.getByTestId('mock-drawer-edit-btn'));
  assert.equal(screen.queryByTestId('mock-agent-detail-drawer'), null);
  const sidebarEditModal = await screen.findByTestId('agent-edit-modal');
  assert.equal(sidebarEditModal.parentElement, document.body);
  assert.ok(sidebarEditModal.className.includes('z-[9900]'));
  sidebarRender.unmount();

  // 2. TeamBoard: open drawer -> click edit -> drawer closes, edit modal opens above drawer.
  render(
    <AgentsProvider>
      <TeamBoard />
    </AgentsProvider>,
  );

  const card = await screen.findByTestId('team-agent-card-agent-fe');
  fireEvent.click(card);
  assert.ok(screen.getByTestId('mock-agent-detail-drawer'));

  fireEvent.click(screen.getByTestId('mock-drawer-edit-btn'));
  assert.equal(screen.queryByTestId('mock-agent-detail-drawer'), null);
  const boardEditModal = await screen.findByTestId('agent-edit-modal');
  assert.equal(boardEditModal.parentElement, document.body);
  assert.ok(boardEditModal.className.includes('z-[9900]'));
});

test('SidebarAgentsPanel supports embedded flow mode and shows 空闲 badge only for active non-coordinator agents with 0 active projects', async () => {
  const idleCoordinator: AgentRecord = {
    ...SAMPLE_AGENTS[0]!,
    id: 'friday-win',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '星期五 · Win',
    role: '总控',
    projects: [],
  };
  const archivedProjOnlyEngineer: AgentRecord = {
    ...SAMPLE_AGENTS[1]!,
    id: 'agent-idle-only-archived',
    name: '空闲全栈',
    projects: [
      {
        projectId: 'proj-old',
        projectNodeId: 'local',
        projectTitle: '旧项目',
        projectStatus: 'archived',
        memberRole: 'member',
        joinedAt: '2026-11-01T00:00:00.000Z',
      },
    ],
  };

  mockAgentsList.mockImplementation(async () =>
    makeJsonResponse({
      agents: [SAMPLE_AGENTS[0]!, SAMPLE_AGENTS[1]!, SAMPLE_AGENTS[2]!, idleCoordinator, archivedProjOnlyEngineer],
    }),
  );

  render(
    <AgentsProvider>
      <SidebarAgentsPanel embedded />
    </AgentsProvider>,
  );

  const panel = await screen.findByTestId('sidebar-agents-panel');
  assert.equal(panel.getAttribute('data-embedded'), 'true');
  assert.equal(panel.className.includes('h-full'), false);
  const innerList = panel.firstElementChild as HTMLElement;
  assert.equal(innerList.className.includes('overflow-y-auto'), false);

  // Decluttered SidebarAgentsPanel omits redundant '空闲' badges on all rows.
  assert.equal(screen.queryByTestId('sidebar-agent-idle-badge-agent-gpu'), null);
  assert.equal(screen.queryByTestId('sidebar-agent-idle-badge-agent-idle-only-archived'), null);
  assert.equal(screen.queryByTestId('sidebar-agent-idle-badge-_friday'), null);
  assert.equal(screen.queryByTestId('sidebar-agent-idle-badge-friday-win'), null);
  assert.equal(screen.queryByTestId('sidebar-agent-idle-badge-agent-fe'), null);
});

test('TeamBoard supports embedded workbench mode (external search & node filters) and displays 空闲 badge on unassigned non-coordinator cards', async () => {
  const idleCoordinator: AgentRecord = {
    ...SAMPLE_AGENTS[0]!,
    id: 'friday-win',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '星期五 · Win',
    role: '总控',
    projects: [],
  };
  const archivedAgent: AgentRecord = {
    ...SAMPLE_AGENTS[2]!,
    id: 'agent-retired',
    name: '已归档训练师',
    status: 'archived',
    projects: [],
  };

  mockAgentsList.mockImplementation(async () =>
    makeJsonResponse({
      agents: [SAMPLE_AGENTS[0]!, SAMPLE_AGENTS[1]!, SAMPLE_AGENTS[2]!, idleCoordinator, archivedAgent],
    }),
  );

  // 1. Embedded mode with externalSelectedNodeIds=['node-win'] and no search: drops top toolbar & independent scroll, filters to node-win, shows 空闲 on agent-gpu only.
  const firstRender = render(
    <AgentsProvider>
      <TeamBoard embedded externalSelectedNodeIds={['node-win']} />
    </AgentsProvider>,
  );

  const board = await screen.findByTestId('team-board');
  assert.equal(board.getAttribute('data-embedded'), 'true');
  assert.equal(board.className.includes('h-full'), false);
  assert.equal(screen.queryByTestId('team-filter-dept-all'), null);
  assert.equal(screen.queryByTestId('team-board-search-input'), null);
  assert.ok(screen.getByTestId('team-embedded-header'));
  // C03 removes the redundant "团队 N" heading row; actions stay accessible when no toolbar portal host is mounted.
  assert.equal(screen.queryByTestId('team-embedded-count'), null);
  assert.ok(screen.getByRole('button', { name: '提示词模板' }));
  assert.ok(screen.getByRole('button', { name: '新建人员' }));

  // Local agents are filtered out; node-win agents are shown.
  assert.equal(screen.queryByTestId('team-agent-card-agent-fe'), null);
  assert.ok(screen.getByTestId('team-agent-card-agent-gpu'));
  assert.ok(screen.getByTestId('team-agent-card-friday-win'));

  // Decluttered GBA TeamBoard omits redundant '空闲' badge on all cards.
  assert.equal(screen.queryByTestId('team-card-idle-badge-agent-gpu'), null);
  assert.equal(screen.queryByTestId('team-card-idle-badge-friday-win'), null);
  firstRender.unmount();

  // 2. Embedded mode with externalSearchQuery='前端' across all nodes filters to agent-fe (who has active project -> no 空闲 badge).
  render(
    <AgentsProvider>
      <TeamBoard embedded externalSearchQuery="前端" />
    </AgentsProvider>,
  );
  await screen.findByTestId('team-agent-card-agent-fe');
  assert.equal(screen.queryByTestId('team-embedded-count'), null);
  assert.equal(screen.queryByTestId('team-agent-card-agent-gpu'), null);
  assert.equal(screen.queryByTestId('team-card-idle-badge-agent-fe'), null);
});

test('SidebarAgentsPanel persists node group expand/collapse state in localStorage and restores it on remount', async () => {
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: SAMPLE_AGENTS }));

  const firstRender = render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );

  const winToggle = await screen.findByTestId('agents-dept-toggle-node-win');
  assert.equal(winToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByTestId('agent-row-agent-gpu'));

  // Collapse node-win and verify persistence in localStorage.
  fireEvent.click(winToggle);
  assert.equal(winToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByTestId('agent-row-agent-gpu'), null);
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem('friday.v3.sidebar.agentNodeExpanded') ?? '{}'),
    { 'node-win': false },
  );
  firstRender.unmount();

  // Remounting restores node-win as collapsed while keeping local expanded.
  const secondRender = render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );
  const restoredWinToggle = await screen.findByTestId('agents-dept-toggle-node-win');
  assert.equal(restoredWinToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByTestId('agent-row-agent-gpu'), null);
  assert.equal(screen.getByTestId('agents-dept-toggle-local').getAttribute('aria-expanded'), 'true');

  // Re-expanding updates localStorage back to true and persists across remount.
  fireEvent.click(restoredWinToggle);
  assert.equal(restoredWinToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByTestId('agent-row-agent-gpu'));
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem('friday.v3.sidebar.agentNodeExpanded') ?? '{}'),
    { 'node-win': true },
  );
  secondRender.unmount();

  render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );
  const finalWinToggle = await screen.findByTestId('agents-dept-toggle-node-win');
  assert.equal(finalWinToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByTestId('agent-row-agent-gpu'));
});

test('SidebarAgentsPanel keeps paired offline remote nodes and their agents visible as offline read-only', async () => {
  mockNodesState = [
    ...DEFAULT_MOCK_NODES,
    { id: 'node-linux-off', displayName: '小新离线机', isLocal: false, status: 'offline', platform: 'linux' },
  ];
  mockAgentsList.mockImplementation(async () =>
    makeJsonResponse({
      agents: [
        ...SAMPLE_AGENTS,
        {
          ...SAMPLE_AGENTS[1],
          id: 'agent-linux-offline',
          name: '离线开发',
          nodeId: 'node-linux-off',
          sessionId: 'sess-linux-off',
        },
        {
          ...SAMPLE_AGENTS[1],
          id: 'agent-linux-archived',
          name: '离线归档',
          nodeId: 'node-linux-off',
          status: 'archived',
          sessionId: 'sess-linux-arch',
        },
      ],
    }),
  );

  render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );

  await screen.findByTestId('agent-row-agent-fe');
  assert.ok(screen.getByTestId('agent-row-agent-gpu'));
  assert.ok(screen.getByTestId('agents-dept-toggle-node-linux-off'));
  assert.ok(screen.getByTestId('agents-dept-offline-node-linux-off'));
  assert.ok(screen.getByTestId('agent-row-agent-linux-offline'));
  // Per-row 离线只读 badge is deduplicated in favor of the node-level 离线 badge + row data-node-offline="true".
  assert.equal(screen.getByTestId('agent-row-agent-linux-offline').getAttribute('data-node-offline'), 'true');
  assert.equal(screen.queryByTestId('sidebar-agent-offline-badge-agent-linux-offline'), null);
});

test('SidebarAgentsPanel and TeamBoard pass agent targetCwd to openTaskSession when workspaceDir is not a git repo', async () => {
  const deoxysAgent: AgentRecord = {
    ...SAMPLE_AGENTS[1],
    id: 'agent-e3b3ca',
    nodeId: 'local',
    name: '代欧奇希斯',
    provider: 'codex',
    sessionId: 'sess-deoxys-1',
    workspaceDir: '/Users/wangjintao/workbench/agents/agent-e3b3ca',
    launchCwd: '/Users/wangjintao/workbench/agents/agent-e3b3ca',
    projects: [
      {
        projectNodeId: 'local',
        projectId: 'task-management',
        projectTitle: 'Agent 任务管理系统',
        projectStatus: 'in_progress',
        memberRole: 'member',
        joinedAt: '2026-12-12T00:00:00.000Z',
      },
    ],
  };
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: [deoxysAgent] }));

  // 1. SidebarAgentsPanel passes targetCwd instead of undefined.
  const sidebarRender = render(
    <AgentsProvider>
      <SidebarAgentsPanel />
    </AgentsProvider>,
  );
  await screen.findByTestId('agent-row-agent-e3b3ca');
  fireEvent.click(screen.getByTestId('agent-row-open-agent-e3b3ca'));
  fireEvent.click(screen.getByTestId('mock-drawer-terminal-btn'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 1);
  assert.deepEqual(mockOpenTaskSession.mock.calls[0], [
    { provider: 'codex', id: 'sess-deoxys-1', label: '代欧奇希斯' },
    '/Users/wangjintao/workbench/agents/agent-e3b3ca',
    'task-management',
    'local',
  ]);
  sidebarRender.unmount();

  // 2. TeamBoard passes targetCwd instead of undefined.
  mockOpenTaskSession.mockClear();
  render(
    <AgentsProvider>
      <TeamBoard />
    </AgentsProvider>,
  );
  await screen.findByTestId('team-agent-card-agent-e3b3ca');
  fireEvent.click(screen.getByTestId('team-card-terminal-agent-e3b3ca'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 1);
  assert.deepEqual(mockOpenTaskSession.mock.calls[0], [
    { provider: 'codex', id: 'sess-deoxys-1', label: '代欧奇希斯' },
    '/Users/wangjintao/workbench/agents/agent-e3b3ca',
    'task-management',
    'local',
  ]);
});

test('TeamBoard opens agent detail on friday:open-workbench-detail and dispatches friday:workbench-detail-return on close', async () => {
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: SAMPLE_AGENTS }));
  const returnEvents: unknown[] = [];
  const onReturn = (event: Event) => {
    returnEvents.push((event as CustomEvent).detail);
  };
  window.addEventListener('friday:workbench-detail-return', onReturn);

  try {
    render(
      <AgentsProvider>
        <TeamBoard embedded />
      </AgentsProvider>,
    );
    await screen.findByTestId('team-agent-card-agent-fe');

    act(() => {
      window.dispatchEvent(
        new CustomEvent('friday:open-workbench-detail', {
          detail: {
            kind: 'agent',
            id: 'agent-fe',
            nodeId: 'local',
            returnTo: { panel: 'pokedex-board' },
          },
        }),
      );
    });

    const drawer = await screen.findByTestId('mock-agent-detail-drawer');
    assert.equal(drawer.getAttribute('data-agent-id'), 'agent-fe');

    fireEvent.click(screen.getByTestId('mock-drawer-close-btn'));
    assert.equal(screen.queryByTestId('mock-agent-detail-drawer'), null);
    assert.deepEqual(returnEvents, [{ returnTo: { panel: 'pokedex-board' } }]);
  } finally {
    window.removeEventListener('friday:workbench-detail-return', onReturn);
  }
});

test('AgentCreateModal locks target node at open time and blocks submission without falling back to local when target node goes offline', async () => {
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: SAMPLE_AGENTS }));
  mockNodesState = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
  ];

  const { rerender } = render(
    <AgentsProvider>
      <AgentCreateModal open defaultNodeId="node-win" onClose={vi.fn()} />
    </AgentsProvider>,
  );

  await screen.findByTestId('agent-create-modal');
  assert.equal(screen.getByTestId('agent-create-host-node-badge').textContent, 'Win工作机');
  assert.equal(screen.queryByTestId('agent-create-node-offline-banner'), null);

  // Pick starter & fill name while node-win is still online -> submit button becomes enabled.
  fireEvent.click(screen.getByTestId('agent-create-pick-starter'));
  fireEvent.click(await screen.findByTestId('mock-picker-select-squirtle'));
  fireEvent.change(screen.getByTestId('agent-create-name-input'), { target: { value: '掉线测试员' } });
  const submitBtn = screen.getByTestId('agent-create-submit') as HTMLButtonElement;
  assert.equal(submitBtn.disabled, false);

  // Target node disconnects while modal is open -> MUST stay locked on node-win, show offline banner, disable submit, and NEVER submit to local.
  mockNodesState = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'offline', platform: 'win32' },
  ];
  rerender(
    <AgentsProvider>
      <AgentCreateModal open defaultNodeId="node-win" onClose={vi.fn()} />
    </AgentsProvider>,
  );

  assert.equal(screen.getByTestId('agent-create-host-node-badge').textContent, 'Win工作机');
  assert.ok(screen.getByTestId('agent-create-node-offline-banner').textContent?.includes('Win工作机'));
  assert.equal((screen.getByTestId('agent-create-submit') as HTMLButtonElement).disabled, true);

  fireEvent.submit(screen.getByTestId('agent-create-submit').closest('form') as HTMLFormElement);
  await act(async () => {
    await Promise.resolve();
  });
  assert.equal(mockAgentsCreate.mock.calls.length, 0);
});

test('AgentCreateModal dynamically lists models and reasoning efforts per engine, clears old options on engine switch, and forwards model/reasoningEffort on submit', async () => {
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: SAMPLE_AGENTS }));
  mockProvidersAvailable.mockImplementation(async () =>
    makeJsonResponse({
      success: true,
      data: {
        probedAt: '2026-12-12T18:45:00.000Z',
        cached: false,
        providers: [
          {
            provider: 'agy',
            installed: true,
            binaryPath: '/usr/local/bin/agy',
            version: '1.0.0',
            supportsManagedAgent: true,
            models: [],
          },
          {
            provider: 'codex',
            installed: true,
            binaryPath: '/usr/local/bin/codex',
            version: '0.118.0',
            supportsManagedAgent: true,
            models: [
              {
                id: 'gpt-5.4',
                label: 'GPT-5.4',
                defaultReasoningEffort: 'medium',
                supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
              },
            ],
          },
          {
            provider: 'claude',
            installed: true,
            binaryPath: '/usr/local/bin/claude',
            version: '2.1.0',
            supportsManagedAgent: true,
            models: [
              {
                id: 'claude-sonnet-4-6',
                label: 'Claude Sonnet 4.6',
                defaultReasoningEffort: 'medium',
                supportedReasoningEfforts: ['low', 'medium', 'high'],
              },
            ],
          },
        ],
      },
    }),
  );
  mockAgentsCreate.mockResolvedValueOnce(
    makeJsonResponse({
      agent: {
        ...SAMPLE_AGENTS[1],
        id: 'agent-codex-model',
        name: '强推理全栈',
        provider: 'codex',
        model: 'gpt-5.4',
        reasoningEffort: 'xhigh',
      },
    }, 201),
  );

  render(
    <AgentsProvider>
      <AgentCreateModal open defaultNodeId="local" onClose={vi.fn()} />
    </AgentsProvider>,
  );

  await screen.findByTestId('agent-create-modal');
  // AGY advertises models: [] -> model selector stays hidden.
  await waitFor(() => {
    assert.equal(mockProvidersAvailable.mock.calls.length >= 1, true);
  });
  assert.equal(screen.queryByTestId('agent-create-model-select'), null);

  // Switch to Codex -> pick gpt-5.4 + xhigh.
  fireEvent.click(screen.getByTestId('agent-create-provider-codex'));
  const modelSelect = await screen.findByTestId('agent-create-model-select');
  fireEvent.click(modelSelect);
  fireEvent.click(screen.getByTestId('agent-create-model-select-option-gpt-5.4'));
  fireEvent.click(screen.getByTestId('agent-create-reasoning-select'));
  fireEvent.click(screen.getByTestId('agent-create-reasoning-select-option-xhigh'));
  assert.equal(screen.getByTestId('agent-create-model-select').getAttribute('data-value'), 'gpt-5.4');
  assert.equal(screen.getByTestId('agent-create-reasoning-select').getAttribute('data-value'), 'xhigh');

  // Switch to Claude -> old model (gpt-5.4) and reasoningEffort (xhigh) MUST be cleared immediately.
  fireEvent.click(screen.getByTestId('agent-create-provider-claude'));
  assert.equal(screen.getByTestId('agent-create-model-select').getAttribute('data-value'), '');
  assert.equal(screen.queryByTestId('agent-create-reasoning-select'), null);

  // Switch back to Codex, pick gpt-5.4 + xhigh, pick starter & name, and submit.
  fireEvent.click(screen.getByTestId('agent-create-provider-codex'));
  fireEvent.click(screen.getByTestId('agent-create-model-select'));
  fireEvent.click(screen.getByTestId('agent-create-model-select-option-gpt-5.4'));
  fireEvent.click(screen.getByTestId('agent-create-reasoning-select'));
  fireEvent.click(screen.getByTestId('agent-create-reasoning-select-option-xhigh'));
  fireEvent.click(screen.getByTestId('agent-create-pick-starter'));
  fireEvent.click(await screen.findByTestId('mock-picker-select-squirtle'));
  fireEvent.change(screen.getByTestId('agent-create-name-input'), { target: { value: '强推理全栈' } });
  fireEvent.click(screen.getByTestId('agent-create-submit'));

  await waitFor(() => {
    assert.equal(mockAgentsCreate.mock.calls.length, 1);
  });
  const payload = mockAgentsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
  assert.equal(payload.provider, 'codex');
  assert.equal(payload.model, 'gpt-5.4');
  assert.equal(payload.reasoningEffort, 'xhigh');
});

test('TeamBoard C03/C04/C14: portals 40px actions into #friday-workbench-toolbar-actions only when active, renders Pokémon-ID Easter-egg titles & busy 工作中 text', async () => {
  const teamSample: AgentRecord[] = [
    {
      ...SAMPLE_AGENTS[0]!,
      id: 'agent-deoxys',
      name: '普通别名',
      role: '项目验收',
      avatarPokemonId: 386,
      alive: true,
      busy: true,
      projects: [
        {
          projectId: 'p-1',
          projectNodeId: 'local',
          projectTitle: '核心项目',
          projectStatus: 'in_progress',
          memberRole: 'pm',
          joinedAt: '2026-12-12T00:00:00.000Z',
        },
      ],
    },
    {
      ...SAMPLE_AGENTS[0]!,
      id: 'agent-arceus-name-mismatch',
      name: '阿尔宙斯',
      role: '总控',
      avatarPokemonId: 1, // Bulbasaur has no Easter-egg title -> MUST NOT match by name!
      alive: true,
      busy: false,
      projects: [],
    },
  ];
  mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: teamSample }));

  render(
    <div data-testid="workbench-dock-panel">
      <div id="friday-workbench-toolbar-actions" data-testid="portal-slot" />
      <div data-testid="workbench-team-board-section" data-active="true">
        <AgentsProvider>
          <TeamBoard embedded />
        </AgentsProvider>
      </div>
    </div>,
  );

  await screen.findByTestId('team-agent-card-agent-deoxys');
  const slot = screen.getByTestId('portal-slot');
  assert.ok(within(slot).getByTestId('team-board-templates-button'));
  assert.ok(within(slot).getByTestId('team-board-create-button'));

  // C14: strictly by Pokémon ID (386 -> 外星人), NEVER by agent name (Bulbasaur named 阿尔宙斯 gets no title).
  assert.equal(screen.getByTestId('team-card-easter-egg-agent-deoxys').textContent, '外星人');
  assert.equal(screen.queryByTestId('team-card-easter-egg-agent-arceus-name-mismatch'), null);
  assert.equal(screen.getByTestId('team-card-pm-agent-deoxys').textContent, 'PM');
  assert.equal(screen.getByTestId('team-card-status-text-agent-deoxys').textContent, '工作中');
  assert.equal(screen.queryByTestId('team-card-status-text-agent-arceus-name-mismatch'), null);

  // P2 regression: Enter / Space on nested interactive button inside TeamBoard card must NOT open detail drawer.
  const nestedTerminalBtn = screen.getByTestId('team-card-terminal-agent-deoxys');
  fireEvent.keyDown(nestedTerminalBtn, { key: 'Enter' });
  fireEvent.keyDown(nestedTerminalBtn, { key: ' ' });
  assert.equal(Boolean(screen.queryByTestId('mock-agent-detail-drawer')), false);

  // Pressing Enter directly on the card itself opens the detail drawer.
  fireEvent.keyDown(screen.getByTestId('team-agent-card-agent-deoxys'), { key: 'Enter' });
  assert.equal(
    screen.getByTestId('mock-agent-detail-drawer').getAttribute('data-agent-id'),
    'agent-deoxys',
  );

  // v3.4.4 Track 3 (028 handoff/people.png): TeamBoard strictly keeps role-grouped 3-column grid,
  // direct card-to-profile click, original segmented PixelExpBar, and NO permanent left Hero Card or
  // extra view-mode switcher; only adds top-left straddling Pokéball + 4-state full-color dormant sprite.
  assert.equal(screen.queryByTestId('team-hero-card'), null);
  assert.equal(screen.queryByTestId('team-view-mode-select'), null);
  assert.equal(screen.queryByTestId('team-project-party-select'), null);

  const leadSection = screen.getByTestId('team-role-section-总控');
  const leadGrid = leadSection.querySelector('.lg\\:grid-cols-3');
  assert.ok(leadGrid, 'TeamBoard role section 总控 must retain 3-column card grid');
  assert.ok(within(leadGrid as HTMLElement).getByTestId('team-agent-card-agent-arceus-name-mismatch'));

  const qaSection = screen.getByTestId('team-role-section-项目验收');
  const qaGrid = qaSection.querySelector('.lg\\:grid-cols-3');
  assert.ok(qaGrid, 'TeamBoard role section 项目验收 must retain 3-column card grid');
  assert.ok(within(qaGrid as HTMLElement).getByTestId('team-agent-card-agent-deoxys'));

  const deoxysCard = screen.getByTestId('team-agent-card-agent-deoxys');
  assert.ok(deoxysCard.className.includes('overflow-visible'));
  assert.equal(deoxysCard.style.clipPath, 'none');
  const pokeball = screen.getByTestId('team-card-pokeball-agent-deoxys') as HTMLImageElement;
  assert.ok(pokeball.getAttribute('src')?.includes('/favicon.svg'));
  assert.ok(
    screen
      .getByTestId('team-card-exp-bar-agent-deoxys')
      .querySelector('[data-pixel-exp-bar="true"]'),
  );
  // Clicking the second card opens its detail drawer directly (no hover-only preview column).
  fireEvent.click(screen.getByTestId('team-agent-card-agent-arceus-name-mismatch'));
  assert.equal(
    screen.getByTestId('mock-agent-detail-drawer').getAttribute('data-agent-id'),
    'agent-arceus-name-mismatch',
  );
});

test('v3.4.5 #2 AgentEditModal: decluttered single-field role combobox, compact partner strip, no duplicate engine card, GBA cut buttons, and cancel does not write', async () => {
  const onClose = vi.fn();
  const onUpdated = vi.fn();
  const editAgent: AgentRecord = {
    ...SAMPLE_AGENTS[0]!,
    id: 'agent-giratina',
    name: '骑拉帝纳',
    role: '总控',
    avatarPokemonId: 487,
    status: 'active',
  };

  render(
    <AgentsProvider>
      <AgentEditModal
        open
        agent={editAgent}
        existingRoles={['总控', '项目验收', '工程全栈']}
        onClose={onClose}
        onUpdated={onUpdated}
        onRequestSwitchProvider={vi.fn()}
      />
    </AgentsProvider>,
  );

  const modal = screen.getByTestId('agent-edit-modal');
  // 1. No duplicate engine card even when deprecated onRequestSwitchProvider prop is passed.
  assert.equal(within(modal).queryByTestId('agent-edit-provider-readonly'), null);
  assert.equal(within(modal).queryByTestId('agent-edit-switch-provider-link'), null);

  // 2. Role candidates are collapsed by default (no duplicate permanent chip row beneath input).
  assert.equal(within(modal).queryByTestId('agent-edit-role-suggestions'), null);
  assert.equal(within(modal).queryByTestId('agent-edit-role-chip-总控'), null);

  // 3. Focusing role input expands combobox choices; Escape closes dropdown first without closing modal;
  // clicking the still-focused input re-expands candidates cleanly (`aria-expanded`: true -> false -> true).
  const roleInput = within(modal).getByTestId('agent-edit-role-input') as HTMLInputElement;
  fireEvent.focus(roleInput);
  assert.equal(roleInput.getAttribute('aria-expanded'), 'true');
  assert.ok(within(modal).getByTestId('agent-edit-role-suggestions'));
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.equal(roleInput.getAttribute('aria-expanded'), 'false');
  assert.equal(within(modal).queryByTestId('agent-edit-role-suggestions'), null);
  assert.equal(onClose.mock.calls.length, 0);
  fireEvent.click(roleInput);
  assert.equal(roleInput.getAttribute('aria-expanded'), 'true');
  assert.ok(within(modal).getByTestId('agent-edit-role-suggestions'));

  // 4. Selecting an existing role fills the input and collapses dropdown; typing a custom role also works.
  fireEvent.click(within(modal).getByTestId('agent-edit-role-chip-项目验收'));
  assert.equal(roleInput.value, '项目验收');
  assert.equal(within(modal).queryByTestId('agent-edit-role-suggestions'), null);
  fireEvent.change(roleInput, { target: { value: '架构治理' } });
  assert.equal(roleInput.value, '架构治理');

  // 5. All footer buttons use GBA cut styling with zero legacy rounded-lg / rounded-xl / rounded-md classes.
  const cancelBtn = within(modal).getByTestId('agent-edit-cancel');
  const submitBtn = within(modal).getByTestId('agent-edit-submit');
  assert.ok(cancelBtn.className.includes('friday-gba-btn-secondary'));
  assert.ok(submitBtn.className.includes('friday-gba-btn-primary'));
  assert.equal(modal.innerHTML.includes('rounded-lg'), false);
  assert.equal(modal.innerHTML.includes('rounded-xl'), false);
  assert.equal(modal.innerHTML.includes('rounded-md'), false);

  // 6. Cancel closes modal without writing any API mutation.
  fireEvent.click(cancelBtn);
  assert.equal(onClose.mock.calls.length, 1);
  assert.equal(mockAgentsUpdate.mock.calls.length, 0);
});
