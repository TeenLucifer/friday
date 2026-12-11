import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { AgentsProvider, useAgents } from '@/modules/agents/AgentsContext';
import AgentTemplatesModal from '@/modules/agents/AgentTemplatesModal';
import type { AgentRecord } from '@/modules/agents/types';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo } from '@/shared/types';

const mockAgentsList = vi.fn();
const mockAgentsUpdate = vi.fn();
const mockAgentsListTemplates = vi.fn();
let mockNodesState: WorkbenchNodeInfo[] = [];

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    user: { id: 'u1', username: '黄皮耗子' },
  }),
}));

vi.mock('@/modules/nodes', () => {
  const buildValue = () => ({
    selfPeerId: 'peer-mac',
    nodes: mockNodesState,
    onlineNodes: mockNodesState.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: 'peer-mac',
    activeNode: mockNodesState[0] ?? null,
    isLoading: false,
    isNodeOffline: (nodeId?: string | null) => {
      const target = (nodeId ?? '').trim();
      const matched = mockNodesState.find((n) => n.id === target);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  });
  return {
    useNodes: buildValue,
    useNodesOptional: buildValue,
  };
});

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/shared/api', () => ({
  api: {
    agents: {
      list: (...args: unknown[]) => mockAgentsList(...args),
      update: (...args: unknown[]) => mockAgentsUpdate(...args),
      listTemplates: (...args: unknown[]) => mockAgentsListTemplates(...args),
    },
    tasks: {
      listMembers: vi.fn(),
    },
  },
  publishAgentsSnapshot: vi.fn(),
  readApiErrorMessage: () => null,
  readApiJson: async (resp: Response) => resp.json(),
}));

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeAgent(overrides: Partial<AgentRecord> & Pick<AgentRecord, 'id' | 'nodeId' | 'name'>): AgentRecord {
  return {
    nodeName: overrides.nodeId,
    role: '工程全栈',
    provider: 'agy',
    sessionId: null,
    avatarPokemonId: 1,
    workspaceDir: '/tmp/ws',
    launchCwd: '/tmp/ws',
    status: 'active',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    alive: false,
    busy: false,
    ptyState: 'exited',
    projects: [],
    ...overrides,
  };
}

describe('v3.0.0 Phase 2 Code Review regression fixes (agents)', () => {
  beforeEach(() => {
    setCurrentSelfPeerId('peer-mac');
    mockNodesState = [
      { id: 'peer-mac', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'peer-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'peer-linux', name: 'Linux开发机', displayName: 'Linux开发机', status: 'offline', isLocal: false, platform: 'linux' },
    ];
    mockAgentsList.mockReset();
    mockAgentsUpdate.mockReset();
    mockAgentsListTemplates.mockReset().mockResolvedValue(
      makeJsonResponse({
        globalTemplate: { id: 'global', kind: 'global', roleName: '', content: '# Global', sortOrder: 0 },
        roleTemplates: [],
      }),
    );
  });

  afterEach(() => {
    cleanup();
  });

  test('P1-5: renameRoleGroup updates only online nodes and never calls remote update or optimistically mutates offline remote agents', async () => {
    const initialAgents: AgentRecord[] = [
      makeAgent({ id: 'mac-1', nodeId: 'peer-mac', name: 'Mac 工程', role: '工程全栈' }),
      makeAgent({ id: 'win-1', nodeId: 'peer-win', name: 'Win 工程', role: '工程全栈' }),
      makeAgent({ id: 'linux-off-1', nodeId: 'peer-linux', name: 'Linux 离线工程', role: '工程全栈' }),
    ];

    let serverAgents = [...initialAgents];
    mockAgentsList.mockImplementation(async () => makeJsonResponse({ agents: serverAgents }));
    mockAgentsUpdate.mockImplementation(async (agentId: string, patch: { role?: string }, nodeId?: string) => {
      serverAgents = serverAgents.map((item) =>
        item.id === agentId && (!nodeId || item.nodeId === nodeId)
          ? { ...item, role: patch.role ?? item.role }
          : item,
      );
      return makeJsonResponse({ ok: true });
    });

    const ctxRef: { current: ReturnType<typeof useAgents> | null } = { current: null };
    function Probe() {
      const ctx = useAgents();
      useEffect(() => {
        ctxRef.current = ctx;
      }, [ctx]);
      return null;
    }

    render(
      <AgentsProvider>
        <Probe />
      </AgentsProvider>,
    );

    await waitFor(() => {
      assert.equal(ctxRef.current?.agents.length, 3);
    });

    await act(async () => {
      await ctxRef.current!.renameRoleGroup('工程全栈', '全栈架构');
    });

    // Only peer-mac (local => undefined) and online peer-win received api.agents.update; offline peer-linux was skipped!
    assert.equal(mockAgentsUpdate.mock.calls.length, 2);
    assert.deepEqual(
      mockAgentsUpdate.mock.calls.map((c) => [c[0], c[1], c[2]]),
      [
        ['mac-1', { role: '全栈架构' }, undefined],
        ['win-1', { role: '全栈架构' }, 'peer-win'],
      ],
    );

    const macAgent = ctxRef.current!.agents.find((a) => a.id === 'mac-1');
    const winAgent = ctxRef.current!.agents.find((a) => a.id === 'win-1');
    const linuxAgent = ctxRef.current!.agents.find((a) => a.id === 'linux-off-1');
    assert.equal(macAgent?.role, '全栈架构');
    assert.equal(winAgent?.role, '全栈架构');
    assert.equal(linuxAgent?.role, '工程全栈');
  });

  test('P2-2: AgentTemplatesModal renders cleanly with canonical selfPeerId without local literal key fallback', async () => {
    mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: [] }));

    render(
      <AgentsProvider>
        <AgentTemplatesModal open onClose={vi.fn()} />
      </AgentsProvider>,
    );

    const textarea = (await screen.findByTestId('agent-templates-global-textarea')) as HTMLTextAreaElement;
    assert.equal(textarea.value, '# Global');
    assert.equal(screen.getByTestId('agent-templates-node-tab-peer-mac').getAttribute('aria-pressed'), 'true');
  });
});
