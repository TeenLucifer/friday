import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { AgentRecord, AgentTemplateRecord } from '@/modules/agents/types';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

const mockAgentsList = vi.fn();
const mockAgentsCreate = vi.fn();
const mockAgentsListTemplates = vi.fn();
const mockAgentsAvailableProviders = vi.fn();
const mockAuthenticatedFetch = vi.fn();
const mockOpenTaskSession = vi.fn();
const mockLaunchTaskTerminal = vi.fn();

let mockNodesState: WorkbenchNodeInfo[] = [];
let mockBusySessionIds = new Set<string>();
let mockSnapshotsByNode: Record<string, { tasks: WorkbenchTask[]; availableRepos: Array<{ name: string; path: string }> }> = {};

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    user: { id: 'owner', username: 'owner' },
  }),
}));

vi.mock('@/modules/nodes', () => {
  const buildNodesValue = () => {
    const onlineNodes = mockNodesState.filter((node) => node.isLocal || node.status === 'online');
    return {
      nodes: mockNodesState,
      onlineNodes,
      activeNodeId: 'local',
      selfPeerId: 'local',
      activeNode: mockNodesState[0] ?? null,
      isLoading: false,
      isNodeOffline: (nodeId?: string | null) => {
        const target = (nodeId ?? '').trim();
        const matched = mockNodesState.find((node) => node.id === target);
        return Boolean(matched && !matched.isLocal && matched.status !== 'online');
      },
      setActiveNodeId: vi.fn(),
      refreshNodes: vi.fn(),
    };
  };
  return {
    useNodes: buildNodesValue,
    useNodesOptional: buildNodesValue,
  };
});

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => mockBusySessionIds,
  useBusySessionIdSetOptional: () => mockBusySessionIds,
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => null,
    PokemonAvatarPickerModal: (props: {
      open: boolean;
      onSelectPokemon?: (id: number) => void;
      onClose: () => void;
    }) => {
      if (!props.open) return null;
      return (
        <div data-testid="v290-mock-picker">
          <button type="button" data-testid="v290-pick-squirtle" onClick={() => props.onSelectPokemon?.(7)}>
            杰尼龟
          </button>
        </div>
      );
    },
  };
});

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: mockSnapshotsByNode.local?.tasks ?? [],
    snapshotsByNode: mockSnapshotsByNode,
    getNodeSnapshot: (nodeId: string) => mockSnapshotsByNode[nodeId] ?? { tasks: [], availableRepos: [] },
    availableRepos: mockSnapshotsByNode.local?.availableRepos ?? [],
    openRepoDrawer: vi.fn(),
    setFocusedTask: vi.fn(),
    workspaceActions: {
      openTaskSession: mockOpenTaskSession,
      launchTaskTerminal: mockLaunchTaskTerminal,
      openTaskFile: vi.fn(),
      openKanban: vi.fn(),
    },
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const wrappedFetch = (...args: unknown[]) => mockAuthenticatedFetch(...args);
  return {
    ...actual,
    authenticatedFetch: wrappedFetch,
    api: {
      ...(actual.api as Record<string, unknown>),
      agents: {
        ...((actual.api as { agents: Record<string, unknown> }).agents),
        list: (...args: unknown[]) => mockAgentsList(...args),
        create: (...args: unknown[]) => mockAgentsCreate(...args),
        listTemplates: (...args: unknown[]) => mockAgentsListTemplates(...args),
        availableProviders: (...args: unknown[]) => mockAgentsAvailableProviders(...args),
      },
      providers: {
        available: (...args: unknown[]) => mockAgentsAvailableProviders(...args),
      },
    },
  };
});

const {
  AgentCreateModal,
  AgentsProvider,
  SidebarAgentsPanel,
  TeamBoard,
  useAgents,
} = await import('@/modules/agents');
const { default: AgentTemplatesModal } = await import('@/modules/agents/AgentTemplatesModal');

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-1',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '本地开发',
    role: '工程全栈',
    provider: 'agy',
    sessionId: 'sess-shared',
    avatarPokemonId: 7,
    workspaceDir: '/workbench/agents/agent-1',
    launchCwd: '/workbench/friday',
    status: 'active',
    alive: false,
    busy: false,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    projects: [],
    ...overrides,
  };
}

const LOCAL_GLOBAL_TPL: AgentTemplateRecord = {
  id: 'global',
  kind: 'global',
  roleName: '',
  content: 'LOCAL_GLOBAL_RULE',
  sortOrder: 0,
  updatedAt: '2026-12-10T00:00:00.000Z',
};

const LOCAL_ROLE_TPLS: AgentTemplateRecord[] = [
  {
    id: 'r-eng',
    kind: 'role',
    roleName: '工程全栈',
    content: 'LOCAL_ENG_SPEC',
    sortOrder: 1,
    updatedAt: '2026-12-10T00:00:00.000Z',
  },
];

beforeEach(() => {
  setCurrentSelfPeerId('local');
  mockAgentsList.mockReset();
  mockAgentsCreate.mockReset();
  mockAgentsListTemplates.mockReset();
  mockAgentsAvailableProviders.mockReset();
  mockAuthenticatedFetch.mockReset();
  mockOpenTaskSession.mockReset();
  mockLaunchTaskTerminal.mockReset();
  mockBusySessionIds = new Set<string>();
  mockNodesState = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win机', displayName: 'Win机', status: 'online', isLocal: false, platform: 'win32' },
    { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: 'offline', isLocal: false, platform: 'linux' },
  ];
  const makeTask = (id: string, title: string, repos: string[]): WorkbenchTask => ({
    id,
    title,
    status: 'in_progress',
    priority: 'medium',
    repos,
    sessions: [],
    checklist: { done: 0, total: 0 },
    artifacts: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    taskDir: `/workbench/tasks/${id}`,
    readmePath: `/workbench/tasks/${id}/README.md`,
    files: [],
  });
  mockSnapshotsByNode = {
    local: {
      tasks: [makeTask('proj-mac', 'Mac 项目', ['friday'])],
      availableRepos: [{ name: 'friday', path: '/workbench/friday' }],
    },
    'node-win': {
      tasks: [makeTask('proj-win', 'Win 项目', ['win-repo'])],
      availableRepos: [{ name: 'win-repo', path: 'D:/workbench/win-repo' }],
    },
    'node-linux': {
      tasks: [makeTask('proj-linux', 'Linux 项目', [])],
      availableRepos: [],
    },
  };
  mockAgentsListTemplates.mockImplementation(async (nodeId?: string) => {
    if (nodeId === 'node-win') {
      return jsonRes({
        globalTemplate: { ...LOCAL_GLOBAL_TPL, content: 'WIN_GLOBAL_RULE' },
        roleTemplates: [
          {
            id: 'r-win-gpu',
            kind: 'role',
            roleName: 'GPU 算力专家',
            content: 'WIN_GPU_SPEC',
            sortOrder: 1,
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
      });
    }
    return jsonRes({ globalTemplate: LOCAL_GLOBAL_TPL, roleTemplates: LOCAL_ROLE_TPLS });
  });
  mockAgentsAvailableProviders.mockResolvedValue(
    jsonRes({
      nodeId: 'local',
      defaultProvider: 'agy',
      providers: [
        { id: 'agy', label: 'AGY', installed: true, supported: true },
        { id: 'codex', label: 'Codex', installed: true, supported: true },
        { id: 'claude', label: 'Claude', installed: true, supported: true },
      ],
    }),
  );
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url.includes('/api/nodes/node-win/proxy/api/agents/templates')) {
      return jsonRes({
        globalTemplate: { ...LOCAL_GLOBAL_TPL, content: 'WIN_GLOBAL_RULE' },
        roleTemplates: [
          {
            id: 'r-win-gpu',
            kind: 'role',
            roleName: 'GPU 算力专家',
            content: 'WIN_GPU_SPEC',
            sortOrder: 1,
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
      });
    }
    return jsonRes({ globalTemplate: LOCAL_GLOBAL_TPL, roleTemplates: LOCAL_ROLE_TPLS });
  });
});

afterEach(() => {
  cleanup();
});

test('AgentsContext filters offline remote nodes, scopes local busySessionIds to local agents only, and translates initialProjects via toTargetNodePerspective', async () => {
  mockBusySessionIds = new Set(['sess-shared']);
  const agentsFixture: AgentRecord[] = [
    makeAgent({ id: 'local-eng', nodeId: 'local', sessionId: 'sess-shared', alive: false, busy: false }),
    makeAgent({ id: 'win-eng', nodeId: 'node-win', sessionId: 'sess-shared', alive: false, busy: false }),
    makeAgent({ id: 'linux-off', nodeId: 'node-linux', sessionId: 'sess-linux', alive: true, busy: true }),
  ];
  mockAgentsList.mockResolvedValue(jsonRes({ agents: agentsFixture }));
  mockAgentsCreate.mockResolvedValue(
    jsonRes({ agent: makeAgent({ id: 'created-win', nodeId: 'node-win', name: '跨机新兵' }) }),
  );

  function Probe() {
    const { agents, createAgent } = useAgents();
    return (
      <div data-testid="probe">
        {agents.map((a) => (
          <div key={`${a.nodeId}:${a.id}`} data-testid={`probe-${a.nodeId}-${a.id}`}>
            {`${a.busy ? 'busy' : a.alive ? 'alive' : 'idle'}`}
          </div>
        ))}
        <button
          type="button"
          data-testid="probe-create-win-agent"
          onClick={() =>
            void createAgent(
              {
                name: '跨机新兵',
                role: '工程全栈',
                provider: 'codex',
                avatarPokemonId: 7,
                initialProjects: [
                  { projectId: 'proj-mac', projectNodeId: 'local', memberRole: 'member' },
                  { projectId: 'proj-win', projectNodeId: 'node-win', memberRole: 'pm' },
                ],
              },
              'node-win',
            )
          }
        >
          create
        </button>
      </div>
    );
  }

  render(
    <AgentsProvider>
      <Probe />
    </AgentsProvider>,
  );

  await screen.findByTestId('probe-local-local-eng');
  // Local agent receives busySessionIds overlay; remote agent with same sessionId does NOT.
  assert.equal(screen.getByTestId('probe-local-local-eng').textContent, 'busy');
  assert.equal(screen.getByTestId('probe-node-win-win-eng').textContent, 'idle');
  // v3 local-first: paired offline remote node agent stays visible in mirror with ephemeral alive/busy zeroed in 0ms.
  assert.equal(screen.getByTestId('probe-node-linux-linux-off').textContent, 'idle');

  // v3 canonical peerIds: createAgent sends canonical projectNodeId directly with zero v2 perspective rewriting.
  await act(async () => {
    fireEvent.click(screen.getByTestId('probe-create-win-agent'));
  });
  await waitFor(() => {
    assert.equal(mockAgentsCreate.mock.calls.length, 1);
  });
  assert.deepEqual(mockAgentsCreate.mock.calls[0]?.[0]?.initialProjects, [
    { projectId: 'proj-mac', projectNodeId: 'local', memberRole: 'member' },
    { projectId: 'proj-win', projectNodeId: 'node-win', memberRole: 'pm' },
  ]);
  assert.equal(mockAgentsCreate.mock.calls[0]?.[1], 'node-win');
});

test('AgentCreateModal filters offline host nodes, lists all online node projects with true projectNodeId, and fetches remote host templates', async () => {
  mockAgentsList.mockResolvedValue(jsonRes({ agents: [] }));
  mockAgentsCreate.mockResolvedValue(
    jsonRes({ agent: makeAgent({ id: 'new-win', nodeId: 'node-win', name: '远端工程师' }) }),
  );

  render(
    <AgentsProvider>
      <AgentCreateModal open onClose={vi.fn()} />
    </AgentsProvider>,
  );

  // 1. Offline node-linux is excluded from host node select options.
  fireEvent.click(screen.getByTestId('agent-create-node-select'));
  assert.ok(screen.getByTestId('agent-create-node-select-option-local'));
  assert.ok(screen.getByTestId('agent-create-node-select-option-node-win'));
  assert.equal(screen.queryByTestId('agent-create-node-select-option-node-linux'), null);

  // Switch host node to node-win -> fetches node-win templates and updates preview.
  fireEvent.click(screen.getByTestId('agent-create-node-select-option-node-win'));
  fireEvent.click(screen.getByTestId('agent-create-preview-toggle'));
  await waitFor(() => {
    assert.ok(screen.getByTestId('agent-create-preview-content').textContent?.includes('WIN_GLOBAL_RULE'));
    assert.ok(screen.getByTestId('agent-create-preview-content').textContent?.includes('WIN_GPU_SPEC'));
  });

  // 2. Optional initial-project binding is folded under「更多选项」when defaultProjectId is omitted; expanding reveals online projects from local and node-win (excluding offline node-linux).
  assert.equal(screen.queryByTestId('agent-create-project-proj-mac'), null);
  fireEvent.click(screen.getByTestId('agent-create-advanced-toggle'));
  const macProjCheckbox = screen.getByTestId('agent-create-project-proj-mac');
  const winProjCheckbox = screen.getByTestId('agent-create-project-proj-win');
  assert.equal(macProjCheckbox.getAttribute('data-project-node-id'), 'local');
  assert.equal(winProjCheckbox.getAttribute('data-project-node-id'), 'node-win');
  assert.equal(screen.queryByTestId('agent-create-project-proj-linux'), null);

  // Pick starter, fill name, check both Mac & Win projects, submit -> perspective translated for node-win.
  fireEvent.click(screen.getByTestId('agent-create-pick-starter'));
  fireEvent.click(screen.getByTestId('v290-pick-squirtle'));
  fireEvent.change(screen.getByTestId('agent-create-name-input'), { target: { value: '远端工程师' } });
  fireEvent.click(macProjCheckbox);
  fireEvent.click(winProjCheckbox);

  await act(async () => {
    fireEvent.click(screen.getByTestId('agent-create-submit'));
  });

  await waitFor(() => assert.equal(mockAgentsCreate.mock.calls.length, 1));
  assert.deepEqual(mockAgentsCreate.mock.calls[0]?.[0]?.initialProjects, [
    { projectId: 'proj-mac', projectNodeId: 'local', memberRole: 'member' },
    { projectId: 'proj-win', projectNodeId: 'node-win', memberRole: 'member' },
  ]);
  assert.equal(mockAgentsCreate.mock.calls[0]?.[1], 'node-win');
});

test('SidebarAgentsPanel and TeamBoard display 0-member online nodes with 暂无成员, reset TeamBoard deptFilter on disconnect, and resolve per-node repos on terminal open', async () => {
  // Make node-linux ONLINE with 0 agents.
  mockNodesState = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win机', displayName: 'Win机', status: 'online', isLocal: false, platform: 'win32' },
    { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: 'online', isLocal: false, platform: 'linux' },
  ];
  mockAgentsList.mockResolvedValue(
    jsonRes({
      agents: [
        makeAgent({ id: 'local-1', nodeId: 'local', name: 'Mac 成员' }),
        makeAgent({
          id: 'win-1',
          nodeId: 'node-win',
          nodeName: 'Win机',
          name: 'Win 成员',
          sessionId: 'sess-win-1',
          launchCwd: 'D:/workbench/win-repo',
          workspaceDir: 'D:/workbench/agents/win-1',
        }),
      ],
    }),
  );

  const { rerender } = render(
    <AgentsProvider>
      <SidebarAgentsPanel />
      <TeamBoard />
    </AgentsProvider>,
  );

  await screen.findByTestId('agents-dept-node-linux');
  assert.equal(screen.getByTestId('agents-dept-empty-node-linux').textContent, '暂无成员');
  assert.equal(screen.getByTestId('team-dept-empty-node-linux').textContent, '暂无成员');

  // Clicking terminal on Win agent uses node-win's snapshot repos (`win-repo`), not local repos.
  fireEvent.click(screen.getByTestId('team-card-terminal-win-1'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 1);
  assert.equal(mockOpenTaskSession.mock.calls[0]?.[1], 'win-repo');
  assert.equal(mockOpenTaskSession.mock.calls[0]?.[3], 'node-win');

  // Filter TeamBoard to node-win, then take node-win offline -> deptFilter resets to 'all' and local dept reappears.
  fireEvent.click(screen.getByTestId('team-filter-dept-node-win'));
  assert.equal(screen.queryByTestId('team-dept-section-local'), null);
  assert.ok(screen.getByTestId('team-dept-section-node-win'));

  mockNodesState = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win机', displayName: 'Win机', status: 'offline', isLocal: false, platform: 'win32' },
    { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: 'online', isLocal: false, platform: 'linux' },
  ];
  rerender(
    <AgentsProvider>
      <SidebarAgentsPanel />
      <TeamBoard />
    </AgentsProvider>,
  );

  // v3 local-first: when node-win goes offline, it stays visible as offline read-only instead of disappearing!
  assert.equal(screen.getByTestId('team-filter-dept-node-win').getAttribute('aria-pressed'), 'true');
  assert.ok(screen.getByTestId('team-dept-section-node-win'));
  assert.ok(screen.getByTestId('team-dept-offline-node-win'));
  assert.ok(screen.getByTestId('team-card-offline-badge-win-1'));
});

test('AgentTemplatesModal automatically falls back to LOCAL_NODE_ID when the remote node being edited goes offline', async () => {
  mockNodesState = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win机', displayName: 'Win机', status: 'online', isLocal: false, platform: 'win32' },
  ];
  mockAgentsList.mockResolvedValue(jsonRes({ agents: [] }));

  const { rerender } = render(
    <AgentsProvider>
      <AgentTemplatesModal open nodeId="node-win" onClose={vi.fn()} />
    </AgentsProvider>,
  );

  await waitFor(() => {
    const textarea = screen.getByTestId('agent-templates-global-textarea') as HTMLTextAreaElement;
    assert.equal(textarea.value, 'WIN_GLOBAL_RULE');
  });
  assert.equal(screen.getByTestId('agent-templates-node-tab-node-win').getAttribute('aria-pressed'), 'true');

  // Remote node-win drops offline while user is editing its templates.
  mockNodesState = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win机', displayName: 'Win机', status: 'offline', isLocal: false, platform: 'win32' },
  ];
  rerender(
    <AgentsProvider>
      <AgentTemplatesModal open nodeId="node-win" onClose={vi.fn()} />
    </AgentsProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId('agent-templates-node-tab-local').getAttribute('aria-pressed'), 'true');
    const textarea = screen.getByTestId('agent-templates-global-textarea') as HTMLTextAreaElement;
    assert.equal(textarea.value, 'LOCAL_GLOBAL_RULE');
  });
  const winTab = within(screen.getByTestId('agent-templates-node-switcher')).getByTestId(
    'agent-templates-node-tab-node-win',
  ) as HTMLButtonElement;
  assert.equal(winTab.disabled, true);
});
