import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { getPokemonDexMeta } from '@shared/pokemonDexData';
import {
  buildAgentAvatarIndex,
  buildMentionCandidates,
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
  GroupChatChannelSidebar,
  GroupChatMembersSidebar,
  GroupChatMentionMenu,
  GroupChatMessageCard,
  POKEMON_EASTER_EGG_TITLES,
  PokemonAvatarPickerModal,
} from '@/modules/group-chat';
import { GroupChatHeader } from '@/modules/group-chat/GroupChatHeader';
import type { GroupChannelSummary, GroupMemberRecord, GroupMessage } from '@/shared/types';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({ nodes: [] }),
}));

afterEach(() => {
  cleanup();
});

test('POKEMON_EASTER_EGG_TITLES and getPokemonEasterEggTitle cover all 31 legendaries/memes and return null for ordinary Pokémon', () => {
  assert.equal(Object.keys(POKEMON_EASTER_EGG_TITLES).length, 31);

  // Legendaries / Mythicals
  assert.equal(getPokemonEasterEggTitle(493), '创世神');
  assert.equal(getPokemonEasterEggTitle(483), '时间神');
  assert.equal(getPokemonEasterEggTitle(484), '空间神');
  assert.equal(getPokemonEasterEggTitle(487), '冥王龙');
  assert.equal(getPokemonEasterEggTitle(384), '天空之龙');
  assert.equal(getPokemonEasterEggTitle(383), '不会飞');
  assert.equal(getPokemonEasterEggTitle(382), '胖头鱼');
  assert.equal(getPokemonEasterEggTitle(150), '初代战神');
  assert.equal(getPokemonEasterEggTitle(151), '万灵之祖');
  assert.equal(getPokemonEasterEggTitle(249), '海神');
  assert.equal(getPokemonEasterEggTitle(250), '虹色之翼');
  assert.equal(getPokemonEasterEggTitle(491), '噩梦神');
  assert.equal(getPokemonEasterEggTitle(888), '剑之王');
  assert.equal(getPokemonEasterEggTitle(385), '许愿星');
  assert.equal(getPokemonEasterEggTitle(386), '外星人');

  // Popular / Memes
  assert.equal(getPokemonEasterEggTitle(25), '皮神');
  assert.equal(getPokemonEasterEggTitle(6), '老喷');
  assert.equal(getPokemonEasterEggTitle(54), '头痛大师');
  assert.equal(getPokemonEasterEggTitle(79), '反射弧三秒');
  assert.equal(getPokemonEasterEggTitle(94), '笑面影王');
  assert.equal(getPokemonEasterEggTitle(129), '水溅跃大师');
  assert.equal(getPokemonEasterEggTitle(132), '万能替身');
  assert.equal(getPokemonEasterEggTitle(143), '躺平之王');
  assert.equal(getPokemonEasterEggTitle(202), '反拳之神');
  assert.equal(getPokemonEasterEggTitle(399), '秘传工具人');
  assert.equal(getPokemonEasterEggTitle(445), '地龙');
  assert.equal(getPokemonEasterEggTitle(448), '波导勇者');
  assert.equal(getPokemonEasterEggTitle(658), '蛙神');
  assert.equal(getPokemonEasterEggTitle(727), '宇宙第一虎');
  assert.equal(getPokemonEasterEggTitle(778), '画皮小可爱');
  assert.equal(getPokemonEasterEggTitle(987), '环境之神');

  // Ordinary Pokémon & invalid inputs return null
  assert.equal(getPokemonEasterEggTitle(1), null);
  assert.equal(getPokemonEasterEggTitle(7), null);
  assert.equal(getPokemonEasterEggTitle(null), null);
  assert.equal(getPokemonEasterEggTitle(undefined), null);
  assert.equal(getPokemonEasterEggTitle(0), null);
});

test('custom non-493 _friday avatar (#483 Dialga) renders #483 + 时间神 without forcing #493 or 群主 across message card, members sidebar, mention menu, and DM picker', () => {
  // 1. Direct helper respects explicitPokemonId for `_friday`.
  const dialga = getPokemonAvatarForTask('_friday', 'node-win', '星期五', 'win-sess', 483);
  assert.equal(dialga.id, 483);
  assert.equal(dialga.name, '帝牙卢卡');

  const agentIndex = buildAgentAvatarIndex([
    {
      id: 'friday-mac',
      nodeId: 'local',
      nodeName: 'Dev MacBook',
      name: '星期五 · high',
      isCoordinator: true,
      sessionId: 'mac-sess',
      avatarPokemonId: 493,
      alive: true,
    },
    {
      id: 'friday-win',
      nodeId: 'node-win',
      nodeName: 'DESKTOP-WIN',
      name: '星期五',
      isCoordinator: true,
      sessionId: 'win-sess',
      avatarPokemonId: 483,
      alive: true,
    },
    {
      id: 'friday-linux',
      nodeId: 'node-linux',
      nodeName: 'gpu-linux',
      name: '星期五',
      isCoordinator: true,
      sessionId: 'linux-sess',
      avatarPokemonId: 1,
      alive: true,
    },
    {
      id: 'eng-snorlax',
      nodeId: 'local',
      nodeName: 'Dev MacBook',
      name: '卡比工程',
      isCoordinator: false,
      sessionId: 'snorlax-sess',
      avatarPokemonId: 143,
      alive: true,
    },
    {
      id: 'eng-squirtle',
      nodeId: 'local',
      nodeName: 'Dev MacBook',
      name: '普通工程',
      isCoordinator: false,
      sessionId: 'squirtle-sess',
      avatarPokemonId: 7,
      alive: true,
    },
  ]);

  const members: GroupMemberRecord[] = [
    {
      memberId: 'local:_friday:mac-sess',
      agentId: 'friday-mac',
      nodeId: 'local',
      nodeName: 'Dev MacBook',
      taskId: '_friday',
      taskTitle: '星期五',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'mac-sess',
      provider: 'agy',
      sessionLabel: 'high',
      role: 'owner',
      mentionHandle: '@星期五 · high',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    },
    {
      memberId: 'node-win:_friday:win-sess',
      agentId: 'friday-win',
      nodeId: 'node-win',
      nodeName: 'DESKTOP-WIN',
      taskId: '_friday',
      taskTitle: '星期五',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'win-sess',
      provider: 'codex',
      sessionLabel: null,
      role: 'owner',
      mentionHandle: '@星期五',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    },
    {
      memberId: 'node-linux:_friday:linux-sess',
      agentId: 'friday-linux',
      nodeId: 'node-linux',
      nodeName: 'gpu-linux',
      taskId: '_friday',
      taskTitle: '星期五',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'linux-sess',
      provider: 'claude',
      sessionLabel: null,
      role: 'owner',
      mentionHandle: '@星期五',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    },
    {
      memberId: 'local:proj-a:snorlax-sess',
      agentId: 'eng-snorlax',
      nodeId: 'local',
      nodeName: 'Dev MacBook',
      taskId: 'proj-a',
      taskTitle: '项目 A',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'snorlax-sess',
      provider: 'claude',
      sessionLabel: '卡比工程',
      role: 'member',
      mentionHandle: '@卡比工程',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    },
    {
      memberId: 'local:proj-a:squirtle-sess',
      agentId: 'eng-squirtle',
      nodeId: 'local',
      nodeName: 'Dev MacBook',
      taskId: 'proj-a',
      taskTitle: '项目 A',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'squirtle-sess',
      provider: 'claude',
      sessionLabel: '普通工程',
      role: 'member',
      mentionHandle: '@普通工程',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    },
  ];

  const mainChannel: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const baseMessage = {
    channelId: 'group',
    provider: null,
    kind: 'chat' as const,
    background: null,
    conclusion: null,
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-09T00:05:00.000Z',
  };

  const winFridayMsg: GroupMessage = {
    ...baseMessage,
    sortKey: '0000000000901:0000:msg-901',
    msgUid: 'u-901',
    senderType: 'owner',
    senderName: '星期五',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    taskId: '_friday',
    taskTitle: '星期五',
    sessionId: 'win-sess',
    content: 'Win 总管就绪',
  };
  const linuxFridayMsg: GroupMessage = {
    ...baseMessage,
    sortKey: '0000000000902:0000:msg-902',
    msgUid: 'u-902',
    senderType: 'owner',
    senderName: '星期五',
    nodeId: 'node-linux',
    nodeName: 'gpu-linux',
    taskId: '_friday',
    taskTitle: '星期五',
    sessionId: 'linux-sess',
    content: 'Linux 总管就绪',
  };
  const snorlaxMsg: GroupMessage = {
    ...baseMessage,
    sortKey: '0000000000903:0000:msg-903',
    msgUid: 'u-903',
    senderType: 'member',
    senderName: '卡比工程',
    nodeId: 'local',
    nodeName: 'Dev MacBook',
    taskId: 'proj-a',
    taskTitle: '项目 A',
    sessionId: 'snorlax-sess',
    content: '先睡一会再写',
  };
  const squirtleMsg: GroupMessage = {
    ...baseMessage,
    sortKey: '0000000000904:0000:msg-904',
    msgUid: 'u-904',
    senderType: 'member',
    senderName: '普通工程',
    nodeId: 'local',
    nodeName: 'Dev MacBook',
    taskId: 'proj-a',
    taskTitle: '项目 A',
    sessionId: 'squirtle-sess',
    content: '正常干活中',
  };
  const bossMsg: GroupMessage = {
    ...baseMessage,
    sortKey: '0000000000905:0000:msg-905',
    msgUid: 'u-905',
    senderType: 'user',
    senderName: '老板',
    nodeId: 'local',
    nodeName: 'Dev MacBook',
    taskId: null,
    taskTitle: null,
    sessionId: null,
    content: '辛苦大家',
  };

  const mentionCandidates = buildMentionCandidates({
    activeChannel: mainChannel,
    members,
    unassignedTasks: [],
    agentAvatarIndex: agentIndex,
  });

  render(
    <>
      <GroupChatMessageCard message={winFridayMsg} agentAvatarIndex={agentIndex} onOpenArtifact={() => undefined} />
      <GroupChatMessageCard message={linuxFridayMsg} agentAvatarIndex={agentIndex} onOpenArtifact={() => undefined} />
      <GroupChatMessageCard message={snorlaxMsg} agentAvatarIndex={agentIndex} onOpenArtifact={() => undefined} />
      <GroupChatMessageCard message={squirtleMsg} agentAvatarIndex={agentIndex} onOpenArtifact={() => undefined} />
      <GroupChatMessageCard message={bossMsg} agentAvatarIndex={agentIndex} onOpenArtifact={() => undefined} />
      <GroupChatMembersSidebar
        activeChannel={mainChannel}
        members={members}
        unassignedTasks={[]}
        nodes={[]}
        agentAvatarIndex={agentIndex}
        isLoading={false}
        onStartDm={async () => null}
        onFocusTask={() => undefined}
      />
      <GroupChatMentionMenu
        candidates={mentionCandidates}
        highlightedIndex={0}
        onHighlight={() => undefined}
        onSelect={() => undefined}
      />
      <GroupChatChannelSidebar
        channels={[mainChannel]}
        activeChannelId="group"
        members={members}
        unassignedTasks={[]}
        agentAvatarIndex={agentIndex}
        onlineMemberCount={5}
        onSelectChannel={() => undefined}
        onStartDm={async () => null}
      />
    </>,
  );

  // Zero legacy "群主" labels anywhere!
  assert.equal(screen.queryByText('群主'), null);

  // Message cards (v3.4.0 minimal stream): preserve exact Pokémon avatar IDs while decluttering easter-egg pills from message bubbles.
  const winCard = screen.getByTestId('group-message-u-901');
  assert.equal(winCard.querySelector('[data-avatar-kind="pokemon"]')?.getAttribute('data-pokemon-id'), '483');
  assert.equal(Boolean(screen.queryByTestId('pokemon-easter-egg-badge-u-901')), false);

  const linuxCard = screen.getByTestId('group-message-u-902');
  assert.equal(linuxCard.querySelector('[data-avatar-kind="pokemon"]')?.getAttribute('data-pokemon-id'), '1');
  assert.equal(Boolean(screen.queryByTestId('pokemon-easter-egg-badge-u-902')), false);

  assert.equal(Boolean(screen.queryByTestId('pokemon-easter-egg-badge-u-903')), false);
  assert.equal(Boolean(screen.queryByTestId('pokemon-easter-egg-badge-u-904')), false);
  assert.equal(Boolean(screen.queryByTestId('pokemon-easter-egg-badge-u-905')), false);

  // Members sidebar (C14): renders golden Pokémon Easter-egg titles by Pokédex ID (#483 时间神, #143 躺平之王) while omitting ordinary Pokémon (#1, #7).
  const winMemberRow = screen.getByTestId('chat-member-row-node-win-_friday-win-sess');
  assert.equal(winMemberRow.querySelector('[data-avatar-kind="pokemon"]')?.getAttribute('data-pokemon-id'), '483');
  assert.equal(screen.getByTestId('member-easter-egg-badge-node-win-_friday-win-sess').textContent, '时间神');
  assert.equal(screen.queryByTestId('member-easter-egg-badge-node-linux-_friday-linux-sess'), null);
  assert.equal(screen.getByTestId('member-easter-egg-badge-local-proj-a-snorlax-sess').textContent, '躺平之王');
  assert.equal(screen.queryByTestId('member-easter-egg-badge-local-proj-a-squirtle-sess'), null);

  // Mention menu (L2 GBA menu): keeps easter-egg searchability on candidate metadata while decluttering pills from rows.
  const mentionMenu = screen.getByTestId('group-chat-mention-menu');
  assert.ok(mentionMenu.className.includes('friday-gba-menu'));
  assert.equal(within(mentionMenu).queryByTestId('mention-option-easter-egg-node-win:_friday:win-sess'), null);
  assert.equal(within(mentionMenu).queryByTestId('mention-option-easter-egg-local:_friday:mac-sess'), null);
  assert.equal(within(mentionMenu).queryByTestId('mention-option-easter-egg-local:proj-a:snorlax-sess'), null);

  // New DM picker (unified GBA Dialog): zero 群主 and zero easter-egg pill noise.
  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const dmPopover = screen.getByTestId('chat-new-dm-popover');
  assert.equal(within(dmPopover).queryByText('群主'), null);
  assert.equal(within(dmPopover).queryByTestId('chat-dm-candidate-easter-egg-node-win:_friday:win-sess'), null);
  assert.equal(within(dmPopover).queryByTestId('chat-dm-candidate-easter-egg-local:_friday:mac-sess'), null);
  assert.equal(within(dmPopover).queryByTestId('chat-dm-candidate-easter-egg-local:proj-a:snorlax-sess'), null);
});

test('C14: GroupChatMembersSidebar renders golden Easter-egg titles by avatarPokemonId on both global and project group name rows while preserving Lv and truncation', () => {
  const c14AgentIndex = buildAgentAvatarIndex([
    {
      id: 'arceus-agent',
      nodeId: 'local',
      nodeName: 'MacBook',
      name: '超长名字测试阿尔宙斯一号员工',
      isCoordinator: true,
      sessionId: 'sess-493',
      avatarPokemonId: 493,
      level: 42,
      alive: true,
    },
    {
      id: 'mew-agent',
      nodeId: 'local',
      nodeName: 'MacBook',
      name: '验收官',
      isCoordinator: false,
      sessionId: 'sess-151',
      avatarPokemonId: 151,
      level: 18,
      alive: true,
    },
    {
      id: 'deoxys-agent',
      nodeId: 'local',
      nodeName: 'MacBook',
      name: '异形测试员',
      isCoordinator: false,
      sessionId: 'sess-386',
      avatarPokemonId: 386,
      level: 100,
      isMaxLevel: true,
      alive: true,
    },
    {
      id: 'ordinary-agent',
      nodeId: 'local',
      nodeName: 'MacBook',
      name: '普通杰尼龟',
      isCoordinator: false,
      sessionId: 'sess-7',
      avatarPokemonId: 7,
      level: 5,
      alive: true,
    },
  ]);

  const c14Members: GroupMemberRecord[] = [
    {
      memberId: 'local:_friday:sess-493',
      agentId: 'arceus-agent',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: '_friday',
      taskTitle: '星期五',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'sess-493',
      provider: 'claude',
      sessionLabel: 'arceus',
      role: 'owner',
      mentionHandle: '@超长名字测试阿尔宙斯一号员工',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    },
    {
      memberId: 'local:proj-c14:sess-151',
      agentId: 'mew-agent',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'proj-c14',
      taskTitle: 'C14',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'sess-151',
      provider: 'codex',
      sessionLabel: 'mew',
      role: 'member',
      mentionHandle: '@验收官',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    },
    {
      memberId: 'local:proj-c14:sess-386',
      agentId: 'deoxys-agent',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'proj-c14',
      taskTitle: 'C14',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'sess-386',
      provider: 'codex',
      sessionLabel: 'deoxys',
      role: 'member',
      mentionHandle: '@异形测试员',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    },
    {
      memberId: 'local:proj-c14:sess-7',
      agentId: 'ordinary-agent',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'proj-c14',
      taskTitle: 'C14',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'sess-7',
      provider: 'agy',
      sessionLabel: 'squirtle',
      role: 'member',
      mentionHandle: '@普通杰尼龟',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    },
  ];

  const globalChannel: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const projectChannel: GroupChannelSummary = {
    id: 'project:c14',
    kind: 'group',
    title: 'C14 项目群',
    projectNodeId: 'local',
    projectId: 'proj-c14',
    participants: [
      { key: 'agent:local:arceus-agent', kind: 'owner', nodeId: 'local', agentId: 'arceus-agent', taskId: '_friday', sessionId: 'sess-493', memberRole: 'pm', label: '超长名字测试阿尔宙斯一号员工', avatarPokemonId: 493 },
      { key: 'agent:local:mew-agent', kind: 'task', nodeId: 'local', agentId: 'mew-agent', taskId: 'proj-c14', sessionId: 'sess-151', label: '验收官', avatarPokemonId: 151 },
      { key: 'agent:local:deoxys-agent', kind: 'task', nodeId: 'local', agentId: 'deoxys-agent', taskId: 'proj-c14', sessionId: 'sess-386', label: '异形测试员', avatarPokemonId: 386 },
      { key: 'agent:local:ordinary-agent', kind: 'task', nodeId: 'local', agentId: 'ordinary-agent', taskId: 'proj-c14', sessionId: 'sess-7', label: '普通杰尼龟', avatarPokemonId: 7 },
    ],
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const assertGoldRowBadges = () => {
    const arceusBadge = screen.getByTestId('member-easter-egg-badge-local-_friday-sess-493');
    assert.equal(arceusBadge.textContent, '创世神');
    assert.ok(arceusBadge.className.includes('text-[var(--gba-gold-text,#975800)]'));
    assert.ok(arceusBadge.className.includes('shrink-0'));
    const arceusLv = screen.getByTestId('member-level-badge-local-_friday-sess-493');
    assert.equal(arceusLv.textContent, 'Lv.42');
    assert.ok(arceusLv.className.includes('shrink-0'));
    const longNameEl = screen.getByText('超长名字测试阿尔宙斯一号员工');
    assert.ok(longNameEl.className.includes('truncate'));

    const mewBadge = screen.getByTestId('member-easter-egg-badge-local-proj-c14-sess-151');
    assert.equal(mewBadge.textContent, '万灵之祖');
    assert.ok(mewBadge.className.includes('text-[var(--gba-gold-text,#975800)]'));

    const deoxysBadge = screen.getByTestId('member-easter-egg-badge-local-proj-c14-sess-386');
    assert.equal(deoxysBadge.textContent, '外星人');
    assert.equal(screen.getByTestId('member-level-badge-local-proj-c14-sess-386').textContent, 'Lv.100');

    // Ordinary Pokémon (#7) renders no Easter-egg badge.
    assert.equal(screen.queryByTestId('member-easter-egg-badge-local-proj-c14-sess-7'), null);
  };

  // 1. Global group sidebar
  const { rerender } = render(
    <GroupChatMembersSidebar
      activeChannel={globalChannel}
      members={c14Members}
      unassignedTasks={[]}
      nodes={[]}
      agentAvatarIndex={c14AgentIndex}
      isLoading={false}
      onStartDm={async () => null}
      onFocusTask={() => undefined}
    />,
  );
  assertGoldRowBadges();

  // 2. Project group sidebar
  rerender(
    <GroupChatMembersSidebar
      activeChannel={projectChannel}
      members={c14Members}
      unassignedTasks={[]}
      nodes={[]}
      agentAvatarIndex={c14AgentIndex}
      isLoading={false}
      onStartDm={async () => null}
      onFocusTask={() => undefined}
    />,
  );
  assertGoldRowBadges();
});

test('PokemonAvatarPickerModal exposes #493 Arceus and all legendaries for search (including by Easter-egg title) and selection', () => {
  const onSelectPokemon = vi.fn();
  const onClose = vi.fn();
  render(
    <PokemonAvatarPickerModal
      open
      mode="pokemon-only"
      onSelectPokemon={onSelectPokemon}
      onClose={onClose}
    />,
  );

  const searchInput = screen.getByTestId('pokemon-picker-search');

  // Search Arceus (#493) by Chinese name / Easter-egg title and select it.
  fireEvent.change(searchInput, { target: { value: '阿尔宙斯' } });
  const arceusItem = screen.getByTestId('pokemon-picker-item-493');
  assert.equal(within(arceusItem).getByTestId('pokemon-picker-easter-egg-493').textContent, '创世神');
  fireEvent.click(arceusItem);
  assert.equal(onSelectPokemon.mock.calls[0]?.[0], 493);

  // Search Dialga (#483) by Easter-egg title "时间神".
  fireEvent.change(searchInput, { target: { value: '时间神' } });
  const dialgaItem = screen.getByTestId('pokemon-picker-item-483');
  assert.equal(within(dialgaItem).getByTestId('pokemon-picker-easter-egg-483').textContent, '时间神');
});

test('PokemonAvatarPickerModal project mode renders 默认 · 成员宫格 button, highlights when empty, and emits "" on click', async () => {
  const onSelectProjectAvatar = vi.fn();
  const onClose = vi.fn();

  // 1. Empty currentProjectAvatar highlights default member collage as selected.
  const { rerender } = render(
    <PokemonAvatarPickerModal
      open
      mode="project"
      currentProjectAvatar={null}
      projectSeed="group"
      onSelectProjectAvatar={onSelectProjectAvatar}
      onClose={onClose}
    />,
  );

  const defaultBtn = screen.getByTestId('pokemon-picker-default-collage');
  assert.ok(defaultBtn.textContent?.includes('默认 · 成员宫格'));
  assert.equal(defaultBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(screen.getByTestId('pokemon-picker-badge-boulder').getAttribute('aria-pressed'), 'false');

  // 2. Custom avatar clears default highlight; clicking the button resets via onSelectProjectAvatar('').
  rerender(
    <PokemonAvatarPickerModal
      open
      mode="project"
      currentProjectAvatar="badge:boulder"
      projectSeed="group"
      onSelectProjectAvatar={onSelectProjectAvatar}
      onClose={onClose}
    />,
  );

  assert.equal(screen.getByTestId('pokemon-picker-default-collage').getAttribute('aria-pressed'), 'false');
  assert.equal(screen.getByTestId('pokemon-picker-badge-boulder').getAttribute('aria-pressed'), 'true');

  fireEvent.click(screen.getByTestId('pokemon-picker-default-collage'));
  await Promise.resolve();
  assert.deepEqual(onSelectProjectAvatar.mock.calls, [['']]);
  assert.equal(onClose.mock.calls.length, 1);

  // 3. pokemon-only mode does NOT render the default member collage button.
  rerender(
    <PokemonAvatarPickerModal
      open
      mode="pokemon-only"
      onSelectPokemon={vi.fn()}
      onClose={onClose}
    />,
  );
  assert.equal(screen.queryByTestId('pokemon-picker-default-collage'), null);
});

test('GroupChatHeader allows clicking the header avatar on both main group ("group") and project groups, but not on DMs', () => {
  const onOpenProjectAvatarPicker = vi.fn();
  const baseProps = {
    headerSubtitle: '3 人在线',
    members: [],
    nodes: [],
    agentAvatarIndex: buildAgentAvatarIndex([]),
    busyChannelByMember: new Map<string, string>(),
    agentParticipants: [],
    isArchivedProjectGroup: false,
    isTransparentAgentDm: false,
    isActiveDmPinned: false,
    membersSidebarOpen: true,
    mobileChannelsOpen: false,
    connectionStatus: 'connected' as const,
    projectGroupTarget: null,
    primaryDmTarget: null,
    dmPersonalContext: null,
    isDmPersonalDirActive: false,
    onToggleMobileChannels: vi.fn(),
    onOpenProjectAvatarPicker,
    onRefreshMembersAndChannels: vi.fn(),
    onToggleRepoDrawer: vi.fn(),
    onOpenTaskFile: vi.fn(),
    onToggleMembersSidebar: vi.fn(),
    onToggleChannelPin: vi.fn(),
    onOpenMessageTerminal: vi.fn(),
  };

  const mainGroupChannel: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '总工作群',
    participants: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  // 1. Main group channel ("group") renders clickable avatar trigger.
  const { rerender } = render(
    <GroupChatHeader
      {...baseProps}
      activeChannel={mainGroupChannel}
      activeChannelId="group"
      channelDisplay={{
        title: '总工作群',
        badge: null,
        avatarMode: 'group',
        primaryAgent: null,
        secondaryAgent: null,
        focusAgent: null,
      }}
      isProjectGroup={false}
      isGroupChannel
    />,
  );

  fireEvent.click(screen.getByTestId('project-group-avatar-trigger'));
  assert.equal(onOpenProjectAvatarPicker.mock.calls.length, 1);

  // 2. Project group channel also renders clickable avatar trigger.
  const projectChannel: GroupChannelSummary = {
    id: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
    kind: 'group',
    title: '项目群',
    projectNodeId: 'local',
    projectId: 'task-management',
    participants: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };
  rerender(
    <GroupChatHeader
      {...baseProps}
      activeChannel={projectChannel}
      activeChannelId={projectChannel.id}
      channelDisplay={{
        title: '项目群',
        badge: null,
        avatarMode: 'group',
        primaryAgent: null,
        secondaryAgent: null,
        focusAgent: null,
      }}
      isProjectGroup
      isGroupChannel
    />,
  );

  fireEvent.click(screen.getByTestId('project-group-avatar-trigger'));
  assert.equal(onOpenProjectAvatarPicker.mock.calls.length, 2);

  // 3. DM channel does NOT render clickable group avatar trigger.
  const dmChannel: GroupChannelSummary = {
    id: 'dm:local:task-1',
    kind: 'dm',
    title: '单聊',
    participants: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };
  rerender(
    <GroupChatHeader
      {...baseProps}
      activeChannel={dmChannel}
      activeChannelId={dmChannel.id}
      channelDisplay={{
        title: '单聊',
        badge: null,
        avatarMode: 'single',
        primaryAgent: null,
        secondaryAgent: null,
        focusAgent: null,
      }}
      isProjectGroup={false}
      isGroupChannel={false}
    />,
  );

  assert.equal(screen.queryByTestId('project-group-avatar-trigger'), null);
});

test('PokemonAvatarPickerModal pokemon-only mode searches by official type/genus, enriches card title, and updates dex preview bar on hover/focus without affecting project mode', () => {
  const arceusMeta = getPokemonDexMeta(493);
  const charmanderMeta = getPokemonDexMeta(4);
  const mewtwoMeta = getPokemonDexMeta(150);
  assert.ok(arceusMeta);
  assert.ok(charmanderMeta);
  assert.ok(mewtwoMeta);

  const { rerender } = render(
    <PokemonAvatarPickerModal
      open
      mode="pokemon-only"
      currentPokemonId={493}
      onSelectPokemon={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  // 1. Default preview bar shows currently selected partner (#493 阿尔宙斯).
  const preview = screen.getByTestId('pokemon-picker-dex-preview');
  assert.ok(preview.textContent?.includes('阿尔宙斯'));
  assert.ok(preview.textContent?.includes(arceusMeta.genus));
  assert.ok(preview.textContent?.includes(arceusMeta.types[0]!));
  assert.ok(preview.textContent?.includes(arceusMeta.abilities[0]!));
  assert.ok(preview.textContent?.includes(arceusMeta.flavorText));

  // 2. Card title includes genus, types, and flavorText; hover & focus update preview bar.
  const charmanderCard = screen.getByTestId('pokemon-picker-item-4');
  const cardTitle = charmanderCard.getAttribute('title') ?? '';
  assert.ok(cardTitle.includes(charmanderMeta.genus));
  assert.ok(cardTitle.includes(charmanderMeta.types[0]!));
  assert.ok(cardTitle.includes(charmanderMeta.flavorText));

  fireEvent.mouseEnter(charmanderCard);
  assert.ok(preview.textContent?.includes('小火龙'));
  assert.ok(preview.textContent?.includes(charmanderMeta.genus));
  assert.ok(preview.textContent?.includes(charmanderMeta.flavorText));

  // Mouse leaving grid restores default selected partner (#493).
  fireEvent.mouseLeave(screen.getByTestId('pokemon-picker-grid'));
  assert.ok(preview.textContent?.includes('阿尔宙斯'));

  // 3. Search by official type ("超能力") matches #150 超梦 and keyboard focus updates preview.
  const searchInput = screen.getByTestId('pokemon-picker-search');
  fireEvent.change(searchInput, { target: { value: '超能力' } });
  const mewtwoCard = screen.getByTestId('pokemon-picker-item-150');
  fireEvent.focus(mewtwoCard);
  assert.ok(preview.textContent?.includes('超梦'));
  assert.ok(preview.textContent?.includes(mewtwoMeta.genus));
  assert.ok(preview.textContent?.includes('超能力'));
  assert.ok(preview.textContent?.includes(mewtwoMeta.flavorText));

  // 4. Search by official genus ("创造宝可梦") matches #493 阿尔宙斯.
  fireEvent.change(searchInput, { target: { value: '创造宝可梦' } });
  assert.ok(screen.getByTestId('pokemon-picker-item-493'));

  // 5. Project mode stays clean and never renders the Pokémon dex preview bar.
  rerender(
    <PokemonAvatarPickerModal
      open
      mode="project"
      currentProjectAvatar="ball:master"
      onSelectProjectAvatar={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  assert.equal(screen.queryByTestId('pokemon-picker-dex-preview'), null);
});
