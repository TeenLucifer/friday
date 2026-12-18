import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import {
  GroupChatProvider,
  GroupChatToastContainer,
  useGroupChat,
} from '@/modules/group-chat';
import type { GroupNotification } from '@/shared/types';

const mockSetFocusedTask = vi.fn();

class MockWebSocket {
  static OPEN = 1;
  readyState = MockWebSocket.OPEN;
  url: string;
  sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    createdSockets.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
    this.onclose?.(new Event('close'));
  }
}

const createdSockets: MockWebSocket[] = [];
const originalWebSocket = globalThis.WebSocket;

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 'u-1', username: 'owner' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [{ id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    onlineNodes: [{ id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    activeNodeId: 'local',
    isLoading: false,
    isNodeOffline: () => false,
    getNodeLabel: () => 'MacBook',
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    setFocusedTask: mockSetFocusedTask,
    workspaceActions: {
      openKanban: vi.fn(),
      openNewTerminal: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    subscribeAgentsSnapshot: () => () => undefined,
    getFreshAgentsSnapshot: () => null,
    api: {
      agents: {
        list: vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            agents: [
              {
                id: 'giratina',
                nodeId: 'local',
                name: '骑拉帝纳',
                avatarPokemonId: 487,
              },
            ],
          }),
        })),
      },
      groupChat: {
        listChannels: vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ channels: [] }),
        })),
        listMessages: vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ messages: [], hasMore: false }),
        })),
        listMembers: vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ members: [], unassignedTasks: [], nodes: [] }),
        })),
        markRead: vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ ok: true }),
        })),
      },
    },
    readApiJson: async (res: Response) => res.json(),
  };
});

function makeNotif(overrides: Partial<GroupNotification> = {}): GroupNotification {
  return {
    id: 'notif-1',
    msgUid: 'msg-1',
    sortKey: '0000000000001:0000:msg-1',
    channelId: 'dm:user:global__agent:local:giratina',
    title: '骑拉帝纳',
    body: '### 下载进度\n**这批 6 部**已完成 `5` 部，查看 [进度报告](https://example.com)',
    reason: 'needs_attention',
    target: 'browser',
    taskId: 'download-task',
    taskTitle: '下载任务',
    agentId: 'giratina',
    sessionId: null,
    provider: 'agy',
    nodeId: 'local',
    nodeName: 'MacBook',
    senderType: 'member',
    senderName: '骑拉帝纳',
    createdAt: '2026-12-13T00:00:00.000Z',
    ...overrides,
  };
}

function Harness() {
  const { setPanelActive, selectChannel, openGroupChat } = useGroupChat();
  return (
    <>
      <button type="button" onClick={() => setPanelActive(true)}>
        panel-open
      </button>
      <button type="button" onClick={() => setPanelActive(false)}>
        panel-close
      </button>
      <button type="button" onClick={() => selectChannel('group')}>
        select-group
      </button>
      <button type="button" onClick={() => selectChannel('dm:user:global__agent:local:giratina')}>
        select-dm-giratina
      </button>
      <button type="button" onClick={() => openGroupChat('dm:user:global__agent:local:giratina')}>
        open-dm-giratina
      </button>
      <GroupChatToastContainer />
    </>
  );
}

describe('v3.4.1 GroupChatToastContainer dynamic capsule & suppression', () => {
  const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');

  beforeEach(() => {
    createdSockets.length = 0;
    mockSetFocusedTask.mockReset();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      MockWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, 'visibilityState', originalVisibilityDescriptor);
    }
  });

  test('renders centered capsule with PokemonAvatar and strips Markdown syntax cleanly', async () => {
    render(
      <GroupChatProvider>
        <Harness />
      </GroupChatProvider>,
    );

    await waitFor(() => {
      assert.equal(createdSockets.length, 1);
    });
    const ws = createdSockets[0];
    act(() => {
      ws.onopen?.(new Event('open'));
    });

    act(() => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'group_chat.notification',
            channelId: 'dm:user:global__agent:local:giratina',
            notification: makeNotif(),
          }),
        }),
      );
    });

    const container = await screen.findByTestId('group-chat-toast-container');
    assert.ok(container.className.includes('left-1/2'));
    assert.ok(container.className.includes('top-3'));
    assert.ok(container.className.includes('-translate-x-1/2'));
    assert.ok(container.className.includes('z-[9960]'));

    const capsule = screen.getByTestId('group-chat-toast-notif-1');
    assert.ok(capsule.className.includes('friday-gba-card'));
    assert.ok(capsule.className.includes('bg-[var(--surface-sidebar)]'));
    assert.ok(capsule.className.includes('border-t-[var(--gba-brand)]'));
    assert.equal(capsule.textContent?.includes('单聊'), false);
    assert.equal(capsule.textContent?.includes('群聊'), false);
    assert.ok(screen.getByTestId('group-chat-toast-avatar-notif-1'));

    const bodyText = screen.getByTestId('group-chat-toast-body-notif-1').textContent ?? '';
    assert.equal(bodyText.includes('**'), false);
    assert.equal(bodyText.includes('`'), false);
    assert.equal(bodyText.includes('###'), false);
    assert.equal(bodyText.includes('https://example.com'), false);
    assert.ok(bodyText.includes('这批 6 部已完成 5 部'));
    assert.ok(bodyText.includes('进度报告'));
  });

  test('suppresses current-channel Toast even when OS window loses focus, clears on channel entry, merges same-channel bursts, caps at 2, and pauses 4.5s dismiss on hover', async () => {
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    try {
      render(
        <GroupChatProvider>
          <Harness />
        </GroupChatProvider>,
      );

      await waitFor(() => {
        assert.equal(createdSockets.length, 1);
      });
      const ws = createdSockets[0];
      act(() => {
        ws.onopen?.(new Event('open'));
        window.dispatchEvent(new Event('blur'));
      });

      // 1. User is viewing `group` on a visible page whose OS window is blurred (e.g. taking a screenshot) -> MUST NOT pop Toast.
      fireEvent.click(screen.getByText('select-group'));
      fireEvent.click(screen.getByText('panel-open'));
      act(() => {
        ws.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({
              type: 'group_chat.notification',
              channelId: 'group',
              notification: makeNotif({
                id: 'notif-blurred-same',
                msgUid: 'msg-blurred-same',
                channelId: 'group',
                title: '阿尔宙斯',
                body: '当前群不应误弹',
              }),
            }),
          }),
        );
      });
      assert.equal(screen.queryByTestId('group-chat-toast-container'), null);

      // 2. Rapid notifications from the same non-active channel merge into one latest Toast.
      vi.useFakeTimers();
      act(() => {
        ws.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({
              type: 'group_chat.notification',
              channelId: 'dm:user:global__agent:local:giratina',
              notification: makeNotif({
                id: 'notif-dm-1',
                msgUid: 'msg-dm-1',
                body: '第一条进度',
              }),
            }),
          }),
        );
        ws.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({
              type: 'group_chat.notification',
              channelId: 'dm:user:global__agent:local:giratina',
              notification: makeNotif({
                id: 'notif-dm-2',
                msgUid: 'msg-dm-2',
                body: '最新合并进度',
              }),
            }),
          }),
        );
      });
      assert.equal(screen.queryByTestId('group-chat-toast-notif-dm-1'), null);
      assert.ok(screen.getByTestId('group-chat-toast-notif-dm-2'));

      // 3. Hover pauses the 4.5s auto-dismiss; leaving resumes and dismisses after 4.5s.
      const hoveredCapsule = screen.getByTestId('group-chat-toast-notif-dm-2');
      fireEvent.mouseEnter(hoveredCapsule);
      act(() => {
        vi.advanceTimersByTime(6000);
      });
      assert.ok(screen.getByTestId('group-chat-toast-notif-dm-2'));

      fireEvent.mouseLeave(hoveredCapsule);
      act(() => {
        vi.advanceTimersByTime(4400);
      });
      assert.ok(screen.getByTestId('group-chat-toast-notif-dm-2'));
      act(() => {
        vi.advanceTimersByTime(200);
      });
      assert.equal(screen.queryByTestId('group-chat-toast-notif-dm-2'), null);

      // 4. Cap at max 2 distinct channel capsules at once, and entering a channel clears its Toast immediately.
      act(() => {
        for (const [idx, ch] of [
          ['c1', 'dm:user:global__agent:local:a1'],
          ['c2', 'dm:user:global__agent:local:giratina'],
          ['c3', 'project:other-project'],
        ] as const) {
          ws.onmessage?.(
            new MessageEvent('message', {
              data: JSON.stringify({
                type: 'group_chat.notification',
                channelId: ch,
                notification: makeNotif({
                  id: `notif-${idx}`,
                  msgUid: `msg-${idx}`,
                  channelId: ch,
                  title: `频道 ${idx}`,
                }),
              }),
            }),
          );
        }
      });

      assert.equal(screen.queryByTestId('group-chat-toast-notif-c1'), null);
      assert.ok(screen.getByTestId('group-chat-toast-notif-c2'));
      assert.ok(screen.getByTestId('group-chat-toast-notif-c3'));

      // Entering giratina's DM channel automatically clears notif-c2 while keeping notif-c3.
      fireEvent.click(screen.getByText('select-dm-giratina'));
      assert.equal(screen.queryByTestId('group-chat-toast-notif-c2'), null);
      assert.ok(screen.getByTestId('group-chat-toast-notif-c3'));
    } finally {
      hasFocusSpy.mockRestore();
    }
  });

  test('P1-2: same notification ID replay under StrictMode still auto-dismisses after 4.5s, and returning tab to visible clears active-channel Toast', async () => {
    render(
      <StrictMode>
        <GroupChatProvider>
          <Harness />
        </GroupChatProvider>
      </StrictMode>,
    );

    await waitFor(() => {
      assert.ok(createdSockets.length >= 1);
    });
    const ws = createdSockets[createdSockets.length - 1];
    act(() => {
      ws.onopen?.(new Event('open'));
    });

    vi.useFakeTimers();

    // 1. Replaying the exact same notification.id under StrictMode MUST NOT wipe the newly scheduled dismiss timer.
    const replayed = makeNotif({
      id: 'notif-replay-id',
      msgUid: 'msg-replay-id',
      channelId: 'dm:user:global__agent:local:giratina',
      body: '重放去重测试',
    });
    act(() => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'group_chat.notification',
            channelId: replayed.channelId,
            notification: replayed,
          }),
        }),
      );
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'group_chat.notification',
            channelId: replayed.channelId,
            notification: replayed,
          }),
        }),
      );
    });
    assert.ok(screen.getByTestId('group-chat-toast-notif-replay-id'));

    act(() => {
      vi.advanceTimersByTime(4600);
    });
    assert.equal(screen.queryByTestId('group-chat-toast-notif-replay-id'), null);

    // 2. When tab is hidden while viewing `group`, a Toast queues; returning to `visible` clears that active-channel Toast immediately.
    fireEvent.click(screen.getByText('select-group'));
    fireEvent.click(screen.getByText('panel-open'));
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'group_chat.notification',
            channelId: 'group',
            notification: makeNotif({
              id: 'notif-while-hidden',
              msgUid: 'msg-while-hidden',
              channelId: 'group',
              title: '阿尔宙斯',
              body: '切走标签页时收到的消息',
            }),
          }),
        }),
      );
    });
    assert.ok(screen.getByTestId('group-chat-toast-notif-while-hidden'));

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(screen.queryByTestId('group-chat-toast-notif-while-hidden'), null);
  });

  test('v3.5.19: prefers live agentAvatarIndex shiny avatar over stale notification.senderAvatarPokemonId and layers at z-[9960]', async () => {
    const { setPreferredShinyVariant, __resetMegaVariantStoreForTests } = await import('@/shared/megaVariantStore');
    __resetMegaVariantStoreForTests();
    setPreferredShinyVariant('local', 'giratina', 'shiny');

    try {
      render(
        <GroupChatProvider>
          <Harness />
        </GroupChatProvider>,
      );

      await waitFor(() => {
        assert.equal(createdSockets.length, 1);
      });
      const ws = createdSockets[0]!;
      act(() => {
        ws.onopen?.(new Event('open'));
      });

      // Wait for agent list to hydrate into agentAvatarIndex with shiny form (#487 shiny).
      await waitFor(() => {
        act(() => {
          ws.onmessage?.(
            new MessageEvent('message', {
              data: JSON.stringify({
                type: 'group_chat.notification',
                channelId: 'dm:user:global__agent:local:giratina',
                notification: makeNotif({
                  id: 'notif-shiny-override',
                  msgUid: 'msg-shiny-override',
                  senderAvatarPokemonId: 487, // stale non-shiny snapshot from server
                }),
              }),
            }),
          );
        });
        const avatarWrap = screen.getByTestId('group-chat-toast-avatar-notif-shiny-override');
        const img = avatarWrap.querySelector('img');
        assert.equal(img?.getAttribute('src'), '/avatars/pokemon/487-shiny.png');
      });

      const container = screen.getByTestId('group-chat-toast-container');
      assert.ok(container.className.includes('z-[9960]'));
    } finally {
      __resetMegaVariantStoreForTests();
    }
  });
});
