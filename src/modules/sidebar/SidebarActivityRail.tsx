import { memo } from 'react';

import { useGroupChatOptional } from '@/modules/group-chat';
import SidebarNodeSwitcherMenu from '@/modules/sidebar/SidebarNodeSwitcherMenu';
import {
  PixelChatIcon,
  PixelChevronsLeftIcon,
  PixelChevronsRightIcon,
  PixelDinoMark,
  PixelTaskIcon,
  PixelTerminalIcon,
  PixelUsersIcon,
} from '@/shared/ui';

export type SidebarMode = 'chat' | 'agents' | 'tasks';

/** Normalizes any persisted/legacy Activity Rail tab value (`kanban`, `projects`, etc.) onto the canonical 3-mode union. */
export function normalizeSidebarMode(raw: unknown): SidebarMode {
  if (raw === 'chat') return 'chat';
  if (raw === 'agents') return 'agents';
  return 'tasks';
}

export type SidebarActivityRailProps = {
  activeMode: SidebarMode | string;
  sidebarVisible: boolean;
  activeDockPanel?: string | null;
  onSelectMode: (mode: SidebarMode) => void;
  onOpenKanban?: () => void;
  onNewTerminal: () => void;
  onToggleSidebar: () => void;
};

/**
 * VS Code-inspired permanent 44px desktop pixel Activity Rail docked at the far left edge:
 * - Top 40px FRIDAY pixel dino brand mark (with emerald online dot) aligned flush with drawer & Dockview headers.
 * - Upper 3-icon navigation: Chat (with pixel unread badge), Team (Agents), Projects (auto-opens Kanban).
 * - Lower utilities: New Terminal, compact Node Switcher (`M`/`W`), and Collapse/Expand drawer toggle.
 */
function SidebarActivityRail({
  activeMode,
  sidebarVisible,
  onSelectMode,
  onOpenKanban,
  onNewTerminal,
  onToggleSidebar,
}: SidebarActivityRailProps) {
  const groupChat = useGroupChatOptional();
  const normalizedMode = normalizeSidebarMode(activeMode);
  const totalUnread = groupChat?.totalUnreadCount ?? 0;
  const isChatActive = sidebarVisible && normalizedMode === 'chat';
  const isAgentsActive = sidebarVisible && normalizedMode === 'agents';
  const isTasksActive = sidebarVisible && normalizedMode === 'tasks';

  return (
    <nav
      data-testid="sidebar-activity-rail"
      aria-label="主导航栏"
      className="relative z-20 flex h-full w-11 shrink-0 select-none flex-col items-center border-r border-border/50 bg-background/95"
    >
      {/* Top 40px brand slot flush with drawer header and Dockview tab bar */}
      <button
        type="button"
        data-testid="rail-brand-button"
        aria-label="FRIDAY"
        title="FRIDAY"
        onClick={onToggleSidebar}
        className="relative flex h-10 w-full shrink-0 items-center justify-center text-foreground transition-colors hover:bg-accent/60"
      >
        <PixelDinoMark className="h-5 w-auto text-foreground" />
        <span
          data-testid="friday-online-dot"
          aria-hidden="true"
          className="absolute right-2 top-2 h-1 w-1 rounded-[1px] bg-[#16A34A] dark:bg-[#34D399]"
        />
      </button>

      <div aria-hidden="true" className="friday-pixel-divider shrink-0" />

      {/* Upper main navigation icons */}
      <div className="flex w-full flex-1 flex-col items-center gap-1 py-2">
        {groupChat && (
          <button
            type="button"
            data-testid="rail-mode-chat"
            aria-label="聊天"
            aria-pressed={isChatActive}
            title="聊天"
            onClick={() => onSelectMode('chat')}
            className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
              isChatActive
                ? 'bg-accent/70 text-foreground'
                : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
            }`}
          >
            {isChatActive && (
              <span
                aria-hidden="true"
                data-testid="rail-active-bar-chat"
                className="absolute inset-y-1.5 -left-1 w-0.5 bg-primary"
              />
            )}
            <PixelChatIcon className="h-4 w-4" />
            {totalUnread > 0 && (
              <span
                data-testid="rail-chat-unread-badge"
                className="font-pixel absolute right-0.5 top-0.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-[2px] bg-red-500 px-0.5 text-[8px] font-semibold tabular-nums leading-none text-white"
              >
                {totalUnread > 99 ? '99+' : totalUnread}
              </span>
            )}
          </button>
        )}

        <button
          type="button"
          data-testid="rail-mode-agents"
          aria-label="团队"
          aria-pressed={isAgentsActive}
          title="团队"
          onClick={() => onSelectMode('agents')}
          className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
            isAgentsActive
              ? 'bg-accent/70 text-foreground'
              : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
          }`}
        >
          {isAgentsActive && (
            <span
              aria-hidden="true"
              data-testid="rail-active-bar-agents"
              className="absolute inset-y-1.5 -left-1 w-0.5 bg-primary"
            />
          )}
          <PixelUsersIcon className="h-4 w-4" />
        </button>

        <button
          type="button"
          data-testid="rail-mode-tasks"
          aria-label="项目"
          aria-pressed={isTasksActive}
          title="项目与看板"
          onClick={() => {
            const shouldFocusKanban = !isTasksActive;
            onSelectMode('tasks');
            if (shouldFocusKanban) {
              onOpenKanban?.();
            }
          }}
          className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
            isTasksActive
              ? 'bg-accent/70 text-foreground'
              : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
          }`}
        >
          {isTasksActive && (
            <span
              aria-hidden="true"
              data-testid="rail-active-bar-tasks"
              className="absolute inset-y-1.5 -left-1 w-0.5 bg-primary"
            />
          )}
          <PixelTaskIcon className="h-4 w-4" />
        </button>
      </div>

      {/* Lower utility actions */}
      <div aria-hidden="true" className="friday-pixel-divider shrink-0" />
      <div className="flex w-full shrink-0 flex-col items-center gap-1.5 py-2">
        <button
          type="button"
          data-testid="rail-new-terminal"
          aria-label="新建终端"
          title="新建终端 (Ctrl+`)"
          onClick={onNewTerminal}
          className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
        >
          <PixelTerminalIcon className="h-4 w-4" />
        </button>

        <SidebarNodeSwitcherMenu variant="rail" />

        <button
          type="button"
          data-testid="rail-toggle-sidebar"
          aria-label={sidebarVisible ? '收起侧边栏' : '展开侧边栏'}
          title={sidebarVisible ? '收起侧边栏 (⌘B)' : '展开侧边栏 (⌘B)'}
          onClick={onToggleSidebar}
          className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
        >
          {sidebarVisible ? (
            <PixelChevronsLeftIcon className="h-4 w-4" />
          ) : (
            <PixelChevronsRightIcon className="h-4 w-4" />
          )}
        </button>
      </div>
    </nav>
  );
}

export default memo(SidebarActivityRail);
