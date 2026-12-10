import { AlertTriangle, Bell, X } from 'lucide-react';

import { useGroupChat } from '@/modules/group-chat/context/GroupChatContext';
import { formatStructuredMentionPreview } from '@/modules/group-chat/structuredMentions';
import { useTasks } from '@/modules/tasks';
import { normalizeNodeId } from '@/shared/nodeRouting';
import type { GroupNotification } from '@/shared/types';

/** Rendered by ProjectWorkspaceShell to show non-intrusive foreground Toast alerts for user-targeted group-chat notifications. */
export function GroupChatToastContainer() {
  const {
    notifications,
    dismissNotification,
    openGroupChat,
    members,
    memberNodes,
    agentAvatarIndex,
  } = useGroupChat();
  const { setFocusedTask } = useTasks();

  if (notifications.length === 0) {
    return null;
  }

  const handleOpenNotification = (notification: GroupNotification) => {
    openGroupChat(notification.channelId);
    if (notification.taskId) {
      setFocusedTask(notification.taskId, normalizeNodeId(notification.nodeId));
    }
    dismissNotification(notification.id);
  };

  return (
    <div
      data-testid="group-chat-toast-container"
      aria-live="polite"
      className="pointer-events-none fixed right-3 top-10 z-50 flex w-80 max-w-[calc(100vw-1.5rem)] flex-col gap-2"
    >
      {notifications.map((notification) => {
        const isError = notification.reason === 'member_error';
        const isOwner = notification.senderType === 'owner';

        return (
          <div
            key={notification.id}
            role="status"
            className={`pointer-events-auto flex items-start gap-2 rounded-lg border bg-card/95 p-2.5 text-xs shadow-lg backdrop-blur-sm ${
              isError
                ? 'border-destructive/60'
                : isOwner
                  ? 'border-amber-500/50'
                  : 'border-primary/45'
            }`}
          >
            <button
              type="button"
              onClick={() => handleOpenNotification(notification)}
              className="flex min-w-0 flex-1 items-start gap-2 text-left"
            >
              <span
                className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                  isError
                    ? 'bg-destructive/15 text-destructive'
                    : isOwner
                      ? 'bg-amber-500/15 text-amber-500'
                      : 'bg-primary/15 text-primary'
                }`}
              >
                {isError ? (
                  <AlertTriangle className="h-3.5 w-3.5" />
                ) : (
                  <Bell className="h-3.5 w-3.5" />
                )}
              </span>

              <div className="min-w-0 flex-1">
                <div className="truncate font-semibold text-foreground">{notification.title}</div>
                <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                  {formatStructuredMentionPreview(notification.body, {
                    members,
                    nodes: memberNodes,
                    agentAvatarIndex,
                  })}
                </p>
              </div>
            </button>

            <button
              type="button"
              aria-label="关闭通知"
              onClick={() => dismissNotification(notification.id)}
              className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
