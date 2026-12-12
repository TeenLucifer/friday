import { useState } from 'react';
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
  ConfirmDialog,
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

  if (!action) return null;

  const { kind, agent } = action;
  const meta =
    kind === 'reset-session'
      ? {
          title: `重置「${agent.name}」会话？`,
          description: '清空当前会话绑定并结束旧终端，保留档案、记忆与等级。',
          confirmLabel: '确认重置',
          danger: false,
        }
      : kind === 'archive'
        ? {
            title: `归档员工「${agent.name}」？`,
            description: '将从活跃项目解绑并移至已归档，随时可恢复。',
            confirmLabel: '确认归档',
            danger: false,
          }
        : {
            title: `永久删除「${agent.name}」？`,
            description: '将永久移除员工记录，本地文档目录保留不删，不可撤销。',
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
      onOpenChange={(next) => {
        if (!next && !submitting) onClose();
      }}
      title={meta.title}
      description={meta.description}
      confirmLabel={meta.confirmLabel}
      danger={meta.danger}
      loading={submitting}
      onConfirm={handleConfirm}
      testId="agent-context-confirm-modal"
    >
      <div data-confirm-kind={kind}>
        {errorMessage && (
          <p data-testid="agent-context-confirm-error" className="text-xs text-destructive">
            {errorMessage}
          </p>
        )}
      </div>
    </ConfirmDialog>
  );
}
