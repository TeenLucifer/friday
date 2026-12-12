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
  expect(within(rail).getByTestId('friday-online-dot')).toBeTruthy();
  expect(within(rail).getByTestId('rail-chat-unread-badge').textContent).toBe('4');
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(drawer.style.width).toBe('0px');
  expect(screen.queryByTestId('rail-active-bar-chat')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-agents')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-tasks')).toBeNull();
  expect(screen.queryByTestId('rail-quota-alert-dot')).toBeNull();
  expect(mockUseQuotaSnapshot).not.toHaveBeenCalled();
  expect(screen.getByTestId('rail-toggle-sidebar').getAttribute('aria-label')).toBe('展开侧边栏');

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

  // Cmd+B expands desktop drawer cleanly to 236px and hides the duplicate bottom-left toggle.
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
  expect(drawer.style.width).toBe('236px');
  expect(screen.queryByTestId('rail-toggle-sidebar')).toBeNull();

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
  expect(screen.getByTestId('rail-toggle-sidebar').getAttribute('aria-label')).toBe('展开侧边栏');
});

test('Activity Rail supports VS Code re-click-to-collapse, auto-expand on Search/slash, Kanban, and New Terminal actions', () => {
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
  expect(screen.queryByTestId('rail-active-bar-agents')).toBeNull();

  // Clicking Tasks expands the drawer into Tasks mode and opens Kanban; re-clicking collapses it.
  fireEvent.click(screen.getByTestId('rail-mode-tasks'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(inner.getAttribute('data-mode')).toBe('tasks');
  expect(screen.getByTestId('rail-active-bar-tasks')).toBeTruthy();
  expect(mockOpenKanban).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByTestId('rail-mode-tasks'));
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(drawer.style.width).toBe('0px');
  expect(screen.queryByTestId('rail-active-bar-tasks')).toBeNull();

  // Clicking Chat icon while collapsed expands drawer, switches to Chat mode, and opens GroupChat.
  fireEvent.click(screen.getByTestId('rail-mode-chat'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(inner.getAttribute('data-mode')).toBe('chat');
  expect(screen.getByTestId('rail-active-bar-chat')).toBeTruthy();
  expect(mockOpenGroupChat).toHaveBeenCalledTimes(1);

  // Re-clicking Chat while Dockview is NOT on 'groupChat' focuses GroupChat instead of collapsing drawer.
  fireEvent.click(screen.getByTestId('rail-mode-chat'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(mockOpenGroupChat).toHaveBeenCalledTimes(2);

  // Once Dockview is already on 'groupChat', re-clicking Chat icon collapses the drawer while keeping only Chat active.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'groupChat' } }));
  });
  fireEvent.click(screen.getByTestId('rail-mode-chat'));
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  expect(screen.getByTestId('rail-active-bar-chat')).toBeTruthy();
  expect(screen.queryByTestId('rail-active-bar-agents')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-tasks')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-quota')).toBeNull();

  // Unified 'kanban' (Workbench) Dockview tab syncs drawer mode to 'tasks' and highlights rail-mode-tasks.
  expect(screen.queryByTestId('rail-mode-agents')).toBeNull();
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'kanban' } }));
  });
  expect(inner.getAttribute('data-mode')).toBe('tasks');
  expect(screen.getByTestId('rail-active-bar-tasks')).toBeTruthy();
  expect(screen.queryByTestId('rail-active-bar-chat')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-quota')).toBeNull();

  // Activity Rail omits the standalone Search button (pure core nav icons: Chat / Workbench / Quota / Terminal / Pokédex).
  expect(screen.queryByTestId('rail-toggle-search')).toBeNull();
  expect(screen.queryByTestId('rail-action-search')).toBeNull();

  // Global "/" while collapsed auto-expands the drawer and opens inline search.
  expect(drawer.getAttribute('data-collapsed')).toBe('true');
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(inner.getAttribute('data-search-expanded')).toBe('true');

  // Inline drawer search toggle collapses & re-expands search cleanly.
  fireEvent.click(screen.getByTestId('sidebar-inline-search-toggle'));
  expect(inner.getAttribute('data-search-expanded')).toBe('false');
  fireEvent.click(screen.getByTestId('sidebar-inline-search-toggle'));
  expect(inner.getAttribute('data-search-expanded')).toBe('true');

  // Standalone Kanban icon is merged into Workbench: when activeDockPanel is already 'kanban', re-clicking collapses drawer.
  expect(screen.queryByTestId('rail-open-kanban')).toBeNull();
  fireEvent.click(screen.getByTestId('rail-mode-tasks'));
  expect(drawer.getAttribute('data-collapsed')).toBe('true');

  // When on terminal while collapsed, clicking Workbench expands drawer AND calls openKanban().
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'terminal' } }));
  });
  fireEvent.click(screen.getByTestId('rail-mode-tasks'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(inner.getAttribute('data-mode')).toBe('tasks');
  expect(mockOpenKanban).toHaveBeenCalledTimes(2);

  // Re-clicking Workbench while right pane is still on 'terminal' focuses Workbench instead of collapsing.
  fireEvent.click(screen.getByTestId('rail-mode-tasks'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(mockOpenKanban).toHaveBeenCalledTimes(3);

  fireEvent.click(screen.getByTestId('rail-new-terminal'));
  expect(mockOpenNewTerminal).toHaveBeenCalledTimes(1);

  // Clicking Quota opens the right Dockview 'quota-board' tab without changing the left drawer state,
  // and activating 'quota-board' highlights rail-mode-quota without forcing the left drawer open/switched.
  const drawerCollapsedBeforeQuota = drawer.getAttribute('data-collapsed');
  const drawerModeBeforeQuota = inner.getAttribute('data-mode');
  fireEvent.click(screen.getByTestId('rail-mode-quota'));
  expect(mockOpenQuotaBoard).toHaveBeenCalledTimes(1);
  expect(drawer.getAttribute('data-collapsed')).toBe(drawerCollapsedBeforeQuota);
  expect(inner.getAttribute('data-mode')).toBe(drawerModeBeforeQuota);

  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'quota-board' } }));
  });
  expect(screen.getByTestId('rail-active-bar-quota')).toBeTruthy();
  expect(screen.queryByTestId('rail-active-bar-tasks')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-chat')).toBeNull();
  expect(screen.getByTestId('rail-mode-tasks').getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByTestId('rail-mode-chat').getAttribute('aria-pressed')).toBe('false');
  expect(drawer.getAttribute('data-collapsed')).toBe(drawerCollapsedBeforeQuota);
  expect(inner.getAttribute('data-mode')).toBe(drawerModeBeforeQuota);

  // Clicking Workbench while on quota-board (with drawer already in 'tasks' mode) focuses Workbench ONCE without collapsing drawer.
  const kanbanCallsBefore = mockOpenKanban.mock.calls.length;
  fireEvent.click(screen.getByTestId('rail-mode-tasks'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(mockOpenKanban).toHaveBeenCalledTimes(kanbanCallsBefore + 1);

  // Same guarantee for Chat: when drawer is on 'chat' and right pane switches to 'quota-board',
  // clicking Chat re-focuses GroupChat without collapsing drawer.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'groupChat' } }));
  });
  expect(inner.getAttribute('data-mode')).toBe('chat');
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'quota-board' } }));
  });
  expect(screen.getByTestId('rail-active-bar-quota')).toBeTruthy();
  expect(screen.queryByTestId('rail-active-bar-chat')).toBeNull();
  const groupChatCallsBefore = mockOpenGroupChat.mock.calls.length;
  fireEvent.click(screen.getByTestId('rail-mode-chat'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(mockOpenGroupChat).toHaveBeenCalledTimes(groupChatCallsBefore + 1);

  // Clicking Pokédex opens the standalone 'pokedex-board' tab without altering drawer state,
  // highlights ONLY rail-open-pokedex when active, and clicking Workbench focuses Workbench without collapsing.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'kanban' } }));
  });
  const drawerCollapsedBeforePokedex = drawer.getAttribute('data-collapsed');
  const drawerModeBeforePokedex = inner.getAttribute('data-mode');
  fireEvent.click(screen.getByTestId('rail-open-pokedex'));
  expect(mockOpenPokedexBoard).toHaveBeenCalledTimes(1);
  expect(drawer.getAttribute('data-collapsed')).toBe(drawerCollapsedBeforePokedex);
  expect(inner.getAttribute('data-mode')).toBe(drawerModeBeforePokedex);

  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'pokedex-board' } }));
  });
  expect(screen.getByTestId('rail-active-bar-pokedex')).toBeTruthy();
  expect(screen.getByTestId('rail-open-pokedex').getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByTestId('rail-active-bar-quota')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-chat')).toBeNull();
  expect(screen.queryByTestId('rail-active-bar-tasks')).toBeNull();
  expect(drawer.getAttribute('data-collapsed')).toBe(drawerCollapsedBeforePokedex);
  expect(inner.getAttribute('data-mode')).toBe(drawerModeBeforePokedex);

  const kanbanBeforeFromPokedex = mockOpenKanban.mock.calls.length;
  fireEvent.click(screen.getByTestId('rail-mode-tasks'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(mockOpenKanban).toHaveBeenCalledTimes(kanbanBeforeFromPokedex + 1);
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

  // 2. User stays on 'home' and manually expands the left sidebar -> stays open even if a redundant 'home' event fires.
  fireEvent.click(screen.getByTestId('rail-toggle-sidebar'));
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
  expect(drawer.style.width).toBe('236px');

  act(() => {
    dispatchActiveDockPanel({ component: 'home' });
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('false');

  // 3. Open a business tab ('groupChat'), then close all tabs back to 'home' -> edge transition auto-collapses drawer!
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

  // 4. Clicking a Home entry button next (dispatching 'kanban') auto-expands the drawer again cleanly.
  act(() => {
    dispatchActiveDockPanel({ component: 'kanban' });
  });
  expect(drawer.getAttribute('data-collapsed')).toBe('false');
});

test('v3.2.1 Track 1C: DockWatermark centers Poké Ball vertically above FRÍDAY logo with optical lift', () => {
  const { container } = render(
    <DockWatermark containerApi={{} as never} />,
  );

  const hero = screen.getByTestId('friday-home-hero');
  expect(hero.className.includes('-translate-y-[18px]')).toBe(true);

  const brandStack = screen.getByTestId('friday-home-brand-stack');
  expect(brandStack.className.includes('flex-col')).toBe(true);
  const pokeball = brandStack.querySelector('[data-testid="pixel-dino-mark"]');
  expect(pokeball?.getAttribute('class')?.includes('h-12 w-12')).toBe(true);
  expect(pokeball?.getAttribute('class')?.includes('sm:h-[52px] sm:w-[52px]')).toBe(true);
  expect(container.querySelector('[data-testid="friday-home-watermark"]')).toBeTruthy();
});
