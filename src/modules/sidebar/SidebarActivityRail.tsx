import { memo } from 'react';
import type { ReactNode } from 'react';

import { useGroupChatOptional } from '@/modules/group-chat';
import SidebarNodeSwitcherMenu from '@/modules/sidebar/SidebarNodeSwitcherMenu';
import {
  PixelChatIcon,
  PixelChevronsRightIcon,
  PixelPokedexIcon,
  PixelQuotaIcon,
  PixelTaskIcon,
  PixelTerminalIcon,
} from '@/shared/ui';

export type SidebarMode = 'chat' | 'tasks';
export type ActiveRailItem = 'pokedex' | 'quota' | 'chat' | 'tasks' | null;

/** Normalizes any persisted/legacy Activity Rail tab value (`agents`, `kanban`, `projects`, etc.) onto the canonical 2-mode union (`chat` | `tasks`). */
export function normalizeSidebarMode(raw: unknown): SidebarMode {
  if (raw === 'chat') return 'chat';
  return 'tasks';
}

/**
 * Resolves the single mutually-exclusive active icon on the left Activity Rail:
 * 1. Active `pokedex-board` Dockview tab exclusively highlights `pokedex`.
 * 2. Active `quota-board` Dockview tab exclusively highlights `quota`.
 * 3. Expanded drawer highlights its active drawer mode (`chat` / `tasks`).
 * 4. Collapsed drawer mirrors the active primary workspace panel (`groupChat` / `kanban`);
 *    on `terminal` / `file` / `home` / `null` with drawer collapsed, zero icons are highlighted.
 */
export function resolveActiveRailItem({
  activeDockPanel,
  sidebarVisible,
  sidebarMode,
  hasGroupChat = true,
}: {
  activeDockPanel: string | null;
  sidebarVisible: boolean;
  sidebarMode: SidebarMode | string;
  hasGroupChat?: boolean;
}): ActiveRailItem {
  if (activeDockPanel === 'pokedex-board') return 'pokedex';
  if (activeDockPanel === 'quota-board') return 'quota';

  if (sidebarVisible) {
    const normalized = normalizeSidebarMode(sidebarMode);
    return !hasGroupChat && normalized === 'chat' ? 'tasks' : normalized;
  }

  if (activeDockPanel === 'groupChat' && hasGroupChat) return 'chat';
  if (activeDockPanel === 'kanban') return 'tasks';
  return null;
}

/**
 * Resolves the target sidebar drawer mode (and whether to close the repo drawer)
 * when the right Dockview switches to a primary singleton panel.
 */
export function resolveSidebarSyncForDockPanel(
  component: string | null | undefined,
  hasGroupChat: boolean,
): { mode: SidebarMode; closeRepoDrawer: boolean } | null {
  if (component === 'groupChat') {
    return hasGroupChat ? { mode: 'chat', closeRepoDrawer: true } : null;
  }
  if (component === 'kanban') {
    return { mode: 'tasks', closeRepoDrawer: false };
  }
  return null;
}

type RailIconButtonProps = {
  testId: string;
  label: string;
  title?: string;
  active?: boolean;
  activeBarTestId?: string;
  onClick: () => void;
  children: ReactNode;
};

function RailIconButton({
  testId,
  label,
  title,
  active,
  activeBarTestId,
  onClick,
  children,
}: RailIconButtonProps) {
  const isToggle = active !== undefined;
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      {...(isToggle ? { 'aria-pressed': active } : {})}
      title={title ?? label}
      onClick={onClick}
      className={`relative flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
        active
          ? 'bg-[var(--surface-active)] text-foreground'
          : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
      }`}
    >
      {active && activeBarTestId && (
        <span
          aria-hidden="true"
          data-testid={activeBarTestId}
          className="absolute inset-y-2 -left-1 w-0.5 rounded-full bg-primary"
        />
      )}
      {children}
    </button>
  );
}

export type SidebarActivityRailProps = {
  activeMode: SidebarMode | string;
  sidebarVisible: boolean;
  activeDockPanel?: string | null;
  activeTerminalCount?: number;
  isDarkMode?: boolean;
  onSelectMode: (mode: SidebarMode) => void;
  onOpenQuotaBoard?: () => void;
  onOpenPokedexBoard?: () => void;
  onNewTerminal: () => void;
  onToggleSidebar: () => void;
  onToggleTheme?: () => void;
  onOpenSettings?: () => void;
};

function PixelSunIcon({ className = 'h-4 w-4 shrink-0' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={className}
    >
      <path d="M7 1h2v2H7zM7 13h2v2H7zM1 7h2v2H1zM13 7h2v2h-2zM3 3h2v2H3zM11 3h2v2h-2zM3 11h2v2H3zM11 11h2v2h-2zM6 5h4v1H6zM5 6h6v4H5zM6 10h4v1H6z" />
    </svg>
  );
}

function PixelMoonIcon({ className = 'h-4 w-4 shrink-0' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={className}
    >
      <path d="M6 2h4v1H8v2H7v4h1v2h2v1h2v1H6v-1H4v-2H3V6h1V4h2V2z" />
    </svg>
  );
}

function PixelSettingsIcon({ className = 'h-4 w-4 shrink-0' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={className}
    >
      <path d="M7 1h2v2H7zM7 13h2v2H7zM1 7h2v2H1zM13 7h2v2h-2zM3 3h2v2H3zM11 3h2v2h-2zM3 11h2v2H3zM11 11h2v2h-2zM5 4h6v2H5zM4 5h2v6H4zM10 5h2v6h-2zM5 10h6v2H5z" />
    </svg>
  );
}

const EXPAND_SIDEBAR_SHORTCUT_HINT =
  typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(`${navigator.platform || ''} ${navigator.userAgent || ''}`)
    ? '⌘B'
    : 'Ctrl+B';

/**
 * VS Code-inspired permanent 44px desktop pixel Activity Rail docked at the far left edge:
 * - Top 40px unified FRIDAY pixel Poké Ball brand mark & Node Switcher aligned flush with drawer & Dockview headers.
 * - Upper navigation: Chat (with pixel unread badge), Team (Agents), Projects (auto-opens Kanban), Quota, New Terminal, Pokédex.
 * - Lower utility: Collapsed-state Expand drawer toggle (`>>`).
 */
function SidebarActivityRail({
  activeMode,
  sidebarVisible,
  activeDockPanel = null,
  activeTerminalCount = 0,
  isDarkMode = false,
  onSelectMode,
  onOpenQuotaBoard,
  onOpenPokedexBoard,
  onNewTerminal,
  onToggleSidebar,
  onToggleTheme,
  onOpenSettings,
}: SidebarActivityRailProps) {
  const groupChat = useGroupChatOptional();
  const normalizedMode = normalizeSidebarMode(activeMode);
  const totalUnread = groupChat?.totalUnreadCount ?? 0;
  const activeRailItem = resolveActiveRailItem({
    activeDockPanel,
    sidebarVisible,
    sidebarMode: normalizedMode,
    hasGroupChat: Boolean(groupChat),
  });
  const isChatActive = activeRailItem === 'chat';
  const isTasksActive = activeRailItem === 'tasks';
  const isQuotaActive = activeRailItem === 'quota';
  const isPokedexActive = activeRailItem === 'pokedex';

  return (
    <nav
      data-testid="sidebar-activity-rail"
      aria-label="主导航栏"
      className="relative z-20 flex h-full w-11 shrink-0 select-none flex-col items-center border-r border-[var(--surface-hairline)] bg-[var(--surface-rail)]"
    >
      {/* Top 40px unified FRIDAY Poké Ball brand mark + Node Switcher flush with drawer header and Dockview tab bar */}
      <SidebarNodeSwitcherMenu variant="rail-brand" />

      <div aria-hidden="true" className="h-px w-5 shrink-0 bg-[var(--surface-hairline)]" />

      {/* Upper main navigation icons */}
      <div className="flex w-full flex-1 flex-col items-center gap-1 py-2">
        {groupChat && (
          <RailIconButton
            testId="rail-mode-chat"
            label="聊天"
            active={isChatActive}
            activeBarTestId="rail-active-bar-chat"
            onClick={() => onSelectMode('chat')}
          >
            <PixelChatIcon className="h-4 w-4" />
            {totalUnread > 0 && (
              <span
                data-testid="rail-chat-unread-badge"
                className="absolute right-0.5 top-0.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-red-500 px-1 text-[9px] font-semibold tabular-nums leading-none text-white shadow-sm"
              >
                {totalUnread > 99 ? '99+' : totalUnread}
              </span>
            )}
          </RailIconButton>
        )}

        <RailIconButton
          testId="rail-mode-tasks"
          label="工作台"
          title="工作台（项目与团队）"
          active={isTasksActive}
          activeBarTestId="rail-active-bar-tasks"
          onClick={() => onSelectMode('tasks')}
        >
          <PixelTaskIcon className="h-4 w-4" />
        </RailIconButton>

        <RailIconButton
          testId="rail-mode-quota"
          label="额度"
          title="额度"
          active={isQuotaActive}
          activeBarTestId="rail-active-bar-quota"
          onClick={() => onOpenQuotaBoard?.()}
        >
          <PixelQuotaIcon className="h-4 w-4" />
        </RailIconButton>

        <RailIconButton
          testId="rail-new-terminal"
          label="新建终端"
          title={
            activeTerminalCount > 0 && activeDockPanel !== 'terminal'
              ? `切换终端（${activeTerminalCount} 个运行中）`
              : '新建终端 (Ctrl+`)'
          }
          onClick={onNewTerminal}
        >
          <PixelTerminalIcon className="h-4 w-4" />
          {activeTerminalCount > 0 && (
            <span
              data-testid="rail-terminal-count-badge"
              className="absolute right-0.5 top-0.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-emerald-500 px-1 text-[9px] font-semibold tabular-nums leading-none text-white shadow-sm"
            >
              {activeTerminalCount > 99 ? '99+' : activeTerminalCount}
            </span>
          )}
        </RailIconButton>

        <RailIconButton
          testId="rail-open-pokedex"
          label="精灵图鉴"
          active={isPokedexActive}
          activeBarTestId="rail-active-bar-pokedex"
          onClick={() => onOpenPokedexBoard?.()}
        >
          <PixelPokedexIcon className="h-4 w-4" />
        </RailIconButton>
      </div>

      {/* Lower utility dock: collapsed drawer expand + theme toggle + settings */}
      <div aria-hidden="true" className="h-px w-5 shrink-0 bg-[var(--surface-hairline)]" />
      <div className="flex w-full shrink-0 flex-col items-center gap-1 py-2">
        {!sidebarVisible && (
          <button
            type="button"
            data-testid="rail-toggle-sidebar"
            aria-label="展开侧边栏"
            title={`展开侧边栏 (${EXPAND_SIDEBAR_SHORTCUT_HINT})`}
            onClick={onToggleSidebar}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <PixelChevronsRightIcon className="h-4 w-4" />
          </button>
        )}

        <button
          type="button"
          data-testid="rail-toggle-theme"
          aria-label={isDarkMode ? '切换浅色模式' : '切换深色模式'}
          title={isDarkMode ? '切换浅色模式' : '切换深色模式'}
          onClick={() => onToggleTheme?.()}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        >
          {isDarkMode ? <PixelSunIcon className="h-4 w-4" /> : <PixelMoonIcon className="h-4 w-4" />}
        </button>

        <button
          type="button"
          data-testid="rail-open-settings"
          aria-label="打开设置"
          title="设置"
          onClick={() => onOpenSettings?.()}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        >
          <PixelSettingsIcon className="h-4 w-4" />
        </button>
      </div>
    </nav>
  );
}

export default memo(SidebarActivityRail);
