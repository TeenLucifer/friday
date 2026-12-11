import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  buildAgentAvatarIndex,
  formatStructuredMentionPreview,
  GroupChatChannelSidebar,
  GroupChatMessageCard,
  parseProjectAvatar,
  PIXEL_BALL_OPTIONS,
  PIXEL_ITEM_OPTIONS,
  PIXEL_STONE_OPTIONS,
  PIXEL_TYPE_OPTIONS,
  PokemonAvatarPickerModal,
  ProjectAvatar,
} from '@/modules/group-chat';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, GroupMemberNodeStatus, GroupMessage } from '@/shared/types';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    onlineNodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    activeNodeId: 'local',
    setActiveNodeId: vi.fn(),
  }),
}));

beforeEach(() => {
  setCurrentSelfPeerId('local');
});

afterEach(() => {
  cleanup();
});

test('non-Pokémon pixel emblem library registers 22 Poké Balls, 14 Stones, 18 Types, and 12 Items with crispEdges 16x16 pixel SVGs', () => {
  assert.equal(PIXEL_BALL_OPTIONS.length, 22);
  assert.equal(PIXEL_STONE_OPTIONS.length, 14);
  assert.equal(PIXEL_TYPE_OPTIONS.length, 18);
  assert.equal(PIXEL_ITEM_OPTIONS.length, 12);

  const samples = [
    { value: 'ball:moon', kind: 'ball', expectedAvatarKind: 'project-ball', label: '月亮球' },
    { value: 'ball:beast', kind: 'ball', expectedAvatarKind: 'project-ball', label: '究极球' },
    { value: 'stone:fire', kind: 'stone', expectedAvatarKind: 'project-stone', label: '火之石' },
    { value: 'stone:keystone', kind: 'stone', expectedAvatarKind: 'project-stone', label: '超级钥石' },
    { value: 'stone:tera-orb', kind: 'stone', expectedAvatarKind: 'project-stone', label: '太晶珠' },
    { value: 'type:dragon', kind: 'type', expectedAvatarKind: 'project-type', label: '龙属性' },
    { value: 'type:fairy', kind: 'type', expectedAvatarKind: 'project-type', label: '妖精属性' },
    { value: 'item:rare-candy', kind: 'item', expectedAvatarKind: 'project-item', label: '神奇糖果' },
    { value: 'item:pokedex', kind: 'item', expectedAvatarKind: 'project-item', label: '宝可梦图鉴' },
    { value: 'item:sitrus-berry', kind: 'item', expectedAvatarKind: 'project-item', label: '文柚果' },
  ] as const;

  const { container } = render(
    <div>
      {samples.map((sample) => (
        <ProjectAvatar key={sample.value} avatar={sample.value} size="md" />
      ))}
    </div>,
  );

  for (const sample of samples) {
    const parsed = parseProjectAvatar(sample.value);
    assert.equal(parsed.kind, sample.kind);
    assert.equal(parsed.value, sample.value);
    assert.equal(parsed.label, sample.label);

    const el = container.querySelector(`[data-project-avatar="${sample.value}"]`);
    assert.ok(el, `Expected rendered element for ${sample.value}`);
    assert.equal(el.getAttribute('data-avatar-kind'), sample.expectedAvatarKind);
    const svg = el.querySelector('svg');
    assert.ok(svg, `Expected crisp SVG for ${sample.value}`);
    assert.equal(svg.getAttribute('viewBox'), '0 0 16 16');
    assert.equal(svg.getAttribute('shape-rendering'), 'crispEdges');
    // Strictly pure pixel geometry (no smooth <circle> or <ellipse> primitives).
    assert.equal(svg.querySelector('circle'), null);
    assert.equal(svg.querySelector('ellipse'), null);
  }
});

test('PokemonAvatarPickerModal in project mode removes Pokémon tab, auto-selects category tab, supports cross-category search, and keeps pokemon-only mode intact', async () => {
  const onSelectProjectAvatar = vi.fn<(avatar: string) => Promise<void>>(async () => {});
  const onClose = vi.fn();

  const { rerender } = render(
    <PokemonAvatarPickerModal
      open
      mode="project"
      currentProjectAvatar="stone:tera-orb"
      onSelectProjectAvatar={onSelectProjectAvatar}
      onClose={onClose}
    />,
  );

  const modal = screen.getByTestId('pokemon-avatar-picker-modal');
  // 1. No Pokémon grid, no random Pokémon button, no 1025 DEX badge in project mode.
  assert.equal(within(modal).queryByTestId('pokemon-picker-grid'), null);
  assert.equal(within(modal).queryByTestId('pokemon-picker-random'), null);
  assert.equal(within(modal).queryByText(/1025 DEX/), null);

  // 2. Auto-selected `stones` tab because currentProjectAvatar is `stone:tera-orb`.
  assert.equal(
    within(modal).getByTestId('project-picker-tab-stones').getAttribute('aria-selected'),
    'true',
  );
  assert.equal(
    within(modal).getByTestId('pokemon-picker-stone-tera-orb').getAttribute('aria-pressed'),
    'true',
  );

  // 3. Switch across all 5 non-Pokémon pixel categories and select an item (`item:rare-candy`).
  fireEvent.click(within(modal).getByTestId('project-picker-tab-balls'));
  assert.ok(within(modal).getByTestId('pokemon-picker-ball-love'));
  assert.ok(within(modal).getByTestId('pokemon-picker-ball-beast'));

  fireEvent.click(within(modal).getByTestId('project-picker-tab-types'));
  assert.ok(within(modal).getByTestId('pokemon-picker-type-dragon'));
  assert.ok(within(modal).getByTestId('pokemon-picker-type-fairy'));

  fireEvent.click(within(modal).getByTestId('project-picker-tab-items'));
  const rareCandyBtn = within(modal).getByTestId('pokemon-picker-item-emblem-rare-candy');
  fireEvent.click(rareCandyBtn);
  await waitFor(() => {
    assert.equal(onSelectProjectAvatar.mock.calls.length, 1);
    assert.equal(onSelectProjectAvatar.mock.calls[0]?.[0], 'item:rare-candy');
  });

  // 4. Cross-category search finds items across categories (e.g. '月亮球' -> ball:moon).
  const searchInput = within(modal).getByTestId('pokemon-picker-search');
  fireEvent.change(searchInput, { target: { value: '月亮球' } });
  const moonBallBtn = within(modal).getByTestId('pokemon-picker-ball-moon');
  fireEvent.click(moonBallBtn);
  await waitFor(() => {
    assert.equal(onSelectProjectAvatar.mock.calls.length, 2);
    assert.equal(onSelectProjectAvatar.mock.calls[1]?.[0], 'ball:moon');
  });

  // 5. Agent avatar selection (`mode="pokemon-only"`) still renders full 1,025 Pokédex + random button.
  fireEvent.change(searchInput, { target: { value: '' } });
  rerender(
    <PokemonAvatarPickerModal
      open
      mode="pokemon-only"
      currentPokemonId={493}
      onSelectPokemon={vi.fn()}
      onClose={onClose}
    />,
  );
  assert.ok(screen.getByTestId('pokemon-picker-grid'));
  assert.ok(screen.getByTestId('pokemon-picker-random'));
  assert.equal(screen.queryByTestId('project-picker-category-tabs'), null);
});

test('GroupChatMessageCard renders structured @{id} placeholders (including underscores) and upgrades historical @星期五 · high mentions live on rename without top-strip duplication', () => {
  const nodes: GroupMemberNodeStatus[] = [
    { nodeId: 'local', nodeName: 'MacBook', platform: 'darwin', reachable: true, isLocal: true },
    { nodeId: 'node-win', nodeName: 'Win工作机', platform: 'win32', reachable: true, isLocal: false },
  ];

  const initialIndex = buildAgentAvatarIndex([
    {
      id: 'friday-high',
      nodeId: 'local',
      name: '阿尔宙斯',
      role: '总控',
      avatarPokemonId: 493,
      sessionId: 'sess-friday-1',
    },
    {
      id: '_friday',
      nodeId: 'node-win',
      name: '骑拉帝纳',
      role: '总控',
      avatarPokemonId: 487,
      sessionId: 'sess-win-friday',
    },
    {
      id: 'task-management-c63819',
      nodeId: 'local',
      name: '工程 2 号',
      role: '开发工程师',
      avatarPokemonId: 859,
      sessionId: 'sess-eng-2',
    },
  ]);

  const structuredBodyMsg: GroupMessage = {
    sortKey: '0000000009501:0000:msg-9501',
    msgUid: 'uid-9501',
    channelId: 'group',
    senderType: 'user',
    senderName: '黄皮耗子',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: null,
    taskTitle: null,
    sessionId: null,
    provider: null,
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '请 @{agent:local:friday-high} 和 @{agent:node-win:_friday} 联调，代码 `@{agent:local:friday-high}` 不变',
    artifacts: [],
    mentions: ['agent:local:friday-high', 'agent:node-win:_friday'],
    needsUserAttention: false,
    createdAt: '2026-12-10T05:20:00.000Z',
  };

  const historicalRenamedMsg: GroupMessage = {
    ...structuredBodyMsg,
    sortKey: '0000000009502:0000:msg-9502',
    msgUid: 'uid-9502',
    senderType: 'member',
    senderName: '工程 2 号',
    taskId: 'task-management',
    agentId: 'task-management-c63819',
    sessionId: 'sess-eng-2',
    content: '@星期五 · high 已跑通全部单测，再请 @星期五 · high 总验收！',
    mentions: ['agent:local:friday-high'],
  };

  const { rerender } = render(
    <>
      <GroupChatMessageCard
        message={structuredBodyMsg}
        mentionContext={{ agentAvatarIndex: initialIndex, nodes }}
        onOpenArtifact={() => undefined}
      />
      <GroupChatMessageCard
        message={historicalRenamedMsg}
        mentionContext={{ agentAvatarIndex: initialIndex, nodes }}
        onOpenArtifact={() => undefined}
      />
    </>,
  );

  // 1. Structured `@{...}` renders live inline pills (including underscored `_friday`), skips inline code, and omits top strip!
  const card1 = screen.getByTestId('group-message-uid-9501');
  assert.equal(Boolean(within(card1).queryByTestId('group-message-mentions-uid-9501')), false);
  assert.ok(within(card1).getByTestId('group-message-inline-mention-agent:local:friday-high').textContent?.includes('@阿尔宙斯'));
  assert.ok(within(card1).getByTestId('group-message-inline-mention-agent:node-win:_friday').textContent?.includes('@骑拉帝纳'));
  assert.equal(card1.querySelector('code')?.textContent, '@{agent:local:friday-high}');
  assert.equal(Boolean(card1.querySelector('em')), false);

  // 2. Historical `@星期五 · high` body upgrades live to `@阿尔宙斯` pills, leaving zero stale `@星期五 · high` text and no top strip!
  const card2 = screen.getByTestId('group-message-uid-9502');
  assert.equal(Boolean(within(card2).queryByTestId('group-message-mentions-uid-9502')), false);
  assert.equal(card2.textContent?.includes('星期五 · high'), false);
  const inlinePills2 = card2.querySelectorAll('[data-testid="group-message-inline-mention-agent:local:friday-high"]');
  assert.equal(inlinePills2.length, 2);
  assert.ok(inlinePills2[0]?.textContent?.includes('@阿尔宙斯'));
  assert.ok(inlinePills2[1]?.textContent?.includes('@阿尔宙斯'));

  // 3. When `friday-high` is renamed AGAIN (`阿尔宙斯` -> `创世神一号`), BOTH messages update live!
  const renamedIndex = buildAgentAvatarIndex([
    {
      id: 'friday-high',
      nodeId: 'local',
      name: '创世神一号',
      role: '总控',
      avatarPokemonId: 493,
      sessionId: 'sess-friday-1',
    },
    {
      id: '_friday',
      nodeId: 'node-win',
      name: '骑拉帝纳',
      role: '总控',
      avatarPokemonId: 487,
      sessionId: 'sess-win-friday',
    },
  ]);

  rerender(
    <>
      <GroupChatMessageCard
        message={structuredBodyMsg}
        mentionContext={{ agentAvatarIndex: renamedIndex, nodes }}
        onOpenArtifact={() => undefined}
      />
      <GroupChatMessageCard
        message={historicalRenamedMsg}
        mentionContext={{ agentAvatarIndex: renamedIndex, nodes }}
        onOpenArtifact={() => undefined}
      />
    </>,
  );

  assert.ok(within(screen.getByTestId('group-message-uid-9501')).getByTestId('group-message-inline-mention-agent:local:friday-high').textContent?.includes('@创世神一号'));
  assert.ok(within(screen.getByTestId('group-message-uid-9502')).getAllByTestId('group-message-inline-mention-agent:local:friday-high')[0]?.textContent?.includes('@创世神一号'));
});

test('formatStructuredMentionPreview and GroupChatChannelSidebar resolve @{id} placeholders in lastMessagePreview to live authoritative names', () => {
  const agentAvatarIndex = buildAgentAvatarIndex([
    {
      id: 'friday-high',
      nodeId: 'local',
      name: '阿尔宙斯',
      role: '总控',
      avatarPokemonId: 493,
      sessionId: 'sess-friday-1',
    },
  ]);

  assert.equal(
    formatStructuredMentionPreview('请 @{agent:local:friday-high} 和 @{all} 确认', {
      agentAvatarIndex,
    }),
    '请 @阿尔宙斯 和 @所有人 确认',
  );

  const channel: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T05:25:00.000Z',
    lastMessageSortKey: '0000000004200:0000:msg-4200',
    lastMessagePreview: '@{agent:local:friday-high} 帮忙看一下进度',
    lastMessageAt: '2026-12-10T05:25:00.000Z',
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  };

  render(
    <GroupChatChannelSidebar
      channels={[channel]}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={1}
      nodes={[{ nodeId: 'local', nodeName: 'MacBook', platform: 'darwin', reachable: true, isLocal: true }]}
      agentAvatarIndex={agentAvatarIndex}
      onSelectChannel={() => undefined}
      onStartDm={async () => null}
    />,
  );

  const row = screen.getByTestId('chat-channel-item-group');
  assert.ok(row.textContent?.includes('@阿尔宙斯 帮忙看一下进度'));
  assert.equal(row.textContent?.includes('@{agent:local:friday-high}'), false);
});

test('GroupChatChannelSidebar nests archived project groups inside each paired node group (including offline badge for offline peers), collapses with parent node, and auto-expands both parent node & archived subgroup on selection', () => {
  window.localStorage.removeItem('friday.v3.chat.sidebarNodeExpanded');

  const channels: GroupChannelSummary[] = [
    {
      id: 'group',
      kind: 'group',
      title: '工作群',
      participants: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T05:00:00.000Z',
      lastMessageSortKey: '0000000000010:0000:msg-10',
      lastMessagePreview: '总群',
      lastMessageAt: '2026-12-10T05:00:00.000Z',
      lastSenderName: '阿尔宙斯',
      unreadCount: 0,
    },
    {
      id: 'project:local-active',
      kind: 'group',
      title: '本机活跃项目 · 项目群',
      projectNodeId: 'local',
      projectId: 'local-active',
      projectStatus: 'in_progress',
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T05:01:00.000Z',
      lastMessageSortKey: '0000000000011:0000:msg-11',
      lastMessagePreview: '活跃中',
      lastMessageAt: '2026-12-10T05:01:00.000Z',
      lastSenderName: '黄皮耗子',
      unreadCount: 0,
    },
    {
      id: 'project:win-archived',
      kind: 'group',
      title: 'Win 结项项目 · 项目群',
      projectNodeId: 'node-win',
      projectId: 'win-archived',
      projectStatus: 'archived',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
        {
          key: 'agent:node-win:win-eng',
          kind: 'task',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          taskId: 'win-archived',
          taskTitle: 'Win 结项项目',
          label: 'Win 工程',
        },
      ],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T04:00:00.000Z',
      lastMessageSortKey: '0000000000012:0000:msg-12',
      lastMessagePreview: 'Win 已结项',
      lastMessageAt: '2026-12-10T04:00:00.000Z',
      lastSenderName: 'Win 工程',
      unreadCount: 0,
    },
    {
      id: 'project:linux-offline-archived',
      kind: 'group',
      title: '离线节点归档项目 · 项目群',
      projectNodeId: 'node-linux-off',
      projectId: 'linux-offline-archived',
      projectStatus: 'archived',
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T03:00:00.000Z',
      lastMessageSortKey: '0000000000013:0000:msg-13',
      lastMessagePreview: '离线归档',
      lastMessageAt: '2026-12-10T03:00:00.000Z',
      lastSenderName: '黄皮耗子',
      unreadCount: 0,
    },
  ];

  const nodes: GroupMemberNodeStatus[] = [
    { nodeId: 'local', nodeName: 'MacBook', platform: 'darwin', reachable: true, isLocal: true },
    { nodeId: 'node-win', nodeName: 'Win工作机', platform: 'win32', reachable: true, isLocal: false },
    { nodeId: 'node-linux-off', nodeName: '小新离线', platform: 'linux', reachable: false, isLocal: false },
  ];

  const { rerender } = render(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={2}
      nodes={nodes}
      onSelectChannel={() => undefined}
      onStartDm={async () => null}
    />,
  );

  // 1. No global bottom archived section; local has 0 archived -> no archived subgroup; offline Linux paired node remains visible with `离线` badge & its archived subgroup for history browsing.
  assert.equal(Boolean(screen.queryByTestId('chat-archived-groups-section')), false);
  assert.equal(Boolean(screen.queryByTestId('chat-node-archived-section-local')), false);
  const offlineLinuxGroup = screen.getByTestId('chat-node-group-node-linux-off');
  assert.equal(within(offlineLinuxGroup).getByTestId('chat-node-offline-badge-node-linux-off').textContent, '离线');
  const offlineLinuxArchivedToggle = within(offlineLinuxGroup).getByTestId('chat-node-archived-toggle-node-linux-off');
  assert.equal(offlineLinuxArchivedToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(offlineLinuxArchivedToggle.textContent?.includes('已归档 (1)'));

  // 2. Win node group hosts its own nested `已归档 (1)`, collapsed by default.
  const winGroup = screen.getByTestId('chat-node-group-node-win');
  const winArchivedToggle = within(winGroup).getByTestId('chat-node-archived-toggle-node-win');
  assert.equal(winArchivedToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(winArchivedToggle.textContent?.includes('已归档 (1)'));
  assert.equal(Boolean(screen.queryByTestId('chat-channel-item-project:win-archived')), false);

  // 3. Collapsing the Win node hides its nested archived subsection too.
  fireEvent.click(within(winGroup).getByTestId('chat-node-toggle-node-win'));
  assert.equal(within(winGroup).getByTestId('chat-node-toggle-node-win').getAttribute('aria-expanded'), 'false');
  assert.equal(Boolean(within(winGroup).queryByTestId('chat-node-archived-section-node-win')), false);

  // 4. Opening the Win archived channel auto-expands BOTH the Win parent node AND its nested `已归档 (1)`!
  rerender(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId="project:win-archived"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={2}
      nodes={nodes}
      onSelectChannel={() => undefined}
      onStartDm={async () => null}
    />,
  );
  assert.equal(screen.getByTestId('chat-node-toggle-node-win').getAttribute('aria-expanded'), 'true');
  assert.equal(screen.getByTestId('chat-node-archived-toggle-node-win').getAttribute('aria-expanded'), 'true');
  assert.equal(
    screen.getByTestId('chat-channel-item-project:win-archived').getAttribute('data-active'),
    'true',
  );
});
