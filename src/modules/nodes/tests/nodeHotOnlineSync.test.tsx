import assert from 'node:assert/strict';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { AgentsProvider, useAgents } from '@/modules/agents';
import type { AgentRecord } from '@/modules/agents';
import { GroupChatProvider, useGroupChat } from '@/modules/group-chat';
import { NodesProvider, useNodes } from '@/modules/nodes';
import type * as ApiModule from '@/shared/api';
import type { WorkbenchNodeInfo } from '@/shared/types';

const mocks = vi.hoisted(() => ({
  nodesList: vi.fn(),
  agentsList: vi.fn(),
  agentsListTemplates: vi.fn(),
  listChannels: vi.fn(),
  listMembers: vi.fn(),
  listMessages: vi.fn(),
}));

const mockSockets: MockWebSocket[] = [];

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = MockWebSocket.OPEN;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor() {
    mockSockets.push(this);
    queueMicrotask(() => this.onopen?.(new Event('open')));
  }
  send() {
    // noop
  }
  close() {
    this.readyState = MockWebSocket.CLOSED;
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
  const actual = await importOriginal<typeof ApiModule>();
  const proxied = actual.createApi(vi.fn());
  return {
    ...actual,
    api: {
      ...proxied,
      nodes: {
        ...proxied.nodes,
        list: () => mocks.nodesList(),
      },
      agents: {
        ...proxied.agents,
        list: (...args: unknown[]) => mocks.agentsList(...args),
        listTemplates: (...args: unknown[]) => mocks.agentsListTemplates(...args),
      },
      groupChat: {
        ...proxied.groupChat,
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

function makeAgent(overrides: Partial<AgentRecord>): AgentRecord {
  return {
    id: 'agent-1',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    name: '阿尔宙斯',
    role: '总控',
    provider: 'agy',
    sessionId: 'sess-local',
    avatarPokemonId: 493,
    workspaceDir: '/tmp/agent-1',
    launchCwd: '/tmp/agent-1',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    alive: true,
    busy: false,
    projects: [],
    ...overrides,
  };
}

let originalWebSocket: typeof WebSocket;

beforeEach(() => {
  vi.clearAllMocks();
  mockSockets.length = 0;
  localStorage.clear();
  originalWebSocket = globalThis.WebSocket;
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    writable: true,
    value: MockWebSocket,
  });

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

describe('v2.8.1 distributed node hot online/offline automatic sync', () => {
  test('NodesProvider immediately re-probes on window online and throttled visibilitychange (>= 5s)', async () => {
    let currentTime = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => currentTime);

    const nodesPayload: WorkbenchNodeInfo[] = [
      { id: 'local', name: '本机', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: 'offline', isLocal: false, platform: 'linux' },
    ];
    mocks.nodesList.mockImplementation(async () => jsonResponse({ nodes: nodesPayload }));

    function Probe() {
      const { onlineNodes } = useNodes();
      return <div data-testid="online-ids">{onlineNodes.map((n) => n.id).join(',')}</div>;
    }

    render(
      <NodesProvider>
        <Probe />
      </NodesProvider>,
    );

    await waitFor(() => {
      assert.equal(mocks.nodesList.mock.calls.length, 1);
    });

    // Returning to foreground within 5s is throttled.
    currentTime += 2_000;
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(mocks.nodesList.mock.calls.length, 1);

    // Returning to foreground after >= 5s triggers an immediate probe.
    currentTime += 3_500; // total elapsed 5,500ms
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      assert.equal(mocks.nodesList.mock.calls.length, 2);
    });

    // Network `online` event triggers an immediate probe regardless of the 5s visibility throttle.
    currentTime += 500;
    nodesPayload[1] = { ...nodesPayload[1], status: 'online' };
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => {
      assert.equal(mocks.nodesList.mock.calls.length, 3);
      assert.equal(screen.getByTestId('online-ids').textContent, 'local,node-linux');
    });
  });

  test('AgentsProvider automatically refreshes when a remote node transitions offline -> online -> offline, and catches initial missing remote roster race', async () => {
    const localAgent = makeAgent({ id: 'friday-local', nodeId: 'local', name: '阿尔宙斯' });
    const linuxAgent = makeAgent({
      id: 'friday-linux',
      nodeId: 'node-linux',
      nodeName: '小新 Linux',
      name: '骑拉帝纳',
      avatarPokemonId: 487,
    });

    let linuxOnline = false;
    let currentAgents: AgentRecord[] = [localAgent];

    mocks.nodesList.mockImplementation(async () =>
      jsonResponse({
        nodes: [
          { id: 'local', name: '本机', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
          {
            id: 'node-linux',
            name: '小新 Linux',
            displayName: '小新 Linux',
            status: linuxOnline ? 'online' : 'offline',
            isLocal: false,
            platform: 'linux',
          },
        ],
      }),
    );
    mocks.agentsList.mockImplementation(async () => jsonResponse({ agents: currentAgents }));

    function AgentsAndNodesProbe() {
      const { refreshNodes } = useNodes();
      const { agents } = useAgents();
      return (
        <div>
          <div data-testid="agent-names">{agents.map((a) => `${a.nodeId}:${a.name}`).join('|')}</div>
          <button type="button" data-testid="trigger-node-refresh" onClick={() => void refreshNodes()}>
            refresh
          </button>
        </div>
      );
    }

    render(
      <NodesProvider>
        <AgentsProvider>
          <AgentsAndNodesProbe />
        </AgentsProvider>
      </NodesProvider>,
    );

    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-names').textContent, 'local:阿尔宙斯');
    });
    const callsAfterBoot = mocks.agentsList.mock.calls.length;
    assert.equal(callsAfterBoot, 1);

    // 1. Hot online: node-linux comes online -> AgentsProvider auto-fetches without manual refresh.
    linuxOnline = true;
    currentAgents = [localAgent, linuxAgent];
    act(() => {
      screen.getByTestId('trigger-node-refresh').click();
    });
    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-names').textContent, 'local:阿尔宙斯|node-linux:骑拉帝纳');
    });
    assert.equal(mocks.agentsList.mock.calls.length, callsAfterBoot + 1);

    // 2. Hot offline: node-linux goes offline -> AgentsProvider auto-fetches and converges cleanly.
    linuxOnline = false;
    currentAgents = [localAgent];
    act(() => {
      screen.getByTestId('trigger-node-refresh').click();
    });
    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-names').textContent, 'local:阿尔宙斯');
    });
    assert.equal(mocks.agentsList.mock.calls.length, callsAfterBoot + 2);

    // 3. Initial race-condition catch-up: node-linux is already online at boot, initial /api/agents missed it (0 records).
    cleanup();
    mocks.agentsList.mockClear();
    mocks.nodesList.mockClear();
    linuxOnline = true;
    let raceCallIndex = 0;
    mocks.agentsList.mockImplementation(async () => {
      raceCallIndex += 1;
      return jsonResponse({ agents: raceCallIndex === 1 ? [localAgent] : [localAgent, linuxAgent] });
    });

    render(
      <NodesProvider>
        <AgentsProvider>
          <AgentsAndNodesProbe />
        </AgentsProvider>
      </NodesProvider>,
    );

    await waitFor(() => {
      assert.equal(screen.getByTestId('agent-names').textContent, 'local:阿尔宙斯|node-linux:骑拉帝纳');
    });
    assert.equal(mocks.agentsList.mock.calls.length, 2);
  });

  test('GroupChatProvider automatically refreshes channels, silent members, and agent avatars when a remote node comes online', async () => {
    let linuxOnline = false;
    mocks.nodesList.mockImplementation(async () =>
      jsonResponse({
        nodes: [
          { id: 'local', name: '本机', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
          {
            id: 'node-linux',
            name: '小新 Linux',
            displayName: '小新 Linux',
            status: linuxOnline ? 'online' : 'offline',
            isLocal: false,
            platform: 'linux',
          },
        ],
      }),
    );
    mocks.agentsList.mockImplementation(async () =>
      jsonResponse({
        agents: linuxOnline
          ? [
              makeAgent({
                id: 'friday-linux',
                nodeId: 'node-linux',
                nodeName: '小新 Linux',
                name: '骑拉帝纳',
                avatarPokemonId: 487,
              }),
            ]
          : [],
      }),
    );

    function ChatProbe() {
      const { refreshNodes, isLoading } = useNodes();
      const { agentAvatarIndex } = useGroupChat();
      return (
        <div>
          <span data-testid="nodes-loading">{isLoading ? 'loading' : 'ready'}</span>
          <span data-testid="linux-avatar">{agentAvatarIndex.byAgentId.get('node-linux:friday-linux') ?? 'none'}</span>
          <button type="button" data-testid="trigger-chat-node-refresh" onClick={() => void refreshNodes()}>
            refresh
          </button>
        </div>
      );
    }

    render(
      <NodesProvider>
        <GroupChatProvider>
          <ChatProbe />
        </GroupChatProvider>
      </NodesProvider>,
    );

    await waitFor(() => {
      assert.equal(screen.getByTestId('nodes-loading').textContent, 'ready');
      assert.ok(mocks.listChannels.mock.calls.length >= 1);
      assert.ok(mocks.listMembers.mock.calls.length >= 1);
    });

    const channelCallsBefore = mocks.listChannels.mock.calls.length;
    const memberCallsBefore = mocks.listMembers.mock.calls.length;
    const avatarCallsBefore = mocks.agentsList.mock.calls.length;

    // Remote Linux node comes online -> GroupChatProvider automatically refreshes channels, members, and avatars.
    linuxOnline = true;
    act(() => {
      screen.getByTestId('trigger-chat-node-refresh').click();
    });

    await waitFor(() => {
      assert.equal(screen.getByTestId('linux-avatar').textContent, '487');
      assert.ok(mocks.listChannels.mock.calls.length > channelCallsBefore);
      assert.ok(mocks.listMembers.mock.calls.length > memberCallsBefore);
      assert.ok(mocks.agentsList.mock.calls.length > avatarCallsBefore);
    });
  });

  test('GroupChatProvider nodes_updated WS frame immediately refreshes NodesProvider and initial missing-remote race triggers catch-up', async () => {
    let linuxOnline = false;
    mocks.nodesList.mockImplementation(async () =>
      jsonResponse({
        nodes: [
          { id: 'local', name: '本机', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
          {
            id: 'node-linux',
            name: '小新 Linux',
            displayName: '小新 Linux',
            status: linuxOnline ? 'online' : 'offline',
            isLocal: false,
            platform: 'linux',
          },
        ],
      }),
    );
    mocks.agentsList.mockImplementation(async () => jsonResponse({ agents: [] }));

    function WsSyncProbe() {
      const { onlineNodes } = useNodes();
      const { members } = useGroupChat();
      return (
        <div>
          <span data-testid="ws-online-ids">{onlineNodes.map((n) => n.id).join(',')}</span>
          <span data-testid="ws-member-nodes">{members.map((m) => m.nodeId).join(',')}</span>
        </div>
      );
    }

    render(
      <NodesProvider>
        <GroupChatProvider>
          <WsSyncProbe />
        </GroupChatProvider>
      </NodesProvider>,
    );

    await waitFor(() => {
      assert.equal(screen.getByTestId('ws-online-ids').textContent, 'local');
      assert.ok(mockSockets.length >= 1);
    });

    // Server broadcasts nodes_updated over /ws/group -> GroupChatProvider dispatches friday:nodes-updated -> NodesProvider refreshes immediately!
    const nodesCallsBefore = mocks.nodesList.mock.calls.length;
    linuxOnline = true;
    const latestSocket = mockSockets[mockSockets.length - 1];
    act(() => {
      latestSocket.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({ type: 'nodes_updated', nodeId: 'node-linux', status: 'online' }),
        }),
      );
    });

    await waitFor(() => {
      assert.ok(mocks.nodesList.mock.calls.length > nodesCallsBefore);
      assert.equal(screen.getByTestId('ws-online-ids').textContent, 'local,node-linux');
    });

    // Initial missing-remote race guard: node-linux is already online at boot, first listMembers missed it -> one automatic catch-up refresh.
    cleanup();
    mocks.listMembers.mockClear();
    mocks.listChannels.mockClear();
    mocks.nodesList.mockClear();
    linuxOnline = true;
    let memberCallIdx = 0;
    mocks.listMembers.mockImplementation(async () => {
      memberCallIdx += 1;
      if (memberCallIdx === 1) {
        return jsonResponse({
          members: [{ id: 'local:_friday:s1', nodeId: 'local', taskId: '_friday', sessionId: 's1', displayName: '阿尔宙斯' }],
          unassignedTasks: [],
          nodes: [{ id: 'local', displayName: 'MacBook Air', status: 'online', isLocal: true }],
        });
      }
      return jsonResponse({
        members: [
          { id: 'local:_friday:s1', nodeId: 'local', taskId: '_friday', sessionId: 's1', displayName: '阿尔宙斯' },
          { id: 'node-linux:_friday:s2', nodeId: 'node-linux', taskId: '_friday', sessionId: 's2', displayName: '骑拉帝纳' },
        ],
        unassignedTasks: [],
        nodes: [
          { id: 'local', displayName: 'MacBook Air', status: 'online', isLocal: true },
          { id: 'node-linux', displayName: '小新 Linux', status: 'online', isLocal: false },
        ],
      });
    });

    render(
      <NodesProvider>
        <GroupChatProvider>
          <WsSyncProbe />
        </GroupChatProvider>
      </NodesProvider>,
    );

    await waitFor(() => {
      assert.equal(screen.getByTestId('ws-member-nodes').textContent, 'local,node-linux');
      assert.ok(mocks.listMembers.mock.calls.length >= 2);
    });
  });
});
