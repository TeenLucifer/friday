import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import {
  buildAgentAvatarIndex,
  GroupChatChannelSidebar,
  GroupChatComposerNameplate,
  GroupChatMessageCard,
  GroupChatPanel,
  GroupChatProvider,
  useGroupChat,
} from '@/modules/group-chat';
import {
  FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT,
  getTiptapEditorForElement,
} from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import { serializeComposerDoc } from '@/modules/group-chat/tiptap/composerDocCodec';
import { publishAgentsSnapshot } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, GroupMemberRecord, GroupMessage } from '@/shared/types';

const testMocks = vi.hoisted(() => ({
  listChannels: vi.fn(),
  listMessages: vi.fn(),
  listMembers: vi.fn(),
  sendMessage: vi.fn(),
  markRead: vi.fn(),
  ensureDmChannel: vi.fn(),
  openTaskSession: vi.fn(),
  launchTaskTerminal: vi.fn(),
  openTaskFile: vi.fn(),
  setFocusedTask: vi.fn(),
  agentsUpdate: vi.fn(),
  runtimeCardProps: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/modules/agents', () => ({
  AgentRuntimeControlCard: (props: Record<string, unknown>) => {
    testMocks.runtimeCardProps.push(props);
    const agent = props.agent as { id?: string; name?: string; provider?: string } | undefined;
    return (
      <div
        data-testid="mock-runtime-control-card"
        data-agent-id={agent?.id ?? ''}
        data-provider={agent?.provider ?? ''}
        data-live-status={String(props.liveStatus ?? '')}
      >
        <span>{agent?.name ?? ''}</span>
      </div>
    );
  },
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: [
      { id: 'local', name: 'MacBook Air', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
    ],
    onlineNodes: [
      { id: 'local', name: 'MacBook Air', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
    ],
    isNodeOffline: () => false,
    setActiveNodeId: vi.fn(),
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    availableRepos: [],
    snapshotsByNode: {},
    getNodeSnapshot: () => ({ tasks: [], availableRepos: [], isOffline: false }),
    setFocusedTask: testMocks.setFocusedTask,
    workspaceActions: {
      openTaskSession: testMocks.openTaskSession,
      launchTaskTerminal: testMocks.launchTaskTerminal,
      openTaskFile: testMocks.openTaskFile,
      openRepoByName: vi.fn(),
      renameSession: vi.fn(),
      syncSessionTabTitle: vi.fn(),
    },
  }),
  SessionInlineRenameControl: ({ currentLabel }: { currentLabel: string }) => (
    <span data-testid="mock-inline-rename">{currentLabel}</span>
  ),
}));

vi.mock('@/modules/auth/context/AuthContext', () => ({
  useAuth: () => ({ isLoading: false, user: { id: 'u-1', username: '老板' } }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...(actual.api as Record<string, unknown>),
      agents: {
        list: vi.fn().mockResolvedValue(new Response(JSON.stringify({ agents: [] }), { status: 200 })),
        update: (...args: unknown[]) => testMocks.agentsUpdate(...args),
      },
      groupChat: {
        listChannels: (...args: unknown[]) => testMocks.listChannels(...args),
        listMessages: (...args: unknown[]) => testMocks.listMessages(...args),
        listMembers: (...args: unknown[]) => testMocks.listMembers(...args),
        sendMessage: (...args: unknown[]) => testMocks.sendMessage(...args),
        markRead: (...args: unknown[]) => testMocks.markRead(...args),
        ensureDmChannel: (...args: unknown[]) => testMocks.ensureDmChannel(...args),
      },
    },
  };
});

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setComposerText(editorDom: HTMLElement, text: string): void {
  const editor = getTiptapEditorForElement(editorDom);
  assert.ok(editor, 'Expected Tiptap editor instance');
  act(() => {
    editor.commands.focus('end');
    editor.commands.setContent(
      text
        ? { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }
        : { type: 'doc', content: [{ type: 'paragraph' }] },
      { emitUpdate: true },
    );
  });
}

function appendComposerText(editorDom: HTMLElement, text: string): void {
  const editor = getTiptapEditorForElement(editorDom);
  assert.ok(editor, 'Expected Tiptap editor instance');
  act(() => {
    editor.commands.focus('end');
    editor.commands.insertContent(text);
  });
}

function getComposerText(editorDom: HTMLElement): string {
  const editor = getTiptapEditorForElement(editorDom);
  assert.ok(editor, 'Expected Tiptap editor instance');
  return serializeComposerDoc(editor.getJSON()).content;
}

function pressComposerKey(
  editorDom: HTMLElement,
  init: { key: string; shiftKey?: boolean },
): void {
  act(() => {
    fireEvent.keyDown(editorDom, {
      key: init.key,
      shiftKey: Boolean(init.shiftKey),
      bubbles: true,
      cancelable: true,
    });
  });
}

const PROJECT_CHANNEL: GroupChannelSummary = {
  id: 'project:alpha',
  kind: 'group',
  title: '工作台体验优化 · 项目群',
  projectId: 'alpha',
  projectNodeId: 'local',
  projectStatus: 'in_progress',
  participants: [
    { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
    {
      key: 'agent:local:mew',
      kind: 'session',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'alpha',
      agentId: 'mew',
      sessionId: 'sess-mew',
      label: '梦幻',
    } as GroupChannelSummary['participants'][number],
    {
      key: 'agent:node-win:friday-win',
      kind: 'owner',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: '_friday',
      agentId: 'friday-win',
      sessionId: 'sess-win-friday',
      label: '星期五 · WIN',
    } as GroupChannelSummary['participants'][number],
  ],
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-19T06:00:00.000Z',
  lastMessageSortKey: '0001',
  lastMessagePreview: null,
  lastMessageAt: null,
  lastSenderName: null,
  unreadCount: 0,
};

const DM_MEW_CHANNEL: GroupChannelSummary = {
  id: 'dm:agent:local:mew__user:global',
  kind: 'dm',
  title: '梦幻',
  participants: [
    { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
    {
      key: 'agent:local:mew',
      kind: 'session',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'alpha',
      agentId: 'mew',
      sessionId: 'sess-mew',
      label: '梦幻',
    } as GroupChannelSummary['participants'][number],
  ],
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-19T06:00:00.000Z',
  lastMessageSortKey: '0002',
  lastMessagePreview: null,
  lastMessageAt: null,
  lastSenderName: null,
  unreadCount: 0,
};

const SAMPLE_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'local:alpha:sess-mew',
    agentId: 'mew',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    taskId: 'alpha',
    taskTitle: '工作台体验优化',
    taskStatus: 'in_progress',
    sessionId: 'sess-mew',
    sessionLabel: '梦幻',
    mentionHandle: '梦幻',
    provider: 'codex',
    role: 'member',
    repos: ['friday'],
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 3,
    avatarPokemonId: 151,
  },
  {
    memberId: 'node-win:_friday:sess-win-friday',
    agentId: 'friday-win',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    sessionId: 'sess-win-friday',
    sessionLabel: '星期五 · WIN',
    mentionHandle: '星期五 · WIN',
    provider: 'agy',
    role: 'owner',
    repos: [],
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 2,
    avatarPokemonId: 493,
  },
];

const MEW_MESSAGE: GroupMessage = {
  sortKey: '0000000000100:0000:msg-mew',
  msgUid: 'uid-mew-1',
  channelId: PROJECT_CHANNEL.id,
  senderType: 'member',
  senderName: '梦幻',
  nodeId: 'local',
  nodeName: 'MacBook Air',
  taskId: 'alpha',
  taskTitle: '工作台体验优化',
  agentId: 'mew',
  sessionId: 'sess-mew',
  provider: 'codex',
  avatarPokemonId: 151,
  kind: 'chat',
  background: null,
  conclusion: null,
  content: '新旧两版我都看过了。',
  artifacts: [],
  mentions: [],
  needsUserAttention: false,
  createdAt: '2026-12-19T06:19:00.000Z',
};

function ChannelSwitchHost({ isActive = true }: { isActive?: boolean }) {
  const { selectChannel, activeChannelId } = useGroupChat();
  return (
    <div data-active-ch={activeChannelId}>
      <button type="button" data-testid="switch-to-project" onClick={() => selectChannel(PROJECT_CHANNEL.id)}>
        project
      </button>
      <button type="button" data-testid="switch-to-dm-mew" onClick={() => selectChannel(DM_MEW_CHANNEL.id)}>
        dm
      </button>
      <GroupChatPanel isActive={isActive} />
    </div>
  );
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  window.localStorage.clear();
  testMocks.listChannels.mockReset();
  testMocks.listMessages.mockReset();
  testMocks.listMembers.mockReset();
  testMocks.sendMessage.mockReset();
  testMocks.markRead.mockReset().mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.ensureDmChannel.mockReset().mockResolvedValue(makeJsonResponse({ ok: true, channel: DM_MEW_CHANNEL }));
  testMocks.openTaskSession.mockReset();
  testMocks.launchTaskTerminal.mockReset();
  testMocks.openTaskFile.mockReset();
  testMocks.setFocusedTask.mockReset();
  testMocks.agentsUpdate.mockReset().mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.runtimeCardProps = [];

  publishAgentsSnapshot([
    {
      id: 'mew',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      name: '梦幻',
      isCoordinator: false,
      provider: 'codex',
      sessionId: 'sess-mew',
      avatarPokemonId: 151,
      workspaceDir: '/workbench/agents/mew',
      launchCwd: '/workbench/agents/mew',
      status: 'active',
      alive: true,
      busy: false,
      projects: [],
    },
    {
      id: 'friday-win',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      name: '星期五 · WIN',
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'sess-win-friday',
      avatarPokemonId: 493,
      workspaceDir: 'D:\\workbench\\agents\\friday-win',
      launchCwd: 'D:\\workbench\\agents\\friday-win',
      status: 'active',
      alive: true,
      busy: false,
      projects: [],
    },
  ] as unknown as Array<Record<string, unknown>>);

  testMocks.listChannels.mockResolvedValue(
    makeJsonResponse({ channels: [PROJECT_CHANNEL, DM_MEW_CHANNEL], totalUnreadCount: 0 }),
  );
  testMocks.listMembers.mockResolvedValue(
    makeJsonResponse({
      members: SAMPLE_MEMBERS,
      unassignedTasks: [],
      nodes: [
        { nodeId: 'local', nodeName: 'MacBook Air', platform: 'darwin', reachable: true, isLocal: true },
        { nodeId: 'node-win', nodeName: 'Win工作机', platform: 'win32', reachable: true, isLocal: false },
      ],
      queriedAt: '2026-12-19T06:20:00.000Z',
    }),
  );
  testMocks.listMessages.mockImplementation((params?: { channelId?: string }) => {
    if (params?.channelId === DM_MEW_CHANNEL.id) {
      return Promise.resolve(
        makeJsonResponse({
          channelId: DM_MEW_CHANNEL.id,
          messages: [{ ...MEW_MESSAGE, msgUid: 'uid-dm-mew-1', channelId: DM_MEW_CHANNEL.id }],
          hasMore: false,
          unreadCount: 0,
          totalUnreadCount: 0,
        }),
      );
    }
    return Promise.resolve(
      makeJsonResponse({
        channelId: PROJECT_CHANNEL.id,
        messages: [MEW_MESSAGE],
        hasMore: false,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );
  });
});

afterEach(() => {
  cleanup();
});

describe('v3.5.20 Track 2 — Chat quick card, slow-receipt draft safety, @all guard, UX-13 & dark contrast', () => {
  test('Plan A quick card opens in-place from members bar, message avatar, and DM header; hides self-DM button in 1v1 DM; preserves draft & closes via X/Esc/backdrop', async () => {
    const detailEvents: Array<Record<string, unknown>> = [];
    const onDetail = (e: Event) => detailEvents.push((e as CustomEvent<Record<string, unknown>>).detail);
    window.addEventListener('friday:open-workbench-detail', onDetail);

    try {
      render(
        <GroupChatProvider>
          <ChannelSwitchHost />
        </GroupChatProvider>,
      );

      fireEvent.click(screen.getByTestId('switch-to-project'));
      await screen.findByTestId('group-message-uid-mew-1');

      const editor = screen.getByLabelText('发送工作群消息');
      setComposerText(editor, '保留这段草稿不被轻卡打断');

      // 1. Entry point A: clicking message avatar opens quick card without navigating away from chat.
      fireEvent.click(screen.getByTestId('group-message-avatar-card-uid-mew-1'));
      assert.equal(detailEvents.length, 0);
      const card = screen.getByTestId('chat-agent-quick-card');
      assert.equal(card.getAttribute('data-agent-id'), 'mew');
      assert.ok(await within(card).findByTestId('mock-runtime-control-card'));
      // In project group, 单聊 + 终端 + 完整档案 are all shown.
      assert.ok(within(card).getByTestId('chat-agent-quick-card-dm'));
      assert.ok(within(card).getByTestId('chat-agent-quick-card-terminal'));
      assert.ok(within(card).getByTestId('chat-agent-quick-card-full-profile'));

      // Pressing Esc while an inner FridaySelect layer is open must NOT close the quick card.
      const fakeSelect = document.createElement('div');
      fakeSelect.setAttribute('data-escape-layer', 'friday-select');
      document.body.appendChild(fakeSelect);
      fireEvent.keyDown(window, { key: 'Escape' });
      assert.ok(screen.getByTestId('chat-agent-quick-card'));
      fakeSelect.remove();

      // Pressing Esc without inner select closes quick card cleanly and preserves draft.
      fireEvent.keyDown(window, { key: 'Escape' });
      assert.equal(screen.queryByTestId('chat-agent-quick-card'), null);
      assert.equal(getComposerText(editor), '保留这段草稿不被轻卡打断');

      // 2. Entry point B: clicking member row opens quick card; clicking backdrop closes; clicking 完整档案 dispatches workbench nav.
      const mewRow = await screen.findByTestId('chat-member-row-local-alpha-sess-mew');
      fireEvent.click(within(mewRow).getByRole('button', { name: '查看 梦幻 员工档案' }));
      assert.equal(detailEvents.length, 0);
      fireEvent.click(screen.getByTestId('chat-agent-quick-card-backdrop'));
      assert.equal(screen.queryByTestId('chat-agent-quick-card'), null);

      fireEvent.click(within(mewRow).getByRole('button', { name: '查看 梦幻 员工档案' }));
      fireEvent.click(screen.getByTestId('chat-agent-quick-card-full-profile'));
      assert.equal(screen.queryByTestId('chat-agent-quick-card'), null);
      assert.equal(detailEvents.length, 1);
      assert.deepEqual(detailEvents[0], { kind: 'agent', id: 'mew', nodeId: 'local' });

      // 3. Entry point C: 1v1 DM header trigger opens quick card AND hides self-colliding 单聊 button.
      fireEvent.click(screen.getByTestId('switch-to-dm-mew'));
      await screen.findByTestId('group-message-uid-dm-mew-1');
      fireEvent.click(screen.getByTestId('chat-header-dm-agent-trigger'));
      const dmCard = screen.getByTestId('chat-agent-quick-card');
      assert.equal(dmCard.getAttribute('data-agent-id'), 'mew');
      assert.equal(within(dmCard).queryByTestId('chat-agent-quick-card-dm'), null);
      assert.ok(within(dmCard).getByTestId('chat-agent-quick-card-terminal'));
      assert.ok(within(dmCard).getByTestId('chat-agent-quick-card-full-profile'));

      // Close via ✕ button.
      fireEvent.click(within(dmCard).getByTestId('chat-agent-quick-card-close'));
      assert.equal(screen.queryByTestId('chat-agent-quick-card'), null);
    } finally {
      window.removeEventListener('friday:open-workbench-detail', onDetail);
    }
  });

  test('Plan A quick card restores exact composer focus & caret offset (offset 4) on Esc, ✕, and backdrop dismiss without scrolling', async () => {
    render(
      <GroupChatProvider>
        <ChannelSwitchHost />
      </GroupChatProvider>,
    );

    fireEvent.click(screen.getByTestId('switch-to-project'));
    await screen.findByTestId('group-message-uid-mew-1');

    const editorEl = screen.getByLabelText('发送工作群消息');
    const tiptapEditor = getTiptapEditorForElement(editorEl);
    assert.ok(tiptapEditor, 'Expected Tiptap editor instance');
    const mewRow = await screen.findByTestId('chat-member-row-local-alpha-sess-mew');
    const mewButton = within(mewRow).getByRole('button', { name: '查看 梦幻 员工档案' });

    const prepareCaretAtOffset4 = () => {
      setComposerText(editorEl, '回到原群继续写这句话');
      act(() => {
        editorEl.focus({ preventScroll: true });
        // ProseMirror pos 5 === after 4th char (`回到原群|继续写这句话`).
        tiptapEditor.commands.setTextSelection(5);
      });
      assert.equal(document.activeElement, editorEl);
      assert.equal(tiptapEditor.state.selection.from, 5);
      assert.equal(tiptapEditor.state.selection.to, 5);
    };

    // 1. Dismiss via Esc after clicking member button (mousedown prevented so focus isn't stolen early).
    prepareCaretAtOffset4();
    const md1 = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      mewButton.dispatchEvent(md1);
    });
    assert.equal(md1.defaultPrevented, true, 'Member quick-card button mousedown must prevent stealing composer focus');
    fireEvent.click(mewButton);
    assert.ok(screen.getByTestId('chat-agent-quick-card'));

    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(screen.queryByTestId('chat-agent-quick-card'), null);
    assert.equal(document.activeElement, editorEl);
    assert.equal(tiptapEditor.state.selection.from, 5);
    act(() => {
      tiptapEditor.commands.insertContent('X');
    });
    assert.equal(getComposerText(editorEl), '回到原群X继续写这句话');

    // 2. Dismiss via ✕ button (mousedown prevented + focus restored before card unmount, never drops to BODY).
    prepareCaretAtOffset4();
    fireEvent.mouseDown(mewButton);
    fireEvent.click(mewButton);
    const closeBtn = screen.getByTestId('chat-agent-quick-card-close');
    const closeMd = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      closeBtn.dispatchEvent(closeMd);
    });
    assert.equal(closeMd.defaultPrevented, true, 'Quick-card close button mousedown must not steal focus onto unmounting button');
    fireEvent.click(closeBtn);
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(screen.queryByTestId('chat-agent-quick-card'), null);
    assert.equal(document.activeElement, editorEl);
    assert.equal(tiptapEditor.state.selection.from, 5);
    act(() => {
      tiptapEditor.commands.insertContent('X');
    });
    assert.equal(getComposerText(editorEl), '回到原群X继续写这句话');

    // 3. Dismiss via backdrop scrim click (mousedown prevented so browser selection is never cleared).
    prepareCaretAtOffset4();
    fireEvent.mouseDown(mewButton);
    fireEvent.click(mewButton);
    const backdrop = screen.getByTestId('chat-agent-quick-card-backdrop');
    const backdropMd = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      backdrop.dispatchEvent(backdropMd);
    });
    assert.equal(backdropMd.defaultPrevented, true, 'Backdrop mousedown must prevent clearing browser DOM selection');
    fireEvent.click(backdrop);
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(screen.queryByTestId('chat-agent-quick-card'), null);
    assert.equal(document.activeElement, editorEl);
    assert.equal(tiptapEditor.state.selection.from, 5);
    act(() => {
      tiptapEditor.commands.insertContent('X');
    });
    assert.equal(getComposerText(editorEl), '回到原群X继续写这句话');

    // 4. Fallback when a trigger explicitly blurs composer right before click (e.g. keyboard/third-party button).
    prepareCaretAtOffset4();
    act(() => {
      mewButton.focus();
    });
    assert.equal(document.activeElement, mewButton);
    fireEvent.click(mewButton);
    assert.ok(screen.getByTestId('chat-agent-quick-card'));

    // 5. Modal focus trap: Tab/Shift+Tab cycle strictly inside the quick card (never escape behind scrim),
    // while yielding when an inner FridaySelect/history layer (`[data-escape-layer="friday-select"]`) is open.
    const dialog = screen.getByTestId('chat-agent-quick-card');
    const closeEl = within(dialog).getByTestId('chat-agent-quick-card-close');
    const fullProfileEl = within(dialog).getByTestId('chat-agent-quick-card-full-profile');
    assert.equal(document.activeElement, dialog);

    // Tab from dialog shell -> first focusable (`✕`), Shift+Tab from first -> last (`完整档案`), Tab from last -> first (`✕`).
    fireEvent.keyDown(window, { key: 'Tab' });
    assert.equal(document.activeElement, closeEl);
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    assert.equal(document.activeElement, fullProfileEl);
    fireEvent.keyDown(window, { key: 'Tab' });
    assert.equal(document.activeElement, closeEl);

    // When an inner select/history popover is open, Tab is NOT intercepted by the card trap.
    const innerLayer = document.createElement('div');
    innerLayer.setAttribute('data-escape-layer', 'friday-select');
    document.body.appendChild(innerLayer);
    const tabWhileInnerOpen = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(tabWhileInnerOpen);
    });
    assert.equal(tabWhileInnerOpen.defaultPrevented, false);
    innerLayer.remove();

    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(document.activeElement, editorEl);
    assert.equal(tiptapEditor.state.selection.from, 5);
    act(() => {
      tiptapEditor.commands.insertContent('X');
    });
    assert.equal(getComposerText(editorEl), '回到原群X继续写这句话');
  });

  test('UX-09/10/11/18/19: slow receipt preserves same-channel text + structured mention, preserves background channel draft after switch, never disables another channel send button, and keeps independent retry on failure', async () => {
    const resolvers: Array<(res: Response) => void> = [];
    testMocks.sendMessage.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    render(
      <GroupChatProvider>
        <ChannelSwitchHost />
      </GroupChatProvider>,
    );

    fireEvent.click(screen.getByTestId('switch-to-project'));
    await screen.findByTestId('group-message-uid-mew-1');

    const editor = screen.getByLabelText('发送工作群消息');

    // UX-09 & UX-11: Send msg 1 in Channel A (held pending), immediately type next sentence WITH structured mention.
    setComposerText(editor, '先核对清单');
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    assert.equal(testMocks.sendMessage.mock.calls.length, 1);
    assert.equal(getComposerText(editor), '');
    assert.ok(screen.getByText('发送中'));

    setComposerText(editor, '@');
    const menu = await screen.findByTestId('group-chat-mention-menu');
    fireEvent.mouseDown(within(menu).getByTestId('mention-option-_friday-sess-win-friday'));
    appendComposerText(editor, '单独检查');
    assert.equal(getComposerText(editor), '@{agent:node-win:friday-win} 单独检查');

    // UX-10 & UX-18: Switch to Channel B while Channel A's msg 1 is still pending.
    // Channel B's send button MUST be enabled and able to send independently!
    fireEvent.click(screen.getByTestId('switch-to-dm-mew'));
    await screen.findByTestId('group-message-uid-dm-mew-1');
    const dmEditor = screen.getByLabelText('发送工作群消息');
    setComposerText(dmEditor, '项目群另一条消息');
    const dmSendBtn = screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement;
    assert.equal(dmSendBtn.disabled, false);
    fireEvent.click(dmSendBtn);
    assert.equal(testMocks.sendMessage.mock.calls.length, 2);

    // Type B's draft, then resolve Channel A's slow msg 1 receipt while viewing B!
    setComposerText(dmEditor, 'B 的草稿');
    await act(async () => {
      resolvers[0]?.(
        makeJsonResponse({
          channelId: PROJECT_CHANNEL.id,
          message: {
            ...MEW_MESSAGE,
            msgUid: 'uid-sent-1',
            senderType: 'user',
            senderName: '黄皮耗子',
            content: '先核对清单',
          },
          unreadCount: 0,
          totalUnreadCount: 0,
        }),
      );
    });
    // B's draft is untouched.
    assert.equal(getComposerText(dmEditor), 'B 的草稿');

    // Switch back to Channel A -> A's new draft + structured mention pill MUST survive 100%!
    fireEvent.click(screen.getByTestId('switch-to-project'));
    await screen.findByTestId('group-message-uid-sent-1');
    const restoredEditor = screen.getByLabelText('发送工作群消息');
    assert.equal(getComposerText(restoredEditor), '@{agent:node-win:friday-win} 单独检查');
    assert.ok(within(restoredEditor).getByTestId('composer-mention-pill-agent:node-win:friday-win'));

    // UX-19: Submit a message that fails with 500 while user immediately writes a new draft below.
    // New draft stays intact; failed bubble offers independent Retry without touching new draft!
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    assert.equal(testMocks.sendMessage.mock.calls.length, 3);
    setComposerText(restoredEditor, '下一句保留测试');

    await act(async () => {
      resolvers[2]?.(makeJsonResponse({ error: 'internal error' }, 500));
    });

    assert.equal(getComposerText(restoredEditor), '下一句保留测试');
    const retryBtn = await screen.findByTestId(/^group-message-retry-/);
    assert.ok(screen.getByText('发送失败'));

    fireEvent.click(retryBtn);
    assert.equal(testMocks.sendMessage.mock.calls.length, 4);
    assert.equal(testMocks.sendMessage.mock.calls[3][0].content, '@{agent:node-win:friday-win} 单独检查');
    assert.deepEqual(testMocks.sendMessage.mock.calls[3][0].mentions, ['agent:node-win:friday-win']);
    // Retry MUST reuse the exact same stable idempotency keys (`msgUid` + `clientMsgId`) as the original attempt!
    assert.ok(typeof testMocks.sendMessage.mock.calls[2][0].msgUid === 'string' && testMocks.sendMessage.mock.calls[2][0].msgUid.length > 0);
    assert.equal(testMocks.sendMessage.mock.calls[3][0].msgUid, testMocks.sendMessage.mock.calls[2][0].msgUid);
    assert.equal(testMocks.sendMessage.mock.calls[3][0].clientMsgId, testMocks.sendMessage.mock.calls[2][0].clientMsgId);
    assert.notEqual(testMocks.sendMessage.mock.calls[2][0].msgUid, testMocks.sendMessage.mock.calls[0][0].msgUid);
    assert.equal(getComposerText(restoredEditor), '下一句保留测试');

    // Resolving Retry with deduplicated server response reconciles into a single bubble with no duplicate.
    await act(async () => {
      resolvers[3]?.(
        makeJsonResponse({
          channelId: PROJECT_CHANNEL.id,
          deduplicated: true,
          message: {
            ...MEW_MESSAGE,
            msgUid: testMocks.sendMessage.mock.calls[2][0].msgUid,
            senderType: 'user',
            senderName: '黄皮耗子',
            content: '@{agent:node-win:friday-win} 单独检查',
            mentions: ['agent:node-win:friday-win'],
          },
          unreadCount: 0,
          totalUnreadCount: 0,
        }),
      );
    });
    assert.equal(screen.queryByTestId(/^group-message-retry-/), null);
    assert.ok(screen.getByTestId(`group-message-${testMocks.sendMessage.mock.calls[2][0].msgUid}`));
    assert.equal(getComposerText(restoredEditor), '下一句保留测试');
  });

  test('403 recovery: restores text visibly into Tiptap DOM when composer is empty, and preserves failed retryable bubble when composer already has a new draft', async () => {
    const resolvers: Array<(res: Response) => void> = [];
    testMocks.sendMessage.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    render(
      <GroupChatProvider>
        <ChannelSwitchHost />
      </GroupChatProvider>,
    );

    fireEvent.click(screen.getByTestId('switch-to-project'));
    await screen.findByTestId('group-message-uid-mew-1');

    const editor = screen.getByLabelText('发送工作群消息');

    // Case 1: Empty composer -> plain 403 (non-offline) restores draft VISIBLY inside mounted Tiptap DOM!
    setComposerText(editor, '403 被拒的原文草稿');
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    assert.equal(getComposerText(editor), '');
    await act(async () => {
      resolvers[0]?.(makeJsonResponse({ error: { code: 'FORBIDDEN', message: '无权限发送，草稿已保留' } }, 403));
    });
    await waitFor(() => {
      assert.equal(getComposerText(editor), '403 被拒的原文草稿');
    });
    assert.ok(editor.textContent?.includes('403 被拒的原文草稿'));
    assert.equal(screen.queryByTestId(/^group-message-retry-/), null);

    // Case 2: Occupied composer -> user writes a brand-new draft before 403 returns.
    // New draft stays untouched in composer AND rejected original remains recoverable as a failed bubble with Retry!
    setComposerText(editor, '拒绝后的原稿 1797664272947');
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    assert.equal(getComposerText(editor), '');
    setComposerText(editor, '另一条独立的新稿');

    await act(async () => {
      resolvers[1]?.(makeJsonResponse({ error: { code: 'FORBIDDEN', message: '拒绝发送' } }, 403));
    });

    assert.equal(getComposerText(editor), '另一条独立的新稿');
    assert.ok(editor.textContent?.includes('另一条独立的新稿'));
    const failedRetryBtn = await screen.findByTestId(/^group-message-retry-/);
    assert.ok(failedRetryBtn);
    assert.ok(screen.getByText('拒绝后的原稿 1797664272947'));
    assert.ok(screen.getByText('发送失败'));
  });

  test('UX-12: bare @ in project group never highlights @所有人 by default; Enter never sends ["all"] unless explicitly selected', async () => {
    render(
      <GroupChatProvider>
        <ChannelSwitchHost />
      </GroupChatProvider>,
    );

    fireEvent.click(screen.getByTestId('switch-to-project'));
    await screen.findByTestId('group-message-uid-mew-1');

    const editor = screen.getByLabelText('发送工作群消息');
    setComposerText(editor, '请核对 @');

    const menu = await screen.findByTestId('group-chat-mention-menu');
    const allOption = within(menu).getByTestId('mention-option-all');
    // @所有人 is present in list, but MUST NOT be highlighted by default!
    assert.equal(allOption.getAttribute('aria-selected'), 'false');

    // Pressing Enter inserts the highlighted member (NOT @所有人).
    pressComposerKey(editor, { key: 'Enter' });
    await waitFor(() => {
      assert.equal(screen.queryByTestId('group-chat-mention-menu'), null);
    });
    assert.equal(getComposerText(editor).includes('@{all}'), false);

    // Explicit navigation via ArrowUp onto @所有人 selects it intentionally.
    setComposerText(editor, '@');
    const menuAgain = await screen.findByTestId('group-chat-mention-menu');
    assert.equal(within(menuAgain).getByTestId('mention-option-all').getAttribute('aria-selected'), 'false');
    pressComposerKey(editor, { key: 'ArrowUp' });
    assert.equal(within(menuAgain).getByTestId('mention-option-all').getAttribute('aria-selected'), 'true');
    pressComposerKey(editor, { key: 'Enter' });
    await waitFor(() => {
      assert.ok(getComposerText(editor).includes('@{all}'));
    });
  });

  test('UX-13: busy nameplate highlights strictly by (nodeId, agentId) and never matches bare agentId across nodes', () => {
    const busyStatus = {
      label: '工程 1 号、工程 1 号 正在输入…',
      items: [
        {
          key: 'local:alpha:sess-local',
          taskId: 'alpha',
          nodeId: 'local',
          agentId: 'eng-1',
          sessionId: 'sess-local',
          avatarPokemonId: 9,
          isOwner: false,
          displayName: '工程 1 号',
        },
        {
          key: 'node-win:alpha:sess-win',
          taskId: 'alpha',
          nodeId: 'node-win',
          agentId: 'eng-1',
          sessionId: 'sess-win',
          avatarPokemonId: 9,
          isOwner: false,
          displayName: '工程 1 号',
        },
      ],
    };

    // Passing bare 'eng-1' must NOT ambiguously highlight both cross-node sprites.
    const { rerender } = render(
      <GroupChatComposerNameplate
        channel={PROJECT_CHANNEL}
        busyStatus={busyStatus}
        activePeekingActorKey="eng-1"
      />,
    );
    const bareButtons = screen.getAllByTestId('chat-composer-nameplate-sprite-btn');
    assert.equal(bareButtons.filter((b) => b.getAttribute('data-peeking') === 'true').length, 0);

    // Passing scoped 'node-win:eng-1' highlights ONLY the Win sprite.
    rerender(
      <GroupChatComposerNameplate
        channel={PROJECT_CHANNEL}
        busyStatus={busyStatus}
        activePeekingActorKey="node-win:eng-1"
      />,
    );
    const winScopedButtons = screen.getAllByTestId('chat-composer-nameplate-sprite-btn');
    assert.equal(winScopedButtons[0]?.getAttribute('data-peeking'), 'false');
    assert.equal(winScopedButtons[1]?.getAttribute('data-peeking'), 'true');

    // Passing scoped 'local:eng-1' highlights ONLY the Mac sprite.
    rerender(
      <GroupChatComposerNameplate
        channel={PROJECT_CHANNEL}
        busyStatus={busyStatus}
        activePeekingActorKey="local:eng-1"
      />,
    );
    const localScopedButtons = screen.getAllByTestId('chat-composer-nameplate-sprite-btn');
    assert.equal(localScopedButtons[0]?.getAttribute('data-peeking'), 'true');
    assert.equal(localScopedButtons[1]?.getAttribute('data-peeking'), 'false');
  });

  test('Dark-mode P0 contrast: inline & strip @mention pills use high-contrast dark:text-[var(--gba-blue)] + color-mix surface instead of low-contrast dark:text-primary', () => {
    const avatarIndex = buildAgentAvatarIndex([
      {
        id: 'mew',
        nodeId: 'local',
        name: '梦幻',
        sessionId: 'sess-mew',
        isCoordinator: false,
        provider: 'codex',
        avatarPokemonId: 151,
      },
    ]);
    const mentionMsg: GroupMessage = {
      ...MEW_MESSAGE,
      msgUid: 'uid-contrast-1',
      content: '请 @{agent:local:mew} 看下深色对比度',
      mentions: ['agent:local:mew', 'agent:node-win:friday-win'],
    };

    render(
      <GroupChatMessageCard
        message={mentionMsg}
        mentionContext={{
          members: SAMPLE_MEMBERS,
          participants: PROJECT_CHANNEL.participants,
          agentAvatarIndex: avatarIndex,
        }}
        onOpenArtifact={vi.fn()}
      />,
    );

    const inlinePill = screen.getByTestId('group-message-inline-mention-agent:local:mew');
    assert.ok(inlinePill.className.includes('dark:text-[var(--gba-blue)]'));
    assert.ok(inlinePill.className.includes('color-mix(in_srgb,var(--gba-brand)'));
    assert.equal(inlinePill.className.includes('dark:text-primary'), false);

    const stripBadge = screen.getByTestId('group-message-mention-badge-agent:node-win:friday-win');
    assert.ok(stripBadge.className.includes('dark:text-[var(--gba-blue)]'));
    assert.ok(stripBadge.className.includes('color-mix(in_srgb,var(--gba-brand)'));
    assert.equal(stripBadge.className.includes('dark:text-primary'), false);
  });

  test('NAV-05: returning to the same chat channel from Project Detail preserves scrolled reading position and draft instead of snapping to bottom', async () => {
    const { rerender } = render(
      <GroupChatProvider>
        <ChannelSwitchHost isActive />
      </GroupChatProvider>,
    );

    fireEvent.click(screen.getByTestId('switch-to-project'));
    await screen.findByTestId('group-message-uid-mew-1');

    const editor = screen.getByLabelText('发送工作群消息');
    setComposerText(editor, '转回原聊天续写');

    const listEl = screen.getByTestId('group-chat-message-list');
    let visible = true;
    Object.defineProperty(listEl, 'clientHeight', {
      configurable: true,
      get: () => (visible ? 400 : 0),
    });
    Object.defineProperty(listEl, 'scrollHeight', {
      configurable: true,
      get: () => (visible ? 1477 : 0),
    });

    // User scrolls up 316px from bottom (max scrollTop = 1077, reading at 761).
    listEl.scrollTop = 761;
    fireEvent.scroll(listEl);
    assert.ok(await screen.findByTestId('group-chat-scroll-to-bottom'));

    // Leave chat to Project Detail (Dockview hides panel with display:none -> 0x0 & scrollTop 0).
    visible = false;
    listEl.scrollTop = 0;
    fireEvent.scroll(listEl);
    rerender(
      <GroupChatProvider>
        <ChannelSwitchHost isActive={false} />
      </GroupChatProvider>,
    );

    // Return to the same chat channel via 「返回群聊」 -> reading scrollTop 761 and draft MUST be preserved!
    visible = true;
    rerender(
      <GroupChatProvider>
        <ChannelSwitchHost isActive />
      </GroupChatProvider>,
    );

    assert.equal(listEl.scrollTop, 761);
    assert.equal(getComposerText(editor), '转回原聊天续写');
    assert.ok(screen.getByTestId('group-chat-scroll-to-bottom'));
  });

  test('Same-millisecond dual-window sends generate distinct random clientMsgId/msgUid so neither message is deduplicated away', async () => {
    const fixedNow = 1797665437362;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    testMocks.sendMessage.mockImplementation(async (body: Record<string, unknown>) =>
      makeJsonResponse({
        channelId: PROJECT_CHANNEL.id,
        message: {
          ...MEW_MESSAGE,
          msgUid: String(body.msgUid || body.clientMsgId),
          senderType: 'user',
          senderName: '黄皮耗子',
          content: String(body.content || ''),
        },
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );

    try {
      // Simulate two independent browser windows sending at the EXACT same Date.now() millisecond (both seq=1).
      const firstMount = render(
        <GroupChatProvider>
          <ChannelSwitchHost />
        </GroupChatProvider>,
      );
      fireEvent.click(screen.getByTestId('switch-to-project'));
      await screen.findByTestId('group-message-uid-mew-1');
      const editorA = screen.getByLabelText('发送工作群消息');
      setComposerText(editorA, '主窗口的检查');
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
      await waitFor(() => {
        assert.equal(testMocks.sendMessage.mock.calls.length, 1);
      });
      firstMount.unmount();

      render(
        <GroupChatProvider>
          <ChannelSwitchHost />
        </GroupChatProvider>,
      );
      fireEvent.click(screen.getByTestId('switch-to-project'));
      await screen.findByTestId('group-message-uid-mew-1');
      const editorB = screen.getByLabelText('发送工作群消息');
      setComposerText(editorB, '第二窗口的检查');
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
      await waitFor(() => {
        assert.equal(testMocks.sendMessage.mock.calls.length, 2);
      });

      const firstPayload = testMocks.sendMessage.mock.calls[0]?.[0] as Record<string, unknown>;
      const secondPayload = testMocks.sendMessage.mock.calls[1]?.[0] as Record<string, unknown>;
      assert.ok(typeof firstPayload.clientMsgId === 'string' && firstPayload.clientMsgId.length > 0);
      assert.ok(typeof secondPayload.clientMsgId === 'string' && secondPayload.clientMsgId.length > 0);
      assert.notEqual(firstPayload.clientMsgId, secondPayload.clientMsgId);
      assert.notEqual(firstPayload.msgUid, secondPayload.msgUid);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('NAV-05 return-edit: right-click channel -> 项目详情 -> 返回群聊 restores composer focus & exact caret when actively editing (and never steals focus when idle or empty)', async () => {
    function FullChatWithChannelSidebarHost({ isActive = true }: { isActive?: boolean }) {
      const chat = useGroupChat();
      return (
        <div>
          <button
            type="button"
            data-testid="outside-blur-target"
          >
            外部控件
          </button>
          <GroupChatChannelSidebar
            channels={chat.channels}
            activeChannelId={chat.activeChannelId}
            members={chat.members}
            onlineMemberCount={chat.members.length}
            unassignedTasks={chat.unassignedTasks}
            nodes={chat.memberNodes}
            agentAvatarIndex={chat.agentAvatarIndex}
            onSelectChannel={chat.selectChannel}
            onStartDm={async () => null}
          />
          <GroupChatPanel isActive={isActive} />
        </div>
      );
    }

    const detailEvents: Array<Record<string, unknown>> = [];
    const onDetail = (event: Event) => {
      detailEvents.push((event as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener('friday:open-workbench-detail', onDetail);

    try {
      const { rerender } = render(
        <GroupChatProvider>
          <FullChatWithChannelSidebarHost isActive />
        </GroupChatProvider>,
      );

      // Switch to project group channel.
      const projectChannelBtn = await screen.findByTestId(`chat-channel-item-${PROJECT_CHANNEL.id}`);
      fireEvent.click(projectChannelBtn);
      await screen.findByTestId('group-message-uid-mew-1');

      const editorEl = screen.getByLabelText('发送工作群消息');
      const tiptapEditor = getTiptapEditorForElement(editorEl);
      assert.ok(tiptapEditor);

      // 1) Guard: focused BUT empty composer -> MUST NOT attach restoreComposerFocus (no focus stealing on empty draft).
      act(() => {
        editorEl.focus({ preventScroll: true });
      });
      fireEvent.mouseDown(projectChannelBtn, { button: 2 });
      fireEvent.contextMenu(projectChannelBtn);
      const emptyMenu = await screen.findByTestId('chat-channel-context-menu');
      fireEvent.click(within(emptyMenu).getByText('项目详情'));
      assert.equal(detailEvents.length, 1);
      const emptyReturnTo = detailEvents[0]?.returnTo as Record<string, unknown> | undefined;
      assert.equal(emptyReturnTo?.panel, 'chat');
      assert.equal(emptyReturnTo?.channelId, PROJECT_CHANNEL.id);
      assert.equal(emptyReturnTo?.restoreComposerFocus, undefined);

      // 2) Guard: non-empty draft, user explicitly blurred composer before right-clicking -> MUST NOT attach restoreComposerFocus.
      setComposerText(editorEl, '转回原聊天续写');
      act(() => {
        screen.getByTestId('outside-blur-target').focus();
      });
      assert.notEqual(document.activeElement, editorEl);
      fireEvent.mouseDown(projectChannelBtn, { button: 2 });
      fireEvent.contextMenu(projectChannelBtn);
      const blurredMenu = await screen.findByTestId('chat-channel-context-menu');
      fireEvent.click(within(blurredMenu).getByText('项目详情'));
      assert.equal(detailEvents.length, 2);
      const blurredReturnTo = detailEvents[1]?.returnTo as Record<string, unknown> | undefined;
      assert.equal(blurredReturnTo?.restoreComposerFocus, undefined);

      // 3) Active editing: composer focused with caret at char 3 ("转回原|聊天续写", PM pos 4) -> right-click -> 项目详情 -> 返回群聊!
      act(() => {
        editorEl.focus({ preventScroll: true });
        tiptapEditor.commands.setTextSelection(4);
      });
      assert.equal(document.activeElement, editorEl);
      assert.equal(tiptapEditor.state.selection.from, 4);

      fireEvent.mouseDown(projectChannelBtn, { button: 2 });
      fireEvent.contextMenu(projectChannelBtn);
      const activeMenu = await screen.findByTestId('chat-channel-context-menu');
      // Context menu steals focus from composer just like Chromium 140 in e2e-returnEdit / e2e-deepEdit.
      assert.equal(document.activeElement, activeMenu);
      fireEvent.click(within(activeMenu).getByText('项目详情'));

      assert.equal(detailEvents.length, 3);
      const editingReturnTo = detailEvents[2]?.returnTo as {
        panel?: string;
        channelId?: string;
        restoreComposerFocus?: { channelId: string; anchor: number; head: number };
      };
      assert.deepEqual(editingReturnTo, {
        panel: 'chat',
        channelId: PROJECT_CHANNEL.id,
        restoreComposerFocus: {
          channelId: PROJECT_CHANNEL.id,
          anchor: 4,
          head: 4,
        },
      });

      // Leave chat (Dockview hides panel) and drop focus to BODY as happens when clicking 返回群聊.
      rerender(
        <GroupChatProvider>
          <FullChatWithChannelSidebarHost isActive={false} />
        </GroupChatProvider>,
      );
      act(() => {
        (document.activeElement as HTMLElement | null)?.blur?.();
      });
      assert.equal(document.activeElement, document.body);

      // Return from Project Detail (direct or after subtask drill-down + 2 backs) -> WorkspaceMain activates chat & dispatches restore event.
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT, {
            detail: editingReturnTo.restoreComposerFocus,
          }),
        );
      });
      rerender(
        <GroupChatProvider>
          <FullChatWithChannelSidebarHost isActive />
        </GroupChatProvider>,
      );

      await waitFor(() => {
        assert.equal(document.activeElement, editorEl);
      });
      assert.equal(tiptapEditor.state.selection.from, 4);
      assert.equal(tiptapEditor.state.selection.to, 4);

      // Direct typing inserts at offset 3 without any extra click ("转回原X聊天续写").
      act(() => {
        tiptapEditor.commands.insertContent('X');
      });
      assert.equal(getComposerText(editorEl), '转回原X聊天续写');

      // 4) Non-collapsed range selection + @mention pill: preserve exact (anchor, head) range across return-to-chat!
      act(() => {
        tiptapEditor.commands.setContent(
          {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'fridayMention',
                    attrs: {
                      id: 'agent:local:mew',
                      label: '梦幻',
                      nodeTag: null,
                      nodeId: 'local',
                      taskId: 'mew',
                      sessionId: 'sess-mew',
                      avatarPokemonId: 151,
                      isOwner: false,
                      isAll: false,
                    },
                  },
                  { type: 'text', text: ' 继续修改草稿' },
                ],
              },
            ],
          },
          { emitUpdate: true },
        );
        editorEl.focus({ preventScroll: true });
        // Select "继续" (PM pos 3..5 right after the mention atom + leading space).
        tiptapEditor.commands.setTextSelection({ from: 3, to: 5 });
      });
      assert.equal(tiptapEditor.state.selection.anchor, 3);
      assert.equal(tiptapEditor.state.selection.head, 5);

      fireEvent.mouseDown(projectChannelBtn, { button: 2 });
      fireEvent.contextMenu(projectChannelBtn);
      const mentionMenu = await screen.findByTestId('chat-channel-context-menu');
      fireEvent.click(within(mentionMenu).getByText('项目详情'));

      assert.equal(detailEvents.length, 4);
      const mentionReturnTo = detailEvents[3]?.returnTo as {
        restoreComposerFocus?: { channelId: string; anchor: number; head: number };
      };
      assert.deepEqual(mentionReturnTo?.restoreComposerFocus, {
        channelId: PROJECT_CHANNEL.id,
        anchor: 3,
        head: 5,
      });

      rerender(
        <GroupChatProvider>
          <FullChatWithChannelSidebarHost isActive={false} />
        </GroupChatProvider>,
      );
      act(() => {
        (document.activeElement as HTMLElement | null)?.blur?.();
        window.dispatchEvent(
          new CustomEvent(FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT, {
            detail: mentionReturnTo.restoreComposerFocus,
          }),
        );
      });
      rerender(
        <GroupChatProvider>
          <FullChatWithChannelSidebarHost isActive />
        </GroupChatProvider>,
      );

      await waitFor(() => {
        assert.equal(document.activeElement, editorEl);
      });
      assert.equal(tiptapEditor.state.selection.anchor, 3);
      assert.equal(tiptapEditor.state.selection.head, 5);
      act(() => {
        tiptapEditor.commands.insertContent('重');
      });
      assert.equal(getComposerText(editorEl), '@{agent:local:mew} 重修改草稿');

      // 5) Safety guard: if draft was cleared before returning, restore event MUST NOT steal focus into an empty box.
      setComposerText(editorEl, '');
      act(() => {
        (document.activeElement as HTMLElement | null)?.blur?.();
      });
      assert.equal(document.activeElement, document.body);
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT, {
            detail: { channelId: PROJECT_CHANNEL.id, anchor: 1, head: 1 },
          }),
        );
      });
      assert.equal(document.activeElement, document.body);
    } finally {
      window.removeEventListener('friday:open-workbench-detail', onDetail);
    }
  });

  test('v3.5.22: ChatAgentQuickCard forwards serviceTier through onUpdateRuntime to PATCH /api/agents/:id and persists localAgentOverride', async () => {
    const { ChatAgentQuickCard } = await import('@/modules/group-chat/components/ChatAgentQuickCard');
    testMocks.agentsUpdate.mockResolvedValueOnce(
      makeJsonResponse({
        ok: true,
        agent: {
          id: 'mew',
          nodeId: 'local',
          provider: 'codex',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          serviceTier: 'priority',
        },
      }),
    );

    render(
      <ChatAgentQuickCard
        target={{
          agentId: 'mew',
          nodeId: 'local',
          sessionId: 'sess-mew',
          provider: 'codex',
          displayName: '梦幻',
        }}
        activeChannelId={PROJECT_CHANNEL.id}
        members={SAMPLE_MEMBERS}
        onClose={vi.fn()}
      />,
    );

    await screen.findByTestId('mock-runtime-control-card');
    const latestProps = testMocks.runtimeCardProps[testMocks.runtimeCardProps.length - 1];
    const onUpdateRuntime = latestProps?.onUpdateRuntime as
      | ((patch: { model?: string | null; reasoningEffort?: string | null; serviceTier?: string | null }) => Promise<boolean>)
      | undefined;
    assert.ok(typeof onUpdateRuntime === 'function', 'Expected onUpdateRuntime callback');

    let ok = false;
    await act(async () => {
      ok = await onUpdateRuntime({
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        serviceTier: 'priority',
      });
    });
    assert.equal(ok, true);
    assert.equal(testMocks.agentsUpdate.mock.calls.length, 1);
    assert.deepEqual(testMocks.agentsUpdate.mock.calls[0], [
      'mew',
      {
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        serviceTier: 'priority',
      },
      undefined,
    ]);

    const afterProps = testMocks.runtimeCardProps[testMocks.runtimeCardProps.length - 1];
    assert.equal((afterProps?.agent as { serviceTier?: string | null } | undefined)?.serviceTier, 'priority');

    // 409 error returns false so AgentRuntimeControlCard preserves user draft & surfaces inline error.
    testMocks.agentsUpdate.mockResolvedValueOnce(
      makeJsonResponse({ error: { code: 'AGENT_BUSY', message: '正在处理任务' } }, 409),
    );
    let busyOk = true;
    await act(async () => {
      busyOk = await onUpdateRuntime({ serviceTier: 'default' });
    });
    assert.equal(busyOk, false);
  });
});
