import { AlertTriangle, X } from 'lucide-react';

import { lookupAuthoritativeAvatarPokemonId } from '@/modules/group-chat/agentAvatarIndex';
import { stripMarkdownForPreview } from '@/modules/group-chat/channelDisplay';
import { useGroupChat } from '@/modules/group-chat/context/GroupChatContext';
import { PokemonAvatar } from '@/modules/group-chat/GroupChatAvatar';
import { formatStructuredMentionPreview } from '@/modules/group-chat/structuredMentions';
import { useTasks } from '@/modules/tasks';
import { COORDINATOR_TASK_ID, normalizePeerId } from '@/shared/nodeRouting';
import type { GroupNotification } from '@/shared/types';

/** Rendered by ProjectWorkspaceShell to show centered dynamic-capsule foreground Toast alerts for group-chat notifications. */
export function GroupChatToastContainer() {
  const {
    notifications,
    dismissNotification,
    pauseNotificationTimer,
    resumeNotificationTimer,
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
      setFocusedTask(notification.taskId, normalizePeerId(notification.nodeId));
    }
    dismissNotification(notification.id);
  };

  return (
    <div
      data-testid="group-chat-toast-container"
      aria-live="polite"
      className="pointer-events-none fixed left-1/2 top-3 z-50 flex w-max max-w-[min(560px,calc(100vw-2rem))] -translate-x-1/2 flex-col items-center gap-2"
    >
      {notifications.map((notification) => {
        const isError = notification.reason === 'member_error';
        const isOwner = notification.senderType === 'owner';
        const isDm = notification.channelId.startsWith('dm:');
        const channelKindLabel = isDm ? '单聊' : '群聊';
        const resolvedTaskId = isOwner ? COORDINATOR_TASK_ID : notification.taskId;
        const avatarPokemonId = lookupAuthoritativeAvatarPokemonId(
          {
            nodeId: notification.nodeId,
            agentId: notification.agentId,
            taskId: resolvedTaskId,
            sessionId: notification.sessionId,
          },
          agentAvatarIndex,
        );
        const rawPreview = formatStructuredMentionPreview(notification.body, {
          members,
          nodes: memberNodes,
          agentAvatarIndex,
        });
        const cleanSummary = stripMarkdownForPreview(rawPreview);

        return (
          <div
            key={notification.id}
            role="status"
            data-testid={`group-chat-toast-${notification.id}`}
            onMouseEnter={() => pauseNotificationTimer?.(notification.id)}
            onMouseLeave={() => resumeNotificationTimer?.(notification.id)}
            className={`pointer-events-auto flex h-11 max-w-full items-center gap-2.5 rounded-full border bg-[var(--surface-sidebar)] pl-2.5 pr-2 text-xs shadow-xl ${
              isError
                ? 'border-destructive/50'
                : 'border-[var(--surface-hairline)]'
            }`}
          >
            <button
              type="button"
              onClick={() => handleOpenNotification(notification)}
              className="flex min-w-0 flex-1 items-center gap-2 text-left focus:outline-none"
            >
              {isError ? (
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-destructive/15 text-destructive">
                  <AlertTriangle className="h-3.5 w-3.5" />
                </span>
              ) : (
                <span data-testid={`group-chat-toast-avatar-${notification.id}`} className="shrink-0">
                  <PokemonAvatar
                    taskId={resolvedTaskId}
                    nodeId={notification.nodeId}
                    sessionId={notification.sessionId}
                    avatarPokemonId={avatarPokemonId}
                    label={notification.senderName || notification.title}
                    size="sm"
                  />
                </span>
              )}

              <span className="max-w-[160px] shrink-0 truncate font-semibold text-foreground">
                {notification.title}
              </span>

              <span className="shrink-0 rounded-full bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                {channelKindLabel}
              </span>

              {cleanSummary && (
                <span
                  data-testid={`group-chat-toast-body-${notification.id}`}
                  className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground"
                >
                  {cleanSummary}
                </span>
              )}
            </button>

            <button
              type="button"
              aria-label="关闭通知"
              onClick={() => dismissNotification(notification.id)}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
