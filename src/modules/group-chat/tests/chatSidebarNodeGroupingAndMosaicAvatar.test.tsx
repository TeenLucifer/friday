import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { GroupChannelAvatar } from '@/modules/group-chat/GroupChatAvatar';
import {
  CHAT_SIDEBAR_NODE_EXPANDED_STORAGE_KEY,
  GroupChatChannelSidebar,
} from '@/modules/group-chat/GroupChatChannelSidebar';
import { USER_AVATAR_SRC } from '@/modules/group-chat/pokemonAvatars';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, GroupMemberRecord, WorkbenchNodeInfo } from '@/shared/types';

let mockWorkbenchNodes: WorkbenchNodeInfo[] = [];

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockWorkbenchNodes,
    selfPeerId: 'local',
    activeNodeId: 'local',
    activeNode: mockWorkbenchNodes[0] ?? { id: 'local', displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(),
    getSelfPairingInfo: vi.fn(),
    createNode: vi.fn(),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    testNode: vi.fn(),
    getNodeLabel: (nid?: string | null) =>
      mockWorkbenchNodes.find((n) => n.id === (nid || 'local'))?.displayName ?? '本机',
  }),
}));

beforeEach(() => {
  setCurrentSelfPeerId('local');
  mockWorkbenchNodes = [
    { id: 'node-win', displayName: 'Win工作机', platform: 'win32', status: 'online', isLocal: false },
    { id: 'local', displayName: 'MacBook Air', platform: 'darwin', status: 'online', isLocal: true },
    { id: 'node-linux', displayName: '小新 Linux', platform: 'linux', status: 'online', isLocal: false },
  ];
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(CHAT_SIDEBAR_NODE_EXPANDED_STORAGE_KEY);
  window.localStorage.removeItem('friday-group-chat:pinned-dms:v1');
  window.localStorage.removeItem('friday-group-chat:hidden-channels:v1');
});

function makeProjectChannel(
  overrides: Partial<GroupChannelSummary> & Pick<GroupChannelSummary, 'id' | 'title'>,
): GroupChannelSummary {
  return {
    kind: 'group',
    projectNodeId: 'local',
    projectId: overrides.id.replace(/^project:/, ''),
    projectStatus: 'in_progress',
    participants: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
    ...overrides,
  };
}

function makeDmChannel(
  overrides: Partial<GroupChannelSummary> & Pick<GroupChannelSummary, 'id' | 'title' | 'participants'>,
): GroupChannelSummary {
  return {
    kind: 'dm',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
    ...overrides,
  };
}

test('GroupChannelAvatar renders 2/3/4-tile IM member mosaic for project groups & main group, preserves busy overlay & dimmed state, and falls back to ProjectAvatar when empty', () => {
  // 1. 0-member empty project group falls back to ProjectAvatar (badge).
  const emptyGroup = makeProjectChannel({
    id: 'project:empty-proj',
    title: '空项目群',
    participants: [],
  });
  const { container: cEmpty } = render(<GroupChannelAvatar channel={emptyGroup} />);
  assert.equal(cEmpty.querySelector('[data-avatar-kind="group-mosaic"]'), null);
  assert.ok(cEmpty.querySelector('[data-avatar-kind="project-badge"]'));
  cleanup();

  // 2. 1 AI member + user participant -> 1-tile framed mosaic with ONLY the AI Pokémon (never injects user avatar).
  const oneAiWithUser = makeProjectChannel({
    id: 'project:solo-ai',
    title: '单人项目群',
    participants: [
      {
        key: 'user:global',
        kind: 'user',
        nodeId: 'local',
        label: '黄皮耗子',
      },
      {
        key: 'agent:local:eng-1',
        kind: 'session',
        nodeId: 'local',
        taskId: 'solo-ai',
        sessionId: 'sess-1',
        label: '工程 1 号',
        avatarPokemonId: 25,
      } as GroupChannelSummary['participants'][number],
    ],
  });
  const { container: cOne } = render(<GroupChannelAvatar channel={oneAiWithUser} />);
  const oneMosaic = cOne.querySelector('[data-avatar-kind="group-mosaic"]');
  assert.ok(oneMosaic);
  assert.equal(oneMosaic?.getAttribute('data-mosaic-count'), '1');
  const oneImgEls = Array.from(oneMosaic?.querySelectorAll('img') ?? []);
  const oneImgs = oneImgEls.map((img) => img.getAttribute('src'));
  assert.deepEqual(oneImgs, ['/avatars/pokemon/25.png']);
  assert.ok(oneImgEls[0]?.className.includes('scale-[1.18]'));
  assert.equal(oneImgs.includes(USER_AVATAR_SRC), false);
  cleanup();

  // 2b. 2 AI members + user participant -> 2-tile AI mosaic (still excludes user avatar).
  const twoAiWithUser = makeProjectChannel({
    id: 'project:duo-ai',
    title: '双人项目群',
    participants: [
      ...oneAiWithUser.participants,
      {
        key: 'agent:local:eng-2',
        kind: 'session',
        nodeId: 'local',
        taskId: 'duo-ai',
        sessionId: 'sess-2',
        label: '工程 2 号',
        avatarPokemonId: 7,
      } as GroupChannelSummary['participants'][number],
    ],
  });
  const { container: cTwo } = render(<GroupChannelAvatar channel={twoAiWithUser} />);
  const twoMosaic = cTwo.querySelector('[data-avatar-kind="group-mosaic"]');
  assert.ok(twoMosaic);
  assert.equal(twoMosaic?.getAttribute('data-mosaic-count'), '2');
  const twoImgEls = Array.from(twoMosaic?.querySelectorAll('img') ?? []);
  const twoImgs = twoImgEls.map((img) => img.getAttribute('src'));
  assert.deepEqual(twoImgs, ['/avatars/pokemon/25.png', '/avatars/pokemon/7.png']);
  for (const img of twoImgEls) {
    assert.ok(img.className.includes('scale-[1.28]'));
  }
  cleanup();

  // 3. 3 AI members -> PM placed first in 3-tile pyramid mosaic.
  const threeMembers = makeProjectChannel({
    id: 'project:trio',
    title: '三人项目群',
    participants: [
      {
        key: 'agent:local:dev-a',
        kind: 'session',
        nodeId: 'local',
        taskId: 'trio',
        sessionId: 'sess-a',
        label: '开发 A',
        avatarPokemonId: 7,
      } as GroupChannelSummary['participants'][number],
      {
        key: 'agent:local:pm',
        kind: 'session',
        nodeId: 'local',
        taskId: '_friday',
        sessionId: 'sess-pm',
        memberRole: 'pm',
        label: '星期五',
        avatarPokemonId: 493,
      } as GroupChannelSummary['participants'][number],
      {
        key: 'agent:local:dev-b',
        kind: 'session',
        nodeId: 'local',
        taskId: 'trio',
        sessionId: 'sess-b',
        label: '开发 B',
        avatarPokemonId: 143,
      } as GroupChannelSummary['participants'][number],
    ],
  });
  const { container: cThree } = render(
    <GroupChannelAvatar channel={threeMembers} groupBusyTooltip="开发 A 正在处理中…" dimmed />,
  );
  const threeMosaic = cThree.querySelector('[data-avatar-kind="group-mosaic"]');
  assert.ok(threeMosaic);
  assert.equal(threeMosaic?.getAttribute('data-mosaic-count'), '3');
  assert.equal(threeMosaic?.getAttribute('data-avatar-archived'), 'true');
  const threeImgs = Array.from(threeMosaic?.querySelectorAll('img') ?? []).map((img) => img.getAttribute('src'));
  assert.deepEqual(threeImgs, [
    '/avatars/pokemon/493.png',
    '/avatars/pokemon/7.png',
    '/avatars/pokemon/143.png',
  ]);
  assert.ok(cThree.querySelector('[data-testid="chat-channel-busy-badge-project:trio"]'));
  assert.ok(cThree.querySelector('[data-pixel-busy-matrix="true"]'));
  cleanup();

  // 4. Main work group (`group`) selects up to 4 cross-node members (coordinators first, then active members).
  const mainGroup: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '总工作群',
    participants: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: '早安',
    lastMessageAt: '2026-12-09T00:00:00.000Z',
    lastSenderName: '星期五',
    unreadCount: 0,
  };
  const makeMember = (
    overrides: Partial<GroupMemberRecord> & {
      memberId: string;
      nodeId: string;
      nodeName: string;
      taskId: string;
      taskTitle: string;
      sessionId: string;
      sessionLabel: string;
      role: 'owner' | 'member';
      state: GroupMemberRecord['state'];
      busy: boolean;
      alive: boolean;
      avatarPokemonId: number;
    },
  ): GroupMemberRecord =>
    ({
      taskStatus: 'in_progress',
      repos: [],
      provider: 'codex',
      mentionHandle: overrides.sessionLabel,
      lastMessageAt: '2026-12-09T00:00:00.000Z',
      messageCount: 1,
      ...overrides,
    }) as GroupMemberRecord;
  const members: GroupMemberRecord[] = [
    makeMember({
      memberId: 'local:t1:s1',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 't1',
      taskTitle: '任务1',
      sessionId: 's1',
      sessionLabel: '工程 1 号',
      role: 'member',
      state: 'running',
      busy: true,
      alive: true,
      avatarPokemonId: 7,
    }),
    makeMember({
      memberId: 'node-win:_friday:s-win',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: '_friday',
      taskTitle: '星期五',
      sessionId: 's-win',
      sessionLabel: 'Win 星期五',
      role: 'owner',
      state: 'idle',
      busy: false,
      alive: true,
      avatarPokemonId: 483,
    }),
    makeMember({
      memberId: 'local:_friday:s-mac',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: '_friday',
      taskTitle: '星期五',
      sessionId: 's-mac',
      sessionLabel: 'Mac 星期五',
      role: 'owner',
      state: 'idle',
      busy: false,
      alive: true,
      avatarPokemonId: 493,
    }),
    makeMember({
      memberId: 'node-linux:t2:s2',
      nodeId: 'node-linux',
      nodeName: '小新 Linux',
      taskId: 't2',
      taskTitle: '任务2',
      sessionId: 's2',
      sessionLabel: '小新 1 号',
      role: 'member',
      state: 'idle',
      busy: false,
      alive: true,
      avatarPokemonId: 94,
    }),
    makeMember({
      memberId: 'local:t3:s3',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 't3',
      taskTitle: '任务3',
      sessionId: 's3',
      sessionLabel: '离线成员',
      role: 'member',
      state: 'exited',
      busy: false,
      alive: false,
      avatarPokemonId: 129,
    }),
  ];
  const { container: cMain } = render(<GroupChannelAvatar channel={mainGroup} members={members} />);
  const mainMosaic = cMain.querySelector('[data-avatar-kind="group-mosaic"]');
  assert.ok(mainMosaic);
  assert.equal(mainMosaic?.getAttribute('data-mosaic-count'), '4');
  const mainImgs = Array.from(mainMosaic?.querySelectorAll('img') ?? []).map((img) => img.getAttribute('src'));
  // Local owner (#493), remote owner (#483), running member (#7), online member (#94); offline #129 truncated.
  assert.deepEqual(mainImgs, [
    '/avatars/pokemon/493.png',
    '/avatars/pokemon/483.png',
    '/avatars/pokemon/7.png',
    '/avatars/pokemon/94.png',
  ]);
  cleanup();

  // 5. Explicit custom avatar (`badge:*` / `pokemon:*`) overrides default mosaic for both project groups and main work group.
  const customProjectGroup = {
    ...makeProjectChannel({
      id: 'project:custom-proj',
      title: '自定义徽章项目群',
      participants: threeMembers.participants,
    }),
    avatar: 'badge:boulder',
  } as GroupChannelSummary & { avatar?: string | null };
  const { container: cCustomProj } = render(<GroupChannelAvatar channel={customProjectGroup} />);
  assert.equal(cCustomProj.querySelector('[data-avatar-kind="group-mosaic"]'), null);
  assert.equal(
    cCustomProj.querySelector('[data-project-avatar]')?.getAttribute('data-project-avatar'),
    'badge:boulder',
  );
  cleanup();

  const customMainGroup = {
    ...mainGroup,
    avatar: 'pokemon:6',
  } as GroupChannelSummary & { avatar?: string | null };
  const { container: cCustomMain } = render(<GroupChannelAvatar channel={customMainGroup} members={members} />);
  assert.equal(cCustomMain.querySelector('[data-avatar-kind="group-mosaic"]'), null);
  assert.equal(
    cCustomMain.querySelector('[data-project-avatar]')?.getAttribute('data-project-avatar'),
    'pokemon:6',
  );
});

test('GroupChatChannelSidebar pins 总工作群 at top, groups mixed project groups + DMs by machine node with unread badges on collapse, persists state, and auto-expands on search', () => {
  const mainGroup: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '总工作群',
    participants: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: '全局公告',
    lastMessageAt: '2026-12-09T08:00:00.000Z',
    lastSenderName: '星期五',
    unreadCount: 0,
  };

  // Mac channels: 1 project group (newer message) + 1 DM (older message) + 1 messageless DM
  const macProj = makeProjectChannel({
    id: 'project:mac-app',
    title: 'Mac 核心项目群',
    projectNodeId: 'local',
    projectId: 'mac-app',
    lastMessageSortKey: '0000000000020:0000:msg-20',
    lastMessagePreview: '项目最新动态',
    lastMessageAt: '2026-12-09T10:00:00.000Z',
    unreadCount: 2,
    participants: [
      { key: 'agent:local:eng1', kind: 'session', nodeId: 'local', taskId: 'mac-app', sessionId: 's1', label: '工程 1 号', avatarPokemonId: 7 } as GroupChannelSummary['participants'][number],
      { key: 'agent:local:eng2', kind: 'session', nodeId: 'local', taskId: 'mac-app', sessionId: 's2', label: '工程 2 号', avatarPokemonId: 25 } as GroupChannelSummary['participants'][number],
    ],
  });
  const macDmNew = makeDmChannel({
    id: 'dm:local:t1:s1',
    title: '工程 1 号',
    lastMessageSortKey: '0000000000019:0000:msg-19',
    lastMessagePreview: '刚发完单测',
    lastMessageAt: '2026-12-09T11:00:00.000Z',
    unreadCount: 3,
    participants: [
      { key: 'local:t1:s1', kind: 'session', nodeId: 'local', nodeName: 'MacBook Air', taskId: 't1', sessionId: 's1', label: '工程 1 号' },
    ],
  });
  const macDmEmpty = makeDmChannel({
    id: 'dm:local:t2:s2',
    title: '工程 2 号',
    lastMessageAt: null,
    unreadCount: 0,
    participants: [
      { key: 'local:t2:s2', kind: 'session', nodeId: 'local', nodeName: 'MacBook Air', taskId: 't2', sessionId: 's2', label: '工程 2 号' },
    ],
  });

  // Win channels: 1 project group + 1 DM
  const winProj = makeProjectChannel({
    id: 'project:win-desktop',
    title: 'Win 桌面构建群',
    projectNodeId: 'node-win',
    projectId: 'win-desktop',
    lastMessageSortKey: '0000000000030:0000:msg-30',
    lastMessagePreview: '打包完成',
    lastMessageAt: '2026-12-09T09:30:00.000Z',
    unreadCount: 5,
    participants: [
      { key: 'agent:node-win:w1', kind: 'session', nodeId: 'node-win', taskId: 'win-desktop', sessionId: 'sw1', label: 'Win 工程 4 号', avatarPokemonId: 991 } as GroupChannelSummary['participants'][number],
    ],
  });
  const winDm = makeDmChannel({
    id: 'dm:node-win:t-win:sw1',
    title: 'Win 工程 4 号',
    lastMessageSortKey: '0000000000031:0000:msg-31',
    lastMessagePreview: '收到任务',
    lastMessageAt: '2026-12-09T10:30:00.000Z',
    unreadCount: 1,
    participants: [
      { key: 'node-win:t-win:sw1', kind: 'session', nodeId: 'node-win', nodeName: 'Win工作机', taskId: 't-win', sessionId: 'sw1', label: 'Win 工程 4 号' },
    ],
  });

  // Archived project group -> bottom "已归档 (1)"
  const archivedProj = makeProjectChannel({
    id: 'project:old-archived',
    title: '旧版归档群',
    projectNodeId: 'node-win',
    projectId: 'old-archived',
    projectStatus: 'archived',
    lastMessageSortKey: '0000000000005:0000:msg-5',
    lastMessageAt: '2026-12-01T00:00:00.000Z',
    unreadCount: 0,
  });

  const allChannels = [mainGroup, macProj, macDmNew, macDmEmpty, winProj, winDm, archivedProj];

  const { rerender, unmount } = render(
    <GroupChatChannelSidebar
      channels={allChannels}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={4}
      onSelectChannel={vi.fn()}
      onStartDm={vi.fn(async () => null)}
    />,
  );

  // 1. 总工作群 pinned at top outside machine groups; old "项目群 / 单聊" split headers are gone;
  //    all sidebar channel rows render 36px (size="xl" -> h-9 w-9) avatars.
  const mainGroupRow = screen.getByTestId('chat-channel-item-group');
  assert.ok(mainGroupRow);
  assert.ok(mainGroupRow.querySelector('[data-group-avatar-shell="true"]')?.className.includes('h-9 w-9'));
  const macProjRow = screen.getByTestId('chat-channel-item-project:mac-app');
  assert.ok(macProjRow.querySelector('[data-avatar-kind="group-mosaic"]')?.className.includes('h-9 w-9'));
  const macDmRow = screen.getByTestId('chat-channel-item-dm:local:t1:s1');
  assert.ok(macDmRow.querySelector('[data-avatar-kind="pokemon"]')?.className.includes('h-9 w-9'));
  assert.equal(screen.queryByTestId('chat-project-groups-section'), null);
  assert.equal(screen.queryByTestId('chat-dms-section'), null);

  // 2. Machine node groups ordered local (MAC) first, then remote nodes.
  const nodeToggles = screen.getAllByTestId(/^chat-node-toggle-/);
  assert.deepEqual(
    nodeToggles.map((el) => el.getAttribute('data-testid')),
    ['chat-node-toggle-local', 'chat-node-toggle-node-linux', 'chat-node-toggle-node-win'],
  );
  assert.equal(screen.getByTestId('chat-node-platform-badge-local').textContent, 'MAC');
  assert.equal(screen.getByTestId('chat-node-platform-badge-node-linux').textContent, 'LINUX');
  assert.equal(screen.getByTestId('chat-node-platform-badge-node-win').textContent, 'WIN');

  // 3. Inside Mac group: project groups sit on top, followed by lightweight `私聊` divider + active DMs;
  //    messageless empty DM (`macDmEmpty`) is hidden while inactive!
  const macGroupEl = screen.getByTestId('chat-node-group-local');
  assert.ok(within(macGroupEl).getByTestId('chat-node-projects-section-local'));
  assert.ok(within(macGroupEl).getByTestId('chat-node-dms-section-local'));
  assert.ok(within(macGroupEl).getByTestId('chat-node-dms-heading-local').textContent?.includes('私聊'));
  const macRowIds = within(macGroupEl)
    .getAllByTestId(/^chat-channel-item-/)
    .map((el) => el.getAttribute('data-testid'));
  assert.deepEqual(macRowIds, [
    'chat-channel-item-project:mac-app',
    'chat-channel-item-dm:local:t1:s1',
  ]);
  assert.equal(within(macGroupEl).queryByTestId('chat-channel-item-dm:local:t2:s2'), null);
  // Project group displays IM mosaic avatar while DM displays single Pokémon avatar.
  assert.ok(screen.getByTestId('chat-channel-item-project:mac-app').querySelector('[data-avatar-kind="group-mosaic"]'));

  // 4. Inside Win group: project group on top, followed by `私聊` DM below, without redundant per-row WIN badges.
  const winGroupEl = screen.getByTestId('chat-node-group-node-win');
  const winRowIds = within(winGroupEl)
    .getAllByTestId(/^chat-channel-item-/)
    .map((el) => el.getAttribute('data-testid'));
  assert.deepEqual(winRowIds, [
    'chat-channel-item-project:win-desktop',
    'chat-channel-item-dm:node-win:t-win:sw1',
  ]);
  assert.equal(screen.queryByTestId('chat-channel-node-badge-dm:node-win:t-win:sw1'), null);

  // 5. Collapsing Win group hides rows, surfaces aggregated unread badge (5 + 1 = 6), and persists to localStorage.
  assert.equal(screen.queryByTestId('chat-node-unread-node-win'), null);
  fireEvent.click(screen.getByTestId('chat-node-toggle-node-win'));
  assert.equal(screen.getByTestId('chat-node-toggle-node-win').getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByTestId('chat-channel-item-project:win-desktop'), null);
  assert.equal(screen.getByTestId('chat-node-unread-node-win').textContent, '6');
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem(CHAT_SIDEBAR_NODE_EXPANDED_STORAGE_KEY) ?? '{}'),
    { 'node-win': false },
  );

  // 6. Active search query auto-expands collapsed Win node to reveal matching results.
  rerender(
    <GroupChatChannelSidebar
      channels={allChannels}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={4}
      externalSearchQuery="桌面构建"
      onSelectChannel={vi.fn()}
      onStartDm={vi.fn(async () => null)}
    />,
  );
  assert.equal(screen.getByTestId('chat-node-toggle-node-win').getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByTestId('chat-channel-item-project:win-desktop'));

  // 7. Remounting restores collapsed Win group + unread badge from localStorage; bottom "已归档 (1)" expands on click.
  unmount();
  render(
    <GroupChatChannelSidebar
      channels={allChannels}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={4}
      onSelectChannel={vi.fn()}
      onStartDm={vi.fn(async () => null)}
    />,
  );
  assert.equal(screen.getByTestId('chat-node-toggle-node-win').getAttribute('aria-expanded'), 'false');
  assert.equal(screen.getByTestId('chat-node-unread-node-win').textContent, '6');

  // Global bottom archived section is removed; `project:old-archived` (on `node-win`) stays hidden while `node-win` is collapsed,
  // and `local` (with 0 archived projects) renders no archived subsection.
  assert.equal(screen.queryByTestId('chat-archived-groups-section'), null);
  assert.equal(screen.queryByTestId('chat-node-archived-section-local'), null);
  assert.equal(screen.queryByTestId('chat-node-archived-section-node-win'), null);

  // Expanding `node-win` reveals its nested `已归档 (1)` subgroup (collapsed by default), which expands on click.
  fireEvent.click(screen.getByTestId('chat-node-toggle-node-win'));
  const winGroupAfterExpand = screen.getByTestId('chat-node-group-node-win');
  const archivedToggle = within(winGroupAfterExpand).getByTestId('chat-node-archived-toggle-node-win');
  assert.equal(archivedToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(archivedToggle.textContent?.includes('已归档 (1)'));
  assert.equal(screen.queryByTestId('chat-channel-item-project:old-archived'), null);
  fireEvent.click(archivedToggle);
  assert.ok(within(winGroupAfterExpand).getByTestId('chat-channel-item-project:old-archived'));
});
