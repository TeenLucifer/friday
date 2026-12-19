import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React, { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import CompanionTerminalDockHost, {
  FRIDAY_COMPANION_TERMINAL_STATE_EVENT,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
  type CompanionDockMode,
} from '@/modules/project-workspace/CompanionTerminalDockHost';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import {
  dispatchWorkbenchDetailReturn,
  FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT,
  FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT,
  parseWorkbenchDetailNavEvent,
  resetWorkbenchDetailNavForTest,
} from '@/modules/project-workspace/workbenchDetailNav';

const navHarness = vi.hoisted(() => ({
  openKanban: vi.fn(),
  openGroupChat: vi.fn(),
  openPokedexBoard: vi.fn(),
  openQuotaBoard: vi.fn(),
  selectChannel: vi.fn(),
  jumpToMessageAround: vi.fn(),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: true, toggleDarkMode: vi.fn() }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: [
      { id: 'local', name: 'MacBook Air', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: 'online', isLocal: false, platform: 'linux' },
    ],
    onlineNodes: [
      { id: 'local', name: 'MacBook Air', displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'node-linux', name: '小新 Linux', displayName: '小新 Linux', status: 'online', isLocal: false, platform: 'linux' },
    ],
    setActiveNodeId: vi.fn(),
  }),
  NodePillSwitcher: () => <div />,
}));

vi.mock('@/modules/group-chat', () => ({
  getPokemonAvatarById: () => ({ id: 6, name: '喷火龙', src: '/avatars/pokemon/6.png' }),
  lookupAuthoritativeAgentMeta: () => null,
  lookupAuthoritativeAvatarPokemonId: () => null,
  GroupChatPanel: () => <div data-testid="mock-group-chat-panel" />,
  useGroupChatOptional: () => ({
    agentAvatarIndex: null,
    members: [],
    selectChannel: navHarness.selectChannel,
    jumpToMessageAround: navHarness.jumpToMessageAround,
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({ tasks: [], availableRepos: [] }),
  KanbanBoard: () => <div />,
}));

vi.mock('@/modules/agents', () => ({
  PokedexPanel: () => <div />,
  TeamBoard: () => <div />,
}));

vi.mock('@/modules/sidebar', () => ({
  QuotaBoardPanel: () => <div />,
}));

vi.mock('@/modules/code-editor', () => ({
  FileReadOnlyViewer: () => <div />,
}));

vi.mock('@/modules/project-workspace/WorkspaceTerminal', () => ({
  default: ({ initialTerminalId }: { initialTerminalId?: string }) => (
    <div data-testid={`mock-workspace-terminal-${initialTerminalId ?? 'x'}`} />
  ),
}));

vi.mock('@/modules/project-workspace/hooks/useDockviewPanelManager', () => ({
  useDockviewPanelManager: () => ({
    openKanban: navHarness.openKanban,
    openGroupChat: navHarness.openGroupChat,
    openPokedexBoard: navHarness.openPokedexBoard,
    openQuotaBoard: navHarness.openQuotaBoard,
    openFileInDock: vi.fn(),
    openTerminalInDock: vi.fn(),
    handleDockReady: vi.fn(),
  }),
}));

vi.mock('@/modules/project-workspace/hooks/useWorkspaceTerminalLaunch', () => ({
  useWorkspaceTerminalLaunch: () => ({
    openNewTerminal: vi.fn(),
    handleDockReady: vi.fn(),
  }),
}));

vi.mock('dockview-react', () => ({
  themeDracula: {},
  themeLight: {},
  DockviewDefaultTab: () => <div />,
  DockviewReact: () => <div data-testid="mock-dockview-root" />,
}));

function CompanionHostHarness() {
  const [open, setOpen] = useState(false);
  const [dockMode, setDockMode] = useState<CompanionDockMode>('bottom');
  const [bottomHeightPct, setBottomHeightPct] = useState(42);
  const [rightWidthPx, setRightWidthPx] = useState(540);
  return (
    <CompanionTerminalDockHost
      projects={[]}
      selectedProject={null}
      open={open}
      dockMode={dockMode}
      bottomHeightPct={bottomHeightPct}
      rightWidthPx={rightWidthPx}
      onOpenChange={setOpen}
      onDockModeChange={setDockMode}
      onBottomHeightPctChange={setBottomHeightPct}
      onRightWidthPxChange={setRightWidthPx}
    />
  );
}

afterEach(() => {
  cleanup();
  resetWorkbenchDetailNavForTest();
  navHarness.openKanban.mockReset();
  navHarness.openGroupChat.mockReset();
  navHarness.selectChannel.mockReset();
  navHarness.jumpToMessageAround.mockReset();
});

describe('v3.5.20 Track 2 — Companion terminal UX-07/UX-08/border & WorkspaceMain NAV-05', () => {
  test('bottom companion dock uses neutral hairline top border at rest and emits scoped (activeNodeId, activeAgentId)', () => {
    const stateEvents: Array<Record<string, unknown>> = [];
    const onState = (e: Event) => stateEvents.push((e as CustomEvent<Record<string, unknown>>).detail);
    window.addEventListener(FRIDAY_COMPANION_TERMINAL_STATE_EVENT, onState);
    try {
      render(<CompanionHostHarness />);
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: {
              nodeId: 'node-win',
              agentId: 'eng-2',
              sessionId: 'sess-win-2',
              provider: 'codex',
              label: '工程 2 号',
            },
          }),
        );
      });

      const dock = screen.getByTestId('companion-terminal-dock');
      expect(dock.className).toContain('border-t');
      expect(dock.className).toContain('border-[var(--surface-hairline)]');
      expect(dock.className).not.toContain('border-t-2');
      expect(dock.className).not.toContain('border-[var(--gba-brand)]');

      const handle = screen.getByTestId('companion-resize-handle');
      expect(handle.getAttribute('data-resizing')).toBe('false');

      const lastState = stateEvents[stateEvents.length - 1];
      expect(lastState?.open).toBe(true);
      expect(lastState?.activeNodeId).toBe('node-win');
      expect(lastState?.activeAgentId).toBe('eng-2');
      expect(lastState?.activeSessionId).toBe('sess-win-2');
    } finally {
      window.removeEventListener(FRIDAY_COMPANION_TERMINAL_STATE_EVENT, onState);
    }
  });

  test('UX-08: appends short machine badge (MAC/WIN/LNX) ONLY to duplicate terminal tab names and puts full node name in tooltip', () => {
    render(<CompanionHostHarness />);

    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: { nodeId: 'local', agentId: 'kyogre', sessionId: 's-k', provider: 'codex', label: '盖欧卡' },
        }),
      );
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: { nodeId: 'local', agentId: 'eng-2-mac', sessionId: 's-m', provider: 'codex', label: '工程 2 号' },
        }),
      );
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: { nodeId: 'node-win', agentId: 'eng-2-win', sessionId: 's-w', provider: 'codex', label: '工程 2 号' },
        }),
      );
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: { nodeId: 'node-linux', agentId: 'eng-2-lnx', sessionId: 's-l', provider: 'codex', label: '工程 2 号' },
        }),
      );
    });

    const kyogreTabId = 'agent:local:kyogre:s-k';
    const macTabId = 'agent:local:eng-2-mac:s-m';
    const winTabId = 'agent:node-win:eng-2-win:s-w';
    const lnxTabId = 'agent:node-linux:eng-2-lnx:s-l';

    // Unique name gets NO short machine badge.
    expect(screen.queryByTestId(`companion-tab-node-badge-${kyogreTabId}`)).toBeNull();

    // Duplicate names get MAC / WIN / LNX short badges and distinct full-node-name tooltips!
    expect(screen.getByTestId(`companion-tab-node-badge-${macTabId}`).textContent).toBe('MAC');
    expect(screen.getByTestId(`companion-tab-node-badge-${winTabId}`).textContent).toBe('WIN');
    expect(screen.getByTestId(`companion-tab-node-badge-${lnxTabId}`).textContent).toBe('LNX');

    const macBtn = screen.getByTestId(`companion-tab-${macTabId}`).querySelector('button');
    const winBtn = screen.getByTestId(`companion-tab-${winTabId}`).querySelector('button');
    const lnxBtn = screen.getByTestId(`companion-tab-${lnxTabId}`).querySelector('button');
    expect(macBtn?.getAttribute('title')).toBe('工程 2 号 · MacBook Air');
    expect(winBtn?.getAttribute('title')).toBe('工程 2 号 · Win工作机');
    expect(lnxBtn?.getAttribute('title')).toBe('工程 2 号 · 小新 Linux');
  });

  test('UX-07: closing the active tab activates the most recently used (MRU) tab instead of jumping to the last tab', () => {
    render(<CompanionHostHarness />);

    const openTab = (id: string, label: string) => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: { nodeId: 'local', agentId: id, sessionId: `sess-${id}`, provider: 'codex', label },
          }),
        );
      });
    };

    openTab('a', 'Tab A');
    openTab('b', 'Tab B');
    openTab('c', 'Tab C');
    openTab('d', 'Tab D');

    const tabId = (k: string) => `agent:local:${k}:sess-${k}`;
    // Order: A, B, C, D. Active is D.
    expect(screen.getByTestId(`companion-tab-${tabId('d')}`).getAttribute('data-active')).toBe('true');

    // Switch to A, then switch to B -> MRU order is [B, A, D, C].
    fireEvent.click(screen.getByTestId(`companion-tab-${tabId('a')}`).querySelector('button')!);
    expect(screen.getByTestId(`companion-tab-${tabId('a')}`).getAttribute('data-active')).toBe('true');

    fireEvent.click(screen.getByTestId(`companion-tab-${tabId('b')}`).querySelector('button')!);
    expect(screen.getByTestId(`companion-tab-${tabId('b')}`).getAttribute('data-active')).toBe('true');

    // Close B -> MUST return to A (most recently used), NOT D!
    fireEvent.click(screen.getByRole('button', { name: '断开预览 Tab B' }));
    expect(screen.getByTestId(`companion-tab-${tabId('a')}`).getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId(`companion-tab-${tabId('d')}`).getAttribute('data-active')).toBe('false');

    // Close A -> MUST return to D (next in MRU)!
    fireEvent.click(screen.getByRole('button', { name: '断开预览 Tab A' }));
    expect(screen.getByTestId(`companion-tab-${tabId('d')}`).getAttribute('data-active')).toBe('true');
  });

  test('NAV-05: WorkspaceMain return-to-chat restores exact channelId and msgUid in GroupChatContext', () => {
    render(
      <WorkspaceMain
        projects={[]}
        selectedProject={null}
        selectedSession={null}
        isMobile={false}
        onMenuClick={vi.fn()}
        isLoading={false}
        onShowSettings={vi.fn()}
        newSessionTrigger={0}
        onProjectSelect={vi.fn()}
        onProjectsRefresh={vi.fn()}
        onRenameSession={vi.fn().mockResolvedValue(true)}
      />,
    );

    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
          detail: {
            kind: 'project',
            id: 'proj-alpha',
            nodeId: 'local',
            returnTo: { panel: 'chat', channelId: 'project:test', msgUid: 'sample-msg' },
          },
        }),
      );
    });

    act(() => {
      expect(dispatchWorkbenchDetailReturn()).toBe(true);
    });

    expect(navHarness.selectChannel).toHaveBeenCalledWith('project:test');
    expect(navHarness.openGroupChat).toHaveBeenCalledTimes(1);
    expect(navHarness.jumpToMessageAround).toHaveBeenCalledWith('project:test', 'sample-msg');
  });

  test('NAV-05: WorkspaceMain preserves and relays returnTo.restoreComposerFocus on return to chat (only when present and not jumping to msgUid)', () => {
    const parsedWithout = parseWorkbenchDetailNavEvent({
      kind: 'project',
      id: 'proj-alpha',
      returnTo: { panel: 'chat', channelId: 'project:test' },
    });
    expect(parsedWithout?.returnTo).toEqual({
      panel: 'chat',
      channelId: 'project:test',
      msgUid: null,
    });

    const parsedWith = parseWorkbenchDetailNavEvent({
      kind: 'project',
      id: 'proj-alpha',
      returnTo: {
        panel: 'chat',
        channelId: 'project:test',
        restoreComposerFocus: { channelId: 'project:test', anchor: 4, head: 4 },
      },
    });
    expect(parsedWith?.returnTo).toEqual({
      panel: 'chat',
      channelId: 'project:test',
      msgUid: null,
      restoreComposerFocus: { channelId: 'project:test', anchor: 4, head: 4 },
    });

    const restoredEvents: Array<unknown> = [];
    const onRestore = (event: Event) => {
      restoredEvents.push((event as CustomEvent<unknown>).detail);
    };
    window.addEventListener(FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT, onRestore);

    try {
      render(
        <WorkspaceMain
          projects={[]}
          selectedProject={null}
          selectedSession={null}
          isMobile={false}
          onMenuClick={vi.fn()}
          isLoading={false}
          onShowSettings={vi.fn()}
          newSessionTrigger={0}
          onProjectSelect={vi.fn()}
          onProjectsRefresh={vi.fn()}
          onRenameSession={vi.fn().mockResolvedValue(true)}
        />,
      );

      // Active-editing leave -> return MUST emit FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT.
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
            detail: {
              kind: 'project',
              id: 'proj-alpha',
              nodeId: 'local',
              returnTo: {
                panel: 'chat',
                channelId: 'project:test',
                restoreComposerFocus: { channelId: 'project:test', anchor: 4, head: 4 },
              },
            },
          }),
        );
      });
      act(() => {
        expect(dispatchWorkbenchDetailReturn()).toBe(true);
      });
      expect(restoredEvents).toEqual([{ channelId: 'project:test', anchor: 4, head: 4 }]);

      // Non-editing leave (no restoreComposerFocus) -> return MUST NOT emit restore event.
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
            detail: {
              kind: 'project',
              id: 'proj-alpha',
              nodeId: 'local',
              returnTo: { panel: 'chat', channelId: 'project:test' },
            },
          }),
        );
      });
      act(() => {
        expect(dispatchWorkbenchDetailReturn()).toBe(true);
      });
      expect(restoredEvents).toHaveLength(1);
    } finally {
      window.removeEventListener(FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT, onRestore);
    }
  });
});
