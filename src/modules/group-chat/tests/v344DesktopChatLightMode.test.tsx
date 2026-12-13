import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
      { id: 'node-offline', name: 'Win工作机', displayName: 'Win工作机', platform: 'win32', status: 'offline', isLocal: false },
    ],
    activeNodeId: 'local',
    activeNode: { id: 'local', name: 'MacBook', displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
  }),
}));

import { EMPTY_AGENT_AVATAR_INDEX } from '@/modules/group-chat/agentAvatarIndex';
import { PokemonAvatar } from '@/modules/group-chat/GroupChatAvatar';
import { GroupChatComposer } from '@/modules/group-chat/GroupChatComposer';
import { GroupChatMessageCard } from '@/modules/group-chat/GroupChatMessageCard';
import { PokemonAvatarPickerModal } from '@/modules/group-chat/PokemonAvatarPickerModal';
import type { GroupChannelSummary, GroupMemberRecord, GroupMessage } from '@/shared/types';

function makeMsg(overrides: Partial<GroupMessage> & { msgUid: string }): GroupMessage {
  return {
    sortKey: '1',
    channelId: 'project:p1',
    senderType: 'member',
    senderName: '工程 1 号',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    sessionId: 'sess-1',
    provider: 'claude',
    kind: 'chat',
    content: '默认消息内容',
    background: null,
    conclusion: null,
    mentions: [],
    artifacts: [],
    needsUserAttention: false,
    createdAt: '2026-04-13T09:50:00.000Z',
    ...overrides,
  };
}

describe('FRIDAY v3.4.4 Track 2 — Desktop Chat Light-Mode Semantic Tokens', () => {
  afterEach(() => {
    cleanup();
  });

  test('self bubble uses --surface-self-bubble with white-pill inline @mention; partner bubble uses --surface-peer-bubble + hairline with sky-pill @mention; @all uses --gba-gold-text', () => {
    const member: GroupMemberRecord = {
      memberId: 'agent:local:eng-1',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      taskStatus: 'in_progress',
      repos: ['friday'],
      sessionId: 'sess-1',
      sessionLabel: '工程 1 号',
      provider: 'claude',
      role: 'member',
      mentionHandle: '工程 1 号',
      state: 'idle',
      alive: true,
      busy: false,
      lastMessageAt: null,
      messageCount: 0,
      agentId: 'eng-1',
    };
    const mentionContext = {
      members: [member],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
    };

    const userMsg = makeMsg({
      msgUid: 'u-light-1',
      senderType: 'user',
      senderName: '黄皮耗子',
      content: '请 @{agent:local:eng-1} 和 @{all} 看一下',
      mentions: ['agent:local:eng-1', 'all'],
    });

    const peerMsg = makeMsg({
      msgUid: 'p-light-1',
      senderType: 'member',
      senderName: '工程 1 号',
      content: '收到 @{user:global}，马上处理',
      mentions: ['user:global'],
    });

    const systemMsg = makeMsg({
      msgUid: 's-light-1',
      senderType: 'system',
      senderName: '系统',
      kind: 'chat',
      content: '工程 2 号 加入了频道',
    });

    const alertMsg = makeMsg({
      msgUid: 's-alert-1',
      senderType: 'system',
      senderName: '系统',
      kind: 'chat',
      needsUserAttention: true,
      content: '远端节点断连，请检查网络',
    });

    render(
      <div>
        <GroupChatMessageCard message={userMsg} mentionContext={mentionContext} onOpenArtifact={vi.fn()} />
        <GroupChatMessageCard message={peerMsg} mentionContext={mentionContext} onOpenArtifact={vi.fn()} />
        <GroupChatMessageCard message={systemMsg} mentionContext={mentionContext} onOpenArtifact={vi.fn()} />
        <GroupChatMessageCard message={alertMsg} mentionContext={mentionContext} onOpenArtifact={vi.fn()} />
      </div>,
    );

    // 1. Self bubble uses --surface-self-bubble + inline @mention is white pill (#FFFFFF + #2055AC).
    const selfBubble = screen.getByTestId('group-message-bubble-u-light-1');
    expect(selfBubble.className).toContain('bg-[var(--surface-self-bubble)]');
    const memberMentionInSelf = selfBubble.querySelector('[data-mention-id="agent:local:eng-1"]');
    const allMentionInSelf = selfBubble.querySelector('[data-mention-id="all"]');
    expect(memberMentionInSelf?.className).toContain('bg-white');
    expect(memberMentionInSelf?.className).toContain('text-[#2055AC]');
    expect(allMentionInSelf?.className).toContain('bg-[#FFF4D8]');
    expect(allMentionInSelf?.className).toContain('text-[var(--gba-gold-text,#975800)]');

    // 2. Partner bubble uses --surface-peer-bubble + hairline border + sky-pill mention.
    const peerBubble = screen.getByTestId('group-message-bubble-p-light-1');
    expect(peerBubble.className).toContain('bg-[var(--surface-peer-bubble,var(--surface-bubble))]');
    expect(peerBubble.className).toContain('border-[var(--surface-hairline)]');
    const mentionInPeer = peerBubble.querySelector('[data-mention-id="user:global"]');
    expect(mentionInPeer?.className).toContain('bg-[#DFEDFF]');
    expect(mentionInPeer?.className).toContain('text-[#2055AC]');

    // 3. System compact pill is de-noised neutral; alert card uses crisp light-red surface.
    const sysCard = screen.getByTestId('group-message-s-light-1');
    expect(sysCard.innerHTML).toContain('bg-[#E9EFF7]');
    const alertBubble = screen.getByTestId('group-message-bubble-s-alert-1');
    expect(alertBubble.className).toContain('bg-[#FEF2F2]');
    expect(alertBubble.className).toContain('border-red-300');
  });

  test('GroupChatComposer disabled send button uses light #E8EEF6 bg and #6D7E94 text without dark dimming', () => {
    const activeChannel: GroupChannelSummary = {
      id: 'project:p1',
      kind: 'group',
      title: 'Agent 任务管理系统',
      participants: [],
      createdAt: '2026-04-13T00:00:00.000Z',
      updatedAt: '2026-04-13T00:00:00.000Z',
      unreadCount: 0,
      lastMessageSortKey: null,
      lastMessageAt: null,
      lastMessagePreview: null,
      lastSenderName: null,
    };

    render(
      <GroupChatComposer
        activeChannel={activeChannel}
        channelDisplay={{
          title: 'Agent 任务管理系统',
          badge: null,
          avatarMode: 'group',
          primaryAgent: null,
          secondaryAgent: null,
          focusAgent: null,
        }}
        members={[]}
        agentAvatarIndex={EMPTY_AGENT_AVATAR_INDEX}
        busyChannelByMember={new Map()}
        busyStatus={null}
        isTransparentAgentDm={false}
        errorBannerMessage={null}
        activeDraft={{ text: '', doc: null, mentions: [], pendingImages: [] }}
        editorSyncVersion={0}
        isReadOnly={false}
        canSendMessage={false}
        isSending={false}
        isDraggingImages={false}
        pendingImages={[]}
        allMentionCandidates={[]}
        visibleMentionCandidates={[]}
        mentionMenuOpen={false}
        safeMentionIndex={0}
        editorRef={{ current: null }}
        fileInputRef={{ current: null }}
        extractImageFiles={() => []}
        onDocChange={vi.fn()}
        onSuggestionStateChange={vi.fn()}
        onHighlightMention={vi.fn()}
        onSelectMention={vi.fn()}
        onFileInputChange={vi.fn()}
        onPasteImages={vi.fn()}
        onDropImages={vi.fn()}
        onComposerDragOver={vi.fn()}
        onComposerDragLeave={vi.fn()}
        onComposerDrop={vi.fn()}
        onPreviewPendingImage={vi.fn()}
        onRemovePendingImage={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    const sendBtn = screen.getByRole('button', { name: '发送消息' });
    expect((sendBtn as HTMLButtonElement).disabled).toBe(true);
    expect(sendBtn.className).toContain('bg-[#E8EEF6]');
    expect(sendBtn.className).toContain('text-[#6D7E94]');
  });

  test('PokemonAvatarPickerModal uses --surface-scrim backdrop standalone and suppresses nested double-scrim + traps Esc to top layer only', () => {
    // 1. Standalone modal keeps its own --surface-scrim backdrop.
    const onCloseStandalone = vi.fn();
    const { unmount } = render(
      <PokemonAvatarPickerModal
        open={true}
        mode="pokemon-only"
        currentPokemonId={493}
        onSelectPokemon={vi.fn(async () => {})}
        onClose={onCloseStandalone}
      />,
    );

    const dialog = screen.getByTestId('pokemon-avatar-picker-modal');
    expect(dialog.getAttribute('data-friday-scrim')).toBe('true');
    expect(dialog.getAttribute('data-nested-scrim')).toBe('false');
    expect(dialog.className).toContain('bg-[var(--surface-scrim,rgba(15,23,42,0.32))]');
    expect(dialog.className).not.toContain('bg-black/55');
    expect(dialog.innerHTML).toContain('bg-[var(--surface-card,var(--surface-sidebar))]');
    unmount();

    // 2. Nested on top of an existing modal / scrim (e.g. agent-create-modal): omits extra scrim & data-friday-scrim, and captures Escape so parent stays open!
    const parentEscapeSpy = vi.fn();
    const onParentKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') parentEscapeSpy();
    };
    window.addEventListener('keydown', onParentKeyDown);
    const onCloseNested = vi.fn();

    try {
      render(
        <div>
          <div data-testid="agent-create-modal" data-friday-scrim="true" role="dialog" aria-modal="true">
            新建人员
          </div>
          <PokemonAvatarPickerModal
            open={true}
            mode="pokemon-only"
            currentPokemonId={493}
            onSelectPokemon={vi.fn(async () => {})}
            onClose={onCloseNested}
          />
        </div>,
      );

      const nestedDialog = screen.getByTestId('pokemon-avatar-picker-modal');
      expect(nestedDialog.getAttribute('data-friday-scrim')).toBeNull();
      expect(nestedDialog.getAttribute('data-nested-scrim')).toBe('true');
      expect(nestedDialog.className).toContain('bg-transparent');
      expect(nestedDialog.className).not.toContain('bg-[var(--surface-scrim');

      // Pressing Esc closes ONLY the avatar picker, NOT the underlying agent-create-modal!
      const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      window.dispatchEvent(escEvent);
      expect(onCloseNested).toHaveBeenCalledTimes(1);
      expect(parentEscapeSpy).toHaveBeenCalledTimes(0);
    } finally {
      window.removeEventListener('keydown', onParentKeyDown);
    }
  });

  test('PokemonAvatar dimOffline=false keeps online-node standby sprite full-color while dimOffline=true desaturates offline-node sprite', () => {
    const { container } = render(
      <div>
        <PokemonAvatar taskId="t1" nodeId="local" label="待机" status="offline" dimOffline={false} />
        <PokemonAvatar taskId="t2" nodeId="node-offline" label="离线" status="offline" dimOffline={true} />
      </div>,
    );
    const avatars = container.querySelectorAll('[data-avatar-kind="pokemon"]');
    expect(avatars[0]?.className).not.toContain('grayscale');
    expect(avatars[0]?.className).not.toContain('opacity-60');
    expect(avatars[1]?.className).toContain('grayscale');
    expect(avatars[1]?.className).toContain('opacity-60');
  });
});
