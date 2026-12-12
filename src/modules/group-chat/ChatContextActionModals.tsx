import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArchiveRestore, RotateCcw, UserMinus } from 'lucide-react';

import type { AgentRecord } from '@/modules/agents';
import {
  usePublishedAgentsSnapshot,
  useTasksSafe,
} from '@/modules/group-chat/chatContextMenuHelpers';
import { useGroupChatOptional } from '@/modules/group-chat/context/GroupChatContext';
import { getRepoDisplayLabel, resolveRepoPath } from '@/modules/tasks';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import {
  COORDINATOR_TASK_ID,
  isRemoteNode,
  normalizePeerId,
  toSupportedProvider,
} from '@/shared/nodeRouting';
import type { WorkbenchTask } from '@/shared/types';
import { PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';

const LazyTaskDetailDrawer = lazy(async () => {
  const mod = await import('@/modules/tasks');
  return { default: mod.TaskDetailDrawer };
});

const LazyAgentDetailDrawer = lazy(async () => {
  const mod = await import('@/modules/agents');
  return { default: mod.AgentDetailDrawer };
});

const LazyAgentEditModal = lazy(async () => {
  const mod = await import('@/modules/agents');
  return { default: mod.AgentEditModal };
});

export type ChatProjectDetailTarget = {
  taskId: string;
  nodeId: string;
};

type ChatProjectDetailDrawerHostProps = {
  target: ChatProjectDetailTarget | null;
  onClose: () => void;
  onSelectTarget?: (next: ChatProjectDetailTarget) => void;
  onMutated?: () => void;
};

/** Lazily mounts `TaskDetailDrawer` in a document.body portal from chat context menus without circular imports. */
export function ChatProjectDetailDrawerHost({
  target,
  onClose,
  onSelectTarget,
  onMutated,
}: ChatProjectDetailDrawerHostProps) {
  const tasksCtx = useTasksSafe();
  const groupChatCtx = useGroupChatOptional();
  const publishedAgents = usePublishedAgentsSnapshot();
  const busySessionIds = useBusySessionIdSetOptional();

  const normalizedNodeId = target ? normalizePeerId(target.nodeId) : null;
  const snapshot = useMemo(() => {
    if (!tasksCtx || !normalizedNodeId) return null;
    return tasksCtx.snapshotsByNode?.[normalizedNodeId] ?? tasksCtx.getNodeSnapshot?.(normalizedNodeId) ?? null;
  }, [normalizedNodeId, tasksCtx]);

  const rawTask = useMemo<WorkbenchTask | null>(() => {
    if (!target || !snapshot) return null;
    return snapshot.tasks.find((item) => item.id === target.taskId) ?? null;
  }, [snapshot, target]);

  // If the target is an archived project not yet loaded in the node snapshot, fetch archived tasks automatically.
  useEffect(() => {
    if (!target || !normalizedNodeId || rawTask || !tasksCtx?.loadArchivedTasks) return;
    void tasksCtx.loadArchivedTasks(normalizedNodeId);
  }, [normalizedNodeId, rawTask, target, tasksCtx]);

  const drawerAgents = useMemo(
    () =>
      publishedAgents.map((agent) => ({
        id: agent.id,
        nodeId: agent.nodeId,
        nodeName: agent.nodeName,
        name: agent.name,
        role: agent.role,
        provider: agent.provider,
        sessionId: agent.sessionId,
        avatarPokemonId: agent.avatarPokemonId,
        workspaceDir: agent.workspaceDir,
        launchCwd: agent.launchCwd,
        status: agent.status,
        createdAt: agent.createdAt,
        updatedAt: agent.updatedAt,
        alive: agent.alive,
        busy: agent.busy,
        ptyState: agent.ptyState,
      })),
    [publishedAgents],
  );

  if (!target || !normalizedNodeId || !tasksCtx || !snapshot || !rawTask) {
    return null;
  }

  const parentTask = rawTask.parentId
    ? snapshot.tasks.find((item) => item.id === rawTask.parentId) ?? null
    : null;
  const subtasks = snapshot.tasks.filter((item) => item.parentId === rawTask.id);

  const drawerNode = (
    <Suspense fallback={null}>
      <LazyTaskDetailDrawer
        key={`${normalizedNodeId}:${rawTask.id}`}
        task={rawTask as never}
        parentTask={parentTask as never}
        subtasks={subtasks as never}
        availableAgents={drawerAgents}
        availableRepos={snapshot.availableRepos}
        workbenchRoot={snapshot.workbenchRoot}
        activeNodeId={normalizedNodeId}
        activeRepoDrawer={tasksCtx.activeRepoDrawer}
        repoGitSummaries={snapshot.repoGitSummaries}
        busySessionIds={busySessionIds}
        workspaceActions={tasksCtx.workspaceActions}
        onClose={onClose}
        onSelectTask={(nextId) => {
          tasksCtx.setFocusedTask?.(nextId, normalizedNodeId);
          onSelectTarget?.({ taskId: nextId, nodeId: normalizedNodeId });
        }}
        onToggleRepoByName={(repo) => {
          const resolvedPath = resolveRepoPath(repo, snapshot.availableRepos, snapshot.workbenchRoot) || repo;
          if (groupChatCtx?.requestChatFilesDrawer) {
            const matchedProjectChannel = groupChatCtx.channels.find(
              (ch) =>
                ch.projectId === rawTask.id
                && normalizePeerId(ch.projectNodeId) === normalizedNodeId,
            );
            onClose();
            groupChatCtx.requestChatFilesDrawer({
              channelId: matchedProjectChannel?.id ?? null,
              path: resolvedPath,
              label: getRepoDisplayLabel(repo),
              nodeId: normalizedNodeId,
              mode: matchedProjectChannel ? 'project' : 'ad-hoc',
            });
            return;
          }
          onClose();
          tasksCtx.toggleRepoByName?.(repo, normalizedNodeId);
        }}
        onToggleRepoDrawer={(repoTarget) => {
          if (groupChatCtx?.requestChatFilesDrawer) {
            const matchedProjectChannel = groupChatCtx.channels.find(
              (ch) =>
                ch.projectId === rawTask.id
                && normalizePeerId(ch.projectNodeId) === normalizedNodeId,
            );
            onClose();
            groupChatCtx.requestChatFilesDrawer({
              channelId: matchedProjectChannel?.id ?? null,
              path: repoTarget.path,
              label: repoTarget.name || '项目目录',
              nodeId: normalizePeerId(repoTarget.nodeId ?? normalizedNodeId),
              mode: matchedProjectChannel ? 'project' : 'ad-hoc',
            });
            return;
          }
          onClose();
          tasksCtx.toggleRepoDrawer?.(repoTarget);
        }}
        onUpdateTask={async (taskId, patch) => {
          const result = await tasksCtx.updateTask(taskId, patch, normalizedNodeId);
          onMutated?.();
          return result;
        }}
        onUpdateTaskStatus={async (taskId, status) => {
          const result = await tasksCtx.updateTask(taskId, { status }, normalizedNodeId);
          onMutated?.();
          return result;
        }}
        onCreateSubtask={async (input) => {
          const result = await tasksCtx.createTask(input, normalizedNodeId);
          onMutated?.();
          return result;
        }}
        onRefreshTasks={async () => {
          await tasksCtx.refreshTasks?.(normalizedNodeId);
          onMutated?.();
        }}
        onTaskClosed={() => {
          onMutated?.();
        }}
      />
    </Suspense>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(drawerNode, document.body)
    : drawerNode;
}

type ChatAgentEditModalHostProps = {
  agent: AgentRecord | null;
  onClose: () => void;
  onMutated?: () => void;
};

/** Lazily mounts `AgentEditModal` from chat context menus without static circular imports. */
export function ChatAgentEditModalHost({
  agent,
  onClose,
  onMutated,
}: ChatAgentEditModalHostProps) {
  const publishedAgents = usePublishedAgentsSnapshot();
  const existingRoles = useMemo(() => {
    const roles = new Set<string>();
    for (const item of publishedAgents) {
      const r = item.role?.trim();
      if (r) roles.add(r);
    }
    return Array.from(roles);
  }, [publishedAgents]);

  if (!agent) return null;

  return (
    <Suspense fallback={null}>
      <LazyAgentEditModal
        open
        agent={agent}
        existingRoles={existingRoles}
        onClose={onClose}
        onUpdated={() => {
          onMutated?.();
        }}
        onDeleted={() => {
          onClose();
          onMutated?.();
        }}
      />
    </Suspense>
  );
}

type ChatAgentDetailDrawerHostProps = {
  agent: AgentRecord | null;
  /** When true (e.g. archived project group), hides the edit action inside the detail drawer. */
  readOnly?: boolean;
  onClose: () => void;
  onEditAgent?: (agent: AgentRecord) => void;
};

/** Lazily mounts `AgentDetailDrawer` (offline read-only safe) from chat context menus without circular imports. */
export function ChatAgentDetailDrawerHost({
  agent,
  readOnly = false,
  onClose,
  onEditAgent,
}: ChatAgentDetailDrawerHostProps) {
  const tasksCtx = useTasksSafe();
  const groupChatCtx = useGroupChatOptional();

  if (!agent) return null;

  const nodeId = normalizePeerId(agent.nodeId);
  const isCoordinator = agent.id === COORDINATOR_TASK_ID || agent.role.trim() === '总控';

  const handleOpenTerminal = (target: AgentRecord) => {
    const targetNodeId = normalizePeerId(target.nodeId);
    const taskId = isCoordinator
      ? COORDINATOR_TASK_ID
      : (target.projects?.[0]?.projectId || target.id);
    if (target.sessionId && tasksCtx?.workspaceActions?.openTaskSession) {
      onClose();
      tasksCtx.workspaceActions.openTaskSession(
        {
          provider: toSupportedProvider(target.provider, 'claude'),
          id: target.sessionId,
          label: target.name,
        },
        undefined,
        taskId,
        targetNodeId,
      );
      return;
    }
    if (tasksCtx?.workspaceActions?.launchTaskTerminal) {
      onClose();
      tasksCtx.workspaceActions.launchTaskTerminal({
        taskId,
        provider: toSupportedProvider(target.provider, 'claude'),
        nodeId: targetNodeId,
        agentId: target.id,
        cwd: target.launchCwd || target.workspaceDir || undefined,
        label: target.name,
      });
    }
  };

  const handleOpenDm = groupChatCtx
    ? (target: AgentRecord) => {
        const targetNodeId = normalizePeerId(target.nodeId);
        onClose();
        void groupChatCtx.startDmChannel({
          toAgentId: target.id,
          toMemberId: `agent:${targetNodeId}:${target.id}`,
          toNodeId: targetNodeId,
          ...(target.sessionId ? { toSessionId: target.sessionId } : {}),
        });
      }
    : undefined;

  const handleOpenWorkspace = (target: AgentRecord) => {
    const targetNodeId = normalizePeerId(target.nodeId);
    const workspacePath = target.workspaceDir?.trim() || target.launchCwd?.trim();
    if (!workspacePath) return;
    onClose();
    if (groupChatCtx?.requestChatFilesDrawer) {
      groupChatCtx.requestChatFilesDrawer({
        path: workspacePath,
        label: `${target.name} · 工作目录`,
        nodeId: targetNodeId,
        mode: 'ad-hoc',
      });
      return;
    }
    tasksCtx?.openRepoDrawer?.({
      name: target.name,
      path: workspacePath,
      ...(isRemoteNode(targetNodeId) ? { nodeId: targetNodeId } : {}),
    });
  };

  const handleOpenFile = (target: AgentRecord, filename: 'AGENTS.md' | 'memory.md') => {
    const workspacePath = target.workspaceDir?.trim();
    if (!workspacePath || !tasksCtx?.workspaceActions?.openTaskFile) return;
    const sep = workspacePath.includes('\\') && !workspacePath.includes('/') ? '\\' : '/';
    const filePath = `${workspacePath.replace(/[\\/]+$/, '')}${sep}${filename}`;
    onClose();
    tasksCtx.workspaceActions.openTaskFile(filePath, normalizePeerId(target.nodeId));
  };

  const drawerNode = (
    <Suspense fallback={null}>
      <LazyAgentDetailDrawer
        key={`${nodeId}:${agent.id}`}
        open
        agent={agent}
        onClose={onClose}
        onOpenTerminal={handleOpenTerminal}
        onOpenDm={handleOpenDm}
        onOpenWorkspace={handleOpenWorkspace}
        onOpenFile={handleOpenFile}
        onEditAgent={readOnly ? undefined : onEditAgent}
      />
    </Suspense>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(drawerNode, document.body)
    : drawerNode;
}

export type ChatConfirmActionSpec = {
  kind: 'restore-project' | 'remove-member' | 'reset-session';
  title: string;
  headline: string;
  description: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
};

type ChatConfirmActionModalProps = {
  action: ChatConfirmActionSpec | null;
  onClose: () => void;
};

/** Unified React 2-step confirmation dialog replacing native browser `window.confirm` in chat menus. */
export function ChatConfirmActionModal({ action, onClose }: ChatConfirmActionModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [errorState, setErrorState] = useState<{
    action: ChatConfirmActionSpec | null;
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

  const icon: ReactNode =
    action.kind === 'restore-project' ? (
      <ArchiveRestore className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
    ) : action.kind === 'remove-member' ? (
      <UserMinus className="h-4 w-4 text-amber-500" />
    ) : action.kind === 'reset-session' ? (
      <RotateCcw className="h-4 w-4 text-amber-500" />
    ) : (
      <AlertTriangle className="h-4 w-4 text-amber-500" />
    );

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorState({ action, message: null });
    try {
      await action.onConfirm();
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
      data-testid="chat-context-confirm-modal"
      data-confirm-kind={action.kind}
      role="dialog"
      aria-modal="true"
      aria-label={action.title}
      className="fixed inset-0 z-[9700] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="w-full max-w-sm overflow-hidden rounded-xl border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--surface-hairline)] px-4 py-3">
          <div className={`flex items-center gap-2 ${action.danger ? 'text-destructive' : 'text-foreground'}`}>
            {icon}
            <h2 className="text-sm font-semibold">{action.title}</h2>
          </div>
          <button
            type="button"
            aria-label="关闭确认弹窗"
            disabled={submitting}
            onClick={onClose}
            className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          <p className="font-medium text-foreground">{action.headline}</p>
          <p className="leading-relaxed text-muted-foreground">{action.description}</p>
          {errorMessage && (
            <p data-testid="chat-context-confirm-error" className="text-destructive">
              {errorMessage}
            </p>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              data-testid="chat-context-confirm-cancel"
              disabled={submitting}
              onClick={onClose}
              className="h-8 rounded-lg bg-[var(--surface-bubble)] px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="chat-context-confirm-submit"
              disabled={submitting}
              onClick={() => void handleConfirm()}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium transition-opacity hover:opacity-90 disabled:opacity-50 ${
                action.danger
                  ? 'bg-destructive text-destructive-foreground'
                  : 'bg-primary text-primary-foreground'
              }`}
            >
              {submitting && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
              <span>{action.confirmLabel}</span>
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
