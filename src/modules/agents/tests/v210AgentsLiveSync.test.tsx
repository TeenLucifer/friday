import assert from 'node:assert/strict';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import AgentDetailDrawer from '@/modules/agents/AgentDetailDrawer';
import { AgentsProvider, useAgents } from '@/modules/agents/AgentsContext';
import type { AgentRecord } from '@/modules/agents/types';

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listTemplates: vi.fn(),
  getAgentProfile: vi.fn(),
}));

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 1, username: 'tester' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', name: 'Node B', status: 'online', isLocal: true, platform: 'linux' }],
    onlineNodes: [{ id: 'local', name: 'Node B', status: 'online', isLocal: true, platform: 'linux' }],
    isLoading: false,
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/shared/api', () => ({
  api: {
    agents: {
      list: (...args: unknown[]) => mocks.listAgents(...args),
      listTemplates: (...args: unknown[]) => mocks.listTemplates(...args),
      get: (...args: unknown[]) => mocks.getAgentProfile(...args),
    },
  },
  publishAgentsSnapshot: vi.fn(),
  readApiJson: async (resp: Response) => resp.json(),
  readApiErrorMessage: () => null,
}));

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-b',
    nodeId: 'local',
    nodeName: 'Node B',
    name: '妙蛙种子 B',
    role: '开发',
    provider: 'claude',
    status: 'active',
    sessionId: 'sess-b',
    avatarPokemonId: 1,
    workspaceDir: '/workbench/agents/agent-b',
    launchCwd: '/workbench/agents/agent-b',
    alive: true,
    busy: false,
    ptyState: 'idle',
    projects: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

describe('v2.10.0 B04 AgentsContext & AgentDetailDrawer live sync via friday:agents-updated', () => {
  beforeEach(() => {
    mocks.listAgents.mockReset();
    mocks.listTemplates.mockReset().mockResolvedValue(
      makeJsonResponse({ globalTemplate: null, roleTemplates: [] }),
    );
    mocks.getAgentProfile.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  test('friday:agents-updated immediately refreshes AgentsContext, updates live drawer fields, and auto-closes drawer on permanent delete', async () => {
    const initialAgent = makeAgent({ name: '妙蛙种子 B', avatarPokemonId: 1, status: 'active' });
    const evolvedArchivedAgent = makeAgent({
      name: '妙蛙草 B',
      avatarPokemonId: 2,
      status: 'archived',
      alive: false,
    });
    const coordinator = makeAgent({ id: '_friday', name: '星期五', role: '总控', avatarPokemonId: 493 });

    let currentRoster: AgentRecord[] = [coordinator, initialAgent];
    mocks.listAgents.mockImplementation(async () => makeJsonResponse({ agents: currentRoster }));
    mocks.getAgentProfile.mockImplementation(async () =>
      makeJsonResponse({
        agent: currentRoster.find((a) => a.id === 'agent-b') ?? initialAgent,
      }),
    );

    const onClose = vi.fn();
    function Harness() {
      const { agents } = useAgents();
      const target = agents.find((a) => a.id === 'agent-b') ?? initialAgent;
      return (
        <div>
          <span data-testid="agent-count">{agents.length}</span>
          <AgentDetailDrawer
            agent={target}
            open
            onClose={onClose}
            onOpenTerminal={vi.fn()}
            onOpenWorkspace={vi.fn()}
          />
        </div>
      );
    }

    render(
      <AgentsProvider>
        <Harness />
      </AgentsProvider>,
    );

    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-count').textContent, '2');
      assert.ok(screen.getByText('妙蛙种子 B'));
    });

    // Simulate remote node C renaming/evolving/archiving agent-b -> server pushes `agents_updated` -> `friday:agents-updated`.
    currentRoster = [coordinator, evolvedArchivedAgent];
    act(() => {
      window.dispatchEvent(new CustomEvent('friday:agents-updated', { detail: { nodeId: 'local', agentId: 'agent-b' } }));
    });

    await waitFor(() => {
      assert.ok(screen.getByText('妙蛙草 B'));
    });
    assert.equal(onClose.mock.calls.length, 0);

    // Simulate remote node C permanently deleting agent-b -> drawer auto-closes cleanly.
    currentRoster = [coordinator];
    act(() => {
      window.dispatchEvent(new CustomEvent('friday:agents-updated', { detail: { nodeId: 'local', agentId: 'agent-b' } }));
    });

    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-count').textContent, '1');
      assert.ok(onClose.mock.calls.length >= 1);
    });
  });
});
