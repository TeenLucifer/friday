import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  FolderOpen,
  MessageCircle,
  Pencil,
  RotateCcw,
  Terminal,
  Trash2,
  UserRound,
} from 'lucide-react';

import type { AgentRecord } from '@/modules/agents/types';
import {
  PixelBusyMatrix,
  PixelCloseIcon,
  type ContextMenuItem,
} from '@/shared/ui';

export type AgentPendingConfirmAction =
  | { kind: 'reset-session'; agent: AgentRecord }
  | { kind: 'archive'; agent: AgentRecord }
  | { kind: 'delete'; agent: AgentRecord };

export type BuildAgentContextMenuOptions = {
  isNodeOffline?: boolean;
  canStartDm?: boolean;
  canResetSession?: boolean;
  onOpenTerminal: (agent: AgentRecord) => void;
  onStartDm?: (agent: AgentRecord) => void;
  onViewAgent?: (agent: AgentRecord) => void;
  onEditAgent: (agent: AgentRecord) => void;
  onOpenWorkspace: (agent: AgentRecord) => void;
  onRequestResetSession: (agent: AgentRecord) => void;
  onRequestArchive: (agent: AgentRecord) => void;
  onRestoreAgent: (agent: AgentRecord) => void | Promise<void>;
  onRequestDelete: (agent: AgentRecord) => void;
};

/** Returns true when an agent is a machine coordinator (`总控` / `_friday`) which cannot be deleted. */
export function isCoordinatorAgent(agent: Pick<AgentRecord, 'id' | 'role'>): boolean {
  return agent.id === '_friday' || agent.role.trim() === '总控';
}

/**
 * Shared context-menu item builder for both `SidebarAgentsPanel` and `TeamBoard`.
 * Enforces active vs archived differences, coordinator deletion protection, and offline node write guards.
 */
export function buildAgentContextMenuItems(
  agent: AgentRecord,
  options: BuildAgentContextMenuOptions,
): ContextMenuItem[] {
  const isArchived = agent.status === 'archived';
  const isCoordinator = isCoordinatorAgent(agent);
  const isOffline = Boolean(options.isNodeOffline);
  const hasWorkspaceDir = Boolean(agent.workspaceDir || agent.launchCwd);

  if (isArchived) {
    return [
      {
        id: 'view-agent',
        label: isOffline ? '查看员工详情（离线只读）' : '查看员工详情',
        icon: <UserRound className="h-3.5 w-3.5" />,
        onSelect: () => (options.onViewAgent ?? options.onEditAgent)(agent),
      },
      {
        id: 'restore-agent',
        label: '恢复员工',
        icon: <ArchiveRestore className="h-3.5 w-3.5" />,
        disabled: isOffline,
        onSelect: () => options.onRestoreAgent(agent),
      },
      { type: 'separator', id: 'sep-archived-danger' },
      {
        id: 'delete-agent',
        label: isCoordinator ? '删除员工（总控不可删）' : '删除员工',
        icon: <Trash2 className="h-3.5 w-3.5" />,
        danger: true,
        disabled: isOffline || isCoordinator,
        onSelect: () => options.onRequestDelete(agent),
      },
    ];
  }

  const items: ContextMenuItem[] = [
    {
      id: 'open-terminal',
      label: '打开终端',
      icon: <Terminal className="h-3.5 w-3.5" />,
      disabled: isOffline,
      onSelect: () => options.onOpenTerminal(agent),
    },
  ];

  if (options.canStartDm !== false && options.onStartDm) {
    items.push({
      id: 'start-dm',
      label: isOffline ? '查看私聊历史（离线只读）' : '发起私聊',
      icon: <MessageCircle className="h-3.5 w-3.5" />,
      onSelect: () => options.onStartDm?.(agent),
    });
  }

  items.push(
    { type: 'separator', id: 'sep-agent-info' },
    {
      id: 'edit-agent',
      label: isOffline ? '编辑员工信息（离线不可用）' : '编辑员工信息',
      icon: <Pencil className="h-3.5 w-3.5" />,
      disabled: isOffline,
      onSelect: () => options.onEditAgent(agent),
    },
    {
      id: 'open-workspace',
      label: '查看员工工作目录',
      icon: <FolderOpen className="h-3.5 w-3.5" />,
      disabled: isOffline || !hasWorkspaceDir,
      onSelect: () => options.onOpenWorkspace(agent),
    },
    { type: 'separator', id: 'sep-agent-danger' },
    {
      id: 'reset-session',
      label: '重置会话（新开对话）',
      icon: <RotateCcw className="h-3.5 w-3.5" />,
      disabled: isOffline || options.canResetSession === false,
      onSelect: () => options.onRequestResetSession(agent),
    },
    {
      id: 'archive-agent',
      label: isCoordinator ? '归档员工（总控不可归档）' : '归档员工',
      icon: <Archive className="h-3.5 w-3.5" />,
      disabled: isOffline || isCoordinator,
      onSelect: () => options.onRequestArchive(agent),
    },
    {
      id: 'delete-agent',
      label: isCoordinator ? '删除员工（总控不可删）' : '删除员工',
      icon: <Trash2 className="h-3.5 w-3.5" />,
      danger: true,
      disabled: isOffline || isCoordinator,
      onSelect: () => options.onRequestDelete(agent),
    },
  );

  return items;
}

export type AgentActionConfirmModalProps = {
  action: AgentPendingConfirmAction | null;
  onClose: () => void;
  onConfirm: (action: AgentPendingConfirmAction) => Promise<void>;
};

/** Shared 2-step confirmation dialog for destructive or session-resetting agent context-menu actions. */
export function AgentActionConfirmModal({
  action,
  onClose,
  onConfirm,
}: AgentActionConfirmModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [errorState, setErrorState] = useState<{
    action: AgentPendingConfirmAction | null;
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

  const { kind, agent } = action;
  const meta =
    kind === 'reset-session'
      ? {
          title: '重置会话（新开对话）',
          headline: `确认重置「${agent.name}」的当前会话？`,
          description: '将停止当前托管终端并解除旧会话绑定，下次启动或唤醒时开启全新对话；经验等级、伙伴宝可梦与文档目录均完整保留。',
          confirmLabel: '确认重置',
          danger: false,
          icon: <RotateCcw className="h-4 w-4 text-amber-500" />,
        }
      : kind === 'archive'
        ? {
            title: '归档员工',
            headline: `确认归档员工「${agent.name}」？`,
            description: '归档后将自动从活跃项目中解绑并移至「已归档」分组，历史消息、经验等级与文档目录完整保留，可随时恢复。',
            confirmLabel: '确认归档',
            danger: false,
            icon: <Archive className="h-4 w-4 text-amber-500" />,
          }
        : {
            title: '删除员工',
            headline: `确认永久删除员工「${agent.name}」？`,
            description:
              agent.status === 'archived'
                ? '将永久移除该已归档员工记录，本地文档目录保留不删，此操作不可撤销。'
                : '将先归档并永久移除该员工记录，本地文档目录保留不删，此操作不可撤销。',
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
      data-testid="agent-context-confirm-modal"
      data-confirm-kind={kind}
      role="dialog"
      aria-modal="true"
      aria-label={`${meta.title}：${agent.name}`}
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
            <p data-testid="agent-context-confirm-error" className="text-destructive">
              {errorMessage}
            </p>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              data-testid="agent-context-confirm-cancel"
              disabled={submitting}
              onClick={onClose}
              className="h-8 rounded-md border border-border/75 px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="agent-context-confirm-submit"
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
