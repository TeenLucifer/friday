import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';
import { DockWatermark } from '@/modules/project-workspace/WorkspaceDockPanels';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import {
  dispatchActiveDockPanel,
  resetActiveDockPanelForTests,
} from '@/shared/hooks/useActiveDockPanel';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

const mockOpenGroupChat = vi.fn();
const mockOpenKanban = vi.fn();
const mockOpenQuotaBoard = vi.fn();
const mockOpenPokedexBoard = vi.fn();
const mockOpenNewTerminal = vi.fn();
const mockOpenRepoDrawer = vi.fn();
const mockUseQuotaSnapshot = vi.fn(() => ({
  lowestRemainingPercent: 5,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectSidebarState: () => ({
    sidebarOpen: false,
    setSidebarOpen: vi.fn(),
    sidebarSharedProps: {},
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    activeRepoDrawer: null,
    openRepoDrawer: mockOpenRepoDrawer,
    workspaceActions: {
      openKanban: mockOpenKanban,
      openQuotaBoard: mockOpenQuotaBoard,
      openPokedexBoard: mockOpenPokedexBoard,
      openNewTerminal: mockOpenNewTerminal,
    },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' }],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
  NodeManagerModal: () => null,
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      isOpen: false,
      totalUnreadCount: 4,
      openGroupChat: mockOpenGroupChat,
    }),
  };
});

vi.mock('@/modules/sidebar', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useQuotaSnapshot: (...args: unknown[]) => mockUseQuotaSnapshot(...(args as [])),
    Sidebar: ({
      sidebarMode,
      searchExpanded,
      onSearchExpandedChange,
    }: {
      sidebarMode?: string;
      searchExpanded?: boolean;
      onSearchExpandedChange?: (expanded: boolean) => void;
    }) => (
      <div
        data-testid="mock-sidebar-inner"
        data-mode={sidebarMode ?? 'tasks'}
        data-search-expanded={searchExpanded ? 'true' : 'false'}
      >
        <button
          type="button"
          data-testid="sidebar-inline-search-toggle"
          onClick={() => onSearchExpandedChange?.(!searchExpanded)}
        >
          搜索
        </button>
      </div>
    ),
  };
});

beforeEach(() => {
  mockOpenGroupChat.mockReset();
  mockOpenKanban.mockReset();
  mockOpenQuotaBoard.mockReset();
  mockOpenNewTerminal.mockReset();
  mockOpenRepoDrawer.mockReset();
  mockUseQuotaSnapshot.mockClear();
});

afterEach(() => {
  cleanup();
  resetActiveDockPanelForTests();
  window.localStorage.removeItem('sidebarVisible');
  window.localStorage.removeItem('sidebar-drawer-width');
  resetUserPreferences();
});

test('Desktop keeps 44px Activity Rail permanently visible, defaults Home to collapsed 0px with zero nav selection, and toggles cleanly via Cmd+B without hijacking Ctrl+B in xterm', () => {
  Object.defineProperty(window.navigator, 'platform', {
    value: 'MacIntel',
    configurable: true,
  });

  // Even when historical persisted preferences stored `sidebarVisible: true`, pure Home starts collapsed.
  writeUserPreference('uiPreferences', { sidebarVisible: true });

  render(
    <UiPreferencesProvider>
      <ProjectSidebarRegion isMobile={false} />
      <div className="xterm">
        <textarea data-testid="mock-xterm-textarea" />
      </div>
    </UiPreferencesProvider>,
  );

  const rail = screen.getByTestId('sidebar-activity-rail');
  const drawer = screen.getByTestId('sidebar-drawer');
  expect(rail.className.includes('w-11')).toBe(true);
  expect(within(rail).getByTestId('pixel-dino-mark')).toBeTruthy();
  // Online node stays quiet (no green dot on top-left Poké Ball; dot only appears when offline).
  expect(within(rail).queryByTestId('friday-online-dot')).toBeNull();
  expect(within(rail).getByTestId('rail-chat-unread-badge').textContent).toBe('4');
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(drawer.style.width).toBe('0px');
  expect(screen.queryByTestId('rail-active-bar-chat')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-agents')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-tasks')).toBeNull();
  expect(screen.queryByTestId('rail-quota-alert-dot')).toBeNull();
  expect(mockUseQuotaSnapshot).not.toHaveBeenCalled();
  // v3.4.2 removed duplicate >> / << collapse buttons in favor of clicking the active icon or Cmd+B.
  expect(screen.queryByTestId('rail-toggle-sidebar')).toBeNull();

  // Ctrl+B inside xterm (tmux prefix on macOS) MUST NOT toggle drawer or call preventDefault!
  const xtermTextarea = screen.getByTestId('mock-xterm-textarea');
  const ctrlB = new KeyboardEvent('keydown', {
    key: 'b',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    xtermTextarea.dispatchEvent(ctrlB);
  });
  expect(ctrlB.defaultPrevented).toBe(false);
  expect(drawer.getAttribute('data-collapsed')).toBe('true');

  // Cmd+B expands desktop chat drawer cleanly to 248px.
  const cmdBExpand = new KeyboardEvent('keydown', {
    key: 'b',
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    window.dispatchEvent(cmdBExpand);
  });
  expect(cmdBExpand.defaultPrevented).toBe(true);
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(drawer.style.width).toBe('248px');

  // Cmd+B again collapses desktop drawer cleanly to 0px (overflow-hidden, no right border) while 44px Activity Rail stays mounted.
  const cmdBCollapse = new KeyboardEvent('keydown', {
    key: 'b',
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    window.dispatchEvent(cmdBCollapse);
  });
  expect(cmdBCollapse.defaultPrevented).toBe(true);
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(drawer.style.width).toBe('0px');
  expect(drawer.className.includes('overflow-hidden')).toBe(true);
  expect(drawer.className.includes('border-r')).toBe(false);
  expect(screen.getByTestId('sidebar-activity-rail')).toBeTruthy();
  expect(screen.queryByTestId('rail-toggle-sidebar')).toBeNull();
});

test('Activity Rail expands left drawer ONLY in Chat mode and keeps Workbench/Quota/Pokédex full-width', () => {
  render(
    <UiPreferencesProvider>
      <ProjectSidebarRegion isMobile={false} />
    </UiPreferencesProvider>,
  );

  const drawer = screen.getByTestId('sidebar-drawer');
  const inner = screen.getByTestId('mock-sidebar-inner');

  // Starts collapsed on pure Home with zero active nav highlights.
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(screen.queryByTestId('rail-active-bar-tasks')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-chat')).toBeNull();

  // Clicking Workbench opens Kanban full-width with left drawer staying collapsed (0px).
  fireEvent.click(screen.getByTestId('rail-mode-tasks'));
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(mockOpenKanban).toHaveBeenCalledTimes(1);

  // Clicking Chat icon expands left chat drawer and opens GroupChat.
  fireEvent.click(screen.getByTestId('rail-mode-chat'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(inner.getAttribute('data-mode')).toBe('chat');
  expect(screen.getByTestId('rail-active-bar-chat')).toBeTruthy();
  expect(mockOpenGroupChat).toHaveBeenCalledTimes(1);

  // Once Dockview is on 'groupChat', re-clicking Chat icon collapses the drawer while keeping Chat highlighted.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'groupChat' } }));
  });
  fireEvent.click(screen.getByTestId('rail-mode-chat'));
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(screen.getByTestId('rail-active-bar-chat')).toBeTruthy();

  // Switching to Workbench, Quota, or Pokédex automatically keeps left drawer collapsed for full-width display.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'kanban' } }));
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(screen.getByTestId('rail-active-bar-tasks')).toBeTruthy();

  fireEvent.click(screen.getByTestId('rail-mode-quota'));
  expect(mockOpenQuotaBoard).toHaveBeenCalledTimes(1);
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'quota-board' } }));
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(screen.getByTestId('rail-active-bar-quota')).toBeTruthy();

  fireEvent.click(screen.getByTestId('rail-open-pokedex'));
  expect(mockOpenPokedexBoard).toHaveBeenCalledTimes(1);
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'pokedex-board' } }));
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(screen.getByTestId('rail-active-bar-pokedex')).toBeTruthy();

  // Clicking Terminal rail button dispatches companion terminal toggle event cleanly.
  const toggleListener = vi.fn();
  window.addEventListener('friday:toggle-companion-terminal', toggleListener);
  fireEvent.click(screen.getByTestId('rail-new-terminal'));
  expect(toggleListener).toHaveBeenCalledTimes(1);
  window.removeEventListener('friday:toggle-companion-terminal', toggleListener);
});

test('Opening a panel from Home shortcut buttons auto-expands the matching left drawer mode', () => {
  render(
    <UiPreferencesProvider>
      <ProjectSidebarRegion isMobile={false} />
    </UiPreferencesProvider>,
  );

  const drawer = screen.getByTestId('sidebar-drawer');
  const inner = screen.getByTestId('mock-sidebar-inner');
  expect(drawer.getAttribute('data-collapsed')).toBe('true');

  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'groupChat' } }));
  });

  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(inner.getAttribute('data-mode')).toBe('chat');
  expect(screen.getByTestId('rail-active-bar-chat')).toBeTruthy();

  // Focusing a terminal tab keeps the left sidebar on its current mode ('chat') instead of jumping to 'tasks'.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'terminal' } }));
  });
  expect(inner.getAttribute('data-mode')).toBe('chat');
  expect(screen.getByTestId('rail-active-bar-chat')).toBeTruthy();

  // Focusing 'kanban' still syncs the left sidebar to 'tasks'.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'kanban' } }));
  });
  expect(inner.getAttribute('data-mode')).toBe('tasks');
});

test('v3.2.1 Track 1C: activeDockPanel === "home" auto-collapses on boot, collapses when closing all tabs back to home, and preserves manual expand while on home', () => {
  // 1. Boot / refresh with cached `activeDockPanel = 'home'` and historical `sidebarVisible: true` -> auto-collapses to 0px.
  writeUserPreference('uiPreferences', { sidebarVisible: true });
  dispatchActiveDockPanel({ component: 'home' });

  render(
    <UiPreferencesProvider>
      <ProjectSidebarRegion isMobile={false} />
    </UiPreferencesProvider>,
  );

  const drawer = screen.getByTestId('sidebar-drawer');
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(drawer.style.width).toBe('0px');

  // 2. User manually expands the chat drawer via Cmd+B while on 'home' -> stays open on redundant 'home' event.
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true, bubbles: true, cancelable: true }));
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(drawer.style.width).toBe('248px');

  act(() => {
    dispatchActiveDockPanel({ component: 'home' });
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('false');

  // 3. Open 'groupChat', then close all tabs back to 'home' -> edge transition auto-collapses drawer!
  act(() => {
    dispatchActiveDockPanel({ component: 'groupChat' });
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('false');

  act(() => {
    dispatchActiveDockPanel({ component: 'home' });
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(drawer.style.width).toBe('0px');
  expect(mockOpenRepoDrawer).toHaveBeenCalledWith(null);

  // 4. Opening 'groupChat' auto-expands chat drawer, whereas 'kanban' keeps Workbench full-width.
  act(() => {
    dispatchActiveDockPanel({ component: 'groupChat' });
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  act(() => {
    dispatchActiveDockPanel({ component: 'kanban' });
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
});

test('v3.4.2 DockWatermark renders quiet GBA card without 72 floating sprite images', () => {
  const { container } = render(
    <DockWatermark containerApi={{} as never} />,
  );

  const hero = screen.getByTestId('friday-home-hero');
  expect(hero.className.includes('friday-gba-modal')).toBe(true);
  expect(screen.queryByTestId('friday-home-sprite-backdrop')).toBeNull();
  const brandStack = screen.getByTestId('friday-home-brand-stack');
  expect(brandStack.querySelector('[data-testid="pixel-dino-mark"]')).toBeTruthy();
  expect(container.querySelector('[data-testid="friday-home-watermark"]')).toBeTruthy();
});
