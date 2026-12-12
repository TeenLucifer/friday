import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  FileText,
  FolderOpen,
  ListPlus,
  MessageSquare,
  Pencil,
  Trash2,
} from 'lucide-react';

import type { useGroupChatOptional } from '@/modules/group-chat';
import { api, readApiJson } from '@/shared/api';
import { isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, WorkbenchTask } from '@/shared/types';
import {
  PixelBusyMatrix,
  PixelCloseIcon,
  type ContextMenuItem,
} from '@/shared/ui';

export type ProjectContextTarget = {
  task: WorkbenchTask;
  nodeId: string;
  isArchived?: boolean;
};

export type ProjectPendingConfirmAction =
  | { kind: 'archive'; task: WorkbenchTask; nodeId: string }
  | { kind: 'restore'; task: WorkbenchTask; nodeId: string }
  | { kind: 'delete'; task: WorkbenchTask; nodeId: string };

export type BuildProjectContextMenuOptions = {
  isNodeOffline?: boolean;
  canOpenGroupChat?: boolean;
  hasCachedGroupChat?: boolean;
  onOpenGroupChat: (task: WorkbenchTask, nodeId: string) => void | Promise<void>;
  onOpenDetail: (task: WorkbenchTask, nodeId: string) => void;
  onOpenDirectory: (task: WorkbenchTask, nodeId: string) => void;
  onOpenReadme?: (task: WorkbenchTask, nodeId: string) => void;
  onEditProject: (task: WorkbenchTask, nodeId: string) => void;
  onCreateSubtask: (task: WorkbenchTask, nodeId: string) => void;
  onRequestArchive: (task: WorkbenchTask, nodeId: string) => void;
  onRequestRestore: (task: WorkbenchTask, nodeId: string) => void;
  onRequestDelete: (task: WorkbenchTask, nodeId: string) => void;
};

/** Resolves a project's README.md path cleanly across POSIX and Windows task directories. */
export function resolveProjectReadmePath(task: Pick<WorkbenchTask, 'readmePath' | 'taskDir'>): string | null {
  const explicit = task.readmePath?.trim();
  if (explicit) return explicit;
  const dir = task.taskDir?.trim();
  if (!dir) return null;
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${sep}README.md`;
}

/**
 * Opens an existing project group chat channel immediately when cached in GroupChatContext,
 * or ensures/creates it on the owning node (`nodeId` proxied for remote nodes) and opens it.
 */
export async function openProjectGroupChatChannel(
  groupChat: ReturnType<typeof useGroupChatOptional>,
  projectId: string,
  projectNodeId: string,
  options?: { isNodeOffline?: boolean },
): Promise<void> {
  if (!groupChat) return;
  const normalizedNode = normalizePeerId(projectNodeId);
  const existing = (groupChat.channels ?? []).find(
    (ch) =>
      ch.projectId === projectId
      && normalizePeerId(ch.projectNodeId) === normalizedNode,
  );
  if (existing) {
    groupChat.openGroupChat(existing.id);
    return;
  }

  if (options?.isNodeOffline) {
    return;
  }

  try {
    const response = await api.tasks.openProjectGroupChat(
      projectId,
      isRemoteNode(normalizedNode) ? normalizedNode : undefined,
    );
    const payload = await readApiJson<{ ok?: boolean; channel?: GroupChannelSummary }>(response);
    const channelId = payload.channel?.id?.trim();
    await groupChat.refreshChannels();
    if (channelId) {
      groupChat.openGroupChat(channelId);
    } else {
      groupChat.openGroupChat();
    }
  } catch {
    // Gracefully absorb transient / offline proxy failures without throwing unhandled rejections.
  }
}

/**
 * Shared context-menu item builder for both `SidebarTaskList` and `KanbanBoard`.
 * Differentiates active vs archived projects and disables remote write actions when a node is offline.
 */
export function buildProjectContextMenuItems(
  target: ProjectContextTarget,
  options: BuildProjectContextMenuOptions,
): ContextMenuItem[] {
  const { task, nodeId } = target;
  const normalizedNode = normalizePeerId(nodeId);
  const isArchived = target.isArchived ?? task.status === 'archived';
  const isOffline = Boolean(options.isNodeOffline);
  const hasTaskDir = Boolean(task.taskDir?.trim());
  const isGroupChatOfflineBlocked = isOffline && options.hasCachedGroupChat === false;

  if (isArchived) {
    return [
      {
        id: 'open-group-chat',
        label: isGroupChatOfflineBlocked ? '进入项目群（节点离线）' : '进入项目群',
        icon: <MessageSquare className="h-3.5 w-3.5" />,
        disabled: options.canOpenGroupChat === false || isGroupChatOfflineBlocked,
        onSelect: () => options.onOpenGroupChat(task, normalizedNode),
      },
      {
        id: 'open-detail',
        label: '打开项目详情',
        icon: <FileText className="h-3.5 w-3.5" />,
        onSelect: () => options.onOpenDetail(task, normalizedNode),
      },
      {
        id: 'open-dir',
        label: '打开项目目录',
        icon: <FolderOpen className="h-3.5 w-3.5" />,
        disabled: isOffline || !hasTaskDir,
        onSelect: () => options.onOpenDirectory(task, normalizedNode),
      },
      { type: 'separator', id: 'sep-archived-lifecycle' },
      {
        id: 'restore-project',
        label: '取消归档',
        icon: <ArchiveRestore className="h-3.5 w-3.5" />,
        disabled: isOffline,
        onSelect: () => options.onRequestRestore(task, normalizedNode),
      },
      {
        id: 'delete-project',
        label: '删除项目',
        icon: <Trash2 className="h-3.5 w-3.5" />,
        danger: true,
        disabled: isOffline,
        onSelect: () => options.onRequestDelete(task, normalizedNode),
      },
    ];
  }

  return [
    {
      id: 'open-group-chat',
      label: isGroupChatOfflineBlocked ? '进入项目群（节点离线）' : '进入项目群',
      icon: <MessageSquare className="h-3.5 w-3.5" />,
      disabled: options.canOpenGroupChat === false || isGroupChatOfflineBlocked,
      onSelect: () => options.onOpenGroupChat(task, normalizedNode),
    },
    {
      id: 'open-detail',
      label: '打开项目详情',
      icon: <FileText className="h-3.5 w-3.5" />,
      onSelect: () => options.onOpenDetail(task, normalizedNode),
    },
    {
      id: 'open-dir',
      label: '打开项目目录',
      icon: <FolderOpen className="h-3.5 w-3.5" />,
      disabled: isOffline || !hasTaskDir,
      onSelect: () => options.onOpenDirectory(task, normalizedNode),
    },
    { type: 'separator', id: 'sep-project-edit' },
    {
      id: 'edit-project',
      label: '编辑项目信息',
      icon: <Pencil className="h-3.5 w-3.5" />,
      disabled: isOffline,
      onSelect: () => options.onEditProject(task, normalizedNode),
    },
    {
      id: 'create-subtask',
      label: '新建子任务',
      icon: <ListPlus className="h-3.5 w-3.5" />,
      disabled: isOffline,
      onSelect: () => options.onCreateSubtask(task, normalizedNode),
    },
    { type: 'separator', id: 'sep-project-danger' },
    {
      id: 'archive-project',
      label: '归档项目',
      icon: <Archive className="h-3.5 w-3.5" />,
      disabled: isOffline,
      onSelect: () => options.onRequestArchive(task, normalizedNode),
    },
    {
      id: 'delete-project',
      label: '删除项目',
      icon: <Trash2 className="h-3.5 w-3.5" />,
      danger: true,
      disabled: isOffline,
      onSelect: () => options.onRequestDelete(task, normalizedNode),
    },
  ];
}

export type ProjectActionConfirmModalProps = {
  action: ProjectPendingConfirmAction | null;
  onClose: () => void;
  onConfirm: (action: ProjectPendingConfirmAction) => Promise<void>;
};

/** Shared 2-step confirmation dialog for archiving, restoring, and deleting projects from context menus. */
export function ProjectActionConfirmModal({
  action,
  onClose,
  onConfirm,
}: ProjectActionConfirmModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [errorState, setErrorState] = useState<{
    action: ProjectPendingConfirmAction | null;
    message: string | null;
  }>({ action: null, message: null });
  const errorMessage = errorState.action === action ? errorState.message : null;

  useEffect(() => {
    if (!action) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [action, onClose, submitting]);

  if (!action) return null;

  const { kind, task } = action;
  const meta =
    kind === 'archive'
      ? {
          title: '归档项目',
          headline: `确认归档项目「${task.title}」？`,
          description: '归档后将自动解绑活跃项目成员，并将项目与项目群移入「已归档」分组；文档目录与历史记录完整保留，可随时恢复。',
          confirmLabel: '确认归档',
          danger: false,
          icon: <Archive className="h-4 w-4 text-amber-500" />,
        }
      : kind === 'restore'
        ? {
            title: '取消归档',
            headline: `确认取消归档项目「${task.title}」？`,
            description: '项目将重新出现在活跃项目列表与看板中，对应项目群也将恢复至活跃分组。',
            confirmLabel: '确认恢复',
            danger: false,
            icon: <ArchiveRestore className="h-4 w-4 text-emerald-500" />,
          }
        : {
            title: '删除项目',
            headline: `确认永久删除项目「${task.title}」？`,
            description: '将同时移除项目目录与关联任务记录，此操作不可撤销。',
            confirmLabel: '确认删除',
            danger: true,
            icon: <Trash2 className="h-4 w-4 text-destructive" />,
          };

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorState({ action, message: null });
    try {
      await onConfirm(action);
      onClose();
    } catch (err) {
      setErrorState({
        action,
        message: err instanceof Error && err.message ? err.message : '操作失败，请重试',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const modalNode = (
    <div
      data-escape-layer
      data-testid="project-context-confirm-modal"
      data-confirm-kind={kind}
      role="dialog"
      aria-modal="true"
      aria-label={`${meta.title}：${task.title}`}
      className="fixed inset-0 z-[9700] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="w-full max-w-sm overflow-hidden rounded-lg border border-border/80 bg-card shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border/70 px-4 py-3">
          <div className={`flex items-center gap-2 ${meta.danger ? 'text-destructive' : 'text-foreground'}`}>
            {meta.icon}
            <h2 className="text-sm font-semibold">{meta.title}</h2>
          </div>
          <button
            type="button"
            aria-label="关闭确认弹窗"
            disabled={submitting}
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          <p className="font-medium text-foreground">{meta.headline}</p>
          <p className="leading-relaxed text-muted-foreground">{meta.description}</p>
          {errorMessage && (
            <p data-testid="project-context-confirm-error" className="text-destructive">
              {errorMessage}
            </p>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              data-testid="project-context-confirm-cancel"
              disabled={submitting}
              onClick={onClose}
              className="h-8 rounded-md border border-border/75 px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="project-context-confirm-submit"
              disabled={submitting}
              onClick={() => void handleConfirm()}
              className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3.5 text-xs font-medium transition-opacity hover:opacity-90 disabled:opacity-50 ${
                meta.danger
                  ? 'bg-destructive text-destructive-foreground'
                  : 'bg-primary text-primary-foreground'
              }`}
            >
              {submitting && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
              <span>{meta.confirmLabel}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(modalNode, document.body)
    : modalNode;
}
