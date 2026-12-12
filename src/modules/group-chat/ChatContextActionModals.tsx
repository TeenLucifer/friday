import { lazy, Suspense, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';

import type { AgentRecord } from '@/modules/agents';
import {
  usePublishedAgentsSnapshot,
  useTasksSafe,
} from '@/modules/group-chat/chatContextMenuHelpers';
import { useGroupChatOptional } from '@/modules/group-chat/context/GroupChatContext';
import { getRepoDisplayLabel, resolveRepoPath } from '@/modules/tasks';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import { normalizePeerId } from '@/shared/nodeRouting';
import type { WorkbenchTask } from '@/shared/types';

const LazyTaskDetailDrawer = lazy(async () => {
  const mod = await import('@/modules/tasks');
  return { default: mod.TaskDetailDrawer };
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
