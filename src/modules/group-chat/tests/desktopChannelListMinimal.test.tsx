import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import { GroupChatChannelSidebar } from '@/modules/group-chat/GroupChatChannelSidebar';
import { SidebarActivityRail } from '@/modules/sidebar';
import type { GroupChannelSummary, GroupMemberNodeStatus, GroupMemberRecord } from '@/shared/types';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win 工作机', isLocal: false, status: 'online', platform: 'win32' },
      { id: 'node-linux', displayName: 'Linux 实验机', isLocal: false, status: 'online', platform: 'linux' },
    ],
    activeNode: { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    setActiveNodeId: vi.fn(),
  }),
  NodeManagerModal: () => null,
}));

const REPO_ROOT = process.cwd();

const SAMPLE_NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'MacBook', isLocal: true, reachable: true, platform: 'darwin' },
  { nodeId: 'node-win', nodeName: 'Win 工作机', isLocal: false, reachable: true, platform: 'win32' },
  { nodeId: 'node-linux', nodeName: 'Linux 实验机', isLocal: false, reachable: true, platform: 'linux' },
];

const SAMPLE_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'agent:local:friday-high',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: '_friday',
    agentId: 'friday-high',
    taskStatus: 'in_progress',
    repos: [],
    provider: 'agy',
    mentionHandle: '@阿尔宙斯',
    sessionId: 'sess-arceus',
    sessionLabel: '阿尔宙斯',
    taskTitle: '阿尔宙斯',
    role: 'owner',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 10,
    avatarPokemonId: 493,
  },
  {
    memberId: 'agent:node-win:groudon',
    nodeId: 'node-win',
    nodeName: 'Win 工作机',
    taskId: 'groudon-task',
    agentId: 'groudon',
    taskStatus: 'in_progress',
    repos: [],
    provider: 'claude',
    mentionHandle: '@固拉多',
    sessionId: 'sess-groudon',
    sessionLabel: '固拉多',
    taskTitle: '固拉多',
    role: 'member',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 5,
    avatarPokemonId: 383,
  },
  {
    memberId: 'agent:node-linux:giratina',
    nodeId: 'node-linux',
    nodeName: 'Linux 实验机',
    taskId: 'giratina-task',
    agentId: 'giratina',
    taskStatus: 'in_progress',
    repos: [],
    provider: 'codex',
    mentionHandle: '@骑拉帝纳',
    sessionId: 'sess-giratina',
    sessionLabel: '骑拉帝纳',
    taskTitle: '骑拉帝纳',
    role: 'member',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 3,
    avatarPokemonId: 487,
  },
];

function makeChannel(overrides: Partial<GroupChannelSummary> & { id: string; title: string }): GroupChannelSummary {
  return {
    kind: 'dm',
    participants: [],
    unreadCount: 0,
    lastMessageSortKey: null,
    lastMessageAt: '2026-12-12T13:00:00.000Z',
    lastMessagePreview: '测试消息',
    lastSenderName: null,
    createdAt: '2026-12-12T10:00:00.000Z',
    updatedAt: '2026-12-12T13:00:00.000Z',
    ...overrides,
  };
}

describe('FRIDAY v3.4.0 Desktop Track A — Minimal Flat Channel List, Three-Tier Tokens & Weakened Dockview Header', () => {
  beforeEach(() => {
    window.localStorage?.clear?.();
  });

  afterEach(() => {
    cleanup();
  });

  test('src/index.css defines exact dark & light three-tier soft grayscale tokens and workspaceDock.css weakens tab bar', () => {
    const css = fs.readFileSync(path.join(REPO_ROOT, 'src/index.css'), 'utf8');
    // Dark tokens
    expect(css).toContain('--surface-rail: #0F1013');
    expect(css).toContain('--surface-sidebar: #15171B');
    expect(css).toContain('--surface-chat: #111215');
    expect(css).toContain('--surface-bubble: #1E2026');
    // Light tokens (v3.4.4 Daylight sky-cool blue-gray elevation hierarchy)
    expect(css).toContain('--surface-rail: #EAF0F7');
    expect(css).toContain('--surface-sidebar: #FAFCFF');
    expect(css).toContain('--surface-chat: #F3F6FA');
    expect(css).toContain('--surface-peer-bubble: #FFFFFF');
    expect(css).toContain('--surface-self-bubble: #DDEBFF');
    expect(css).toContain('--surface-hairline:');

    const dockCss = fs.readFileSync(path.join(REPO_ROOT, 'src/modules/project-workspace/workspaceDock.css'), 'utf8');
    expect(dockCss).toContain('--dv-tabs-and-actions-container-background-color: var(--surface-chat');
    expect(dockCss).toContain('--dv-tab-divider-color: transparent');
    expect(dockCss).toContain('box-shadow: none;');

    // P2-1 & P2-2: vite.config.js CSS query regex & ProjectSidebarRegion hairline border
    const viteConfig = fs.readFileSync(path.join(REPO_ROOT, 'vite.config.js'), 'utf8');
    expect(viteConfig).toContain('/\\.css(?:$|\\?)/.test(normalized)');

    const sidebarRegionSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/modules/project-workspace/ProjectSidebarRegion.tsx'),
      'utf8',
    );
    expect(sidebarRegionSrc).toContain('border-r border-[var(--surface-hairline)]');
  });

  test('SidebarActivityRail uses Tier-1 rail surface and hairline divider', () => {
    render(
      <SidebarActivityRail
        activeMode="chat"
        sidebarVisible
        activeDockPanel="groupChat"
        isDarkMode
        onSelectMode={vi.fn()}
        onNewTerminal={vi.fn()}
        onToggleSidebar={vi.fn()}
      />,
    );

    const rail = screen.getByTestId('sidebar-activity-rail');
    expect(rail.className).toContain('bg-[var(--surface-rail)]');
    expect(rail.className).toContain('border-[var(--surface-hairline)]');
  });

  test('GroupChatChannelSidebar flattens active channels, weakens remote WIN/LINUX badges, docks oversight footer at bottom, and keeps pin/hide/DM/context interactions', () => {
    const onSelectChannel = vi.fn();
    const onStartDm = vi.fn().mockResolvedValue(null);

    const projectCh = makeChannel({
      id: 'project:task-mgmt',
      kind: 'group',
      title: 'Agent 任务管理系统 · 项目群',
      projectId: 'task-management',
      projectNodeId: 'local',
      lastMessageAt: '2026-12-12T13:48:00.000Z',
      lastMessagePreview: '电脑端 5 个核心定调...',
      lastSenderName: '验收1号',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
        { key: 'agent:local:friday-high', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '阿尔宙斯' },
      ],
    });

    const localDm = makeChannel({
      id: 'dm:user:global__agent:local:friday-high',
      title: '阿尔宙斯',
      lastMessageAt: '2026-12-12T13:47:00.000Z',
      lastMessagePreview: 'v3.4.0 手机端双线并行推进中...',
      lastSenderName: '阿尔宙斯',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
        { key: 'agent:local:friday-high', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '阿尔宙斯' },
      ],
    });

    const mainGroup = makeChannel({
      id: 'group',
      kind: 'group',
      title: '工作总群',
      lastMessageAt: '2026-12-12T12:55:00.000Z',
      lastMessagePreview: 'Win 节点 v3.3.0 已稳...',
      lastSenderName: '固拉多',
    });

    const winDm = makeChannel({
      id: 'dm:user:global__agent:node-win:groudon',
      title: '固拉多',
      unreadCount: 2,
      lastMessageAt: '2026-12-12T12:32:00.000Z',
      lastMessagePreview: '远端 HTTPS 3443 端口校...',
      lastSenderName: '固拉多',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
        { key: 'agent:node-win:groudon', kind: 'task', nodeId: 'node-win', nodeName: 'Win 工作机', taskId: 'groudon-task', label: '固拉多' },
      ],
    });

    const linuxDm = makeChannel({
      id: 'dm:user:global__agent:node-linux:giratina',
      title: '骑拉帝纳',
      lastMessageAt: '2026-12-12T11:41:00.000Z',
      lastMessagePreview: 'Podman 实验室临时容器已清理...',
      lastSenderName: '骑拉帝纳',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
        { key: 'agent:node-linux:giratina', kind: 'task', nodeId: 'node-linux', nodeName: 'Linux 实验机', taskId: 'giratina-task', label: '骑拉帝纳' },
      ],
    });

    const oversightDm1 = makeChannel({
      id: 'dm:agent:local:friday-high__agent:node-win:groudon',
      title: '阿尔宙斯 ↔ 固拉多',
      lastMessageAt: '2026-12-12T11:00:00.000Z',
      lastMessagePreview: '内部协作同步',
      participants: [
        { key: 'agent:local:friday-high', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '阿尔宙斯' },
        { key: 'agent:node-win:groudon', kind: 'task', nodeId: 'node-win', taskId: 'groudon-task', label: '固拉多' },
      ],
    });

    const oversightDm2 = makeChannel({
      id: 'dm:agent:local:friday-high__agent:node-linux:giratina',
      title: '阿尔宙斯 ↔ 骑拉帝纳',
      lastMessageAt: '2026-12-12T10:30:00.000Z',
      lastMessagePreview: '容器巡检完毕',
      participants: [
        { key: 'agent:local:friday-high', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '阿尔宙斯' },
        { key: 'agent:node-linux:giratina', kind: 'task', nodeId: 'node-linux', taskId: 'giratina-task', label: '骑拉帝纳' },
      ],
    });

    render(
      <GroupChatChannelSidebar
        embedded
        channels={[mainGroup, projectCh, localDm, winDm, linuxDm, oversightDm1, oversightDm2]}
        activeChannelId={projectCh.id}
        members={SAMPLE_MEMBERS}
        unassignedTasks={[]}
        nodes={SAMPLE_NODES}
        onlineMemberCount={3}
        onSelectChannel={onSelectChannel}
        onStartDm={onStartDm}
      />,
    );

    // 1. Zero legacy node group headers or bordered bright WIN/LINUX group pills
    expect(screen.queryByTestId(/^chat-node-group-/)).toBeNull();
    expect(screen.queryByTestId(/^chat-node-toggle-/)).toBeNull();
    expect(screen.queryByTestId(/^chat-node-platform-badge-/)).toBeNull();
    expect(screen.queryByTestId(/^chat-node-dms-heading-/)).toBeNull();

    // 2. Flat list chronological order & soft active highlight (zero hard blue border)
    const flatList = screen.getByTestId('chat-flat-channel-list');
    const items = within(flatList).getAllByTestId(/^chat-channel-item-/);
    expect(items.map((el) => el.getAttribute('data-testid'))).toEqual([
      `chat-channel-item-${projectCh.id}`,
      `chat-channel-item-${localDm.id}`,
      'chat-channel-item-group',
      `chat-channel-item-${winDm.id}`,
      `chat-channel-item-${linuxDm.id}`,
    ]);
    const activeRow = screen.getByTestId(`chat-channel-item-${projectCh.id}`);
    expect(activeRow.getAttribute('data-active')).toBe('true');
    expect(activeRow.className).toContain('bg-[var(--gba-cta)]');
    expect(activeRow.className).not.toContain('border-primary');
    expect(activeRow.querySelector('.friday-gba-cursor')).toBeTruthy();

    // 3. Remote nodes show borderless subtle small gray WIN / LINUX text; local channels show none
    const winTag = screen.getByTestId(`chat-channel-node-badge-${winDm.id}`);
    expect(winTag.textContent).toBe('WIN');
    expect(winTag.className).not.toContain('border');
    expect(winTag.className).not.toContain('bg-amber');

    const linuxTag = screen.getByTestId(`chat-channel-node-badge-${linuxDm.id}`);
    expect(linuxTag.textContent).toBe('LINUX');
    expect(linuxTag.className).not.toContain('border');

    expect(screen.queryByTestId(`chat-channel-node-badge-${localDm.id}`)).toBeNull();
    expect(screen.queryByTestId(`chat-channel-node-badge-${projectCh.id}`)).toBeNull();

    // 4. Unread circular badge preserved
    expect(screen.getByTestId(`chat-channel-unread-${winDm.id}`).textContent).toBe('2');

    // 5. Oversight footer is docked at the bottom outside scroll list & collapsed by default
    const scrollContainer = screen.getByTestId('chat-channel-list-scroll');
    const oversightSection = screen.getByTestId('chat-oversight-section');
    expect(scrollContainer.contains(oversightSection)).toBe(false);
    const oversightToggle = screen.getByTestId('chat-oversight-toggle');
    expect(oversightToggle.textContent).toContain('员工协作 (2)');
    expect(oversightToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('chat-oversight-list')).toBeNull();

    // Expand oversight footer and select an oversight DM
    fireEvent.click(oversightToggle);
    expect(oversightToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('chat-oversight-list')).toBeTruthy();
    fireEvent.click(screen.getByTestId(`chat-channel-item-${oversightDm1.id}`));
    expect(onSelectChannel).toHaveBeenCalledWith(oversightDm1.id);

    // 6. Pinning via right-click context menu moves channel to top with subtle pinned tint (hover pin/close buttons removed in v3.4.2)
    expect(screen.queryByTestId(`chat-channel-pin-${linuxDm.id}`)).toBeNull();
    fireEvent.contextMenu(screen.getByTestId(`chat-channel-item-${linuxDm.id}`));
    fireEvent.click(within(screen.getByTestId('chat-channel-context-menu')).getByText('置顶'));
    const pinnedRow = screen.getByTestId(`chat-channel-item-${linuxDm.id}`);
    expect(pinnedRow.getAttribute('data-pinned')).toBe('true');
    expect(pinnedRow.className).toContain('bg-[var(--surface-pinned)]');
    const reorderedItems = within(screen.getByTestId('chat-flat-channel-list')).getAllByTestId(/^chat-channel-item-/);
    expect(reorderedItems[0]?.getAttribute('data-testid')).toBe(`chat-channel-item-${linuxDm.id}`);

    // 7. Context menu opens on right-click & hide removes row
    fireEvent.contextMenu(screen.getByTestId(`chat-channel-item-${winDm.id}`));
    expect(screen.getByTestId('chat-channel-context-menu')).toBeTruthy();
    fireEvent.click(within(screen.getByTestId('chat-channel-context-menu')).getByText('不显示'));
    expect(screen.queryByTestId(`chat-channel-item-${winDm.id}`)).toBeNull();

    // 8. "+" DM launcher still works cleanly
    fireEvent.click(screen.getByTestId('chat-new-dm-button'));
    expect(screen.getByTestId('chat-new-dm-popover')).toBeTruthy();
  });
});
