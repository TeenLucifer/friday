import { useState } from 'react';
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
  ConfirmDialog,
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
        }
      : kind === 'restore'
        ? {
            title: '取消归档',
            headline: `确认取消归档项目「${task.title}」？`,
            description: '项目将重新出现在活跃项目列表与看板中，对应项目群也将恢复至活跃分组。',
            confirmLabel: '确认恢复',
            danger: false,
          }
        : {
            title: '删除项目',
            headline: `确认永久删除项目「${task.title}」？`,
            description: '将同时移除项目目录与关联任务记录，此操作不可撤销。',
            confirmLabel: '确认删除',
            danger: true,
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

  return (
    <ConfirmDialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onClose();
      }}
      title={meta.title}
      description={meta.headline}
      confirmLabel={meta.confirmLabel}
      cancelLabel="取消"
      danger={meta.danger}
      loading={submitting}
      onConfirm={() => void handleConfirm()}
      testId="project-context-confirm-modal"
    >
      <div data-confirm-kind={kind} className="space-y-2 text-xs">
        <p className="leading-relaxed text-muted-foreground">{meta.description}</p>
        {errorMessage && (
          <p data-testid="project-context-confirm-error" className="text-destructive">
            {errorMessage}
          </p>
        )}
      </div>
    </ConfirmDialog>
  );
}
