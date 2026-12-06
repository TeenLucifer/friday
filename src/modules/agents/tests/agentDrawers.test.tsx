import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { AgentRecord } from '@/modules/agents/types';
import type { AgentFullProfileRecord, AgentTemplateRecord } from '@/modules/agents/utils/agentTemplatesApi';

const mockAuthenticatedFetch = vi.fn();
const mockRefreshAgents = vi.fn();
let mockAgentsList: AgentRecord[] = [];
let mockBusySessionIds = new Set<string>();
let mockNodesList: Array<{
  id: string;
  name: string;
  displayName: string;
  status: 'online' | 'offline';
  isLocal: boolean;
}> = [
  { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
];

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockNodesList,
    activeNodeId: 'local',
    activeNode: mockNodesList[0]!,
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    authenticatedFetch: (...args: unknown[]) => mockAuthenticatedFetch(...args),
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
  }),
}));

const { default: AgentDetailDrawer } = await import('@/modules/agents/AgentDetailDrawer');
const { default: AgentTemplatesModal } = await import('@/modules/agents/AgentTemplatesModal');
const { AGENT_TEMPLATES_CHANGED_EVENT } = await import('@/modules/agents/utils/agentTemplatesApi');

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
    role: '前端',
    provider: 'claude',
    sessionId: 'sess-fe-1',
    avatarPokemonId: 4,
    workspaceDir: '/Users/wangjintao/workbench/agents/agent-fe-1',
    launchCwd: '/Users/wangjintao/workbench/claudecodeui',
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
  kind: 'global',
  roleName: '',
  content: '# 全局规范\n遵守代码边界，严禁私自提交。',
  sortOrder: 0,
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const SAMPLE_ROLE_TEMPLATES: AgentTemplateRecord[] = [
  {
    id: 'role-fe',
    kind: 'role',
    roleName: '前端',
    content: '# 前端模板\n熟悉 React + Tailwind + Vitest。',
    sortOrder: 1,
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
  {
    id: 'role-be',
    kind: 'role',
    roleName: '后端',
    content: '# 后端模板\n熟悉 Node + SQLite + Express。',
    sortOrder: 2,
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
  {
    id: 'role-custom',
    kind: 'role',
    roleName: '算法工程',
    content: '# 算法工程\n负责评测与数据流水线。',
    sortOrder: 6,
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
];

beforeEach(() => {
  mockBusySessionIds = new Set(['sess-fe-1']);
  mockRefreshAgents.mockReset();
  mockRefreshAgents.mockResolvedValue([]);
  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
  ];
  mockAgentsList = [
    makeAgent({ id: 'agent-fe-1', role: '前端', status: 'active' }),
    makeAgent({ id: 'agent-fe-2', name: '杰尼龟前端', role: '前端', status: 'active' }),
    makeAgent({ id: 'agent-fe-arch', name: '离职前端', role: '前端', status: 'archived' }),
    makeAgent({ id: 'agent-be-1', name: '妙蛙种子后端', role: '后端', status: 'active' }),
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
        content: '# 小火龙前端 AGENTS.md\n专注交互细节。',
        path: '/Users/wangjintao/workbench/agents/agent-fe-1/AGENTS.md',
      });
    }
    if (url === '/api/agents/agent-fe-1/files/memory.md' && method === 'GET') {
      return jsonResponse({
        content: '# Memory\n初始记忆内容',
        path: '/Users/wangjintao/workbench/agents/agent-fe-1/memory.md',
      });
    }
    if (url === '/api/agents/agent-fe-1/files/memory.md' && method === 'PUT') {
      return jsonResponse({
        ok: true,
        path: '/Users/wangjintao/workbench/agents/agent-fe-1/memory.md',
      });
    }
    return jsonResponse({});
  });

  const onClose = vi.fn();
  const onOpenTerminal = vi.fn();
  const onOpenDm = vi.fn();
  const onOpenWorkspace = vi.fn();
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
      onSelectProject={onSelectProject}
      onEditAgent={onEditAgent}
    />,
  );

  // Header metadata: name, live status (busy via busySessionIds), role, MAC, provider.
  const drawer = screen.getByTestId('agent-detail-drawer');
  assert.ok(within(drawer).getByText('小火龙前端'));
  assert.equal(screen.getByTestId('agent-drawer-live-status').textContent, '工作中');
  assert.equal(screen.getByTestId('agent-drawer-role-badge').textContent, '前端');
  assert.equal(screen.getByTestId('agent-drawer-platform-badge').textContent, 'MAC');
  assert.equal(screen.getByTestId('agent-drawer-provider-badge').textContent, 'claude');

  // Quick action buttons trigger locked callbacks.
  fireEvent.click(screen.getByTestId('agent-drawer-action-terminal'));
  fireEvent.click(screen.getByTestId('agent-drawer-action-dm'));
  fireEvent.click(screen.getByTestId('agent-drawer-action-workspace'));
  fireEvent.click(screen.getByTestId('agent-drawer-action-edit'));
  assert.equal(onOpenTerminal.mock.calls.length, 1);
  assert.equal(onOpenDm.mock.calls.length, 1);
  assert.equal(onOpenWorkspace.mock.calls.length, 1);
  assert.equal(onEditAgent.mock.calls.length, 1);

  // Wait for fetched full profile: active projects, archived projects, assigned tasks.
  await waitFor(() => {
    assert.ok(screen.getByTestId('agent-drawer-project-proj-beta'));
    assert.ok(screen.getByTestId('agent-drawer-archived-project-proj-old'));
    assert.ok(screen.getByTestId('agent-drawer-assigned-task-sub-drawer'));
  });

  const activeProjectBtn = screen.getByTestId('agent-drawer-project-proj-alpha');
  assert.ok(activeProjectBtn.textContent?.includes('PM'));
  fireEvent.click(activeProjectBtn);
  assert.deepEqual(onSelectProject.mock.calls[0], ['proj-alpha', 'local']);

  const archivedProjectBtn = screen.getByTestId('agent-drawer-archived-project-proj-old');
  assert.ok(archivedProjectBtn.textContent?.includes('2026-11-28'));
  fireEvent.click(archivedProjectBtn);
  assert.deepEqual(onSelectProject.mock.calls[1], ['proj-old', 'local']);

  const assignedTaskBtn = screen.getByTestId('agent-drawer-assigned-task-sub-review');
  assert.ok(assignedTaskBtn.textContent?.includes('所属项目：FRIDAY 2.0'));
  assert.ok(assignedTaskBtn.textContent?.includes('待验收'));

  // Inline document editor loads AGENTS.md first, then switches to memory.md and saves via PUT.
  await waitFor(() => {
    const textarea = screen.getByTestId('agent-drawer-doc-textarea') as HTMLTextAreaElement;
    assert.equal(textarea.value, '# 小火龙前端 AGENTS.md\n专注交互细节。');
  });

  fireEvent.click(screen.getByTestId('agent-drawer-doc-tab-memory.md'));
  await waitFor(() => {
    const textarea = screen.getByTestId('agent-drawer-doc-textarea') as HTMLTextAreaElement;
    assert.equal(textarea.value, '# Memory\n初始记忆内容');
  });

  fireEvent.change(screen.getByTestId('agent-drawer-doc-textarea'), {
    target: { value: '# Memory\n已更新长期记忆' },
  });
  fireEvent.click(screen.getByTestId('agent-drawer-doc-save'));

  await waitFor(() => {
    const putCall = mockAuthenticatedFetch.mock.calls.find(
      ([url, init]) =>
        url === '/api/agents/agent-fe-1/files/memory.md' && (init as RequestInit)?.method === 'PUT',
    );
    assert.ok(putCall);
    assert.deepEqual(JSON.parse(String((putCall[1] as RequestInit).body)), {
      content: '# Memory\n已更新长期记忆',
    });
    assert.ok(screen.getByTestId('agent-drawer-doc-feedback').textContent?.includes('已保存 memory.md'));
  });

  // Escape closes drawer.
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.equal(onClose.mock.calls.length, 1);
});

test('AgentDetailDrawer proxies remote WIN node requests via /api/nodes/:nodeId/proxy and displays WIN tag', async () => {
  const remoteAgent = makeAgent({
    id: 'agent-win-1',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    name: '皮卡丘推理',
    role: '算法',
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
    assert.ok(
      mockAuthenticatedFetch.mock.calls.some(
        ([url]) => url === '/api/nodes/node-win/proxy/api/agents/agent-win-1/files/AGENTS.md',
      ),
    );
  });
});

test('AgentTemplatesModal supports global template editing, read-only role body editing, new role creation, and deletion with change event broadcast', async () => {
  const templatesState = {
    global: { ...SAMPLE_GLOBAL_TEMPLATE },
    roles: SAMPLE_ROLE_TEMPLATES.map((item) => ({ ...item })),
  };

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/agents/templates' && method === 'GET') {
      return jsonResponse({
        globalTemplate: templatesState.global,
        roleTemplates: templatesState.roles,
      });
    }
    if (url === '/api/agents/templates/global' && method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { content: string };
      templatesState.global = { ...templatesState.global, content: body.content };
      return jsonResponse({ template: templatesState.global });
    }
    if (url === '/api/agents/templates/roles' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        roleName: string;
        content: string;
        sortOrder?: number;
      };
      const created: AgentTemplateRecord = {
        id: `role-${body.roleName}`,
        kind: 'role',
        roleName: body.roleName,
        content: body.content,
        sortOrder: body.sortOrder ?? 10,
        updatedAt: '2026-12-05T12:00:00.000Z',
      };
      templatesState.roles.push(created);
      return jsonResponse({ template: created }, 201);
    }
    if (url.startsWith('/api/agents/templates/roles/') && method === 'PUT') {
      const oldName = decodeURIComponent(url.replace('/api/agents/templates/roles/', ''));
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        newRoleName?: string;
        content?: string;
      };
      const existing = templatesState.roles.find((item) => item.roleName === oldName);
      const updated: AgentTemplateRecord = {
        id: existing?.id ?? `role-${oldName}`,
        kind: 'role',
        roleName: body.newRoleName ?? oldName,
        content: body.content ?? existing?.content ?? '',
        sortOrder: existing?.sortOrder ?? 1,
        updatedAt: '2026-12-05T12:05:00.000Z',
      };
      templatesState.roles = templatesState.roles.map((item) =>
        item.roleName === oldName ? updated : item,
      );
      return jsonResponse({ template: updated });
    }
    if (url.startsWith('/api/agents/templates/roles/') && method === 'DELETE') {
      const targetName = decodeURIComponent(url.replace('/api/agents/templates/roles/', ''));
      templatesState.roles = templatesState.roles.filter((item) => item.roleName !== targetName);
      return jsonResponse({ ok: true });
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
        initialTab="global"
        onTemplatesChanged={onTemplatesChanged}
      />,
    );

    // 1. Global template tab loads content, displays non-retroactive notice, and saves via PUT.
    await waitFor(() => {
      const textarea = screen.getByTestId('agent-templates-global-textarea') as HTMLTextAreaElement;
      assert.equal(textarea.value, SAMPLE_GLOBAL_TEMPLATE.content);
    });
    assert.ok(screen.getByText(/不影响已有人员已定制文件/));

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

    // 2. Switch to "职能模板" tab: verify default 3 core roles + custom/mocked roles + active headcount (archived excluded).
    fireEvent.click(screen.getByTestId('agent-templates-tab-roles'));
    for (const defaultRole of ['前端', '后端', '工程全栈', '算法全栈', '项目验收', '算法工程']) {
      assert.ok(screen.getByTestId(`agent-templates-role-item-${defaultRole}`));
    }
    assert.equal(screen.getByTestId('agent-templates-role-count-前端').textContent, '2人');
    assert.equal(screen.getByTestId('agent-templates-role-count-后端').textContent, '1人');

    // 3. Editing existing role "前端": role name is read-only (no rename input or sync checkbox), only Markdown body can be saved.
    assert.equal(screen.getByTestId('agent-templates-role-name-readonly').textContent, '前端');
    assert.equal(screen.queryByTestId('agent-templates-role-name-input'), null);
    assert.equal(screen.queryByTestId('agent-templates-sync-agents-checkbox'), null);

    fireEvent.change(screen.getByTestId('agent-templates-role-content-textarea'), {
      target: { value: '# 前端模板升级\n覆盖 Web 与桌面端自测规范。' },
    });
    fireEvent.click(screen.getByTestId('agent-templates-save-role'));

    await waitFor(() => {
      const putRoleCall = mockAuthenticatedFetch.mock.calls.find(
        ([url, init]) =>
          url === `/api/agents/templates/roles/${encodeURIComponent('前端')}`
          && (init as RequestInit)?.method === 'PUT',
      );
      assert.ok(putRoleCall);
      const body = JSON.parse(String((putRoleCall[1] as RequestInit).body));
      assert.equal(body.newRoleName, undefined);
      assert.equal(body.syncExistingAgents, undefined);
      assert.equal(body.content, '# 前端模板升级\n覆盖 Web 与桌面端自测规范。');
      assert.equal(onTemplatesChanged.mock.calls.length, 2);
      assert.equal(eventListener.mock.calls.length, 2);
    });

    // 4. Create a new role template via "+ 新建职能".
    fireEvent.click(screen.getByTestId('agent-templates-add-role'));
    fireEvent.change(screen.getByTestId('agent-templates-role-name-input'), {
      target: { value: '安全审计' },
    });
    fireEvent.change(screen.getByTestId('agent-templates-role-content-textarea'), {
      target: { value: '# 安全审计\n负责权限边界检查。' },
    });
    fireEvent.click(screen.getByTestId('agent-templates-save-role'));

    await waitFor(() => {
      const postRoleCall = mockAuthenticatedFetch.mock.calls.find(
        ([url, init]) => url === '/api/agents/templates/roles' && (init as RequestInit)?.method === 'POST',
      );
      assert.ok(postRoleCall);
      const body = JSON.parse(String((postRoleCall[1] as RequestInit).body));
      assert.equal(body.roleName, '安全审计');
      assert.equal(body.content, '# 安全审计\n负责权限边界检查。');
      assert.equal(onTemplatesChanged.mock.calls.length, 3);
      assert.equal(eventListener.mock.calls.length, 3);
    });

    // 5. Delete custom role template with 2-step confirmation.
    fireEvent.click(screen.getByTestId('agent-templates-role-item-算法工程'));
    fireEvent.click(screen.getByTestId('agent-templates-delete-role'));
    assert.ok(screen.getByTestId('agent-templates-delete-confirm'));
    fireEvent.click(screen.getByTestId('agent-templates-delete-confirm-btn'));

    await waitFor(() => {
      const delCall = mockAuthenticatedFetch.mock.calls.find(
        ([url, init]) =>
          url === `/api/agents/templates/roles/${encodeURIComponent('算法工程')}`
          && (init as RequestInit)?.method === 'DELETE',
      );
      assert.ok(delCall);
      assert.equal(onTemplatesChanged.mock.calls.length, 4);
      assert.equal(eventListener.mock.calls.length, 4);
    });
  } finally {
    window.removeEventListener(AGENT_TEMPLATES_CHANGED_EVENT, eventListener);
  }
});

test('AgentTemplatesModal with initialCreatingRole=true opens directly on roles tab in create-role mode and auto-focuses the new role input', async () => {
  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/agents/templates' && method === 'GET') {
      return jsonResponse({
        globalTemplate: SAMPLE_GLOBAL_TEMPLATE,
        roleTemplates: SAMPLE_ROLE_TEMPLATES,
      });
    }
    if (url === '/api/agents/templates/roles' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { roleName: string; content: string };
      return jsonResponse(
        {
          template: {
            id: `role-${body.roleName}`,
            kind: 'role',
            roleName: body.roleName,
            content: body.content,
            sortOrder: 4,
            updatedAt: '2026-12-05T15:45:00.000Z',
          },
        },
        201,
      );
    }
    return jsonResponse({});
  });

  const onTemplatesChanged = vi.fn();
  const eventListener = vi.fn();
  window.addEventListener(AGENT_TEMPLATES_CHANGED_EVENT, eventListener);

  try {
    render(
      <AgentTemplatesModal
        open
        onClose={vi.fn()}
        initialTab="global"
        initialCreatingRole
        onTemplatesChanged={onTemplatesChanged}
      />,
    );

    const roleNameInput = await screen.findByTestId('agent-templates-role-name-input');
    assert.equal(screen.getByTestId('agent-templates-tab-roles').getAttribute('aria-selected'), 'true');
    assert.equal(document.activeElement, roleNameInput);
    assert.equal(screen.queryByTestId('agent-templates-role-name-readonly'), null);
    assert.equal(screen.getByTestId('agent-templates-save-role').textContent, '创建职能模板');

    fireEvent.change(roleNameInput, { target: { value: '数据工程' } });
    fireEvent.change(screen.getByTestId('agent-templates-role-content-textarea'), {
      target: { value: '# 数据工程\n负责离线与实时数仓。' },
    });
    fireEvent.click(screen.getByTestId('agent-templates-save-role'));

    await waitFor(() => {
      const postCall = mockAuthenticatedFetch.mock.calls.find(
        ([url, init]) => url === '/api/agents/templates/roles' && (init as RequestInit)?.method === 'POST',
      );
      assert.ok(postCall);
      assert.deepEqual(JSON.parse(String((postCall[1] as RequestInit).body)), {
        roleName: '数据工程',
        content: '# 数据工程\n负责离线与实时数仓。',
        sortOrder: 4,
      });
      assert.equal(onTemplatesChanged.mock.calls.length, 1);
      assert.equal(eventListener.mock.calls.length, 1);
      assert.equal(screen.getByTestId('agent-templates-role-name-readonly').textContent, '数据工程');
    });
  } finally {
    window.removeEventListener(AGENT_TEMPLATES_CHANGED_EVENT, eventListener);
  }
});

test('AgentDetailDrawer changes Pokémon avatar via picker, PATCHes remote/local agent API, updates display, and broadcasts friday:agents-changed', async () => {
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
    if (url === '/api/nodes/node-win/proxy/api/agents/agent-gpu-1' && method === 'PATCH') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { avatarPokemonId: number };
      return jsonResponse({ agent: { ...remoteAgent, avatarPokemonId: body.avatarPokemonId } });
    }
    return jsonResponse({});
  });

  const agentsChangedListener = vi.fn();
  window.addEventListener('friday:agents-changed', agentsChangedListener);

  try {
    render(
      <AgentDetailDrawer
        agent={remoteAgent}
        open
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenWorkspace={vi.fn()}
      />,
    );

    const avatarBtn = await screen.findByTestId('agent-detail-change-avatar');
    assert.equal(avatarBtn.getAttribute('title'), '点击更换宝可梦头像');
    fireEvent.click(avatarBtn);

    const picker = screen.getByTestId('pokemon-avatar-picker-modal');
    assert.equal(within(picker).queryByTestId('pokemon-picker-balls-section'), null);
    assert.equal(
      within(picker).getByTestId('pokemon-picker-item-7').getAttribute('aria-pressed'),
      'true',
    );

    fireEvent.click(within(picker).getByTestId('pokemon-picker-item-25'));

    await waitFor(() => {
      const patchCall = mockAuthenticatedFetch.mock.calls.find(
        ([url, init]) =>
          url === '/api/nodes/node-win/proxy/api/agents/agent-gpu-1'
          && (init as RequestInit)?.method === 'PATCH',
      );
      assert.ok(patchCall);
      assert.deepEqual(JSON.parse(String((patchCall[1] as RequestInit).body)), {
        avatarPokemonId: 25,
      });
      assert.equal(Boolean(screen.queryByTestId('pokemon-avatar-picker-modal')), false);
      assert.equal(agentsChangedListener.mock.calls.length, 1);
    });

    const avatarImg = avatarBtn.querySelector('img');
    assert.ok(avatarImg?.getAttribute('src')?.includes('/avatars/pokemon/25.png'));
  } finally {
    window.removeEventListener('friday:agents-changed', agentsChangedListener);
  }
});

test('AgentTemplatesModal supports cross-node switching and one-click sync to other online nodes', async () => {
  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false },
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
        roleTemplates: SAMPLE_ROLE_TEMPLATES.slice(0, 2), // 前端 + 后端
      });
    }
    if (url === '/api/nodes/node-win/proxy/api/agents/templates' && method === 'GET') {
      return jsonResponse({
        globalTemplate: { ...SAMPLE_GLOBAL_TEMPLATE, content: '# Win 旧全局规范' },
        roleTemplates: [SAMPLE_ROLE_TEMPLATES[0]!], // Win only has 前端, missing 后端
      });
    }
    if (url === '/api/nodes/node-win/proxy/api/agents/templates/global' && method === 'PUT') {
      return jsonResponse({ template: { ...SAMPLE_GLOBAL_TEMPLATE, content: parsedBody?.content ?? '' } });
    }
    if (url.startsWith('/api/nodes/node-win/proxy/api/agents/templates/roles') && (method === 'PUT' || method === 'POST')) {
      return jsonResponse({
        template: {
          id: 'win-role',
          kind: 'role',
          roleName: parsedBody?.roleName ?? '前端',
          content: parsedBody?.content ?? '',
          sortOrder: parsedBody?.sortOrder ?? 1,
        },
      });
    }
    return jsonResponse({});
  });

  render(<AgentTemplatesModal open onClose={vi.fn()} />);

  // Initial load on Mac shows Mac global template & node switcher bar.
  const textarea = (await screen.findByTestId('agent-templates-global-textarea')) as HTMLTextAreaElement;
  assert.ok(textarea.value.includes('遵守代码边界'));
  assert.ok(screen.getByTestId('agent-templates-node-switcher'));
  assert.equal(screen.getByTestId('agent-templates-node-tab-local').getAttribute('aria-pressed'), 'true');

  // 1. Click「同步到其他在线节点」-> writes global (PUT), updates existing 前端 (PUT), creates missing 后端 (POST) on Win!
  fireEvent.click(screen.getByTestId('agent-templates-sync-nodes'));
  await waitFor(() => {
    const feedback = screen.getByTestId('agent-templates-sync-feedback');
    assert.ok(feedback.textContent?.includes('Win工作机'));
  });
  assert.deepEqual(
    syncedCalls.map((c) => [c.method, c.url]),
    [
      ['PUT', '/api/nodes/node-win/proxy/api/agents/templates/global'],
      ['PUT', `/api/nodes/node-win/proxy/api/agents/templates/roles/${encodeURIComponent('前端')}`],
      ['POST', '/api/nodes/node-win/proxy/api/agents/templates/roles'],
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
