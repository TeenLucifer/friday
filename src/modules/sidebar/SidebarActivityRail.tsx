import { memo } from 'react';
import type { ReactNode } from 'react';

import { useGroupChatOptional } from '@/modules/group-chat';
import SidebarNodeSwitcherMenu from '@/modules/sidebar/SidebarNodeSwitcherMenu';
import {
  PixelRailBagIcon,
  PixelRailChatIcon,
  PixelRailDexIcon,
  PixelRailGaugeIcon,
  PixelRailTerminalIcon,
} from '@/shared/ui';

export type SidebarMode = 'chat' | 'tasks' | 'files';
export type ActiveRailItem = 'pokedex' | 'quota' | 'chat' | 'tasks' | 'files' | null;

/** Normalizes any persisted/legacy Activity Rail tab value onto the canonical 3-mode union (`chat` | `tasks` | `files`). */
export function normalizeSidebarMode(raw: unknown): SidebarMode {
  if (raw === 'chat') return 'chat';
  if (raw === 'files') return 'files';
  return 'tasks';
}

/**
 * Resolves the single mutually-exclusive active icon on the left Activity Rail:
 * 1. Active `pokedex-board` Dockview tab exclusively highlights `pokedex`.
 * 2. Active `quota-board` Dockview tab exclusively highlights `quota`.
 * 3. Expanded drawer highlights its active drawer mode (`chat` / `tasks` / `files`).
 * 4. Collapsed drawer mirrors the active primary workspace panel (`groupChat` / `kanban` / `files`);
 *    on `terminal` / `home` / `null` with drawer collapsed, zero icons are highlighted.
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
  if (activeDockPanel === 'files') return 'files';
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
  if (component === 'files') {
    return { mode: 'files', closeRepoDrawer: true };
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
      data-active={active ? 'true' : undefined}
      aria-label={label}
      {...(isToggle ? { 'aria-pressed': active } : {})}
      title={title ?? label}
      onClick={onClick}
      className="friday-rail-entry transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] active:translate-y-px"
    >
      {active && activeBarTestId && (
        <span
          aria-hidden="true"
          data-testid={activeBarTestId}
          className="sr-only"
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

function PixelRailFilesIcon({ className = 'h-6 w-6 shrink-0' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={className}
    >
      {/* Crisp GBA pixel folder icon matching the 24px full-color rail icon set */}
      <path d="M2 3h5v1h1v1h6v1h1v7h-1v1H2v-1H1V4h1V3z" fill="#1E2028" />
      <path d="M2 4h4v1h1v1H2V4z" fill="#F2B84B" />
      <path d="M2 6h12v1H2V6z" fill="#FFD978" />
      <path d="M2 7h12v5H2V7z" fill="#E8A236" />
      <path d="M2 12h12v1H2v-1z" fill="#B8741E" />
      <rect x="3" y="8" width="2" height="1" fill="#FFE8A3" />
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

/**
 * Permanent 44px desktop GBA pixel Activity Rail docked at the far left edge:
 * - Top 40px FRIDAY Poké Ball brand & Node Switcher.
 * - Upper navigation (5 full-color 24px pixel icons + golden `▶` active cursor):
 *   消息 (Chat), 工作台 (Bag), 额度 (Energy Gauge), 精灵图鉴 (Red Pokédex), 终端 (Pixel Terminal + emerald count badge).
 * - Lower utility: 设置 (Settings; theme switch moved into Settings → 外观, collapse via active icon click or ⌘B).
 */
function SidebarActivityRail({
  activeMode,
  sidebarVisible,
  activeDockPanel = null,
  activeTerminalCount = 0,
  onSelectMode,
  onOpenQuotaBoard,
  onOpenPokedexBoard,
  onNewTerminal,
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
  const isFilesActive = activeRailItem === 'files';
  const isQuotaActive = activeRailItem === 'quota';
  const isPokedexActive = activeRailItem === 'pokedex';

  return (
    <nav
      data-testid="sidebar-activity-rail"
      aria-label="主导航栏"
      className="relative z-20 flex h-full w-11 shrink-0 select-none flex-col items-center border-r border-[var(--surface-hairline)] bg-[var(--surface-rail)]"
    >
      {/* Top 40px unified FRIDAY Poké Ball brand mark + Node Switcher */}
      <SidebarNodeSwitcherMenu variant="rail-brand" />

      <div aria-hidden="true" className="h-px w-5 shrink-0 bg-[var(--surface-hairline)]" />

      {/* Upper 5 pixel navigation icons (first item starts at y=70px, 51px vertical pitch = 40px + 11px gap) */}
      <div className="flex w-full flex-1 flex-col items-center gap-[11px] pb-2.5 pt-[29px]">
        {groupChat && (
          <RailIconButton
            testId="rail-mode-chat"
            label="消息"
            title="消息（点当前图标或 ⌘B 收放列表）"
            active={isChatActive}
            activeBarTestId="rail-active-bar-chat"
            onClick={() => onSelectMode('chat')}
          >
            <PixelRailChatIcon className="h-6 w-6" />
            {totalUnread > 0 && (
              <span
                data-testid="rail-chat-unread-badge"
                className="absolute right-0.5 top-0.5 z-10 flex h-3.5 min-w-[14px] items-center justify-center bg-[#D73447] px-1 text-[9px] font-semibold tabular-nums leading-none text-white outline outline-1 outline-[var(--surface-rail)]"
                style={{ clipPath: 'var(--gba-cut-sm)' }}
              >
                {totalUnread > 99 ? '99+' : totalUnread}
              </span>
            )}
          </RailIconButton>
        )}

        <RailIconButton
          testId="rail-mode-tasks"
          label="工作台"
          title="工作台（项目与人员）"
          active={isTasksActive}
          activeBarTestId="rail-active-bar-tasks"
          onClick={() => onSelectMode('tasks')}
        >
          <PixelRailBagIcon className="h-6 w-6" />
        </RailIconButton>

        <RailIconButton
          testId="rail-mode-files"
          label="文件"
          title="文件（点当前图标或 ⌘B 收放文件树）"
          active={isFilesActive}
          activeBarTestId="rail-active-bar-files"
          onClick={() => onSelectMode('files')}
        >
          <PixelRailFilesIcon className="h-6 w-6" />
        </RailIconButton>

        <RailIconButton
          testId="rail-mode-quota"
          label="额度"
          title="额度"
          active={isQuotaActive}
          activeBarTestId="rail-active-bar-quota"
          onClick={() => onOpenQuotaBoard?.()}
        >
          <PixelRailGaugeIcon className="h-6 w-6" />
        </RailIconButton>

        <RailIconButton
          testId="rail-open-pokedex"
          label="精灵图鉴"
          title="精灵图鉴"
          active={isPokedexActive}
          activeBarTestId="rail-active-bar-pokedex"
          onClick={() => onOpenPokedexBoard?.()}
        >
          <PixelRailDexIcon className="h-6 w-6" />
        </RailIconButton>

        <RailIconButton
          testId="rail-new-terminal"
          label="终端"
          title={
            activeTerminalCount > 0
              ? `终端抽屉（${activeTerminalCount} 个运行中 · Ctrl+\`）`
              : '打开终端 (Ctrl+`)'
          }
          onClick={onNewTerminal}
        >
          <PixelRailTerminalIcon className="h-6 w-6" />
          {activeTerminalCount > 0 && (
            <span
              data-testid="rail-terminal-count-badge"
              className="absolute right-0.5 top-0.5 z-10 flex h-3.5 min-w-[14px] items-center justify-center bg-[var(--gba-green)] px-1 text-[9px] font-semibold tabular-nums leading-none text-[var(--surface-rail)] outline outline-1 outline-[var(--surface-rail)]"
              style={{ clipPath: 'var(--gba-cut-sm)' }}
            >
              {activeTerminalCount > 99 ? '99+' : activeTerminalCount}
            </span>
          )}
        </RailIconButton>
      </div>

      {/* Lower utility dock: Settings only */}
      <div aria-hidden="true" className="h-px w-5 shrink-0 bg-[var(--surface-hairline)]" />
      <div className="flex w-full shrink-0 flex-col items-center gap-1 py-2">
        <button
          type="button"
          data-testid="rail-open-settings"
          aria-label="打开设置"
          title="设置"
          onClick={() => onOpenSettings?.()}
          className="flex h-8 w-8 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground active:translate-y-px"
          style={{ clipPath: 'var(--gba-cut-sm)' }}
        >
          <PixelSettingsIcon className="h-4 w-4" />
        </button>
      </div>
    </nav>
  );
}

export default memo(SidebarActivityRail);
