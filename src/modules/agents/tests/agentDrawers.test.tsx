import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { getPokemonDexMeta } from '@shared/pokemonDexData';
import { computeHeroSpriteLayout } from '@/modules/agents/components/AgentHeroCard';
import type { AgentRecord, AgentTemplateRecord } from '@/modules/agents/types';
import type { AgentFullProfileRecord } from '@/modules/agents/utils/agentTemplatesApi';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import {
  clearAvailableProvidersCache,
  setNodeProviderProbes,
} from '@/shared/providerProbesStore';

const mockAuthenticatedFetch = vi.fn();
const mockRefreshAgents = vi.fn();
const mockUpdateAgent = vi.fn();
const mockResetAgentSession = vi.fn();
let mockAgentsList: AgentRecord[] = [];
let mockBusySessionIds = new Set<string>();
let mockNodesList: Array<{
  id: string;
  name: string;
  displayName: string;
  status: 'online' | 'offline';
  isLocal: boolean;
  platform?: string;
}> = [
  { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
  { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
];

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockNodesList,
    activeNodeId: 'local',
    selfPeerId: 'local',
    activeNode: mockNodesList[0]!,
    setActiveNodeId: vi.fn(),
    isLoading: false,
    isNodeOffline: (nodeId?: string | null) => {
      const target = (nodeId ?? '').trim();
      const matched = mockNodesList.find((n) => n.id === target);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    refreshNodes: vi.fn(),
  }),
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

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => mockBusySessionIds,
  useBusySessionIdSetOptional: () => mockBusySessionIds,
}));

vi.mock('@/modules/agents/AgentsContext', () => ({
  useAgentsOptional: () => ({
    agents: mockAgentsList,
    refreshAgents: mockRefreshAgents,
    updateAgent: mockUpdateAgent,
    resetAgentSession: mockResetAgentSession,
  }),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    PokemonAvatarPickerModal: (props: {
      open: boolean;
      onSelectPokemon?: (id: number) => void | Promise<void>;
      onClose: () => void;
    }) => {
      if (!props.open) return null;
      return (
        <div data-testid="drawer-mock-pokemon-picker">
          <button
            type="button"
            data-testid="drawer-mock-pick-mewtwo"
            onClick={() => void props.onSelectPokemon?.(150)}
          >
            选择超梦
          </button>
          <button type="button" onClick={props.onClose}>
            关闭
          </button>
        </div>
      );
    },
  };
});

const { default: AgentDetailDrawer } = await import('@/modules/agents/AgentDetailDrawer');
const { default: AgentTemplatesModal } = await import('@/modules/agents/AgentTemplatesModal');
const {
  AGENT_TEMPLATES_CHANGED_EVENT,
  normalizeRemoteAgentRecord,
  normalizeRemoteProjectMemberRecord,
} = await import('@/modules/agents/utils/agentTemplatesApi');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-fe-1',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '小火龙前端',
    isCoordinator: false,
    provider: 'claude',
    sessionId: 'sess-fe-1',
    avatarPokemonId: 4,
    workspaceDir: '/Users/dev/workbench/agents/agent-fe-1',
    launchCwd: '/Users/dev/workbench/claudecodeui',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    alive: true,
    busy: false,
    projects: [
      {
        projectId: 'proj-alpha',
        projectNodeId: 'local',
        projectTitle: 'FRIDAY 2.0',
        projectStatus: 'in_progress',
        memberRole: 'pm',
        joinedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

const SAMPLE_GLOBAL_TEMPLATE: AgentTemplateRecord = {
  id: 'global',
  content: '# 全局规范\n遵守代码边界，严禁私自提交。',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

beforeEach(() => {
  setCurrentSelfPeerId('local');
  mockBusySessionIds = new Set(['sess-fe-1']);
  mockRefreshAgents.mockReset();
  mockRefreshAgents.mockResolvedValue([]);
  mockUpdateAgent.mockReset();
  mockResetAgentSession.mockReset();
  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
  ];
  mockAgentsList = [
    makeAgent({ id: 'agent-fe-1', isCoordinator: false, status: 'active' }),
    makeAgent({ id: 'agent-fe-2', name: '杰尼龟前端', isCoordinator: false, status: 'active' }),
    makeAgent({ id: 'agent-fe-arch', name: '离职前端', isCoordinator: false, status: 'archived' }),
    makeAgent({ id: 'agent-be-1', name: '妙蛙种子后端', isCoordinator: false, status: 'active' }),
  ];
  mockAuthenticatedFetch.mockReset();
});

afterEach(() => {
  cleanup();
});

test('AgentDetailDrawer fetches full profile, renders active/archived projects and assigned tasks, triggers header actions, and edits AGENTS.md / memory.md', async () => {
  const fullProfile: AgentFullProfileRecord = {
    ...makeAgent(),
    projects: [
      {
        projectId: 'proj-alpha',
        projectNodeId: 'local',
        projectTitle: 'FRIDAY 2.0',
        projectStatus: 'in_progress',
        memberRole: 'pm',
        joinedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        projectId: 'proj-beta',
        projectNodeId: 'node-win',
        projectTitle: '跨机调度台',
        projectStatus: 'in_review',
        memberRole: 'dev',
        joinedAt: '2026-12-02T00:00:00.000Z',
      },
    ],
    archivedProjects: [
      {
        projectId: 'proj-old',
        projectNodeId: 'local',
        projectTitle: '一期原型归档',
        projectStatus: 'archived',
        memberRole: 'member',
        joinedAt: '2026-11-01T00:00:00.000Z',
        unboundAt: '2026-11-28T10:00:00.000Z',
      },
    ],
    assignedTasks: [
      {
        id: 'sub-drawer',
        nodeId: 'local',
        title: '实现人员完整档案抽屉',
        status: 'in_progress',
        priority: 'high',
        parentId: 'proj-alpha',
        parentTitle: 'FRIDAY 2.0',
        updatedAt: '2026-12-05T10:00:00.000Z',
      },
      {
        id: 'sub-review',
        nodeId: 'local',
        title: '验收模板弹窗交互',
        status: 'in_review',
        priority: 'medium',
        parentId: 'proj-alpha',
        parentTitle: 'FRIDAY 2.0',
        updatedAt: '2026-12-05T11:00:00.000Z',
      },
    ],
  };

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/agents/agent-fe-1' && method === 'GET') {
      return jsonResponse({ agent: fullProfile });
    }
    if (url === '/api/agents/agent-fe-1/files/AGENTS.md' && method === 'GET') {
      return jsonResponse({
        content: '# 小火龙前端 AGENTS.md\n## 补充说明\n\n专注交互细节。',
        path: '/Users/dev/workbench/agents/agent-fe-1/AGENTS.md',
      });
    }
    if (url === '/api/agents/agent-fe-1/files/memory.md' && method === 'GET') {
      return jsonResponse({
        content: '# Memory\n初始记忆内容',
        path: '/Users/dev/workbench/agents/agent-fe-1/memory.md',
      });
    }
    if (url === '/api/agents/agent-fe-1/files/memory.md' && method === 'PUT') {
      return jsonResponse({
        ok: true,
        path: '/Users/dev/workbench/agents/agent-fe-1/memory.md',
      });
    }
    return jsonResponse({});
  });

  const onClose = vi.fn();
  const onOpenTerminal = vi.fn();
  const onOpenDm = vi.fn();
  const onOpenWorkspace = vi.fn();
  const onOpenFile = vi.fn();
  const onSelectProject = vi.fn();
  const onEditAgent = vi.fn();

  render(
    <AgentDetailDrawer
      agent={makeAgent()}
      open
      onClose={onClose}
      onOpenTerminal={onOpenTerminal}
      onOpenDm={onOpenDm}
      onOpenWorkspace={onOpenWorkspace}
      onOpenFile={onOpenFile}
      onSelectProject={onSelectProject}
      onEditAgent={onEditAgent}
    />,
  );

  // Header metadata: name, live status (busy via busySessionIds), MAC, provider.
  const drawerBackdrop = screen.getByTestId('agent-detail-drawer-backdrop');
  // v3.5.0: Top-level overlay portals to document.body so parent animation containing blocks cannot trap `position: fixed`.
  assert.equal(drawerBackdrop.parentElement, document.body);
  assert.ok(drawerBackdrop.className.includes('top-0'));
  assert.equal(drawerBackdrop.className.includes('inset-y-0'), false);
  assert.equal(drawerBackdrop.className.includes('right-0'), false);
  assert.equal(drawerBackdrop.style.bottom, 'var(--friday-companion-inset-bottom, 0px)');
  assert.equal(drawerBackdrop.style.right, 'var(--friday-companion-inset-right, 0px)');

  const drawer = screen.getByTestId('agent-detail-drawer');
  assert.ok(within(drawer).getByText('小火龙前端'));
  assert.equal(screen.getByTestId('agent-drawer-live-status').textContent, '工作中');
  assert.equal(screen.queryByTestId('agent-drawer-role-badge'), null);
  await waitFor(() => assert.equal(screen.getByTestId('agent-drawer-responsibility-body').textContent, '专注交互细节。'));
  assert.equal(screen.getByTestId('agent-drawer-platform-badge').textContent, 'MAC');
  assert.equal(screen.getByTestId('agent-drawer-provider-badge').textContent, 'claude');

  // v3.4.5 #4: 468×678px Giratina-reference capped Hero Card (490px stage), net-width-safe sprite,
  // elliptical rounded-[50%] platform/shadow, original segmented PixelExpBar, and single-row 4 × 32px bottom actions.
  const heroCard = screen.getByTestId('agent-drawer-progression');
  assert.ok(heroCard.className.includes('h-[678px]'));
  const heroStage = within(heroCard).getByTestId('agent-drawer-sprite-stage');
  assert.ok(heroStage.className.includes('h-[490px]'));
  const heroSprite = heroStage.querySelector('img') as HTMLImageElement | null;
  assert.ok(heroSprite && Number.parseInt(heroSprite.style.width, 10) <= 452);
  assert.ok(within(heroStage).getByTestId('agent-drawer-stage-platform').className.includes('rounded-[50%]'));
  assert.ok(within(heroStage).getByTestId('agent-drawer-stage-shadow').className.includes('rounded-[50%]'));
  assert.ok(
    within(heroCard)
      .getByTestId('agent-drawer-exp-bar')
      .querySelector('[data-pixel-exp-bar="true"]'),
  );

  // Quick action buttons trigger locked callbacks (3 buttons: 单聊 / 目录 / 编辑; no legacy 终端 or 换引擎 buttons).
  // Busy agents lock the two-row AgentRuntimeControlCard below the hero card until the task completes.
  assert.equal(screen.queryByTestId('agent-drawer-action-terminal'), null);
  assert.equal(screen.queryByTestId('agent-drawer-switch-provider-btn'), null);
  const runtimeControlCard = screen.getByTestId('agent-drawer-runtime-control-card');
  assert.equal(runtimeControlCard.getAttribute('data-runtime-locked'), 'true');
  assert.equal((screen.getByTestId('agent-drawer-runtime-engine') as HTMLButtonElement).disabled, true);
  assert.equal((screen.getByTestId('agent-drawer-runtime-engine') as HTMLButtonElement).title, '正在处理任务，完成后可切换');
  fireEvent.click(screen.getByTestId('agent-drawer-action-dm'));
  fireEvent.click(screen.getByTestId('agent-drawer-action-workspace'));
  fireEvent.click(screen.getByTestId('agent-drawer-action-edit'));
  assert.equal(onOpenDm.mock.calls.length, 1);
  assert.equal(onOpenWorkspace.mock.calls.length, 1);
  assert.equal(onEditAgent.mock.calls.length, 1);
  // Opening workspace directory auto-closes the detail drawer so the file tree is not trapped underneath (UX-01).
  assert.equal(onClose.mock.calls.length, 1);
  onClose.mockClear();

  // Personal documents section renders quick-open buttons on default 档案 tab without inline textarea preview.
  assert.equal(screen.queryByTestId('agent-drawer-doc-textarea'), null);
  fireEvent.click(screen.getByTestId('agent-drawer-doc-open-AGENTS.md'));
  fireEvent.click(screen.getByTestId('agent-drawer-doc-open-memory.md'));
  assert.equal(onOpenFile.mock.calls.length, 2);
  assert.equal(onOpenFile.mock.calls[0]?.[1], 'AGENTS.md');
  assert.equal(onOpenFile.mock.calls[1]?.[1], 'memory.md');

  // Switch to 项目 tab and verify active & archived projects (assigned tasks section removed).
  fireEvent.click(screen.getByTestId('agent-summary-tab-projects'));
  await waitFor(() => {
    assert.ok(screen.getByTestId('agent-drawer-project-proj-beta'));
    assert.ok(screen.getByTestId('agent-drawer-archived-project-proj-old'));
  });
  assert.equal(screen.queryByTestId('agent-drawer-assigned-tasks'), null);

  const activeProjectBtn = screen.getByTestId('agent-drawer-project-proj-alpha');
  assert.ok(activeProjectBtn.textContent?.includes('PM'));
  fireEvent.click(activeProjectBtn);
  assert.deepEqual(onSelectProject.mock.calls[0], ['proj-alpha', 'local']);

  const archivedProjectBtn = screen.getByTestId('agent-drawer-archived-project-proj-old');
  assert.ok(archivedProjectBtn.textContent?.includes('2026-11-28'));
  fireEvent.click(archivedProjectBtn);
  assert.deepEqual(onSelectProject.mock.calls[1], ['proj-old', 'local']);

  // Escape closes drawer.
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.equal(onClose.mock.calls.length, 1);
});

test('AgentDetailDrawer proxies remote WIN node requests via /api/nodes/:nodeId/proxy and displays WIN tag', async () => {
  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];
  const remoteAgent = makeAgent({
    id: 'agent-win-1',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '皮卡丘推理',
    isCoordinator: false,
    provider: 'codex',
    sessionId: null,
    alive: false,
  });

  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url.includes('/files/')) {
      return jsonResponse({ content: '# Remote AGENTS', path: 'D:\\workbench\\agents\\agent-win-1\\AGENTS.md' });
    }
    return jsonResponse({ agent: { ...remoteAgent, archivedProjects: [], assignedTasks: [] } });
  });

  render(
    <AgentDetailDrawer
      agent={remoteAgent}
      open
      onClose={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenWorkspace={vi.fn()}
    />,
  );

  assert.equal(screen.getByTestId('agent-drawer-platform-badge').textContent, 'WIN');
  assert.equal(screen.getByTestId('agent-drawer-live-status').textContent, '未启动');

  await waitFor(() => {
    assert.ok(
      mockAuthenticatedFetch.mock.calls.some(
        ([url]) => url === '/api/nodes/node-win/proxy/api/agents/agent-win-1',
      ),
    );
  });
  assert.equal(screen.queryByTestId('agent-drawer-doc-textarea'), null);
});

test('AgentTemplatesModal saves only the common employee template and broadcasts one change', async () => {
  const templatesState = {
    global: { ...SAMPLE_GLOBAL_TEMPLATE },
  };

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/agents/templates' && method === 'GET') {
      return jsonResponse({
        globalTemplate: templatesState.global,
      });
    }
    if (url === '/api/agents/templates/global' && method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { content: string };
      templatesState.global = { ...templatesState.global, content: body.content };
      return jsonResponse({ template: templatesState.global });
    }
    return jsonResponse({});
  });

  const onClose = vi.fn();
  const onTemplatesChanged = vi.fn();
  const eventListener = vi.fn();
  window.addEventListener(AGENT_TEMPLATES_CHANGED_EVENT, eventListener);

  try {
    render(
      <AgentTemplatesModal
        open
        onClose={onClose}
        onTemplatesChanged={onTemplatesChanged}
      />,
    );

    // 1. Global template tab loads content cleanly without the legacy verbose info banner, and saves via PUT.
    await waitFor(() => {
      const textarea = screen.getByTestId('agent-templates-global-textarea') as HTMLTextAreaElement;
      assert.equal(textarea.value, SAMPLE_GLOBAL_TEMPLATE.content);
    });
    assert.equal(screen.queryByText(/不影响已有人员已定制文件/), null);

    fireEvent.change(screen.getByTestId('agent-templates-global-textarea'), {
      target: { value: '# 新全局规范\n所有新建成员必须先跑单测。' },
    });
    fireEvent.click(screen.getByTestId('agent-templates-save-global'));

    await waitFor(() => {
      const putCall = mockAuthenticatedFetch.mock.calls.find(
        ([url, init]) => url === '/api/agents/templates/global' && (init as RequestInit)?.method === 'PUT',
      );
      assert.ok(putCall);
      assert.deepEqual(JSON.parse(String((putCall[1] as RequestInit).body)), {
        content: '# 新全局规范\n所有新建成员必须先跑单测。',
      });
      assert.equal(onTemplatesChanged.mock.calls.length, 1);
      assert.equal(eventListener.mock.calls.length, 1);
    });

    assert.equal(screen.queryByTestId('agent-templates-tab-roles'), null);
  } finally {
    window.removeEventListener(AGENT_TEMPLATES_CHANGED_EVENT, eventListener);
  }
});

test('template load failure cannot overwrite another node with blank content', async () => {
  mockAuthenticatedFetch.mockResolvedValue(jsonResponse({ error: 'offline' }, 503));
  render(<AgentTemplatesModal open onClose={vi.fn()} />);
  await screen.findByRole('alert');
  assert.equal(screen.queryByTestId('agent-templates-save-global'), null);
  assert.equal(document.querySelector('[data-testid="agent-templates-sync-nodes"]:enabled'), null);
});

test('AgentDetailDrawer renders lifetime-bound partner avatar as read-only without manual avatar picker', async () => {
  const remoteAgent = makeAgent({
    id: 'agent-gpu-1',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '杰尼龟算法',
    avatarPokemonId: 7,
  });

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/nodes/node-win/proxy/api/agents/agent-gpu-1' && method === 'GET') {
      return jsonResponse({ agent: remoteAgent });
    }
    if (url === '/api/nodes/node-win/proxy/api/agents/agent-gpu-1/files/AGENTS.md' && method === 'GET') {
      return jsonResponse({ content: '# AGENTS', path: 'D:/agents/agent-gpu-1/AGENTS.md' });
    }
    return jsonResponse({});
  });

  render(
    <AgentDetailDrawer
      agent={remoteAgent}
      open
      onClose={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenWorkspace={vi.fn()}
    />,
  );

  const avatarContainer = await screen.findByTestId('agent-detail-avatar');
  assert.equal(screen.queryByTestId('agent-detail-change-avatar'), null);
  assert.equal(screen.queryByTestId('pokemon-avatar-picker-modal'), null);
  const avatarImg = avatarContainer.querySelector('img');
  assert.ok(avatarImg?.getAttribute('src')?.includes('/avatars/pokemon/7.png'));
});

test('AgentTemplatesModal supports cross-node switching and one-click sync to other online nodes', async () => {
  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];

  const syncedCalls: Array<{ url: string; method: string; body?: unknown }> = [];

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== 'GET') {
      syncedCalls.push({ url, method, body: parsedBody });
    }
    if (url === '/api/agents/templates' && method === 'GET') {
      return jsonResponse({
        globalTemplate: SAMPLE_GLOBAL_TEMPLATE,
      });
    }
    if (url === '/api/nodes/node-win/proxy/api/agents/templates' && method === 'GET') {
      return jsonResponse({
        globalTemplate: { ...SAMPLE_GLOBAL_TEMPLATE, content: '# Win 旧全局规范' },
      });
    }
    if (url === '/api/nodes/node-win/proxy/api/agents/templates/global' && method === 'PUT') {
      return jsonResponse({ template: { ...SAMPLE_GLOBAL_TEMPLATE, content: parsedBody?.content ?? '' } });
    }
    return jsonResponse({});
  });

  render(<AgentTemplatesModal open onClose={vi.fn()} />);

  // Initial load on Mac shows Mac global template & node switcher bar.
  const textarea = (await screen.findByTestId('agent-templates-global-textarea')) as HTMLTextAreaElement;
  assert.ok(textarea.value.includes('遵守代码边界'));
  assert.ok(screen.getByTestId('agent-templates-node-switcher'));
  assert.equal(screen.getByTestId('agent-templates-node-tab-local').getAttribute('aria-pressed'), 'true');

  // Sync only the common template.
  fireEvent.click(screen.getByTestId('agent-templates-sync-nodes'));
  await waitFor(() => {
    const feedback = screen.getByTestId('agent-templates-sync-feedback');
    assert.ok(feedback.textContent?.includes('Win工作机'));
  });
  assert.deepEqual(
    syncedCalls.map((c) => [c.method, c.url]),
    [
      ['PUT', '/api/nodes/node-win/proxy/api/agents/templates/global'],
    ],
  );

  // 2. Switch node tab to WIN -> fetches Win templates and displays Win's global template content.
  fireEvent.click(screen.getByTestId('agent-templates-node-tab-node-win'));
  await waitFor(() => {
    const winTextarea = screen.getByTestId('agent-templates-global-textarea') as HTMLTextAreaElement;
    assert.equal(winTextarea.value, '# Win 旧全局规范');
  });
  assert.equal(screen.getByTestId('agent-templates-node-tab-node-win').getAttribute('aria-pressed'), 'true');
});

test('normalizeRemoteAgentRecord preserves canonical peerIds and fills empty nodeId from requestedNodeId', () => {
  const remotePayload = makeAgent({
    id: 'win-qa-2',
    nodeId: '',
    name: 'Win 验收 2 号',
    projects: [
      {
        projectId: 'win-proj',
        projectNodeId: 'node-win',
        projectTitle: 'Win 本地项目',
        projectStatus: 'in_progress',
        memberRole: 'qa',
        joinedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        projectId: 'other-node-proj',
        projectNodeId: 'node-other',
        projectTitle: '其他节点项目',
        projectStatus: 'in_progress',
        memberRole: 'member',
        joinedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    archivedProjects: [
      {
        projectId: 'win-arch',
        projectNodeId: 'node-win',
        projectTitle: 'Win 历史项目',
        projectStatus: 'archived',
        memberRole: 'qa',
        joinedAt: '2026-11-01T00:00:00.000Z',
        unboundAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    assignedTasks: [
      {
        id: 'sub-1',
        nodeId: 'node-win',
        parentId: 'win-proj',
        parentTitle: 'Win 本地项目',
        title: '回归验收',
        status: 'in_progress',
        priority: 'high',
        updatedAt: '2026-12-06T00:00:00.000Z',
      },
    ],
  });

  const normalized = normalizeRemoteAgentRecord(remotePayload, 'node-win');
  assert.equal(normalized.nodeId, 'node-win');
  assert.equal(normalized.projects?.[0]?.projectNodeId, 'node-win');
  assert.equal(normalized.projects?.[1]?.projectNodeId, 'node-other');
  assert.equal(normalized.archivedProjects?.[0]?.projectNodeId, 'node-win');
  assert.equal(normalized.assignedTasks?.[0]?.nodeId, 'node-win');

  const normalizedMember = normalizeRemoteProjectMemberRecord(
    {
      projectNodeId: '',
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
        isCoordinator: false,
        provider: 'agy',
        sessionId: 'sess-1',
        avatarPokemonId: 7,
        workspaceDir: '/Users/dev/workbench/agents/mac-eng-1',
        launchCwd: '/Users/dev/workbench/friday',
        status: 'active',
      },
    },
    'node-win',
  );
  assert.equal(normalizedMember.projectNodeId, 'node-win');
  assert.equal(normalizedMember.agentNodeId, 'local');
  assert.equal(normalizedMember.agent?.nodeId, 'local');
});

test('AgentDetailDrawer preserves remote nodeId, nodeName, and project routing even when proxied GET /api/agents/:id returns local', async () => {
  const remoteAgent = makeAgent({
    id: 'win-qa-2',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-TAC2FP7',
    name: 'Win 验收 2 号',
    provider: 'agy',
    sessionId: 'ee190bd5-3322-4a3a-bf0c-4189f12df6ae',
    workspaceDir: 'D:/workbench/agents/win-qa-2',
    launchCwd: 'D:/workbench/friday',
    projects: [
      {
        projectId: 'hub-task-mgmt',
        projectNodeId: 'local',
        projectTitle: 'Agent 任务管理系统',
        projectStatus: 'in_progress',
        memberRole: 'qa',
        joinedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  });

  // v3 remote Windows node returns canonical peerIds directly.
  const proxiedWindowsProfile: AgentFullProfileRecord = {
    ...remoteAgent,
    nodeId: 'node-win',
    nodeName: undefined,
    projects: [
      {
        projectId: 'win-native-proj',
        projectNodeId: 'node-win',
        projectTitle: 'Windows 本地专项',
        projectStatus: 'in_progress',
        memberRole: 'qa',
        joinedAt: '2026-12-02T00:00:00.000Z',
      },
    ],
    archivedProjects: [
      {
        projectId: 'win-old-proj',
        projectNodeId: 'node-win',
        projectTitle: 'Windows 归档专项',
        projectStatus: 'archived',
        memberRole: 'qa',
        joinedAt: '2026-11-01T00:00:00.000Z',
        unboundAt: '2026-11-20T00:00:00.000Z',
      },
    ],
    assignedTasks: [
      {
        id: 'win-subtask-1',
        nodeId: 'node-win',
        parentId: 'win-native-proj',
        parentTitle: 'Windows 本地专项',
        title: '验证跨节点 resume',
        status: 'in_progress',
        priority: 'high',
        updatedAt: '2026-12-07T00:00:00.000Z',
      },
    ],
  };

  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url === '/api/nodes/node-win/proxy/api/agents/win-qa-2') {
      return jsonResponse({ agent: proxiedWindowsProfile });
    }
    return jsonResponse({});
  });

  const onOpenTerminal = vi.fn();
  const onOpenDm = vi.fn();
  const onOpenWorkspace = vi.fn();
  const onEditAgent = vi.fn();
  const onOpenFile = vi.fn();
  const onSelectProject = vi.fn();

  render(
    <AgentDetailDrawer
      open
      agent={remoteAgent}
      onClose={vi.fn()}
      onOpenTerminal={onOpenTerminal}
      onOpenDm={onOpenDm}
      onOpenWorkspace={onOpenWorkspace}
      onEditAgent={onEditAgent}
      onOpenFile={onOpenFile}
      onSelectProject={onSelectProject}
    />,
  );

  // Switch to 项目 tab and wait for proxied remote profile refresh to merge into displayAgent.
  fireEvent.click(screen.getByTestId('agent-summary-tab-projects'));
  await screen.findByTestId('agent-drawer-project-win-native-proj');
  assert.equal(screen.getByTestId('agent-drawer-platform-badge').textContent, 'WIN');

  assert.equal(screen.queryByTestId('agent-drawer-action-terminal'), null);
  assert.equal(screen.queryByTestId('agent-drawer-switch-provider-btn'), null);
  assert.equal((screen.getByTestId('agent-drawer-runtime-engine') as HTMLButtonElement).disabled, false);
  fireEvent.click(screen.getByTestId('agent-drawer-action-dm'));
  fireEvent.click(screen.getByTestId('agent-drawer-action-workspace'));
  fireEvent.click(screen.getByTestId('agent-drawer-action-edit'));
  fireEvent.click(screen.getByTestId('agent-summary-tab-profile'));
  fireEvent.click(screen.getByTestId('agent-drawer-doc-open-AGENTS.md'));

  for (const spy of [onOpenDm, onOpenWorkspace, onEditAgent, onOpenFile]) {
    assert.equal(spy.mock.calls.length, 1);
    const passedAgent = spy.mock.calls[0]![0] as AgentRecord;
    assert.equal(passedAgent.nodeId, 'node-win');
    assert.equal(passedAgent.nodeName, 'DESKTOP-TAC2FP7');
    assert.equal(passedAgent.assignedTasks?.[0]?.nodeId, 'node-win');
  }

  // Remote native active & archived projects route to 'node-win'; Hub-borrowed project remains 'local'.
  fireEvent.click(screen.getByTestId('agent-summary-tab-projects'));
  fireEvent.click(screen.getByTestId('agent-drawer-project-win-native-proj'));
  fireEvent.click(screen.getByTestId('agent-drawer-project-hub-task-mgmt'));
  fireEvent.click(screen.getByTestId('agent-drawer-archived-project-win-old-proj'));

  assert.deepEqual(onSelectProject.mock.calls, [
    ['win-native-proj', 'node-win'],
    ['hub-task-mgmt', 'local'],
    ['win-old-proj', 'node-win'],
  ]);
});

test('AgentDetailDrawer supports two-step reset session confirmation and first-time Pokemon selection when avatarPokemonId is null', async () => {
  const remoteFriday = makeAgent({
    id: '_friday',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '星期五 · Win',
    isCoordinator: true,
    sessionId: 'sess-win-friday',
    avatarPokemonId: null,
  });

  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url === '/api/nodes/node-win/proxy/api/agents/_friday') {
      return jsonResponse({
        agent: {
          ...remoteFriday,
          archivedProjects: [],
          assignedTasks: [],
          docs: [],
          evolution: {
            level: 1,
            xp: 0,
            currentFormPokemonId: null,
            pendingEvolution: null,
            canEvolve: false,
            availableTargets: [],
            chain: [],
          },
        },
      });
    }
    return jsonResponse({});
  });
  mockUpdateAgent.mockImplementation(async (_id: string, patch: { avatarPokemonId?: number }) => ({
    ...remoteFriday,
    avatarPokemonId: patch.avatarPokemonId ?? 150,
  }));
  mockResetAgentSession.mockImplementation(async () => ({
    ...remoteFriday,
    avatarPokemonId: 150,
    sessionId: null,
    alive: false,
    busy: false,
  }));

  render(
    <AgentDetailDrawer
      open
      agent={remoteFriday}
      onClose={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenDm={vi.fn()}
      onOpenWorkspace={vi.fn()}
      onEditAgent={vi.fn()}
      onOpenFile={vi.fn()}
      onSelectProject={vi.fn()}
    />,
  );

  // 1. First-time Pokemon pick when avatarPokemonId is null (supports legendary #150).
  const pickBtn = await screen.findByTestId('agent-drawer-pick-pokemon-btn');
  fireEvent.click(pickBtn);
  fireEvent.click(await screen.findByTestId('drawer-mock-pick-mewtwo'));

  await waitFor(() => {
    assert.deepEqual(mockUpdateAgent.mock.calls, [['_friday', { avatarPokemonId: 150 }, 'node-win']]);
  });
  await waitFor(() => {
    assert.equal(screen.queryByTestId('agent-drawer-pick-pokemon-btn'), null);
  });

  // 2. Two-step reset session confirmation inside 记录 tab.
  fireEvent.click(screen.getByTestId('agent-summary-tab-history'));
  const resetBtn = screen.getByTestId('agent-drawer-action-reset-session');
  fireEvent.click(resetBtn);
  const confirmBox = await screen.findByTestId('agent-drawer-reset-confirm');
  assert.ok(confirmBox.textContent?.includes('将清空当前对话会话绑定并结束旧终端'));
  assert.equal(mockResetAgentSession.mock.calls.length, 0);

  fireEvent.click(screen.getByTestId('agent-drawer-reset-confirm-btn'));
  await waitFor(() => {
    assert.deepEqual(mockResetAgentSession.mock.calls, [['_friday', 'node-win']]);
  });
  await waitFor(() => {
    assert.equal(screen.queryByTestId('agent-drawer-action-reset-session'), null);
  });
});

test('AgentDetailDrawer displays official Pokédex genus, types, abilities, and flavorText inside progression card only when a partner is selected', async () => {
  const charmanderMeta = getPokemonDexMeta(4);
  assert.ok(charmanderMeta);

  const boundAgent = makeAgent({ id: 'agent-dex-bound', avatarPokemonId: 4 });
  const unboundAgent = makeAgent({ id: 'agent-dex-unbound', avatarPokemonId: null });

  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url.includes('agent-dex-unbound')) {
      return jsonResponse({ agent: { ...unboundAgent, archivedProjects: [], assignedTasks: [] } });
    }
    return jsonResponse({ agent: { ...boundAgent, archivedProjects: [], assignedTasks: [] } });
  });

  const { rerender } = render(
    <AgentDetailDrawer
      open
      agent={boundAgent}
      onClose={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenWorkspace={vi.fn()}
    />,
  );

  const progression = screen.getByTestId('agent-drawer-progression');
  assert.equal(within(progression).getByTestId('agent-drawer-pokemon-genus').textContent, charmanderMeta.genus);
  assert.equal(
    within(progression).getByTestId('agent-drawer-pokemon-types').textContent,
    charmanderMeta.types.join(''),
  );
  assert.equal(
    within(progression).getByTestId('agent-drawer-pokemon-abilities').textContent,
    charmanderMeta.abilities.join(' / '),
  );
  // Decluttered GBA Summary removes the 2-line flavorText paragraph.
  assert.equal(within(progression).queryByTestId('agent-drawer-pokemon-flavor'), null);

  // Unbound partner (`avatarPokemonId: null`) shows placeholder dashes in 2x2 capability grid and hides genus/flavor.
  rerender(
    <AgentDetailDrawer
      open
      agent={unboundAgent}
      onClose={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenWorkspace={vi.fn()}
    />,
  );

  const unboundProgression = screen.getByTestId('agent-drawer-progression');
  assert.equal(within(unboundProgression).queryByTestId('agent-drawer-pokemon-genus'), null);
  assert.equal(within(unboundProgression).getByTestId('agent-drawer-pokemon-types').textContent, '—');
  assert.equal(within(unboundProgression).queryByTestId('agent-drawer-pokemon-flavor'), null);
});

test('AgentDetailDrawer C05-C08 + C14: renders scanline stage, Pokémon-ID Easter-egg gold title, personal notes or 待补充, and 2 personal doc rows', () => {
  const deoxysAgent: AgentRecord = {
    id: 'agent-deoxys',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    name: '自定义代号',
    isCoordinator: false,
    provider: 'codex',
    sessionId: 'sess-deoxys',
    avatarPokemonId: 386,
    workspaceDir: '/workbench/agents/agent-deoxys',
    launchCwd: '/workbench/agents/agent-deoxys',
    status: 'active',
    alive: true,
    busy: true,
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
  };

  render(
    <AgentDetailDrawer
      open
      agent={deoxysAgent}
      onClose={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenWorkspace={vi.fn()}
      onOpenFile={vi.fn()}
    />,
  );

  // C06 + C14: 386 shows 外星人 strictly by Pokémon ID even when employee name is 自定义代号; employee name stays visible.
  assert.ok(screen.getByTestId('agent-drawer-sprite-stage'));
  assert.equal(screen.getByTestId('agent-drawer-easter-egg').textContent, '外星人');
  assert.equal(screen.getByTestId('agent-drawer-partner-name').textContent, '代欧奇希斯');
  assert.ok(screen.getByTestId('agent-drawer-live-status').textContent?.includes('工作中'));

  // C08 + v3.5.0 polish: Empty responsibility explicitly displays 待补充; personal docs keep clean filename + chevron without redundant subtitles;
  // drawer backdrop stays opaque/stationary (no friday-gba-page-enter) so top bar never bleeds or jumps against「项目/人员」.
  assert.equal(screen.getByTestId('agent-drawer-responsibility-body').textContent, '待补充');
  assert.equal(screen.getByTestId('agent-detail-drawer-backdrop').className.includes('friday-gba-page-enter'), false);
  const agentsDocBtn = screen.getByTestId('agent-drawer-doc-open-AGENTS.md');
  const memoryDocBtn = screen.getByTestId('agent-drawer-doc-open-memory.md');
  assert.equal(agentsDocBtn.textContent?.trim(), 'AGENTS.md');
  assert.equal(memoryDocBtn.textContent?.trim(), 'memory.md');
  assert.equal(agentsDocBtn.textContent?.includes('职责与指令'), false);
  assert.equal(memoryDocBtn.textContent?.includes('长期记忆'), false);
});

test('v3.4.5 #4 computeHeroSpriteLayout: unifies 678px Giratina cap, adapts to shorter viewports (1280x720), and keeps >= 60% visible height without stretching or clipping', () => {
  // #0386 Deoxys & #0008 Wartortle at 1470x842 (cap=678): unified 678px card / 490px stage (64.3%, 62px bottom breathing room).
  const deoxys = computeHeroSpriteLayout({
    width: 79,
    height: 79,
    minX: 7,
    minY: 1,
    maxX: 71,
    maxY: 77,
    opaqueWidth: 65,
    opaqueHeight: 77,
  });
  assert.equal(deoxys.cardHeight, 678);
  assert.equal(deoxys.stageHeight, 490);
  assert.equal(deoxys.imgWidth, deoxys.imgHeight);
  assert.ok(deoxys.heightRatio >= 0.64 && deoxys.heightRatio <= 0.65);
  assert.ok(deoxys.visibleWidth <= 452);

  const wartortle = computeHeroSpriteLayout({
    width: 59,
    height: 59,
    minX: 1,
    minY: 1,
    maxX: 56,
    maxY: 57,
    opaqueWidth: 56,
    opaqueHeight: 57,
  });
  assert.equal(wartortle.cardHeight, 678);
  assert.equal(wartortle.stageHeight, 490);
  assert.equal(wartortle.imgWidth, wartortle.imgHeight);
  assert.ok(wartortle.heightRatio >= 0.64);

  // Shorter 1280x720 viewport (scroll net height 582px): dynamically caps card at 582px so all 4 buttons stay reachable on first screen with >= 60% sprite ratio.
  const wartortle720 = computeHeroSpriteLayout(
    {
      width: 59,
      height: 59,
      minX: 1,
      minY: 1,
      maxX: 56,
      maxY: 57,
      opaqueWidth: 56,
      opaqueHeight: 57,
    },
    464,
    582,
  );
  assert.equal(wartortle720.cardHeight, 582);
  assert.equal(wartortle720.isCompact, true);
  assert.equal(wartortle720.imgWidth, wartortle720.imgHeight);
  assert.ok(wartortle720.heightRatio >= 0.60, `Expected >= 60% at 1280x720, got ${(wartortle720.heightRatio * 100).toFixed(1)}%`);

  // Compact 1280x600 viewport (scroll viewport 534px - 24px py-3 = 510px card cap): compresses non-sprite space <= 40% so sprite stays >= 60%.
  const wartortle600 = computeHeroSpriteLayout(
    {
      width: 59,
      height: 59,
      minX: 1,
      minY: 1,
      maxX: 56,
      maxY: 57,
      opaqueWidth: 56,
      opaqueHeight: 57,
    },
    464,
    510,
  );
  assert.equal(wartortle600.cardHeight, 510);
  assert.equal(wartortle600.isCompact, true);
  assert.equal(wartortle600.imgWidth, wartortle600.imgHeight);
  assert.ok(wartortle600.heightRatio >= 0.60, `Expected >= 60% at 1280x600, got ${(wartortle600.heightRatio * 100).toFixed(1)}%`);

  // #0151 Mew (52x52 canvas, 50x42 opaque): keeps unified 678px card & 490px stage (never shrinks/jumps) while lifting centered-low inside stage.
  const mew = computeHeroSpriteLayout({
    width: 52,
    height: 52,
    minX: 1,
    minY: 5,
    maxX: 50,
    maxY: 46,
    opaqueWidth: 50,
    opaqueHeight: 42,
  });
  assert.equal(mew.cardHeight, 678);
  assert.equal(mew.stageHeight, 490);
  assert.equal(mew.imgWidth, mew.imgHeight);
  assert.ok(mew.visibleWidth <= 452, 'Mew must never clip horizontally in 464px stage');
  assert.ok(mew.visibleHeight >= 375 && mew.visibleHeight <= 385);
  assert.ok(mew.imgBottom > -30, 'Short/wide sprite should sit centered-low above platform');

  // #0001 Bulbasaur (37x37 canvas, 35x33 opaque) & #0094 Gengar (60x60 canvas, 58x56 opaque) share identical 678px card height.
  const bulbasaur = computeHeroSpriteLayout({
    width: 37,
    height: 37,
    minX: 1,
    minY: 2,
    maxX: 35,
    maxY: 34,
    opaqueWidth: 35,
    opaqueHeight: 33,
  });
  const gengar = computeHeroSpriteLayout({
    width: 60,
    height: 60,
    minX: 1,
    minY: 2,
    maxX: 58,
    maxY: 57,
    opaqueWidth: 58,
    opaqueHeight: 56,
  });
  assert.equal(bulbasaur.cardHeight, 678);
  assert.equal(bulbasaur.stageHeight, 490);
  assert.equal(gengar.cardHeight, 678);
  assert.equal(gengar.stageHeight, 490);
  assert.equal(bulbasaur.imgWidth, bulbasaur.imgHeight);
  assert.equal(gengar.imgWidth, gengar.imgHeight);
  assert.ok(bulbasaur.heightRatio >= 0.60);
  assert.ok(gengar.heightRatio >= 0.60);
  assert.ok(bulbasaur.visibleWidth <= 452);
  assert.ok(gengar.visibleWidth <= 452);

  // Extreme wide sprite (#0074 Geodude 58x58 canvas, 56x24 opaque): locks unified 678px card height, preserves aspect ratio, and lifts centered-low.
  const geodude = computeHeroSpriteLayout({
    width: 58,
    height: 58,
    minX: 1,
    minY: 17,
    maxX: 56,
    maxY: 40,
    opaqueWidth: 56,
    opaqueHeight: 24,
  });
  assert.equal(geodude.cardHeight, 678);
  assert.equal(geodude.stageHeight, 490);
  assert.equal(geodude.imgWidth, geodude.imgHeight);
  assert.ok(geodude.visibleWidth <= 452);
  const geodudeVisibleBottom = geodude.imgBottom + (58 - 1 - 40) * (geodude.imgHeight / 58);
  const deoxysVisibleBottom = deoxys.imgBottom + (79 - 1 - 77) * (deoxys.imgHeight / 79);
  assert.ok(
    geodudeVisibleBottom > deoxysVisibleBottom + 50,
    `Wide flat sprite visible bottom (${geodudeVisibleBottom.toFixed(1)}px) should lift above tall sprite (${deoxysVisibleBottom.toFixed(1)}px)`,
  );

  // Narrow mobile stage width (357px): fits cleanly inside stage width with zero clipping.
  const mobileMew = computeHeroSpriteLayout(
    {
      width: 52,
      height: 52,
      minX: 1,
      minY: 5,
      maxX: 50,
      maxY: 46,
      opaqueWidth: 50,
      opaqueHeight: 42,
    },
    357,
  );
  assert.equal(mobileMew.imgWidth, mobileMew.imgHeight);
  assert.ok(mobileMew.visibleWidth <= 345);
});

test('AgentDetailDrawer portal supports explicit hidden prop + automatic host visibility sync without closing or losing state', async () => {
  const onClose = vi.fn();
  const onOpenFile = vi.fn();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ agent: makeAgent() }));

  const renderTree = (hiddenProp = false) => (
    <div data-testid="mock-dockview-panel">
      <div data-testid="workbench-dock-panel">
        <div data-testid="workbench-team-board-section" data-active="true">
          <AgentDetailDrawer
            agent={makeAgent()}
            open
            hidden={hiddenProp}
            onClose={onClose}
            onOpenTerminal={vi.fn()}
            onOpenWorkspace={vi.fn()}
            onOpenFile={onOpenFile}
          />
        </div>
      </div>
    </div>
  );

  const { rerender } = render(renderTree(false));

  const dockPanel = screen.getByTestId('mock-dockview-panel');
  const teamSection = screen.getByTestId('workbench-team-board-section');

  // Mounted as direct portal under document.body and initially visible.
  assert.equal(screen.getByTestId('agent-detail-drawer-backdrop').parentElement, document.body);

  // Trigger AGENTS.md & memory.md open callbacks.
  fireEvent.click(screen.getByTestId('agent-drawer-doc-open-AGENTS.md'));
  fireEvent.click(screen.getByTestId('agent-drawer-doc-open-memory.md'));
  assert.deepEqual(
    onOpenFile.mock.calls.map((call) => call[1]),
    ['AGENTS.md', 'memory.md'],
  );

  // Switch inner tab to 参与项目 so we can verify exact context restoration upon return.
  fireEvent.click(screen.getByTestId('agent-summary-tab-projects'));
  assert.equal(screen.getByTestId('agent-summary-tab-projects').getAttribute('aria-selected'), 'true');

  // 1. Explicit `hidden={true}` returns null (no portal in body), ignores Escape, never calls onClose.
  rerender(renderTree(true));
  assert.equal(Boolean(screen.queryByTestId('agent-detail-drawer-backdrop')), false);
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.equal(onClose.mock.calls.length, 0);

  // Returning (`hidden={false}`) restores Portal immediately with preserved inner tab state.
  rerender(renderTree(false));
  assert.equal(screen.getByTestId('agent-detail-drawer-backdrop').parentElement === document.body, true);
  assert.equal(screen.getByTestId('agent-summary-tab-projects').getAttribute('aria-selected'), 'true');

  // 2. Leaving workbench via Dockview `style.display = 'none'` returns null & ignores Escape; restoring brings Portal back.
  dockPanel.style.display = 'none';
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('agent-detail-drawer-backdrop')), false);
  });
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.equal(onClose.mock.calls.length, 0);

  dockPanel.style.display = '';
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('agent-detail-drawer-backdrop')), true);
  });
  assert.equal(screen.getByTestId('agent-summary-tab-projects').getAttribute('aria-selected'), 'true');

  // 3. Leaving workbench via `workbench:active-dock-panel` (files) returns null; returning to `kanban` restores Portal.
  window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'files' } }));
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('agent-detail-drawer-backdrop')), false);
  });
  window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'kanban' } }));
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('agent-detail-drawer-backdrop')), true);
  });

  // 4. Switching workbench sub-tab from 人员 to 项目 hides Portal, returning to 人员 restores it with preserved tab.
  teamSection.setAttribute('data-active', 'false');
  teamSection.classList.add('hidden');
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('agent-detail-drawer-backdrop')), false);
  });
  teamSection.setAttribute('data-active', 'true');
  teamSection.classList.remove('hidden');
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('agent-detail-drawer-backdrop')), true);
  });
  assert.equal(screen.getByTestId('agent-summary-tab-projects').getAttribute('aria-selected'), 'true');
});

test('AgentDetailDrawer restores focus to opened doc button on return, marks obscured workbench panel inert, and wraps Tab inside dialog without affecting Left Rail', () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ agent: makeAgent() }));
  const onOpenFile = vi.fn();

  const renderTree = (hiddenProp: boolean) => (
    <div>
      <button type="button" data-testid="rail-mode-tasks">
        工作台
      </button>
      <div data-testid="workbench-dock-panel">
        <button type="button" data-testid="obscured-bg-project-btn">
          点击查看项目详情
        </button>
        <div data-testid="workbench-team-board-section" data-active="true">
          <AgentDetailDrawer
            agent={makeAgent()}
            open
            hidden={hiddenProp}
            onClose={vi.fn()}
            onOpenTerminal={vi.fn()}
            onOpenWorkspace={vi.fn()}
            onOpenFile={onOpenFile}
          />
        </div>
      </div>
    </div>
  );

  const { rerender } = render(renderTree(false));
  const workbenchPanel = screen.getByTestId('workbench-dock-panel');
  const railBtn = screen.getByTestId('rail-mode-tasks');

  // While visible, obscured workbench panel is inert while Left Rail remains unaffected.
  assert.equal(workbenchPanel.hasAttribute('inert'), true);
  assert.equal(railBtn.hasAttribute('inert'), false);

  // Open memory.md -> drawer hides (workbench panel loses inert) -> return -> focus restores to memory.md button.
  fireEvent.click(screen.getByTestId('agent-drawer-doc-open-memory.md'));
  rerender(renderTree(true));
  assert.equal(workbenchPanel.hasAttribute('inert'), false);
  (document.activeElement as HTMLElement | null)?.blur?.();

  rerender(renderTree(false));
  assert.equal(workbenchPanel.hasAttribute('inert'), true);
  assert.equal(
    (document.activeElement as HTMLElement | null)?.getAttribute('data-testid'),
    'agent-drawer-doc-open-memory.md',
  );

  // Pressing Tab from the last focusable button (`memory.md`) wraps cleanly to the first button (`agent-detail-back-btn`).
  fireEvent.keyDown(window, { key: 'Tab' });
  assert.equal(
    (document.activeElement as HTMLElement | null)?.getAttribute('data-testid'),
    'agent-detail-back-btn',
  );

  // Returning via Left Rail focus does not steal focus away from Left Rail.
  fireEvent.click(screen.getByTestId('agent-drawer-doc-open-AGENTS.md'));
  rerender(renderTree(true));
  railBtn.focus();
  rerender(renderTree(false));
  assert.equal(
    (document.activeElement as HTMLElement | null)?.getAttribute('data-testid'),
    'rail-mode-tasks',
  );
});

test('AgentDetailDrawer bottom inline effort dropdown patches runtime (0ms Mega transform) and surfaces 409 AGENT_BUSY cleanly', async () => {
  try {
    setNodeProviderProbes('local', [
      {
        provider: 'codex',
        installed: true,
        binaryPath: '/usr/local/bin/codex',
        version: '0.118.0',
        supportsManagedAgent: true,
        defaultModel: 'gpt-6.3-astra',
        defaultReasoningEffort: 'high',
        models: [
          {
            id: 'gpt-6.3-astra',
            label: 'GPT-6.3 Astra',
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          },
          {
            id: 'gpt-5.4',
            label: 'GPT-5.4',
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          },
        ],
      },
    ]);

    const charizardAgent = makeAgent({
      id: 'agent-charizard',
      name: '工程 2 号',
      sessionId: 'sess-charizard-idle',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      avatarPokemonId: 6,
      busy: false,
    });
    mockAgentsList = [charizardAgent];
    mockAuthenticatedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/agents/agent-charizard') {
        return jsonResponse({ agent: charizardAgent });
      }
      return jsonResponse({ content: '' });
    });

    mockUpdateAgent.mockImplementationOnce(async (_id: string, patch: Record<string, unknown>) => {
      const updated: AgentRecord = {
        ...charizardAgent,
        model: (patch.model as string) ?? charizardAgent.model,
        reasoningEffort: (patch.reasoningEffort as string) ?? charizardAgent.reasoningEffort,
      };
      mockAgentsList = [updated];
      return updated;
    });

    render(
      <AgentDetailDrawer
        open
        agent={charizardAgent}
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenWorkspace={vi.fn()}
      />,
    );

    assert.equal(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active'), 'false');

    // Select xhigh in effort dropdown -> stays in local draft (0 eager PATCH), shows diff confirm bar, then Apply triggers updateAgent and flips to Mega Charizard X.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-effort'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-effort-menu')).getByText('xhigh'));
    assert.equal(mockUpdateAgent.mock.calls.length, 0);
    assert.equal(screen.getByTestId('agent-drawer-runtime-field-effort').getAttribute('data-changed'), 'true');
    assert.ok(screen.getByTestId('agent-drawer-runtime-confirm-target').textContent?.includes('推理强度'));
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));

    await waitFor(() => {
      assert.equal(mockUpdateAgent.mock.calls.length, 1);
    });
    assert.deepEqual(mockUpdateAgent.mock.calls[0], [
      'agent-charizard',
      { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' },
      'local',
    ]);
    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active'), 'true');
    });
    const stageImg = screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement;
    assert.equal(stageImg.getAttribute('src'), '/avatars/pokemon/10034.png');

    // Simulate backend 409 AGENT_BUSY race during model switch -> surfaces inline inside AgentRuntimeControlCard (NOT drawer top bar).
    const busyErr = Object.assign(new Error('该员工正在处理任务，完成后再切换模型或档位'), {
      status: 409,
      code: 'AGENT_BUSY',
    });
    mockUpdateAgent.mockRejectedValueOnce(busyErr);

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-model'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-model-menu')).getByText('GPT-5.4'));
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));

    const alertEl = await screen.findByTestId('agent-drawer-runtime-error');
    assert.ok(alertEl.textContent?.includes('正在处理任务'));
    assert.equal(screen.queryByTestId('agent-drawer-action-error'), null);
  } finally {
    clearAvailableProvidersCache();
  }
});

test('AgentDetailDrawer preserves remote Primal Groudon model/reasoningEffort when live context sync omits those fields (undefined), and honors newer defined context updates', async () => {
  try {
    mockNodesList = [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
    ];
    setNodeProviderProbes('node-win', [
      {
        provider: 'agy',
        installed: true,
        binaryPath: 'C:\\bin\\agy.exe',
        version: '1.5.32',
        supportsManagedAgent: true,
        defaultModel: 'gemini-4-neon',
        defaultReasoningEffort: 'high',
        models: [
          {
            id: 'gemini-4-neon',
            label: 'Gemini 4 Neon',
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          },
          {
            id: 'gemini-4-carbon',
            label: 'Gemini 4 Carbon',
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high'],
          },
        ],
      },
    ]);

    // Legacy remote roster entry from replicated_agents: model & reasoningEffort are undefined!
    const remoteGroudonMissingFields = makeAgent({
      id: 'agent-groudon',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      name: '固拉多',
      sessionId: 'sess-win-groudon',
      provider: 'agy',
      model: undefined,
      reasoningEffort: undefined,
      avatarPokemonId: 383,
      busy: false,
    });
    const remoteGroudonDirectProfile: AgentFullProfileRecord = {
      ...remoteGroudonMissingFields,
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
    };
    mockAgentsList = [remoteGroudonMissingFields];
    mockAuthenticatedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/nodes/node-win/proxy/api/agents/agent-groudon') {
        return jsonResponse({ agent: remoteGroudonDirectProfile });
      }
      return jsonResponse({ content: '' });
    });

    // Remote PATCH updates model -> gemini-4-carbon + high (max tier for Carbon -> Primal Groudon!).
    mockUpdateAgent.mockImplementationOnce(async (_id: string, patch: Record<string, unknown>) => ({
      ...remoteGroudonDirectProfile,
      model: (patch.model as string) ?? remoteGroudonDirectProfile.model,
      reasoningEffort: (patch.reasoningEffort as string) ?? remoteGroudonDirectProfile.reasoningEffort,
    }));

    const { rerender } = render(
      <AgentDetailDrawer
        open
        agent={remoteGroudonMissingFields}
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenWorkspace={vi.fn()}
      />,
    );

    // Wait for direct proxied profile fetch to populate `gemini-4-neon + high` (not max tier for Neon).
    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value'), 'gemini-4-neon');
    });
    assert.equal(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active'), 'false');

    // Switch model to `Gemini 4 Carbon` (keeps `high`, which IS the max tier for Carbon -> Primal Groudon!) and apply via unified confirm bar.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-model'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-model-menu')).getByText('Gemini 4 Carbon'));
    assert.equal(mockUpdateAgent.mock.calls.length, 0);
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));

    await waitFor(() => {
      assert.equal(mockUpdateAgent.mock.calls.length, 1);
    });
    assert.deepEqual(mockUpdateAgent.mock.calls[0], [
      'agent-groudon',
      { model: 'gemini-4-carbon', reasoningEffort: 'high' },
      'node-win',
    ]);
    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active'), 'true');
    });
    assert.equal(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme'), 'primal-groudon');
    assert.equal(screen.getByTestId('agent-drawer-stage-mega-pill').textContent, '原始回归');
    assert.equal(screen.queryByTestId('agent-drawer-mega-badge'), null);
    assert.equal(
      (screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement).getAttribute('src'),
      '/avatars/pokemon/10078.png',
    );

    // Simulate a subsequent sync list refresh where the remote list record STILL omits model/reasoningEffort (`undefined`).
    mockAgentsList = [
      {
        ...remoteGroudonMissingFields,
        updatedAt: '2026-12-16T10:35:00.000Z',
        model: undefined,
        reasoningEffort: undefined,
      },
    ];
    rerender(
      <AgentDetailDrawer
        open
        agent={mockAgentsList[0]!}
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenWorkspace={vi.fn()}
      />,
    );

    // Must NOT snap back: bottom bar and Primal Groudon remain rock-solid!
    assert.equal(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value'), 'gemini-4-carbon');
    assert.equal(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value'), 'high');
    assert.equal(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active'), 'true');
    assert.equal(screen.getByTestId('agent-drawer-stage-mega-pill').textContent, '原始回归');
    assert.equal(screen.queryByTestId('agent-drawer-mega-badge'), null);

    // When live AgentsContext DOES receive an explicit newer value (`low`), the newer list value takes precedence.
    mockAgentsList = [
      {
        ...remoteGroudonMissingFields,
        updatedAt: '2026-12-16T10:36:00.000Z',
        model: 'gemini-4-carbon',
        reasoningEffort: 'low',
      },
    ];
    rerender(
      <AgentDetailDrawer
        open
        agent={mockAgentsList[0]!}
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenWorkspace={vi.fn()}
      />,
    );

    assert.equal(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value'), 'gemini-4-carbon');
    assert.equal(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value'), 'low');
    assert.equal(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active'), 'false');
    assert.equal(screen.queryByTestId('agent-drawer-stage-mega-pill'), null);
    assert.equal(screen.queryByTestId('agent-drawer-mega-badge'), null);
    assert.equal(
      (screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement).getAttribute('src'),
      '/avatars/pokemon/383.png',
    );
  } finally {
    clearAvailableProvidersCache();
  }
});

test('v3.5.19: AgentDetailDrawer dynamically shrinks hero card height budget on short viewports when runtime card expands with inline error', async () => {
  const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  let mockRuntimeHeight = 82;
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return 560;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      if ((this as HTMLElement).querySelector?.('[data-testid="agent-drawer-runtime-control-card"]')) {
        return mockRuntimeHeight;
      }
      return 0;
    },
  });

  try {
    setNodeProviderProbes('local', [
      {
        provider: 'codex',
        installed: true,
        binaryPath: '/usr/local/bin/codex',
        version: '0.177.4',
        supportsManagedAgent: true,
        defaultModel: 'gpt-6.3-astra',
        defaultReasoningEffort: 'high',
        models: [
          {
            id: 'gpt-6.3-astra',
            label: 'GPT-6.3-Astra',
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: ['medium', 'high', 'xhigh'],
          },
          {
            id: 'gpt-5.4',
            label: 'GPT-5.4',
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['medium', 'high'],
          },
        ],
      },
    ]);

    const charizard = makeAgent({
      id: 'agent-short-viewport',
      name: '短屏测试',
      sessionId: 'sess-short-idle',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      avatarPokemonId: 6,
      expTokens: 20_000_000,
      busy: false,
    });
    mockAgentsList = [charizard];
    mockAuthenticatedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/agents/agent-short-viewport') {
        return jsonResponse({ agent: charizard });
      }
      return jsonResponse({ content: '' });
    });

    render(
      <AgentDetailDrawer
        open
        agent={charizard}
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenWorkspace={vi.fn()}
      />,
    );

    const heroCard = screen.getByTestId('agent-drawer-progression');
    const initialMaxHeight = Number.parseInt(heroCard.style.height || heroCard.style.maxHeight || '0', 10);
    // 560 - 24 (compact pad) - (82 + 10) = 444 (strictly below old hardcoded 490 floor).
    assert.ok(initialMaxHeight > 0 && initialMaxHeight <= 450, `expected compact height <= 450, got ${initialMaxHeight}`);

    // Trigger inline 409 error -> card expands to 122px, hero height budget shrinks further without overflowing.
    mockRuntimeHeight = 122;
    const busyErr = Object.assign(new Error('该员工正在输入草稿，完成后再切换'), {
      status: 409,
      code: 'AGENT_BUSY',
    });
    mockUpdateAgent.mockRejectedValueOnce(busyErr);

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-model'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-model-menu')).getByText('GPT-5.4'));
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));

    const inlineErr = await screen.findByTestId('agent-drawer-runtime-error');
    assert.ok(inlineErr.textContent?.includes('草稿'));
    assert.equal(screen.queryByTestId('agent-drawer-action-error'), null);

    await waitFor(() => {
      const expandedMaxHeight = Number.parseInt(heroCard.style.height || heroCard.style.maxHeight || '0', 10);
      assert.ok(
        expandedMaxHeight < initialMaxHeight && expandedMaxHeight >= 420,
        `expected shrunk height < ${initialMaxHeight} and >= 420, got ${expandedMaxHeight}`,
      );
    });
  } finally {
    if (originalClientHeight) {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
    } else {
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
    } else {
      delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
    }
    clearAvailableProvidersCache();
  }
});
