import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type {
  GroupChannelSummary,
  GroupMemberRecord,
  GroupMessage,
} from '@/shared/types';

const mocks = vi.hoisted(() => ({
  listChannels: vi.fn(),
  listMembers: vi.fn(),
  listMessages: vi.fn(),
  ensureDmChannel: vi.fn(),
  authenticatedFetch: vi.fn(),
}));

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 'u1', username: 'boss' },
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const wrappedFetch = (...args: unknown[]) => mocks.authenticatedFetch(...args);
  const proxiedApi = createApi(wrappedFetch);
  const proxiedGroupChat = proxiedApi.groupChat as Record<string, unknown>;
  return {
    ...actual,
    authenticatedFetch: wrappedFetch,
    api: {
      ...proxiedApi,
      groupChat: {
        ...proxiedGroupChat,
        listChannels: (...args: unknown[]) => mocks.listChannels(...args),
        listMembers: (...args: unknown[]) => mocks.listMembers(...args),
        listMessages: (...args: unknown[]) => mocks.listMessages(...args),
        ensureDmChannel: (...args: unknown[]) => mocks.ensureDmChannel(...args),
      },
    },
  };
});

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
  }
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const BASE_CHANNEL: GroupChannelSummary = {
  id: 'group',
  kind: 'group',
  title: '总工作群',
  participants: [],
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
  lastMessageSortKey: '0000000000001:0000:msg-1',
  lastMessagePreview: 'hello',
  lastMessageAt: '2026-12-08T00:00:00.000Z',
  lastSenderName: '星期五',
  unreadCount: 0,
};

const BASE_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'session:local:_friday:s1',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 's1',
    sessionLabel: '星期五 · high',
    provider: 'agy',
    role: 'owner',
    mentionHandle: '星期五 · high',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: '2026-12-08T00:00:00.000Z',
    messageCount: 1,
  },
];

const BASE_MESSAGE: GroupMessage = {
  sortKey: '0000000000001:0000:msg-1',
  msgUid: 'msg-1',
  channelId: 'group',
  senderType: 'owner',
  senderName: '星期五 · high',
  nodeId: 'local',
  nodeName: 'MacBook',
  taskId: '_friday',
  taskTitle: '星期五',
  sessionId: 's1',
  provider: 'agy',
  kind: 'chat',
  background: null,
  conclusion: null,
  content: '初始消息',
  artifacts: [],
  mentions: [],
  needsUserAttention: false,
  createdAt: '2026-12-08T00:00:00.000Z',
};

const originalWebSocket = globalThis.WebSocket;

beforeEach(() => {
  MockWebSocket.instances = [];
  vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
  mocks.listChannels.mockReset();
  mocks.listMembers.mockReset();
  mocks.listMessages.mockReset();
  mocks.ensureDmChannel.mockReset();
  mocks.authenticatedFetch.mockReset();

  mocks.listChannels.mockImplementation(async () =>
    jsonResponse({ channels: [BASE_CHANNEL], totalUnreadCount: 0 }),
  );
  mocks.listMembers.mockImplementation(async () =>
    jsonResponse({ members: BASE_MEMBERS, unassignedTasks: [], nodes: [] }),
  );
  mocks.listMessages.mockImplementation(async (params?: { channelId?: string }) =>
    jsonResponse({
      channelId: params?.channelId || 'group',
      messages: [BASE_MESSAGE],
      hasMore: false,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mocks.authenticatedFetch.mockImplementation(async () => jsonResponse({ agents: [] }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.stubGlobal('WebSocket', originalWebSocket);
});

const { GroupChatProvider, useGroupChat, useGroupChatDrafts } = await import('@/modules/group-chat');

test('typing into GroupChatDraftsContext does NOT re-render GroupChatContext consumers, and silent member refresh preserves array identity', async () => {
  const stats: {
    coreRenderCount: number;
    draftRenderCount: number;
    core: ReturnType<typeof useGroupChat> | null;
    drafts: ReturnType<typeof useGroupChatDrafts> | null;
  } = {
    coreRenderCount: 0,
    draftRenderCount: 0,
    core: null,
    drafts: null,
  };

  function CoreConsumer({ onRender }: { onRender: (val: ReturnType<typeof useGroupChat>) => void }) {
    const val = useGroupChat();
    useEffect(() => {
      onRender(val);
    });
    return null;
  }

  function DraftConsumer({ onRender }: { onRender: (val: ReturnType<typeof useGroupChatDrafts>) => void }) {
    const val = useGroupChatDrafts();
    useEffect(() => {
      onRender(val);
    });
    return null;
  }

  render(
    <GroupChatProvider>
      <CoreConsumer
        onRender={(val) => {
          stats.coreRenderCount += 1;
          stats.core = val;
        }}
      />
      <DraftConsumer
        onRender={(val) => {
          stats.draftRenderCount += 1;
          stats.drafts = val;
        }}
      />
    </GroupChatProvider>,
  );

  await waitFor(() => {
    assert.equal(stats.core?.messages.length, 1);
    assert.equal(stats.core?.members.length, 1);
    assert.equal(stats.core?.isLoadingMembers, false);
  });

  const baselineCoreRenders = stats.coreRenderCount;
  const baselineDraftRenders = stats.draftRenderCount;
  const baselineMembersRef = stats.core!.members;

  // Simulate typing 5 characters into the composer draft.
  for (const text of ['h', 'he', 'hel', 'hell', 'hello']) {
    act(() => {
      stats.drafts!.setChannelDraftText('group', text);
    });
  }

  assert.equal(stats.drafts!.draftsByChannel.group?.text, 'hello');
  assert.ok(stats.draftRenderCount >= baselineDraftRenders + 5);
  // Zero re-renders of GroupChatContext consumers across all keystrokes!
  assert.equal(stats.coreRenderCount, baselineCoreRenders);

  // Silent refresh with identical members must NOT toggle isLoadingMembers or allocate a new members array.
  const rendersBeforeSilentPoll = stats.coreRenderCount;
  await act(async () => {
    await stats.core!.refreshMembers({ silent: true });
  });
  assert.equal(stats.core!.isLoadingMembers, false);
  assert.equal(stats.core!.members, baselineMembersRef);
  assert.equal(stats.coreRenderCount, rendersBeforeSilentPoll);

  // v3.5.2: Overlapping foreground refreshMembers() + refreshMembers({ silent: true }) MUST clear isLoadingMembers once latest completes.
  await act(async () => {
    await Promise.all([stats.core!.refreshMembers(), stats.core!.refreshMembers({ silent: true })]);
  });
  assert.equal(stats.core!.isLoadingMembers, false);
});

test('WebSocket reconnect automatically resyncs channels and active channel messages, and startDmChannel fetches messages once', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const box: { core: ReturnType<typeof useGroupChat> | null } = { core: null };

  function Probe({ onValue }: { onValue: (val: ReturnType<typeof useGroupChat>) => void }) {
    const val = useGroupChat();
    useEffect(() => {
      onValue(val);
    });
    return null;
  }

  render(
    <GroupChatProvider>
      <Probe
        onValue={(val) => {
          box.core = val;
        }}
      />
    </GroupChatProvider>,
  );

  await waitFor(() => {
    assert.equal(MockWebSocket.instances.length, 1);
    assert.equal(box.core?.messages.length, 1);
  });

  // First connect: should NOT trigger extra reconnect resync yet.
  act(() => {
    MockWebSocket.instances[0]!.onopen?.();
  });
  const channelsCallsAfterInitial = mocks.listChannels.mock.calls.length;
  const messagesCallsAfterInitial = mocks.listMessages.mock.calls.length;

  // Disconnect -> 3s reconnect -> second onopen MUST resync channels and active channel messages.
  act(() => {
    MockWebSocket.instances[0]!.onclose?.();
  });
  await act(async () => {
    vi.advanceTimersByTime(3_100);
  });
  assert.equal(MockWebSocket.instances.length, 2);

  const missedMessage: GroupMessage = {
    ...BASE_MESSAGE,
    msgUid: 'msg-2',
    sortKey: '0000000000002:0000:msg-2',
    content: '断线期间漏掉的消息',
  };
  mocks.listMessages.mockImplementationOnce(async () =>
    jsonResponse({
      channelId: 'group',
      messages: [BASE_MESSAGE, missedMessage],
      hasMore: false,
      unreadCount: 1,
      totalUnreadCount: 1,
    }),
  );

  act(() => {
    MockWebSocket.instances[1]!.onopen?.();
  });

  await waitFor(() => {
    assert.equal(mocks.listChannels.mock.calls.length, channelsCallsAfterInitial + 1);
    assert.equal(mocks.listMessages.mock.calls.length, messagesCallsAfterInitial + 1);
    assert.equal(box.core?.messages.length, 2);
    assert.equal(box.core?.messages[1]?.content, '断线期间漏掉的消息');
  });

  // startDmChannel must NOT double-call selectChannel / listMessages.
  const dmChannel: GroupChannelSummary = {
    ...BASE_CHANNEL,
    id: 'dm:local:_friday',
    kind: 'dm',
    title: '星期五',
  };
  mocks.ensureDmChannel.mockResolvedValueOnce(jsonResponse({ channel: dmChannel }));
  const msgCallsBeforeDm = mocks.listMessages.mock.calls.length;
  await act(async () => {
    await box.core!.startDmChannel({ toTaskId: '_friday' });
  });
  await waitFor(() => {
    assert.equal(box.core?.activeChannelId, 'dm:local:_friday');
  });
  assert.equal(mocks.listMessages.mock.calls.length, msgCallsBeforeDm + 1);
});
