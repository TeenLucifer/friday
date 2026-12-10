import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { AgentsProvider, useAgents } from '@/modules/agents/AgentsContext';
import GlobalAutoEvolutionWatcher, {
  DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY,
} from '@/modules/agents/GlobalAutoEvolutionWatcher';
import type { AgentRecord } from '@/modules/agents/types';
import { GroupChatProvider } from '@/modules/group-chat';

const mocks = vi.hoisted(() => ({
  agentsList: vi.fn(),
  agentsListTemplates: vi.fn(),
  agentsEvolve: vi.fn(),
  listChannels: vi.fn(),
  listMembers: vi.fn(),
  listMessages: vi.fn(),
}));

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = MockWebSocket.OPEN;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.(new Event('open'));
    });
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }

  emitJson(payload: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(payload) }));
  }
}

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 'u1', username: '黄皮耗子' },
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const proxied = createApi(vi.fn());
  const proxiedAgents = proxied.agents as Record<string, unknown>;
  const proxiedGroupChat = proxied.groupChat as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...proxied,
      agents: {
        ...proxiedAgents,
        list: (...args: unknown[]) => mocks.agentsList(...args),
        listTemplates: (...args: unknown[]) => mocks.agentsListTemplates(...args),
        evolve: (...args: unknown[]) => mocks.agentsEvolve(...args),
      },
      groupChat: {
        ...proxiedGroupChat,
        listChannels: (...args: unknown[]) => mocks.listChannels(...args),
        listMembers: (...args: unknown[]) => mocks.listMembers(...args),
        listMessages: (...args: unknown[]) => mocks.listMessages(...args),
        websocketUrl: () => 'ws://127.0.0.1:3001/ws/group?token=test-token',
      },
    },
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'eng-squirtle',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    name: '工程 1 号',
    role: '工程全栈',
    provider: 'agy',
    sessionId: 'sess-squirtle',
    avatarPokemonId: 7, // #7 杰尼龟 -> #8 卡咪龟 @ Lv.16
    workspaceDir: '/tmp/eng-squirtle',
    launchCwd: '/tmp/eng-squirtle',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    alive: true,
    busy: false,
    expTokens: 280_000,
    exp: 280,
    level: 15,
    currentLevelExp: 20,
    nextLevelExp: 40,
    levelProgressPct: 50,
    isMaxLevel: false,
    everstone: false,
    availableEvolutions: [],
    projects: [],
    ...overrides,
  };
}

function AgentsProbe({ onUpdate }: { onUpdate: (agents: AgentRecord[]) => void }) {
  const { agents } = useAgents();
  onUpdate(agents);
  return (
    <div data-testid="agents-probe">
      {agents.map((agent) => (
        <span key={`${agent.nodeId}:${agent.id}`} data-testid={`probe-${agent.nodeId}-${agent.id}`}>
          Lv.{agent.level}
        </span>
      ))}
    </div>
  );
}

let originalWebSocket: typeof WebSocket;

beforeEach(() => {
  vi.clearAllMocks();
  MockWebSocket.instances = [];
  originalWebSocket = globalThis.WebSocket;
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    writable: true,
    value: MockWebSocket,
  });
  window.sessionStorage.clear();

  mocks.agentsListTemplates.mockImplementation(async () =>
    jsonResponse({ globalTemplate: null, roleTemplates: [] }),
  );
  mocks.listChannels.mockImplementation(async () =>
    jsonResponse({
      channels: [
        {
          id: 'group',
          kind: 'group',
          title: '工作群',
          participants: [],
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-10T10:00:00.000Z',
          lastMessageId: 1,
          lastMessagePreview: null,
          lastMessageAt: null,
          lastSenderName: null,
          unreadCount: 0,
        },
      ],
      totalUnreadCount: 0,
    }),
  );
  mocks.listMembers.mockImplementation(async () =>
    jsonResponse({ members: [], unassignedTasks: [], nodes: [] }),
  );
  mocks.listMessages.mockImplementation(async () =>
    jsonResponse({ channelId: 'group', messages: [], hasMore: false, latestId: 0, unreadCount: 0 }),
  );
});

afterEach(() => {
  cleanup();
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    writable: true,
    value: originalWebSocket,
  });
  vi.restoreAllMocks();
});

describe('v2.8.0 live agent.progression_updated push -> AgentsContext -> GlobalAutoEvolutionWatcher', () => {
  test('WS agent.progression_updated frame patches AgentsContext in-place with zero HTTP refetch and auto-opens GBA evolution modal (cancellable via B)', async () => {
    const initialSquirtle = makeAgent();
    mocks.agentsList.mockImplementation(async () => jsonResponse({ agents: [initialSquirtle] }));

    let latestAgents: AgentRecord[] = [];
    render(
      <AgentsProvider>
        <GroupChatProvider>
          <GlobalAutoEvolutionWatcher />
          <AgentsProbe
            onUpdate={(list) => {
              latestAgents = list;
            }}
          />
        </GroupChatProvider>
      </AgentsProvider>,
    );

    // Wait for initial agent load & WS connection.
    await waitFor(() => {
      assert.equal(screen.getByTestId('probe-local-eng-squirtle').textContent, 'Lv.15');
    });
    await waitFor(() => {
      assert.ok(MockWebSocket.instances.length >= 1);
    });

    // At Lv.15 Squirtle should NOT open the evolution modal.
    assert.equal(screen.queryByTestId('pokemon-evolution-modal'), null);
    const listCallsBeforePush = mocks.agentsList.mock.calls.length;

    // Push `agent.progression_updated` over `/ws/group`: Lv.15 -> Lv.16 with unlocked Wartortle (#8).
    const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    act(() => {
      socket.emitJson({
        type: 'agent.progression_updated',
        nodeId: 'local',
        agentId: 'eng-squirtle',
        sessionId: 'sess-squirtle',
        avatarPokemonId: 7,
        expTokens: 320_000,
        exp: 320,
        level: 16,
        currentLevelExp: 10,
        nextLevelExp: 50,
        levelProgressPct: 20,
        isMaxLevel: false,
        everstone: false,
        availableEvolutions: [{ to: 8, trigger: 'level', minLevel: 16 }],
        leveledUp: true,
        evolutionUnlocked: true,
      });
    });

    // 1. In-place level update & automatic GBA evolution modal open with ZERO extra HTTP fetches.
    await waitFor(() => {
      assert.equal(screen.getByTestId('probe-local-eng-squirtle').textContent, 'Lv.16');
      assert.ok(screen.getByTestId('pokemon-evolution-modal'));
    });
    assert.equal(
      mocks.agentsList.mock.calls.length,
      listCallsBeforePush,
      'In-place WS progression patch must not trigger an extra /api/agents HTTP refetch',
    );

    const updated = latestAgents.find((a) => a.id === 'eng-squirtle');
    assert.equal(updated?.expTokens, 320_000);
    assert.equal(updated?.exp, 320);
    assert.equal(updated?.level, 16);
    assert.equal(updated?.levelProgressPct, 20);
    assert.equal(updated?.availableEvolutions?.[0]?.to, 8);

    // 2. Pressing `B` cancels evolution cleanly and records session dismiss key.
    fireEvent.keyDown(window, { key: 'b' });
    await waitFor(() => {
      assert.equal(screen.queryByTestId('pokemon-evolution-modal'), null);
    });
    const dismissedRaw = window.sessionStorage.getItem(DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY);
    assert.ok(dismissedRaw && dismissedRaw.includes('local:eng-squirtle:7:16'));
  });

  test('remote node progression push updates matching remote agent in-place and falls back to refreshAgents when agent is missing', async () => {
    const winCharmander = makeAgent({
      id: 'win-char',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      name: 'Win 工程 4 号',
      avatarPokemonId: 4, // 小火龙 -> #5 火恐龙 @ Lv.16
      level: 15,
      availableEvolutions: [],
    });
    mocks.agentsList.mockImplementation(async () => jsonResponse({ agents: [winCharmander] }));

    render(
      <AgentsProvider>
        <GlobalAutoEvolutionWatcher />
        <AgentsProbe onUpdate={() => undefined} />
      </AgentsProvider>,
    );

    await waitFor(() => {
      assert.equal(screen.getByTestId('probe-node-win-win-char').textContent, 'Lv.15');
    });
    assert.equal(screen.queryByTestId('pokemon-evolution-modal'), null);
    const listCallsBefore = mocks.agentsList.mock.calls.length;

    // Remote Win node progression push -> patches in-place & pops GBA modal immediately.
    act(() => {
      window.dispatchEvent(
        new CustomEvent('friday:agent-progression-updated', {
          detail: {
            type: 'agent.progression_updated',
            nodeId: 'node-win',
            agentId: 'win-char',
            sessionId: 'sess-win-char',
            avatarPokemonId: 4,
            expTokens: 340_000,
            exp: 340,
            level: 16,
            currentLevelExp: 15,
            nextLevelExp: 50,
            levelProgressPct: 30,
            isMaxLevel: false,
            everstone: false,
            availableEvolutions: [{ to: 5, trigger: 'level', minLevel: 16 }],
            leveledUp: true,
            evolutionUnlocked: true,
          },
        }),
      );
    });

    await waitFor(() => {
      assert.equal(screen.getByTestId('probe-node-win-win-char').textContent, 'Lv.16');
      assert.ok(screen.getByTestId('pokemon-evolution-modal'));
    });
    assert.equal(mocks.agentsList.mock.calls.length, listCallsBefore);

    // Unknown agent in event detail triggers a single lightweight refreshAgents() fallback.
    act(() => {
      window.dispatchEvent(
        new CustomEvent('friday:agent-progression-updated', {
          detail: {
            type: 'agent.progression_updated',
            nodeId: 'local',
            agentId: 'brand-new-agent',
            level: 2,
          },
        }),
      );
    });

    await waitFor(() => {
      assert.equal(mocks.agentsList.mock.calls.length, listCallsBefore + 1);
    });
  });
});
