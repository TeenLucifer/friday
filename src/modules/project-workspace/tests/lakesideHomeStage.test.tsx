import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { IWatermarkPanelProps } from 'dockview-react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  isDarkMode: true,
  reducedMotion: false,
  nodes: [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', platform: 'darwin', status: 'online' as const, isLocal: true },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', platform: 'win32', status: 'online' as const, isLocal: false },
    { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', platform: 'linux', status: 'online' as const, isLocal: false },
  ],
  channels: [] as Array<Record<string, unknown>>,
  members: [] as Array<Record<string, unknown>>,
  messagesByChannel: {} as Record<string, Array<Record<string, unknown>>>,
  totalUnreadCount: 0,
  tasks: [] as Array<Record<string, unknown>>,
  agents: [] as Array<Record<string, unknown>>,
  openGroupChat: vi.fn(),
  startDmChannel: vi.fn(async () => ({ id: 'dm:standby-1' })),
  openKanban: vi.fn(),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({
    isDarkMode: mockState.isDarkMode,
    toggleDarkMode: vi.fn(),
    themeMode: mockState.isDarkMode ? 'dark' : 'light',
    setThemeMode: vi.fn(),
    reducedMotion: mockState.reducedMotion,
    setReducedMotion: vi.fn(),
  }),
  useThemeOptional: () => ({
    isDarkMode: mockState.isDarkMode,
    toggleDarkMode: vi.fn(),
    themeMode: mockState.isDarkMode ? 'dark' : 'light',
    setThemeMode: vi.fn(),
    reducedMotion: mockState.reducedMotion,
    setReducedMotion: vi.fn(),
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockState.nodes,
    activeNodeId: 'local',
    activeNode: mockState.nodes[0],
  }),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useGroupChatOptional: () => ({
      channels: mockState.channels,
      members: mockState.members,
      messagesByChannel: mockState.messagesByChannel,
      totalUnreadCount: mockState.totalUnreadCount,
      agentAvatarIndex: {
        byAgentId: new Map(),
        byTaskId: new Map(),
        bySessionId: new Map(),
      },
      openGroupChat: mockState.openGroupChat,
      startDmChannel: mockState.startDmChannel,
    }),
    useTasksSafe: () => ({
      tasks: mockState.tasks,
      snapshotsByNode: {
        local: { tasks: mockState.tasks },
      },
    }),
    usePublishedAgentsSnapshot: () => mockState.agents,
  };
});

import { CommandPalette, PaletteOpsProvider } from '@/modules/command-palette';
import { buildAgentAvatarIndex } from '@/modules/group-chat';
import { FRIDAY_OPEN_COMPANION_TERMINAL_EVENT } from '@/modules/project-workspace/CompanionTerminalDockHost';
import {
  arrangeCrewBusyCentered,
  buildAllActiveLakesideCrew,
  computeHomeUnreadSummary,
  computeLakesidePixelScale,
  FRIDAY_RETURN_HOME_EVENT,
  LakesideHomeActionsProvider,
  LakesideHomeStage,
  stabilizeCrewOrder,
  type LakesideCrewMember,
} from '@/modules/project-workspace/home';
import {
  __resetMegaVariantStoreForTests,
  setPreferredMegaVariant,
  setPreferredShinyVariant,
} from '@/shared/megaVariantStore';
import {
  clearAvailableProvidersCache,
  setNodeProviderProbes,
} from '@/shared/providerProbesStore';
import { FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT } from '@/modules/project-workspace/workbenchDetailNav';

function makeCrewMember(overrides: Partial<LakesideCrewMember> & { key: string; displayName: string }): LakesideCrewMember {
  return {
    agentId: overrides.key,
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    sessionId: `sess-${overrides.key}`,
    pokemonId: 386,
    pokemonSrc: '/avatars/pokemon/386.png',
    easterEggTitle: '外星人',
    isShiny: false,
    formName: null,
    busy: false,
    alive: true,
    isOwner: false,
    isFloating: false,
    ...overrides,
  };
}

describe('FRIDAY v3.4.4 Track 2 — Lakeside Home ("湖岸继续冒险") & ⌘K 返回首页', () => {
  beforeEach(() => {
    mockState.isDarkMode = true;
    mockState.reducedMotion = false;
    mockState.openGroupChat.mockClear();
    mockState.startDmChannel.mockClear();
    mockState.openKanban.mockClear();
    mockState.totalUnreadCount = 0;

    mockState.members = [
      {
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'sess-arceus',
        sessionLabel: '阿尔宙斯',
        role: 'owner',
        alive: true,
        busy: true,
        agentId: 'friday-high',
      },
      {
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-mew',
        sessionLabel: '梦幻',
        role: 'member',
        alive: true,
        busy: false,
        agentId: 'mew-pm',
      },
      {
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'pet-collar',
        taskTitle: '宠物项圈视觉优化',
        sessionId: 'sess-deoxys',
        sessionLabel: '代欧奇希斯',
        role: 'member',
        alive: true,
        busy: false,
        agentId: 'deoxys-ui',
      },
    ];

    mockState.agents = [
      {
        id: 'friday-high',
        nodeId: 'local',
        nodeName: 'MacBook',
        name: '阿尔宙斯',
        isCoordinator: true,
        provider: 'agy',
        sessionId: 'sess-arceus',
        avatarPokemonId: 493,
        status: 'active',
        alive: true,
        busy: true,
      },
      {
        id: 'mew-pm',
        nodeId: 'local',
        nodeName: 'MacBook',
        name: '梦幻',
        role: 'PM',
        provider: 'claude',
        sessionId: 'sess-mew',
        avatarPokemonId: 151,
        status: 'active',
        alive: true,
        busy: false,
      },
      {
        id: 'deoxys-ui',
        nodeId: 'local',
        nodeName: 'MacBook',
        name: '代欧奇希斯',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-deoxys',
        avatarPokemonId: 386,
        status: 'active',
        alive: true,
        busy: false,
      },
    ];

    mockState.tasks = [
      {
        id: 'task-management',
        nodeId: 'local',
        title: 'Agent 任务管理系统',
        status: 'in_progress',
        priority: 'high',
        repos: ['friday'],
        sessions: [],
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-13T09:50:00.000Z',
        checklist: { done: 2, total: 4 },
        taskDir: '/workbench/tasks/task-management',
        readmePath: '/workbench/tasks/task-management/README.md',
        files: [],
      },
      {
        id: 'pet-collar',
        nodeId: 'local',
        title: '宠物项圈视觉优化',
        status: 'in_progress',
        priority: 'medium',
        repos: ['collar'],
        sessions: [],
        createdAt: '2026-04-09T00:00:00.000Z',
        updatedAt: '2026-04-13T08:00:00.000Z',
        checklist: { done: 1, total: 3 },
        taskDir: '/workbench/tasks/pet-collar',
        readmePath: '/workbench/tasks/pet-collar/README.md',
        files: [],
      },
    ];

    mockState.channels = [
      {
        id: 'project:proj-1',
        kind: 'group',
        title: 'Agent 任务管理系统',
        projectNodeId: 'local',
        projectId: 'task-management',
        lastMessageAt: '2026-04-13T09:55:00.000Z',
        unreadCount: 3,
        participants: [
          { nodeId: 'local', taskId: '_friday', sessionId: 'sess-arceus', agentId: 'friday-high', label: '阿尔宙斯', avatarPokemonId: 493, kind: 'owner' },
          { nodeId: 'local', taskId: 'task-management', sessionId: 'sess-mew', agentId: 'mew-pm', label: '梦幻', avatarPokemonId: 151, kind: 'agent' },
        ],
      },
      {
        id: 'project:proj-2',
        kind: 'group',
        title: '宠物项圈视觉优化',
        projectNodeId: 'local',
        projectId: 'pet-collar',
        lastMessageAt: '2026-04-13T08:30:00.000Z',
        unreadCount: 1,
        participants: [
          { nodeId: 'local', taskId: 'pet-collar', sessionId: 'sess-deoxys', agentId: 'deoxys-ui', label: '代欧奇希斯', avatarPokemonId: 386, kind: 'agent' },
        ],
      },
    ];

    mockState.messagesByChannel = {
      'project:proj-1': [
        {
          msgUid: 'msg-att-1',
          channelId: 'project:proj-1',
          senderType: 'member',
          senderName: '阿尔宙斯',
          kind: 'chat',
          content: '请拍板最终方案',
          mentions: ['user:global'],
          needsUserAttention: true,
          createdAt: '2026-04-13T09:55:00.000Z',
        },
      ],
    };
    mockState.totalUnreadCount = 4;
  });

  afterEach(() => {
    cleanup();
  });

  test('computeLakesidePixelScale enforces tiered integer scaling (>=1040→3 / 700-1039→2 / <700→1)', () => {
    expect(computeLakesidePixelScale(1600)).toBe(3);
    expect(computeLakesidePixelScale(1040)).toBe(3);
    expect(computeLakesidePixelScale(1039)).toBe(2);
    expect(computeLakesidePixelScale(960)).toBe(2);
    expect(computeLakesidePixelScale(700)).toBe(2);
    expect(computeLakesidePixelScale(699)).toBe(1);
    expect(computeLakesidePixelScale(420)).toBe(1);
  });

  test('arrangeCrewBusyCentered centers busy partners (max 6) and stabilizeCrewOrder never reshuffles slots on status change', () => {
    const initial = arrangeCrewBusyCentered([
      makeCrewMember({ key: 'busy-1', displayName: '忙1', busy: true }),
      makeCrewMember({ key: 'busy-2', displayName: '忙2', busy: true }),
      makeCrewMember({ key: 'idle-1', displayName: '待1', busy: false }),
      makeCrewMember({ key: 'idle-2', displayName: '待2', busy: false }),
      makeCrewMember({ key: 'idle-3', displayName: '待3', busy: false }),
      makeCrewMember({ key: 'idle-4', displayName: '待4', busy: false }),
      makeCrewMember({ key: 'idle-5', displayName: '待5', busy: false }),
    ]);

    expect(initial).toHaveLength(6);
    expect(initial[2]?.busy).toBe(true);
    expect(initial[3]?.busy).toBe(true);
    const prevOrder = initial.map((m: LakesideCrewMember) => m.key);

    // Busy-1 finishes and idle-1 becomes busy -> slot order MUST NOT jump!
    const nextFlipped = initial.map((m: LakesideCrewMember) => {
      if (m.key === 'busy-1') return { ...m, busy: false };
      if (m.key === 'idle-1') return { ...m, busy: true };
      return m;
    });
    const stabilized = stabilizeCrewOrder(prevOrder, nextFlipped);
    expect(stabilized.map((m: LakesideCrewMember) => m.key)).toEqual(prevOrder);
  });

  test('computeHomeUnreadSummary prioritizes 待拍板 > @我 > 普通未读', () => {
    const needsDecision = computeHomeUnreadSummary({
      channels: [
        { id: 'c1', kind: 'project', name: 'P1', unreadCount: 2, lastMessageAt: '2026-04-13T09:00:00Z' } as never,
        { id: 'c2', kind: 'project', name: 'P2', unreadCount: 5, lastMessageAt: '2026-04-13T10:00:00Z' } as never,
      ],
      messagesByChannel: {
        c1: [{ msgUid: 'm1', senderType: 'member', needsUserAttention: true, mentions: [], content: '请拍板', createdAt: '2026-04-13T09:00:00Z' } as never],
        c2: [{ msgUid: 'm2', senderType: 'member', needsUserAttention: false, mentions: ['user:global'], content: '@我', createdAt: '2026-04-13T10:00:00Z' } as never],
      },
      totalUnreadCount: 7,
    });
    expect(needsDecision.attentionCount).toBe(1);
    expect(needsDecision.topChannelId).toBe('c1');
    expect(needsDecision.badgeCount).toBe(7);
    expect(needsDecision.label).toBe('查看未读');

    const atMe = computeHomeUnreadSummary({
      channels: [
        { id: 'c2', kind: 'group', title: 'P2', unreadCount: 3, lastMessageAt: '2026-04-13T10:00:00Z' } as never,
      ],
      messagesByChannel: {
        c2: [{ msgUid: 'm2', senderType: 'member', needsUserAttention: false, mentions: ['user:global'], content: '@我', createdAt: '2026-04-13T10:00:00Z' } as never],
      },
      totalUnreadCount: 3,
    });
    expect(atMe.mentionCount).toBe(1);
    expect(atMe.topChannelId).toBe('c2');
    expect(atMe.label).toBe('查看未读');
  });

  test('renders dark starry night (silver logo) and light Daylight A (classic logo) with reducedMotion support and MAC · WIN · LINUX footer', () => {
    const { rerender } = render(
      <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
        <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
      </LakesideHomeActionsProvider>,
    );

    const stage = screen.getByTestId('friday-home-watermark');
    expect(stage.getAttribute('data-theme')).toBe('dark');
    expect(stage.getAttribute('data-reduced-motion')).toBe('false');
    expect(within(stage).getByRole('img', { name: 'FRIDAY' }).getAttribute('data-variant')).toBe('silver');
    expect(screen.getByTestId('friday-home-status').textContent).toContain('MAC · WIN · LINUX');
    expect(screen.getByTestId('friday-home-shortcuts').textContent).toContain('命令面板');

    mockState.isDarkMode = false;
    mockState.reducedMotion = true;
    rerender(
      <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
        <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
      </LakesideHomeActionsProvider>,
    );

    expect(screen.getByTestId('friday-home-watermark').getAttribute('data-theme')).toBe('light');
    expect(screen.getByTestId('friday-home-watermark').getAttribute('data-reduced-motion')).toBe('true');
    expect(within(screen.getByTestId('friday-home-watermark')).getByRole('img', { name: 'FRIDAY' }).getAttribute('data-variant')).toBe('classic');
  });

  test('lakeside crew: busy shows PixelBusyMatrix & opens companion terminal; standby stays colorful & opens DM; hover reveals golden Easter-egg nameplate', async () => {
    const terminalEvents: Array<Record<string, unknown>> = [];
    const onOpenTerminal = (event: Event) => {
      terminalEvents.push((event as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onOpenTerminal);

    try {
      render(
        <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
          <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
        </LakesideHomeActionsProvider>,
      );

      const busyBtn = screen.getByTestId('lakeside-crew-btn-local:agent:friday-high');
      const standbyBtn = screen.getByTestId('lakeside-crew-btn-local:agent:mew-pm');
      expect(screen.getByTestId('lakeside-crew-busy-local:agent:friday-high')).toBeTruthy();
      expect(screen.queryByTestId('lakeside-crew-busy-local:agent:mew-pm')).toBeNull();
      expect(standbyBtn.className.includes('grayscale')).toBe(false);

      // Hover busy partner reveals pixel nameplate with golden Easter-egg title ("创世神").
      fireEvent.mouseEnter(busyBtn);
      const nameplate = screen.getByTestId('lakeside-crew-nameplate-local:agent:friday-high');
      expect(nameplate.textContent).toContain('阿尔宙斯');
      expect(nameplate.textContent).toContain('创世神');

      // Click busy partner -> dispatches FRIDAY_OPEN_COMPANION_TERMINAL_EVENT.
      fireEvent.click(busyBtn);
      expect(terminalEvents).toHaveLength(1);
      expect(terminalEvents[0]?.taskId).toBe('_friday');
      expect(terminalEvents[0]?.sessionId).toBe('sess-arceus');

      // Click standby partner -> starts DM & opens group chat.
      fireEvent.click(standbyBtn);
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockState.startDmChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          toNodeId: 'local',
          toTaskId: 'task-management',
          toAgentId: 'mew-pm',
        }),
      );
      expect(mockState.openGroupChat).toHaveBeenCalledWith('dm:standby-1');
    } finally {
      window.removeEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, onOpenTerminal);
    }
  });

  test('2-row GBA menu defaults to 最近项目 (unread never steals Enter), Level-2 live-switches lakeside crew on ↑/↓/hover, Esc restores crew, and modal/input guards keyboard', () => {
    const detailEvents: Array<Record<string, unknown>> = [];
    const onDetail = (event: Event) => {
      detailEvents.push((event as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, onDetail);

    try {
      render(
        <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
          <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
        </LakesideHomeActionsProvider>,
      );

      // Default active row is Row 0 ("最近项目") even with 待拍板 unread!
      const recentRow = screen.getByTestId('lakeside-home-menu-recent');
      const unreadRow = screen.getByTestId('lakeside-home-menu-unread');
      expect(recentRow.getAttribute('aria-current')).toBe('true');
      expect(unreadRow.getAttribute('aria-current')).toBeNull();
      expect(unreadRow.getAttribute('data-unread-priority')).toBe('attention');
      expect(unreadRow.textContent).toContain('查看未读');

      // Initially shows all 3 active lakeside partners.
      expect(screen.getByTestId('lakeside-crew-btn-local:agent:friday-high')).toBeTruthy();
      expect(screen.getByTestId('lakeside-crew-btn-local:agent:mew-pm')).toBeTruthy();
      expect(screen.getByTestId('lakeside-crew-btn-local:agent:deoxys-ui')).toBeTruthy();

      // Modal guard: when a dialog is open, pressing Enter must NOT open Level-2 submenu.
      const fakeDialog = document.createElement('div');
      fakeDialog.setAttribute('role', 'dialog');
      document.body.appendChild(fakeDialog);
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(screen.queryByTestId('lakeside-home-submenu')).toBeNull();
      document.body.removeChild(fakeDialog);

      // Press Enter -> expands Level-2 project picker & live-switches crew to Project 0 (阿尔宙斯 + 梦幻, NOT 代欧奇希斯).
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(screen.getByTestId('lakeside-home-submenu')).toBeTruthy();
      expect(screen.getByTestId('lakeside-crew-btn-local:agent:mew-pm')).toBeTruthy();
      expect(screen.queryByTestId('lakeside-crew-btn-local:agent:deoxys-ui')).toBeNull();

      // ArrowDown selects Project 1 ("宠物项圈视觉优化") & live-switches lakeside crew to 代欧奇希斯!
      fireEvent.keyDown(window, { key: 'ArrowDown' });
      expect(screen.getByTestId('lakeside-home-project-row-1').getAttribute('aria-current')).toBe('true');
      expect(screen.getByTestId('lakeside-crew-btn-local:agent:deoxys-ui')).toBeTruthy();
      expect(screen.queryByTestId('lakeside-crew-btn-local:agent:mew-pm')).toBeNull();

      // Pressing Enter opens selected project in Workbench.
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(detailEvents).toHaveLength(1);
      expect(detailEvents[0]).toEqual({ kind: 'project', id: 'pet-collar', nodeId: 'local' });

      // Re-open Level-2 and press Escape -> returns to Level 1 & restores full active lakeside crew!
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(screen.getByTestId('lakeside-home-submenu')).toBeTruthy();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('lakeside-home-submenu')).toBeNull();
      expect(screen.getByTestId('lakeside-crew-btn-local:agent:deoxys-ui')).toBeTruthy();
      expect(screen.getByTestId('lakeside-crew-btn-local:agent:mew-pm')).toBeTruthy();
    } finally {
      window.removeEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, onDetail);
    }
  });

  test('CommandPalette opens via ⌘K, renders "返回首页" action, and dispatches FRIDAY_RETURN_HOME_EVENT', () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    if (!prevResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    const returnHomeEvents: number[] = [];
    const onReturnHome = () => {
      returnHomeEvents.push(Date.now());
    };
    window.addEventListener(FRIDAY_RETURN_HOME_EVENT, onReturnHome);

    try {
      render(
        <PaletteOpsProvider>
          <CommandPalette
            selectedProject={null}
            onStartNewChat={vi.fn()}
            onOpenSettings={vi.fn()}
            onReturnHome={() => {
              window.dispatchEvent(new CustomEvent(FRIDAY_RETURN_HOME_EVENT));
            }}
          />
        </PaletteOpsProvider>,
      );

      fireEvent.keyDown(document, { key: 'k', metaKey: true });
      const returnHomeItem = screen.getByTestId('command-palette-return-home');
      expect(returnHomeItem.textContent).toContain('返回首页');
      fireEvent.click(returnHomeItem);
      expect(returnHomeEvents).toHaveLength(1);
    } finally {
      window.removeEventListener(FRIDAY_RETURN_HOME_EVENT, onReturnHome);
      if (!prevResizeObserver) {
        delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
      }
    }
  });

  test('Gate 1 Bug 1: click 最近项目 -> Esc -> Enter -> ArrowDown -> Enter syncs focus to project row and opens detail (while deliberate focus on Back preserves Back)', () => {
    const detailEvents: Array<Record<string, unknown>> = [];
    const onDetail = (event: Event) => {
      detailEvents.push((event as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, onDetail);

    try {
      render(
        <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
          <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
        </LakesideHomeActionsProvider>,
      );

      // Exact repro sequence: click 最近项目 -> Esc -> Enter -> ArrowDown -> Enter
      fireEvent.click(screen.getByTestId('lakeside-home-menu-recent'));
      expect(screen.getByTestId('lakeside-home-submenu')).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByTestId('lakeside-home-project-row-0'));

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('lakeside-home-submenu')).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('lakeside-home-menu-recent'));

      fireEvent.keyDown(window, { key: 'Enter' });
      expect(screen.getByTestId('lakeside-home-submenu')).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByTestId('lakeside-home-project-row-0'));

      // Even if focus wandered onto the Back button, ArrowDown moves focus straight onto the project row.
      const backBtn = screen.getByTestId('lakeside-home-submenu-back');
      backBtn.focus();
      expect(document.activeElement).toBe(backBtn);

      fireEvent.keyDown(window, { key: 'ArrowDown' });
      const row1 = screen.getByTestId('lakeside-home-project-row-1');
      expect(document.activeElement).toBe(row1);

      fireEvent.keyDown(window, { key: 'Enter' });
      expect(detailEvents).toHaveLength(1);
      expect(detailEvents[0]).toEqual({ kind: 'project', id: 'pet-collar', nodeId: 'local' });

      // Deliberate focus on Back button: window Enter listener does NOT hijack it to open a project.
      fireEvent.click(screen.getByTestId('lakeside-home-menu-recent'));
      const backBtn2 = screen.getByTestId('lakeside-home-submenu-back');
      backBtn2.focus();
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(detailEvents).toHaveLength(1);
      fireEvent.click(backBtn2);
      expect(screen.queryByTestId('lakeside-home-submenu')).toBeNull();
    } finally {
      window.removeEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, onDetail);
    }
  });

  test('Gate 1 Bug 2: excludes archived projects, renders empty lakeside for 0-member project (no global fallback), and keeps per-project crew slot order stable across busy/idle flips', () => {
    mockState.tasks = [
      ...mockState.tasks,
      {
        id: 'empty-proj',
        nodeId: 'local',
        title: '空成员项目',
        status: 'in_progress',
        priority: 'low',
        repos: [],
        sessions: [],
        createdAt: '2026-04-08T00:00:00.000Z',
        updatedAt: '2026-04-13T07:00:00.000Z',
        checklist: { done: 0, total: 0 },
        taskDir: '/workbench/tasks/empty-proj',
        readmePath: '/workbench/tasks/empty-proj/README.md',
        files: [],
      },
      {
        id: 'archived-proj',
        nodeId: 'local',
        title: '已归档历史项目',
        status: 'archived',
        priority: 'low',
        repos: [],
        sessions: [],
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-13T09:59:00.000Z',
        checklist: { done: 1, total: 1 },
        taskDir: '/workbench/tasks/archived-proj',
        readmePath: '/workbench/tasks/archived-proj/README.md',
        files: [],
      },
    ];
    mockState.channels = [
      ...mockState.channels,
      {
        id: 'project:proj-archived',
        kind: 'group',
        title: '已归档历史项目',
        projectNodeId: 'local',
        projectId: 'archived-proj',
        projectStatus: 'archived',
        lastMessageAt: '2026-04-13T09:59:00.000Z',
        unreadCount: 0,
        participants: [],
      },
    ];

    const { rerender } = render(
      <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
        <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
      </LakesideHomeActionsProvider>,
    );

    fireEvent.click(screen.getByTestId('lakeside-home-menu-recent'));
    const submenu = screen.getByTestId('lakeside-home-submenu');
    // Archived project MUST NOT appear in recent project picker!
    expect(submenu.textContent).not.toContain('已归档历史项目');
    expect(submenu.textContent).toContain('空成员项目');

    // Record initial per-project crew slot order for Project 0 (阿尔宙斯 + 梦幻).
    const readCrewOrder = () =>
      Array.from(screen.getByTestId('lakeside-home-crew').querySelectorAll('[data-testid^="lakeside-crew-slot-"]'))
        .map((el) => el.getAttribute('data-testid'));
    const project0InitialOrder = readCrewOrder();
    expect(project0InitialOrder).toHaveLength(2);

    // Flip busy state within Project 0 (阿尔宙斯 idle, 梦幻 busy) -> standing slots MUST NOT reshuffle!
    mockState.members = mockState.members.map((m) => {
      if (m.agentId === 'friday-high') return { ...m, busy: false };
      if (m.agentId === 'mew-pm') return { ...m, busy: true };
      return m;
    });
    mockState.agents = mockState.agents.map((a) => {
      if (a.id === 'friday-high') return { ...a, busy: false };
      if (a.id === 'mew-pm') return { ...a, busy: true };
      return a;
    });
    rerender(
      <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
        <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
      </LakesideHomeActionsProvider>,
    );
    expect(readCrewOrder()).toEqual(project0InitialOrder);

    // Navigate to empty project (index 2: 空成员项目) -> lakeside MUST show 0 sprites (NO fallback to global crew!).
    fireEvent.mouseEnter(screen.getByTestId('lakeside-home-project-row-2'));
    expect(readCrewOrder()).toHaveLength(0);
  });

  test('Gate 1 Bug 3: Level-1 Escape dismisses non-destructive Home overlay when background panels exist', () => {
    const onDismissHomeOverlay = vi.fn();
    render(
      <LakesideHomeActionsProvider
        value={{
          openKanban: mockState.openKanban,
          openGroupChat: mockState.openGroupChat,
          hasBackgroundPanels: true,
          onDismissHomeOverlay,
        }}
      >
        <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
      </LakesideHomeActionsProvider>,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDismissHomeOverlay).toHaveBeenCalledTimes(1);
  });

  test('Gate 1 R2: computeHomeUnreadSummary inspects exact unread tail (alreadyReadAttention / unreadAttention / oldestOf26 / alreadyReadMention)', () => {
    const ch = (id: string, sec: number, unreadCount: number) => ({
      id,
      kind: 'group',
      unreadCount,
      updatedAt: `2026-12-13T00:00:0${sec}Z`,
    });
    const plain = (n: number) => ({ senderType: 'member', sortKey: String(n).padStart(3, '0') });
    const attention = { senderType: 'member', sortKey: '003', needsUserAttention: true };
    const mention = { senderType: 'member', sortKey: '004', mentions: ['user:global'] };

    // 1. alreadyReadAttention: channel A has [attention, plain] with unread=1 -> only plain is unread -> B (@me) wins!
    expect(
      computeHomeUnreadSummary({
        channels: [ch('a', 1, 1) as never, ch('b', 2, 1) as never],
        messagesByChannel: { a: [attention, plain(4)] as never, b: [mention] as never },
      }).topChannelId,
    ).toBe('b');

    // 2. unreadAttention: channel A has [attention, plain] with unread=2 -> attention is unread -> A wins!
    expect(
      computeHomeUnreadSummary({
        channels: [ch('a', 1, 2) as never, ch('b', 2, 1) as never],
        messagesByChannel: { a: [attention, plain(4)] as never, b: [mention] as never },
      }).topChannelId,
    ).toBe('a');

    // 3. oldestOf26: channel A has 26 unread where #1 is attention -> A wins (no 25-item cap truncation)!
    expect(
      computeHomeUnreadSummary({
        channels: [ch('a', 1, 26) as never, ch('b', 2, 1) as never],
        messagesByChannel: {
          a: [attention, ...Array.from({ length: 25 }, (_, i) => plain(i + 4))] as never,
          b: [mention] as never,
        },
      }).topChannelId,
    ).toBe('a');

    // 4. alreadyReadMention: channel A has [mention, plain] with unread=1 (older) -> B (newer plain) wins!
    expect(
      computeHomeUnreadSummary({
        channels: [ch('a', 1, 1) as never, ch('b', 2, 1) as never],
        messagesByChannel: { a: [mention, plain(5)] as never, b: [plain(4)] as never },
      }).topChannelId,
    ).toBe('b');
  });

  test('Gate 1 R2: keyboard guard ignores [role="menu"], [role="listbox"], .xterm, and interactive buttons outside LakesideHomeStage', () => {
    render(
      <div>
        <button type="button" data-testid="external-rail-btn">
          外部左轨按钮
        </button>
        <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
          <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
        </LakesideHomeActionsProvider>
      </div>,
    );

    // 1. Focus on external rail button -> Enter must NOT open Level-2 submenu.
    const railBtn = screen.getByTestId('external-rail-btn');
    railBtn.focus();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(screen.queryByTestId('lakeside-home-submenu')).toBeNull();

    // 2. Open [role="menu"] -> Enter / ArrowDown must NOT hijack menu navigation.
    railBtn.blur();
    const fakeMenu = document.createElement('div');
    fakeMenu.setAttribute('role', 'menu');
    document.body.appendChild(fakeMenu);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(screen.queryByTestId('lakeside-home-submenu')).toBeNull();
    document.body.removeChild(fakeMenu);

    // 3. Focus inside .xterm -> Enter must NOT hijack terminal.
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermInner = document.createElement('div');
    xtermInner.tabIndex = 0;
    xterm.appendChild(xtermInner);
    document.body.appendChild(xterm);
    xtermInner.focus();
    fireEvent.keyDown(xtermInner, { key: 'Enter' });
    expect(screen.queryByTestId('lakeside-home-submenu')).toBeNull();
    document.body.removeChild(xterm);
  });

  test('Gate 1 R8: compact stage (companion terminal open) uses container-bound inner list scroll, preventScroll focus, and resets on expand', () => {
    // Prepare 5 projects so Level-2 list needs inner scroll on short stage.
    mockState.tasks = Array.from({ length: 5 }, (_, idx) => ({
      id: `proj-${idx}`,
      nodeId: 'local',
      title: `项目 ${idx + 1}`,
      status: 'in_progress',
      priority: 'medium',
      repos: [],
      sessions: [],
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: `2026-04-13T0${5 - idx}:00:00.000Z`,
      checklist: { done: 0, total: 1 },
      taskDir: `/workbench/tasks/proj-${idx}`,
      readmePath: `/workbench/tasks/proj-${idx}/README.md`,
      files: [],
    }));
    mockState.channels = [];

    let roCallback: ResizeObserverCallback | null = null;
    const prevResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      render(
        <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
          <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
        </LakesideHomeActionsProvider>,
      );

      const stage = screen.getByTestId('friday-home-watermark');
      let currentHeight = 418;
      vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(
        () =>
          ({
            top: 0,
            bottom: currentHeight,
            left: 0,
            right: 1280,
            width: 1280,
            height: currentHeight,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          }) as DOMRect,
      );

      // Simulate companion terminal opening -> stage height shrinks to 418px (<520px).
      act(() => {
        roCallback?.([], {} as ResizeObserver);
      });
      expect(stage.getAttribute('data-compact-stage')).toBe('true');

      // Open Level-2 5-item submenu: inner project list has pure flex overflow-y-auto (NO viewport `30vh` cap!) & footer is shrink-0.
      fireEvent.click(screen.getByTestId('lakeside-home-menu-recent'));
      const list = screen.getByTestId('lakeside-home-project-list');
      expect(list.className).toContain('overflow-y-auto');
      expect(list.className).toContain('min-h-0');
      expect(list.className).not.toContain('30vh');
      expect(screen.getByTestId('friday-home-footer').className).toContain('shrink-0');

      // ArrowDown through all 5 items uses focus({ preventScroll: true }) and scrolls ONLY the inner project list, keeping stage.scrollTop === 0!
      const row4 = screen.getByTestId('lakeside-home-project-row-4');
      const focusSpy = vi.spyOn(row4, 'focus');
      Object.defineProperty(list, 'clientHeight', { value: 110, configurable: true });
      Object.defineProperty(row4, 'offsetTop', { value: 176, configurable: true });
      Object.defineProperty(row4, 'offsetHeight', { value: 44, configurable: true });
      stage.scrollTop = 24;

      for (let i = 0; i < 4; i += 1) {
        fireEvent.keyDown(window, { key: 'ArrowDown' });
      }
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
      expect(list.scrollTop).toBeGreaterThan(0);
      expect(stage.scrollTop).toBe(0);

      // Simulate collapsing companion terminal -> stage expands back to 720px -> compact mode resets cleanly!
      currentHeight = 720;
      act(() => {
        roCallback?.([], {} as ResizeObserver);
      });
      expect(stage.getAttribute('data-compact-stage')).toBe('false');
      expect(stage.scrollTop).toBe(0);
    } finally {
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  test('buildAllActiveLakesideCrew renders Mega Evolution sprites from agentAvatarIndex and preserves floating semantics', () => {
    try {
      setNodeProviderProbes('local', [
        {
          provider: 'codex',
          installed: true,
          binaryPath: '/usr/local/bin/codex',
          version: '0.118.0',
          supportsManagedAgent: true,
          defaultModel: 'gpt-6.3-astra',
          defaultReasoningEffort: 'high',
          models: [
            {
              id: 'gpt-6.3-astra',
              defaultReasoningEffort: 'medium',
              supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
            },
          ],
        },
        {
          provider: 'claude',
          installed: true,
          binaryPath: '/usr/local/bin/claude',
          version: '2.1.0',
          supportsManagedAgent: true,
          defaultModel: 'claude-opus-4-6',
          defaultReasoningEffort: 'high',
          models: [
            {
              id: 'claude-opus-4-6',
              defaultReasoningEffort: 'medium',
              supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
            },
          ],
        },
      ]);

      const sampleAgents = [
        {
          id: 'agent-charizard',
          nodeId: 'local',
          nodeName: 'MacBook',
          name: '工程 2 号',
          sessionId: 'sess-charizard',
          isCoordinator: false,
          provider: 'codex',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          status: 'active' as const,
          alive: true,
          busy: false,
          avatarPokemonId: 6,
          workspaceDir: '/tmp/charizard',
          launchCwd: '/tmp/charizard',
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
        {
          id: 'agent-gengar',
          nodeId: 'local',
          nodeName: 'MacBook',
          name: '幽灵工程师',
          sessionId: 'sess-gengar',
          isCoordinator: false,
          provider: 'claude',
          model: 'claude-opus-4-6',
          reasoningEffort: 'max',
          status: 'active' as const,
          alive: true,
          busy: true,
          avatarPokemonId: 94,
          workspaceDir: '/tmp/gengar',
          launchCwd: '/tmp/gengar',
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
        {
          id: 'agent-normal',
          nodeId: 'local',
          nodeName: 'MacBook',
          name: '普通喷火龙',
          sessionId: 'sess-normal',
          isCoordinator: false,
          provider: 'codex',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'high',
          status: 'active' as const,
          alive: true,
          busy: false,
          avatarPokemonId: 6,
          workspaceDir: '/tmp/normal',
          launchCwd: '/tmp/normal',
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
      ];

      setPreferredMegaVariant('local', 'agent-charizard', 'y');
      const megaIndex = buildAgentAvatarIndex(sampleAgents, { resolveMega: true });
      const crew = buildAllActiveLakesideCrew({
        members: [],
        agents: sampleAgents,
        agentAvatarIndex: megaIndex,
      });

      const charizard = crew.find((member) => member.agentId === 'agent-charizard');
      const gengar = crew.find((member) => member.agentId === 'agent-gengar');
      const normal = crew.find((member) => member.agentId === 'agent-normal');

      expect(charizard?.pokemonId).toBe(10035);
      expect(charizard?.pokemonSrc).toBe('/avatars/pokemon/10035.png');
      expect(charizard?.easterEggTitle).toBe('老喷');
      expect(gengar?.pokemonId).toBe(10038);
      expect(gengar?.pokemonSrc).toBe('/avatars/pokemon/10038.png');
      expect(gengar?.isFloating).toBe(true);
      expect(normal?.pokemonId).toBe(6);
      expect(normal?.pokemonSrc).toBe('/avatars/pokemon/6.png');
    } finally {
      __resetMegaVariantStoreForTests();
      clearAvailableProvidersCache();
    }
  });

  test('LakesideHomeStage displays Shiny sprite, floating hover, shiny form name + easter-egg title in hover nameplate, and updates reactively when shiny toggles', () => {
    try {
      setNodeProviderProbes('local', [
        {
          provider: 'codex',
          installed: true,
          binaryPath: '/usr/local/bin/codex',
          version: '0.118.0',
          supportsManagedAgent: true,
          defaultModel: 'gpt-6.3-astra',
          defaultReasoningEffort: 'high',
          models: [
            {
              id: 'gpt-6.3-astra',
              defaultReasoningEffort: 'medium',
              supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
            },
          ],
        },
      ]);

      mockState.members = [];
      mockState.tasks = [];
      mockState.channels = [];
      mockState.agents = [
        {
          id: 'agent-rayquaza',
          nodeId: 'local',
          nodeName: 'MacBook',
          name: '裂空座',
          sessionId: 'sess-ray',
          isCoordinator: false,
          provider: 'codex',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          status: 'active',
          alive: true,
          busy: false,
          avatarPokemonId: 384,
          workspaceDir: '/tmp/ray',
          launchCwd: '/tmp/ray',
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        {
          id: 'agent-charizard',
          nodeId: 'local',
          nodeName: 'MacBook',
          name: '工程 2 号',
          sessionId: 'sess-char',
          isCoordinator: false,
          provider: 'codex',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          status: 'active',
          alive: true,
          busy: false,
          avatarPokemonId: 6,
          workspaceDir: '/tmp/char',
          launchCwd: '/tmp/char',
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
      ];

      setPreferredShinyVariant('local', 'agent-rayquaza', 'shiny');
      setPreferredMegaVariant('local', 'agent-charizard', 'y');
      setPreferredShinyVariant('local', 'agent-charizard', 'shiny');

      render(
        <LakesideHomeActionsProvider value={{ openKanban: mockState.openKanban, openGroupChat: mockState.openGroupChat }}>
          <LakesideHomeStage containerApi={{} as IWatermarkPanelProps['containerApi']} />
        </LakesideHomeActionsProvider>,
      );

      // 1. Shiny Mega Rayquaza: 10079-shiny.png + floating + hover nameplate shows BOTH 黑色超级烈空坐 and 天空之龙
      const raySlot = screen.getByTestId('lakeside-crew-slot-local:agent:agent-rayquaza');
      expect(raySlot.getAttribute('data-shiny-active')).toBe('true');
      expect(raySlot.getAttribute('data-pokemon-id')).toBe('30079');
      const rayImg = raySlot.querySelector('img') as HTMLImageElement;
      expect(rayImg.getAttribute('src')).toBe('/avatars/pokemon/10079-shiny.png');
      expect(rayImg.className).toContain('mb-3.5'); // floating preserved

      const rayBtn = screen.getByTestId('lakeside-crew-btn-local:agent:agent-rayquaza');
      expect(rayBtn.getAttribute('aria-label')).toContain('天空之龙');
      expect(rayBtn.getAttribute('aria-label')).toContain('★黑色超级烈空坐');
      fireEvent.mouseEnter(rayBtn);
      const rayNameplate = screen.getByTestId('lakeside-crew-nameplate-local:agent:agent-rayquaza');
      expect(rayNameplate.textContent).toContain('天空之龙');
      const rayFormLine = screen.getByTestId('lakeside-crew-form-local:agent:agent-rayquaza');
      expect(rayFormLine.textContent).toContain('★');
      expect(rayFormLine.textContent).toContain('黑色超级烈空坐');

      // 2. Shiny Dual-Mega Charizard Y: 10035-shiny.png + hover nameplate shows 老喷 + ★闪光超级喷火龙Y
      const charSlot = screen.getByTestId('lakeside-crew-slot-local:agent:agent-charizard');
      expect(charSlot.getAttribute('data-shiny-active')).toBe('true');
      const charBtn = screen.getByTestId('lakeside-crew-btn-local:agent:agent-charizard');
      fireEvent.mouseEnter(charBtn);
      const charNameplate = screen.getByTestId('lakeside-crew-nameplate-local:agent:agent-charizard');
      expect(charNameplate.textContent).toContain('老喷');
      expect(screen.getByTestId('lakeside-crew-form-local:agent:agent-charizard').textContent).toContain('闪光超级喷火龙 Y');

      // 3. Reactive toggle OFF on Rayquaza updates LakesideHomeStage immediately (no reload needed)
      act(() => {
        setPreferredShinyVariant('local', 'agent-rayquaza', 'normal');
      });
      fireEvent.mouseEnter(screen.getByTestId('lakeside-crew-btn-local:agent:agent-rayquaza'));
      const updatedRaySlot = screen.getByTestId('lakeside-crew-slot-local:agent:agent-rayquaza');
      expect(updatedRaySlot.getAttribute('data-shiny-active')).toBe('false');
      expect((updatedRaySlot.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe('/avatars/pokemon/10079.png');
      const updatedRayForm = screen.getByTestId('lakeside-crew-form-local:agent:agent-rayquaza');
      expect(updatedRayForm.textContent).toBe('超级烈空坐');
      expect(updatedRayForm.textContent).not.toContain('★');
    } finally {
      __resetMegaVariantStoreForTests();
      clearAvailableProvidersCache();
    }
  });
});
