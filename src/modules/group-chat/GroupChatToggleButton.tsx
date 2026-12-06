import { MessagesSquare } from 'lucide-react';

import { useGroupChatOptional } from '@/modules/group-chat/context/GroupChatContext';

type GroupChatToggleButtonProps = {
  compact?: boolean;
  variant?: 'pill' | 'icon';
  onOpen?: () => void;
};

/** Rendered by DockHeaderActions (icon variant) and mobile WorkspaceMain header (compact pill) to open/focus the group-chat Dockview tab with an unread badge. */
export function GroupChatToggleButton({ compact = false, variant = 'pill', onOpen }: GroupChatToggleButtonProps) {
  const groupChat = useGroupChatOptional();
  if (!groupChat) return null;

  const { isOpen, unreadCount, openGroupChat } = groupChat;
  const unreadLabel = unreadCount > 99 ? '99+' : String(unreadCount);
  const handleClick = onOpen ?? (() => openGroupChat());

  if (variant === 'icon') {
    const titleText = unreadCount > 0
      ? `聊天（${unreadLabel} 条未读）`
      : '聊天';

    return (
      <button
        type="button"
        data-testid="group-chat-toggle-button"
        data-variant="icon"
        aria-label="打开聊天"
        aria-pressed={isOpen}
        title={titleText}
        onClick={handleClick}
        className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors ${
          isOpen
            ? 'bg-primary/15 text-primary hover:bg-primary/20'
            : 'text-muted-foreground hover:bg-accent hover:text-foreground'
        }`}
      >
        <MessagesSquare className="h-3.5 w-3.5" />
        {unreadCount > 0 && (
          <span
            data-testid="group-chat-unread-badge"
            className="font-pixel absolute -right-0.5 -top-0.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-sm bg-destructive px-0.5 text-[8px] font-semibold leading-none tabular-nums text-destructive-foreground"
          >
            {unreadLabel}
          </span>
        )}
      </button>
    );
  }

  return (
    <button
      type="button"
      data-testid="group-chat-toggle-button"
      aria-label="打开聊天"
      aria-pressed={isOpen}
      title={unreadCount > 0 ? `打开聊天（${unreadLabel} 条未读）` : '打开聊天'}
      onClick={handleClick}
      className={`relative inline-flex shrink-0 items-center gap-1 rounded border transition-colors ${
        compact ? 'px-1.5 py-0 text-[10px]' : 'px-2 py-0.5 text-[11px]'
      } ${
        isOpen
          ? 'border-primary bg-primary/15 text-primary'
          : 'border-border/80 bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground'
      }`}
    >
      <MessagesSquare className={compact ? 'h-2.5 w-2.5 shrink-0' : 'h-3 w-3 shrink-0'} />
      <span>聊天</span>
      {unreadCount > 0 && (
        <span
          data-testid="group-chat-unread-badge"
          className="font-pixel inline-flex min-w-[16px] items-center justify-center rounded-sm bg-destructive px-1 text-[8px] font-semibold leading-4 tabular-nums text-destructive-foreground"
        >
          {unreadLabel}
        </span>
      )}
    </button>
  );
}
