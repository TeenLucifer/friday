import assert from 'node:assert/strict';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { AgentsProvider, useAgents } from '@/modules/agents/AgentsContext';
import type { AgentRecord } from '@/modules/agents/types';

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listTemplates: vi.fn(),
  publishAgentsSnapshot: vi.fn(),
  busySessionIds: new Set<string>(),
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
    selfPeerId: 'peer-mac-local',
    nodes: [{ id: 'peer-mac-local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' }],
    onlineNodes: [{ id: 'peer-mac-local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' }],
    isLoading: false,
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => mocks.busySessionIds,
}));

vi.mock('@/shared/api', () => ({
  api: {
    agents: {
      list: (...args: unknown[]) => mocks.listAgents(...args),
      listTemplates: (...args: unknown[]) => mocks.listTemplates(...args),
    },
  },
  publishAgentsSnapshot: (...args: unknown[]) => mocks.publishAgentsSnapshot(...args),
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
    id: 'agent-eng-2',
    nodeId: 'peer-mac-local',
    nodeName: 'MacBook',
    name: '工程 2 号',
    role: '工程全栈',
    provider: 'agy',
    status: 'active',
    sessionId: 'sess-eng-2',
    avatarPokemonId: 4,
    workspaceDir: '/workbench/agents/agent-eng-2',
    launchCwd: '/workbench/agents/agent-eng-2',
    alive: true,
    busy: false,
    ptyState: 'idle',
    projects: [],
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    ...overrides,
  };
}

function AgentBusyProbe() {
  const { agents } = useAgents();
  const target = agents.find((a) => a.id === 'agent-eng-2');
  return (
    <div>
      <span data-testid="agent-busy">{target ? String(Boolean(target.busy)) : 'none'}</span>
      <span data-testid="agent-pty-state">{target?.ptyState ?? 'none'}</span>
    </div>
  );
}

describe('AgentsContext busy -> idle recovery and stale-busy self-heal', () => {
  beforeEach(() => {
    mocks.busySessionIds = new Set<string>();
    mocks.listAgents.mockReset();
    mocks.publishAgentsSnapshot.mockReset();
    mocks.listTemplates.mockReset().mockResolvedValue(
      makeJsonResponse({ globalTemplate: null, roleTemplates: [] }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  test('(a) clears stale local busy in 0ms when session exits busySessionIds and triggers debounced refreshAgents()', async () => {
    // Session starts active in both busySessionIds and /api/agents response.
    mocks.busySessionIds = new Set(['sess-eng-2']);
    let serverBusy = true;
    mocks.listAgents.mockImplementation(async () =>
      makeJsonResponse({
        agents: [
          makeAgent({
            busy: serverBusy,
            ptyState: serverBusy ? 'running' : 'idle',
          }),
        ],
      }),
    );

    const { rerender } = render(
      <AgentsProvider>
        <AgentBusyProbe />
      </AgentsProvider>,
    );

    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-busy').textContent, 'true');
      assert.equal(screen.getByTestId('agent-pty-state').textContent, 'running');
    });
    const initialCalls = mocks.listAgents.mock.calls.length;

    // Session finishes running -> removed from busySessionIds, while backend hasn't been polled yet.
    vi.useFakeTimers();
    serverBusy = false;
    mocks.busySessionIds = new Set<string>();
    rerender(
      <AgentsProvider>
        <AgentBusyProbe />
      </AgentsProvider>,
    );

    // 0ms optimistic clear: busy immediately drops to false / idle without waiting for debounce!
    assert.equal(screen.getByTestId('agent-busy').textContent, 'false');
    assert.equal(screen.getByTestId('agent-pty-state').textContent, 'idle');
    assert.equal(mocks.listAgents.mock.calls.length, initialCalls);

    // After 300ms debounce, refreshAgents() runs to hydrate authoritative backend state.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    assert.equal(mocks.listAgents.mock.calls.length, initialCalls + 1);
    assert.equal(screen.getByTestId('agent-busy').textContent, 'false');
    assert.equal(screen.getByTestId('agent-pty-state').textContent, 'idle');
  });

  test('(a2) another colleague entering busySessionIds 100ms after A exits does NOT cancel A pending debounced refreshAgents()', async () => {
    mocks.busySessionIds = new Set(['sess-eng-2']);
    let agentABusy = true;
    let agentBBusy = false;
    mocks.listAgents.mockImplementation(async () =>
      makeJsonResponse({
        agents: [
          makeAgent({
            id: 'agent-eng-2',
            sessionId: 'sess-eng-2',
            busy: agentABusy,
            ptyState: agentABusy ? 'running' : 'idle',
          }),
          makeAgent({
            id: 'agent-eng-3',
            name: '工程 3 号',
            sessionId: 'sess-eng-3',
            busy: agentBBusy,
            ptyState: agentBBusy ? 'running' : 'idle',
          }),
        ],
      }),
    );

    const { rerender } = render(
      <AgentsProvider>
        <AgentBusyProbe />
      </AgentsProvider>,
    );

    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-busy').textContent, 'true');
    });
    const initialCalls = mocks.listAgents.mock.calls.length;

    vi.useFakeTimers();
    // t=0: A exits busySessionIds -> 0ms optimistic clear + schedules 300ms refreshAgents()
    agentABusy = false;
    mocks.busySessionIds = new Set<string>();
    rerender(
      <AgentsProvider>
        <AgentBusyProbe />
      </AgentsProvider>,
    );
    assert.equal(screen.getByTestId('agent-busy').textContent, 'false');

    // t=100ms: colleague B enters busySessionIds -> MUST NOT cancel A's pending 300ms refresh timer!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    agentBBusy = true;
    mocks.busySessionIds = new Set(['sess-eng-3']);
    rerender(
      <AgentsProvider>
        <AgentBusyProbe />
      </AgentsProvider>,
    );
    assert.equal(mocks.listAgents.mock.calls.length, initialCalls);

    // t=350ms (250ms later): A's debounced refreshAgents() fires cleanly!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    assert.equal(mocks.listAgents.mock.calls.length, initialCalls + 1);
    assert.equal(screen.getByTestId('agent-busy').textContent, 'false');
    assert.equal(screen.getByTestId('agent-pty-state').textContent, 'idle');
  });

  test('(b) self-heals stale rawAgents.busy=true on cold start when busySessionIds is empty without looping', async () => {
    // Cold start: /api/agents returned busy=true right before reply finished, while busySessionIds is already empty.
    mocks.busySessionIds = new Set<string>();
    let fetchCount = 0;
    mocks.listAgents.mockImplementation(async () => {
      fetchCount += 1;
      const busy = fetchCount === 1;
      return makeJsonResponse({
        agents: [
          makeAgent({
            busy,
            ptyState: busy ? 'running' : 'idle',
          }),
        ],
      });
    });

    vi.useFakeTimers();
    render(
      <AgentsProvider>
        <AgentBusyProbe />
      </AgentsProvider>,
    );

    // Flush initial fetch microtasks.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    // Synchronous mock assertion still sees rawAgents.busy=true before self-heal delay fires.
    assert.equal(screen.getByTestId('agent-busy').textContent, 'true');
    assert.equal(fetchCount, 1);

    // After ~2.5s self-heal timer, refreshAgents() runs once and clears the stale busy state.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    assert.equal(fetchCount, 2);
    assert.equal(screen.getByTestId('agent-busy').textContent, 'false');
    assert.equal(screen.getByTestId('agent-pty-state').textContent, 'idle');

    // Advancing much further does NOT loop or keep polling.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    assert.equal(fetchCount, 2);
  });

  test('(b2) stale-busy self-heal caps at one attempt per signature and never loops if backend stays busy', async () => {
    mocks.busySessionIds = new Set<string>();
    mocks.listAgents.mockImplementation(async () =>
      makeJsonResponse({
        agents: [makeAgent({ busy: true, ptyState: 'running' })],
      }),
    );

    vi.useFakeTimers();
    render(
      <AgentsProvider>
        <AgentBusyProbe />
      </AgentsProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    assert.equal(mocks.listAgents.mock.calls.length, 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    // Initial fetch (1) + single bounded self-heal refresh (1) = 2 total; never loops!
    assert.equal(mocks.listAgents.mock.calls.length, 2);
  });
});
