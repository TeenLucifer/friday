import fs from 'node:fs';
import path from 'node:path';

import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { GroupChannelSummary, GroupMemberRecord } from '@/shared/types';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const mockSelectChannel = vi.fn();
const mockSetPanelActive = vi.fn();
const mockStartDmChannel = vi.fn();

let mockConnectionStatus: 'connecting' | 'connected' | 'disconnected' = 'connected';

const SAMPLE_CHANNELS: GroupChannelSummary[] = [
  {
    id: 'group',
    kind: 'group',
    title: '总工作群',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '黄皮耗子' },
      { key: 'agent:node-mac:friday-high', kind: 'owner', nodeId: 'node-mac', taskId: '_friday', label: '阿尔宙斯' },
    ],
    rev: 1,
    deletedAt: null,
    hidden: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T12:57:00.000Z',
    lastMessageSortKey: '1797080220000_0000_node-mac:1',
    lastMessagePreview: 'Mac 端 v3.3.0 自检通过',
    lastMessageAt: '2026-12-12T12:57:00.000Z',
    lastSenderName: '阿尔宙斯',
    unreadCount: 0,
  },
  {
    id: 'project:proj-1',
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectId: 'proj-1',
    projectNodeId: 'node-mac',
    projectStatus: 'in_progress',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '黄皮耗子' },
      {
        key: 'agent:node-mac:eng-1',
        kind: 'task',
        nodeId: 'node-mac',
        taskId: 'eng-1',
        label: '工程 1 号',
        sessionId: 'sess-1',
      },
    ],
    rev: 1,
    deletedAt: null,
    hidden: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T13:31:00.000Z',
    lastMessageSortKey: '1797082260000_0000_node-mac:2',
    lastMessagePreview: 'V3 效果图太舒服了',
    lastMessageAt: '2026-12-12T13:31:00.000Z',
    lastSenderName: '验收1号',
    unreadCount: 3,
  },
  {
    id: 'dm:user:global::agent:node-mac:friday-high',
    kind: 'dm',
    title: '阿尔宙斯',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '黄皮耗子' },
      { key: 'agent:node-mac:friday-high', kind: 'owner', nodeId: 'node-mac', taskId: '_friday', label: '阿尔宙斯' },
    ],
    rev: 1,
    deletedAt: null,
    hidden: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T12:44:00.000Z',
    lastMessageSortKey: '1797079440000_0000_node-mac:3',
    lastMessagePreview: '数据整理好了',
    lastMessageAt: '2026-12-12T12:44:00.000Z',
    lastSenderName: '阿尔宙斯',
    unreadCount: 0,
  },
  {
    id: 'dm:agent:node-mac:eng-1::agent:node-mac:eng-2',
    kind: 'dm',
    title: '工程 1 号 ↔ 工程 2 号',
    participants: [
      { key: 'agent:node-mac:eng-1', kind: 'task', nodeId: 'node-mac', taskId: 'eng-1', label: '工程 1 号' },
      { key: 'agent:node-mac:eng-2', kind: 'task', nodeId: 'node-mac', taskId: 'eng-2', label: '工程 2 号' },
    ],
    rev: 1,
    deletedAt: null,
    hidden: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T12:00:00.000Z',
    lastMessageSortKey: '1797076800000_0000_node-mac:4',
    lastMessagePreview: '契约已对齐',
    lastMessageAt: '2026-12-12T12:00:00.000Z',
    lastSenderName: '工程 1 号',
    unreadCount: 0,
  },
];

const SAMPLE_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'agent:node-mac:eng-1',
    agentId: 'eng-1',
    nodeId: 'node-mac',
    nodeName: 'MacBook',
    taskId: 'eng-1',
    taskTitle: '工程 1 号',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-1',
    provider: 'claude',
    sessionLabel: '工程 1 号',
    role: 'member',
    mentionHandle: '@工程 1 号',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: '2026-12-12T13:31:00.000Z',
    messageCount: 5,
  },
];

const mockChatOverlayDismiss = vi.fn();
const mockSearchOverlayDismiss = vi.fn();

vi.mock('@/modules/mobile-chat/MobileConversationView', () => ({
  MobileConversationView: (props: {
    channelId: string;
    highlightMsgUid?: string;
    onBack: () => void;
    onOpenInfo: (channelId: string) => void;
    onOpenFile: (target: { filePath: string; nodeId: string; title: string; channelId: string }) => void;
    onStartDmChannel?: (channelId: string) => void;
    registerOverlayDismiss?: (dismiss: (() => void) | null) => void;
  }) => (
    <div
      data-testid="mock-mobile-conversation-view"
      data-channel-id={props.channelId}
      data-highlight={props.highlightMsgUid ?? ''}
    >
      <button type="button" data-testid="mock-conv-back" onClick={props.onBack}>
        返回
      </button>
      <button type="button" data-testid="mock-conv-info" onClick={() => props.onOpenInfo(props.channelId)}>
        信息
      </button>
      <button
        type="button"
        data-testid="mock-conv-file"
        onClick={() =>
          props.onOpenFile({
            filePath: '/docs/V340.md',
            nodeId: 'node-mac',
            title: 'V340.md',
            channelId: props.channelId,
          })
        }
      >
        文件
      </button>
      <button
        type="button"
        data-testid="mock-conv-start-dm"
        onClick={() => props.onStartDmChannel?.('dm:user:global::agent:node-mac:eng-1')}
      >
        点头像私聊
      </button>
      <button
        type="button"
        data-testid="mock-conv-open-lightbox"
        onClick={() => props.registerOverlayDismiss?.(mockChatOverlayDismiss)}
      >
        打开灯箱
      </button>
    </div>
  ),
}));

vi.mock('@/modules/mobile-chat/MobileChatInfoView', () => ({
  MobileChatInfoView: (props: {
    channelId: string;
    onBack: () => void;
    onOpenSearch: (channelId: string) => void;
    onStartDmChannel: (channelId: string) => void;
  }) => (
    <div data-testid="mock-mobile-info-view" data-channel-id={props.channelId}>
      <button type="button" data-testid="mock-info-back" onClick={props.onBack}>
        返回
      </button>
      <button type="button" data-testid="mock-info-search" onClick={() => props.onOpenSearch(props.channelId)}>
        搜本群
      </button>
      <button
        type="button"
        data-testid="mock-info-dm"
        onClick={() => props.onStartDmChannel('dm:user:global::agent:node-mac:friday-high')}
      >
        私聊
      </button>
    </div>
  ),
}));

vi.mock('@/modules/mobile-chat/MobileChatSearchView', () => ({
  MobileChatSearchView: (props: {
    channelId?: string;
    onBack: () => void;
    onSelectHit: (channelId: string, msgUid?: string) => void;
    registerOverlayDismiss?: (dismiss: (() => void) | null) => void;
  }) => (
    <div data-testid="mock-mobile-search-view" data-channel-id={props.channelId ?? ''}>
      <button type="button" data-testid="mock-search-back" onClick={props.onBack}>
        返回
      </button>
      <button
        type="button"
        data-testid="mock-search-hit"
        onClick={() => props.onSelectHit('project:proj-1', 'msg-hit-9')}
      >
        命中
      </button>
      <button
        type="button"
        data-testid="mock-search-open-lightbox"
        onClick={() => props.registerOverlayDismiss?.(mockSearchOverlayDismiss)}
      >
        搜索灯箱
      </button>
    </div>
  ),
}));

vi.mock('@/modules/mobile-chat/MobileFilePreviewView', () => ({
  MobileFilePreviewView: (props: { title: string; onBack: () => void }) => (
    <div data-testid="mock-mobile-file-preview-view" data-title={props.title}>
      <button type="button" data-testid="mock-file-back" onClick={props.onBack}>
        返回
      </button>
    </div>
  ),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    onlineNodes: [{ id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    activeNodeId: 'node-mac',
    selfPeerId: 'node-mac',
    isLoading: false,
    isNodeOffline: () => false,
  }),
}));

vi.mock('@/modules/agents', () => ({
  useAgentsOptional: () => ({
    agents: [
      {
        id: 'friday-high',
        nodeId: 'node-mac',
        name: '阿尔宙斯',
        role: '总控',
        provider: 'agy',
        sessionId: 'sess-owner',
        avatarPokemonId: 493,
        workspaceDir: '/w',
        launchCwd: '/w',
        status: 'active',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-12T00:00:00.000Z',
      },
      {
        id: 'eng-1',
        nodeId: 'node-mac',
        name: '工程 1 号',
        role: '工程全栈',
        provider: 'claude',
        sessionId: 'sess-1',
        avatarPokemonId: 8,
        workspaceDir: '/w',
        launchCwd: '/w',
        status: 'active',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-12T00:00:00.000Z',
      },
    ],
  }),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const buildValue = () => ({
    isOpen: true,
    channels: SAMPLE_CHANNELS,
    activeChannelId: 'group',
    activeChannel: SAMPLE_CHANNELS[0],
    messagesByChannel: {},
    messages: [],
    hasMore: false,
    isLoading: false,
    isLoadingChannels: false,
    isLoadingMembers: false,
    isLoadingOlder: false,
    isSending: false,
    error: null,
    unreadCount: 3,
    totalUnreadCount: 3,
    connectionStatus: mockConnectionStatus,
    notifications: [],
    members: SAMPLE_MEMBERS,
    unassignedTasks: [],
    memberNodes: [{ nodeId: 'node-mac', nodeName: 'MacBook', reachable: true, isLocal: true, platform: 'darwin' }],
    agentAvatarIndex: { byAgentId: new Map(), bySessionId: new Map(), byTaskKey: new Map(), byNodeTask: new Map() },
    blobSyncVersion: 0,
    sendNotice: null,
    clearSendNotice: vi.fn(),
    selectChannel: (...args: unknown[]) => mockSelectChannel(...args),
    setChannelHidden: vi.fn(),
    startDmChannel: (...args: unknown[]) => mockStartDmChannel(...args),
    openGroupChat: vi.fn(),
    setPanelActive: (...args: unknown[]) => mockSetPanelActive(...args),
    registerOpenGroupChatPanel: vi.fn(() => () => {}),
    refreshChannels: vi.fn(async () => {}),
    refreshMembers: vi.fn(async () => {}),
    refreshAgentAvatars: vi.fn(async () => {}),
    refreshMessages: vi.fn(async () => {}),
    loadOlderMessages: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => null),
    markRead: vi.fn(async () => {}),
    resumeAutoWakeup: vi.fn(async () => null),
    dismissNotification: vi.fn(),
  });
  return {
    ...actual,
    useGroupChat: () => buildValue(),
    useGroupChatOptional: () => buildValue(),
    useGroupChatDraftsOptional: () => null,
  };
});

vi.mock('@/modules/auth/context/AuthContext', () => ({
  useAuth: () => ({
    loginWithNodeToken: vi.fn(async () => ({ ok: true })),
    retry: vi.fn(async () => {}),
  }),
}));

const { MobileChatShell } = await import('@/modules/mobile-chat');
const { resolveInitialMobileStack } = await import('@/modules/mobile-chat/hooks/useMobileNavStack');
const { LanTokenLoginScreen } = await import('@/modules/auth');

beforeEach(() => {
  setCurrentSelfPeerId('node-mac');
  mockConnectionStatus = 'connected';
  mockSelectChannel.mockReset();
  mockSetPanelActive.mockReset();
  mockStartDmChannel.mockReset();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
});

describe('v3.4.0 Track 1 MobileChatShell, NavStack, ViewportLock, List & PWA/Login', () => {
  test('Screen 1 renders flat chronological list (zero section headers/node pills/bottom tab bar), busy dot, unread badge, and quiet observer entry', async () => {
    render(<MobileChatShell />);

    const shell = screen.getByTestId('mobile-chat-shell');
    expect(shell.getAttribute('data-route-kind')).toBe('list');

    // Top bar shows red-white color Poké Ball + FRIDAY (no online green dot / reconnecting text) and borderless '+' button.
    const headerBrandMark = screen.getByTestId('mobile-list-header').querySelector('[data-testid="pixel-dino-mark"]');
    expect(headerBrandMark?.getAttribute('data-brand-variant')).toBe('color');
    const mainGroupMark = screen
      .getByTestId('mobile-channel-row-group')
      .querySelector('[data-testid="pixel-dino-mark"]');
    expect(mainGroupMark?.getAttribute('data-brand-variant')).toBe('color');
    expect(screen.getByTestId('mobile-list-brand-title').textContent).toBe('FRIDAY');
    expect(screen.getByTestId('mobile-list-new-dm-btn')).toBeTruthy();
    expect(screen.getByTestId('mobile-list-search-trigger')).toBeTruthy();

    // Flat chronological order: project (21:31), main group (20:57), DM (20:44).
    const rows = Array.from(screen.getByTestId('mobile-channel-list-items').querySelectorAll('button')).map((el) =>
      el.getAttribute('data-testid'),
    );
    expect(rows).toEqual([
      'mobile-channel-row-project:proj-1',
      'mobile-channel-row-group',
      'mobile-channel-row-dm:user:global::agent:node-mac:friday-high',
    ]);

    expect(screen.getByTestId('mobile-channel-row-group').getAttribute('data-pinned')).toBe('false');

    // Project group strips " · 项目群" suffix, displays unread count 3, and omits MAC/WIN node pills.
    const projRow = screen.getByTestId('mobile-channel-row-project:proj-1');
    expect(projRow.textContent).toContain('Agent 任务管理系统');
    expect(projRow.textContent).not.toContain('项目群');
    expect(projRow.textContent).not.toContain('MAC');
    expect(screen.getByTestId('mobile-channel-unread-project:proj-1').textContent).toBe('3');

    // Observer channel is folded into the quiet bottom single-line entry.
    const observerEntry = screen.getByTestId('mobile-observer-entry');
    expect(observerEntry.textContent).toContain('员工协作 · 1');

    // Tapping observer entry pushes observer-list; tapping back pops via popstate.
    fireEvent.click(observerEntry);
    await screen.findByTestId('mobile-observer-list-view');
    expect(screen.getByTestId('mobile-observer-row-dm:agent:node-mac:eng-1::agent:node-mac:eng-2')).toBeTruthy();
  });

  test('Drill-down route stack syncs history.pushState/popstate, preserves list scrollTop, and handles ?channelId= deep links', async () => {
    expect(resolveInitialMobileStack('?channelId=project:proj-1')).toEqual([
      { kind: 'list' },
      { kind: 'chat', channelId: 'project:proj-1' },
    ]);
    expect(resolveInitialMobileStack('?openGroup=1')).toEqual([
      { kind: 'list' },
      { kind: 'chat', channelId: 'group' },
    ]);

    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    render(<MobileChatShell />);

    // Save list scroll position before drilling into chat.
    const listScroll = screen.getByTestId('mobile-channel-list-scroll');
    listScroll.scrollTop = 240;
    fireEvent.scroll(listScroll);

    // list -> chat -> info -> search -> chat(highlight)
    fireEvent.click(screen.getByTestId('mobile-channel-row-project:proj-1'));
    const convView = await screen.findByTestId('mock-mobile-conversation-view');
    expect(convView.getAttribute('data-channel-id')).toBe('project:proj-1');
    expect(pushStateSpy).toHaveBeenCalled();
    expect(mockSelectChannel).toHaveBeenCalledWith('project:proj-1');
    expect(mockSetPanelActive).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByTestId('mock-conv-info'));
    await screen.findByTestId('mock-mobile-info-view');

    fireEvent.click(screen.getByTestId('mock-info-search'));
    const searchView = await screen.findByTestId('mock-mobile-search-view');
    expect(searchView.getAttribute('data-channel-id')).toBe('project:proj-1');

    fireEvent.click(screen.getByTestId('mock-search-hit'));
    await waitFor(() => {
      expect(screen.getByTestId('mock-mobile-conversation-view').getAttribute('data-highlight')).toBe('msg-hit-9');
    });

    // Simulate popstate back to list (depth 0) -> restores list visibility and scrollTop.
    act(() => {
      window.dispatchEvent(
        new PopStateEvent('popstate', {
          state: { __fridayMobileStack: true, depth: 0, view: { kind: 'list' } },
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId('mobile-chat-shell').getAttribute('data-route-kind')).toBe('list');
    });
    expect(screen.getByTestId('mobile-channel-list-scroll').scrollTop).toBe(240);
    pushStateSpy.mockRestore();
  });

  test('useMobileViewportLock anchors full-screen at rest (top/bottom 0, height auto) and only shrinks to visualViewport when keyboard opens', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const mockVV = {
      height: 844,
      offsetTop: 0,
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    const origInnerHeight = window.innerHeight;
    const origVV = window.visualViewport;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVV });

    try {
      render(<MobileChatShell />);
      const shell = screen.getByTestId('mobile-chat-shell');
      expect(shell.style.height).toBe('auto');
      expect(shell.style.top).toBe('0px');
      expect(shell.style.bottom).toBe('0px');
      expect(shell.getAttribute('data-keyboard-open')).toBe('false');
      expect(document.documentElement.style.getPropertyValue('--friday-mobile-safe-bottom')).toBe(
        'max(10px, env(safe-area-inset-bottom))',
      );
      expect(document.documentElement.style.overflow).toBe('hidden');

      // Simulate iOS Safari virtual keyboard opening + viewport scrolling down 44px.
      mockVV.height = 510;
      mockVV.offsetTop = 44;
      await act(async () => {
        for (const fn of listeners.get('resize') ?? []) fn(new Event('resize'));
        for (const fn of listeners.get('scroll') ?? []) fn(new Event('scroll'));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      expect(shell.style.height).toBe('510px');
      expect(shell.style.top).toBe('44px');
      expect(shell.getAttribute('data-keyboard-open')).toBe('true');
      expect(document.documentElement.style.getPropertyValue('--friday-mobile-safe-bottom')).toBe('0px');

      // Closing virtual keyboard restores full-bleed inset anchoring with auto height.
      mockVV.height = 844;
      mockVV.offsetTop = 0;
      await act(async () => {
        for (const fn of listeners.get('resize') ?? []) fn(new Event('resize'));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(shell.style.height).toBe('auto');
      expect(shell.style.top).toBe('0px');
      expect(shell.style.bottom).toBe('0px');
      expect(shell.getAttribute('data-keyboard-open')).toBe('false');
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: origVV });
    }
  });

  test('PWA manifest, index.html dual theme-color, icons, and LanTokenLoginScreen meet mobile redlines', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/manifest.json'), 'utf8')) as {
      display: string;
      orientation: string;
      background_color: string;
      theme_color: string;
      description: string;
    };
    expect(manifest.display).toBe('standalone');
    expect(manifest.orientation).toBe('portrait');
    expect(manifest.background_color).toBe('#0D0F14');
    expect(manifest.theme_color).toBe('#0D0F14');
    expect(manifest.description).toBe('FRIDAY Multi-Agent Chat');

    for (const icon of ['icon-180x180.png', 'icon-192x192.png', 'icon-512x512.png']) {
      expect(fs.existsSync(path.join(REPO_ROOT, 'public/icons', icon))).toBe(true);
    }

    const html = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
    expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(html).toContain('name="apple-mobile-web-app-status-bar-style" content="black-translucent"');
    expect(html).toContain('media="(prefers-color-scheme: dark)"');
    expect(html).toContain('media="(prefers-color-scheme: light)"');
    expect(html).toContain('#0D0F14');
    expect(html).toContain('#F3F6FA');

    // Legacy conflicting PWA CSS overrides must stay deleted so standalone iPhone never develops a ~54-59pt bottom bar.
    const indexCss = fs.readFileSync(path.join(REPO_ROOT, 'src/index.css'), 'utf8');
    expect(indexCss).not.toContain('body.pwa-mode .fixed.inset-0');
    expect(indexCss).not.toContain('body.pwa-mode #root');
    expect(indexCss).toContain('html.friday-mobile-shell');
    expect(indexCss).toContain('calc(100% + env(safe-area-inset-top))');

    // Mobile login screen uses 16px (text-base) input and does not auto-focus on <768px mobile.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<LanTokenLoginScreen />);
    const tokenInput = screen.getByTestId('lan-token-input');
    expect(tokenInput.className).toContain('text-base');
    expect(document.activeElement).not.toBe(tokenInput);
  });

  test('useMobileViewportLock compensates for iOS Standalone PWA 59pt short-ICB bottom gap and restores seamlessly after keyboard close', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const mockVV = {
      height: 793,
      offsetTop: 0,
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    const origVV = window.visualViewport;
    const origScreen = window.screen;
    const origStandalone = (window.navigator as Navigator & { standalone?: boolean }).standalone;

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 393 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 793 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVV });
    Object.defineProperty(window, 'screen', { configurable: true, value: { width: 393, height: 852 } });
    Object.defineProperty(window.navigator, 'standalone', { configurable: true, value: true });

    try {
      const { unmount } = render(<MobileChatShell />);
      const shell = screen.getByTestId('mobile-chat-shell');

      // Resting standalone iPhone 15 Pro (screen=852, short ICB innerHeight=793 -> 59pt shortfall):
      // shell must expand to full physical 852px instead of stopping 59pt short!
      expect(shell.getAttribute('data-standalone-pwa')).toBe('true');
      expect(shell.getAttribute('data-keyboard-open')).toBe('false');
      expect(shell.style.top).toBe('0px');
      expect(shell.style.bottom).toBe('auto');
      expect(shell.style.height).toBe('852px');
      expect(document.documentElement.classList.contains('friday-mobile-shell')).toBe(true);
      expect(document.documentElement.style.minHeight).toBe('852px');
      expect(document.documentElement.style.getPropertyValue('--friday-mobile-safe-bottom')).toBe(
        'max(10px, env(safe-area-inset-bottom))',
      );

      // Virtual keyboard opens -> shrinks strictly to visualViewport and zeroes bottom safe-area inset.
      mockVV.height = 460;
      mockVV.offsetTop = 20;
      await act(async () => {
        for (const fn of listeners.get('resize') ?? []) fn(new Event('resize'));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(shell.getAttribute('data-keyboard-open')).toBe('true');
      expect(shell.style.height).toBe('460px');
      expect(shell.style.top).toBe('20px');
      expect(document.documentElement.style.getPropertyValue('--friday-mobile-safe-bottom')).toBe('0px');

      // Virtual keyboard closes -> cleanly restores full 852px physical height (zero 59pt bottom bar).
      mockVV.height = 793;
      mockVV.offsetTop = 0;
      await act(async () => {
        for (const fn of listeners.get('resize') ?? []) fn(new Event('resize'));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(shell.getAttribute('data-keyboard-open')).toBe('false');
      expect(shell.style.height).toBe('852px');
      expect(shell.style.top).toBe('0px');

      unmount();
      expect(document.documentElement.classList.contains('friday-mobile-shell')).toBe(false);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: origVV });
      Object.defineProperty(window, 'screen', { configurable: true, value: origScreen });
      Object.defineProperty(window.navigator, 'standalone', { configurable: true, value: origStandalone });
    }
  });

  test('useMobileViewportLock skips short-ICB height stretch in narrow desktop standalone PWA and iPad Split View', () => {
    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    const origVV = window.visualViewport;
    const origScreen = window.screen;
    const origMatchMedia = window.matchMedia;
    const origStandalone = (window.navigator as Navigator & { standalone?: boolean }).standalone;

    const mockVV = {
      height: 1868,
      offsetTop: 0,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    // Simulate portrait desktop standalone PWA window resized narrow (1080×1920 screen, 600×1868 window -> 52px shortfall).
    // Without the physicalWidth guard, this exact geometry previously mis-stretched height to 1920px!
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 600 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1868 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVV });
    Object.defineProperty(window, 'screen', { configurable: true, value: { width: 1080, height: 1920 } });
    Object.defineProperty(window.navigator, 'standalone', { configurable: true, value: false });
    window.matchMedia = ((query: string) => ({
      matches: query.includes('display-mode: standalone'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;

    try {
      const { unmount } = render(<MobileChatShell />);
      const shell = screen.getByTestId('mobile-chat-shell');

      expect(shell.getAttribute('data-standalone-pwa')).toBe('true');
      expect(shell.style.height).toBe('auto');
      expect(shell.style.bottom).toBe('0px');
      expect(document.documentElement.style.minHeight).toBe('');
      unmount();

      // Simulate portrait iPad Split View standalone (834×1194 screen, 500×1142 split pane -> 52px shortfall).
      // Without the physicalWidth guard, this exact geometry previously mis-stretched height to 1194px!
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1142 });
      Object.defineProperty(window, 'screen', { configurable: true, value: { width: 834, height: 1194 } });
      Object.defineProperty(window.navigator, 'standalone', { configurable: true, value: true });
      mockVV.height = 1142;

      const { unmount: unmountIpad } = render(<MobileChatShell />);
      const ipadShell = screen.getByTestId('mobile-chat-shell');
      expect(ipadShell.style.height).toBe('auto');
      expect(ipadShell.style.bottom).toBe('0px');
      expect(document.documentElement.style.minHeight).toBe('');
      unmountIpad();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: origVV });
      Object.defineProperty(window, 'screen', { configurable: true, value: origScreen });
      Object.defineProperty(window.navigator, 'standalone', { configurable: true, value: origStandalone });
      window.matchMedia = origMatchMedia;
    }
  });

  test('New-DM vaul drawer starts DM, transitions to chat, and closes first on Back popstate', async () => {
    mockStartDmChannel.mockResolvedValue({
      id: 'dm:user:global::agent:node-mac:eng-1',
    });

    render(<MobileChatShell />);

    // Open New-DM drawer from '+' button.
    fireEvent.click(screen.getByTestId('mobile-list-new-dm-btn'));
    await screen.findByTestId('mobile-new-dm-drawer');

    // Browser Back while drawer is open dismisses drawer first without popping route stack.
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    });
    await waitFor(() => {
      const drawer = screen.queryByTestId('mobile-new-dm-drawer');
      expect(drawer === null || drawer.getAttribute('data-state') === 'closed').toBe(true);
    });
    expect(screen.getByTestId('mobile-chat-shell').getAttribute('data-route-kind')).toBe('list');

    // Re-open drawer, filter, and pick an online agent -> calls startDmChannel, reuses depth-0 sentinel in-place (no history.back), and opens chat.
    const backSpy = vi.spyOn(window.history, 'back');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    fireEvent.click(screen.getByTestId('mobile-list-new-dm-btn'));
    const searchInput = await screen.findByTestId('mobile-new-dm-search');
    fireEvent.change(searchInput, { target: { value: '工程' } });

    backSpy.mockClear();
    replaceSpy.mockClear();
    const targetBtn = await screen.findByTestId('mobile-new-dm-item-agent:node-mac:eng-1');
    fireEvent.click(targetBtn);

    await waitFor(() => {
      expect(mockStartDmChannel).toHaveBeenCalledWith(
        expect.objectContaining({ toAgentId: 'eng-1', toNodeId: 'node-mac' }),
      );
    });
    const conv = await screen.findByTestId('mock-mobile-conversation-view');
    expect(conv.getAttribute('data-channel-id')).toBe('dm:user:global::agent:node-mac:eng-1');
    expect(backSpy).not.toHaveBeenCalled();
    expect(replaceSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        __fridayMobileStack: true,
        depth: 1,
        view: { kind: 'chat', channelId: 'dm:user:global::agent:node-mac:eng-1' },
      }),
      '',
    );
    backSpy.mockRestore();
    replaceSpy.mockRestore();
  });

  test('Mobile entry shell isolates desktop-heavy chunks and cleans up legacy mobile UI', () => {
    const appSource = fs.readFileSync(path.join(REPO_ROOT, 'src/App.tsx'), 'utf8');
    expect(appSource).toContain("import('@/modules/code-editor')");
    expect(appSource).not.toMatch(/^import\s+\{[^}]*StandaloneEditor[^}]*\}\s+from/m);

    const routeSource = fs.readFileSync(
      path.join(REPO_ROOT, 'src/modules/project-workspace/ProjectWorkspaceRoute.tsx'),
      'utf8',
    );
    expect(routeSource).toContain("import('@/modules/project-workspace/ProjectWorkspaceShell')");
    expect(routeSource).toContain('<MobileChatShell />');
    expect(routeSource).not.toContain('dockview');
    expect(routeSource).not.toContain('@xterm');
    expect(routeSource).not.toContain('monaco');
    expect(routeSource).not.toContain('@codemirror');

    const workspaceMainSource = fs.readFileSync(
      path.join(REPO_ROOT, 'src/modules/project-workspace/WorkspaceMain.tsx'),
      'utf8',
    );
    expect(workspaceMainSource).not.toContain('mobile-workspace-topbar');
    expect(workspaceMainSource).not.toContain('workspace-dockview-mobile');

    const groupSidebarSource = fs.readFileSync(
      path.join(REPO_ROOT, 'src/modules/group-chat/GroupChatSidebar.tsx'),
      'utf8',
    );
    expect(groupSidebarSource).not.toContain('mobile-chat-channels-drawer');
    expect(groupSidebarSource).not.toContain('mobile-chat-search-drawer');
    expect(groupSidebarSource).not.toContain('mobile-chat-members-drawer');

    // M-P1-3: no module-local types.ts and barrel only exports MobileChatShell.
    expect(fs.existsSync(path.join(REPO_ROOT, 'src/modules/mobile-chat/types.ts'))).toBe(false);
    const mobileBarrel = fs.readFileSync(path.join(REPO_ROOT, 'src/modules/mobile-chat/index.ts'), 'utf8').trim();
    expect(mobileBarrel).toBe("export { MobileChatShell } from '@/modules/mobile-chat/MobileChatShell';");
  });

  test('StrictMode navigation pushes only a single history entry and child overlays + DM jump work cleanly (M-P1-1 / M-P1-2)', async () => {
    mockChatOverlayDismiss.mockReset();
    mockSearchOverlayDismiss.mockReset();
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

    render(
      <StrictMode>
        <MobileChatShell />
      </StrictMode>,
    );

    pushStateSpy.mockClear();
    replaceStateSpy.mockClear();

    // 1. M-P1-1: Clicking a channel in React.StrictMode calls history.pushState exactly ONCE (no double push).
    fireEvent.click(screen.getByTestId('mobile-channel-row-project:proj-1'));
    await screen.findByTestId('mock-mobile-conversation-view');
    expect(pushStateSpy).toHaveBeenCalledTimes(1);

    // 2. M-P1-2: Opening a child lightbox in MobileConversationView makes Back dismiss the lightbox first without leaving chat.
    fireEvent.click(screen.getByTestId('mock-conv-open-lightbox'));
    fireEvent.click(screen.getByTestId('mock-conv-back'));
    expect(mockChatOverlayDismiss).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mobile-chat-shell').getAttribute('data-route-kind')).toBe('chat');

    // 3. M-P1-2 / M-P1-5 bridge: MobileConversationView's onStartDmChannel pushes the new DM channel onto the route stack.
    fireEvent.click(screen.getByTestId('mock-conv-start-dm'));
    await waitFor(() => {
      expect(screen.getByTestId('mock-mobile-conversation-view').getAttribute('data-channel-id')).toBe(
        'dm:user:global::agent:node-mac:eng-1',
      );
    });

    pushStateSpy.mockRestore();
    replaceStateSpy.mockRestore();
  });
});
