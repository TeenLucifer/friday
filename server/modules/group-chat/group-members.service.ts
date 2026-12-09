import {
  workbenchAgentsDb,
  type GroupChatRepository,
  type WorkbenchAgentsRepository,
} from '@/modules/database/index.js';
import {
  buildAgentParticipantKey,
  buildGroupMemberId,
  buildGroupMentionHandle,
  buildTaskParticipantKey,
  OWNER_DISPLAY_NAME,
  OWNER_TASK_ID,
} from '@/modules/group-chat/channel-addressing.js';
import {
  normalizeValidPokemonId,
  type RemoteAvatarCache,
} from '@/modules/group-chat/remote-avatar-cache.js';
import type { TasksService, WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import type {
  listAllManagedPtySnapshots,
  listManagedPtySnapshotsForTask,
  ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import type {
  GroupMemberNodeFailureReason,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMemberRole,
  GroupMembersResult,
  GroupUnassignedTaskRecord,
} from '@/shared/types.js';

export type ListGroupMembersOptions = {
  scope?: 'local' | 'all';
  includeDone?: boolean;
  timeoutMs?: number;
};

export type LocalGroupMembersSnapshot = {
  nodeId: string;
  nodeName: string;
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
};

export type RemoteNodeMembersQueryOutcome = {
  nodeId: string;
  nodeName: string;
  reachable: boolean;
  reason?: GroupMemberNodeFailureReason;
  error?: string;
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
};

export type RemoteMembersQuerier = (options: {
  includeDone: boolean;
  timeoutMs?: number;
}) => Promise<RemoteNodeMembersQueryOutcome[]>;

export type GroupMembersServiceDependencies = {
  repository: GroupChatRepository;
  tasksService?: Pick<TasksService, 'readTask'> & Partial<Pick<TasksService, 'listTasksPayload' | 'updateTask'>>;
  agentsRepository?: Pick<WorkbenchAgentsRepository, 'listAgents'>;
  avatarCache: RemoteAvatarCache;
  getNodeId: () => string;
  getNodeName: () => string;
  listTaskPtySnapshots: typeof listManagedPtySnapshotsForTask;
  listAllPtySnapshots: typeof listAllManagedPtySnapshots;
  initialRemoteMembersQuerier?: RemoteMembersQuerier | null;
};

/**
 * Aggregates local & cross-node group members, task/session projections, live PTY states,
 * and message activity stats for `/api/group/members` and `list_group_members`.
 */
export function createGroupMembersService(dependencies: GroupMembersServiceDependencies) {
  const {
    repository,
    tasksService,
    avatarCache,
    getNodeId,
    getNodeName,
    listTaskPtySnapshots,
    listAllPtySnapshots,
  } = dependencies;
  const agentsRepository = dependencies.agentsRepository ?? workbenchAgentsDb;
  let remoteMembersQuerier: RemoteMembersQuerier | null = dependencies.initialRemoteMembersQuerier ?? null;

  const setRemoteMembersQuerier = (querier: RemoteMembersQuerier | null): void => {
    remoteMembersQuerier = querier;
  };

  const resolveMemberMentionId = (input: {
    nodeId: string;
    agentId?: string | null;
    memberId: string;
    taskId: string;
    sessionId?: string | null;
  }): string => {
    const cleanAgentId = input.agentId?.trim();
    if (cleanAgentId) {
      return buildAgentParticipantKey(input.nodeId, cleanAgentId);
    }
    if (input.sessionId?.trim()) {
      return input.memberId;
    }
    return buildTaskParticipantKey(input.nodeId, input.taskId);
  };

  const sortMembers = (items: GroupMemberRecord[]): GroupMemberRecord[] =>
    [...items].sort((a, b) => {
      if (a.role !== b.role) return a.role === 'owner' ? -1 : 1;
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if (a.busy !== b.busy) return a.busy ? -1 : 1;
      const aTime = a.lastMessageAt ? Date.parse(a.lastMessageAt) : 0;
      const bTime = b.lastMessageAt ? Date.parse(b.lastMessageAt) : 0;
      if (aTime !== bTime) return bTime - aTime;
      return a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0;
    });

  const listLocalMembers = async (options?: { includeDone?: boolean }): Promise<LocalGroupMembersSnapshot> => {
    const includeDone = Boolean(options?.includeDone);
    const nodeId = getNodeId();
    const nodeName = getNodeName();

    const tasks: WorkbenchTaskRecord[] = tasksService?.listTasksPayload
      ? (await tasksService.listTasksPayload()).tasks
      : [];
    const avatarLookup = avatarCache.buildAgentAvatarLookup();
    const archivedSessionIds = new Set<string>();
    try {
      const localAgents = agentsRepository.listAgents({ includeArchived: true });
      const activeSessionIds = new Set<string>();
      for (const agent of localAgents) {
        const sid = agent.sessionId?.trim().toLowerCase();
        if (!sid) continue;
        if (agent.status === 'archived') {
          archivedSessionIds.add(sid);
        } else {
          activeSessionIds.add(sid);
        }
      }
      for (const sid of activeSessionIds) {
        archivedSessionIds.delete(sid);
      }
    } catch {
      // Isolated tests without a workbench_agents table skip archived-agent filtering cleanly.
    }
    const activityStats = repository.listMemberActivityStats({ nodeId });
    const activityByKey = new Map<string, { lastMessageAt: string; messageCount: number }>();
    for (const stat of activityStats) {
      activityByKey.set(`${stat.taskId}::${stat.sessionId ?? ''}`, {
        lastMessageAt: stat.lastMessageAt,
        messageCount: stat.messageCount,
      });
    }

    const allPtySnapshots = listAllPtySnapshots();
    const extraPtysByTask = new Map<string, ManagedPtyStatusSnapshot[]>();
    for (const snapshot of allPtySnapshots) {
      if (!snapshot.taskId || snapshot.provider === 'plain-shell') continue;
      const list = extraPtysByTask.get(snapshot.taskId) ?? [];
      list.push(snapshot);
      extraPtysByTask.set(snapshot.taskId, list);
    }

    const members: GroupMemberRecord[] = [];
    const unassignedTasks: GroupUnassignedTaskRecord[] = [];
    const seenTaskIds = new Set<string>();

    for (const task of tasks) {
      seenTaskIds.add(task.id);
      const role: GroupMemberRole = task.id === OWNER_TASK_ID ? 'owner' : 'member';
      const mentionHandle = buildGroupMentionHandle(task.id);
      const taskSnapshots = listTaskPtySnapshots(task.id, task.sessions).filter(
        (snapshot) => snapshot.provider !== 'plain-shell',
      );
      const snapshotBySessionId = new Map<string, ManagedPtyStatusSnapshot>();
      const unboundLiveSnapshots: ManagedPtyStatusSnapshot[] = [];

      for (const snapshot of [...taskSnapshots, ...(extraPtysByTask.get(task.id) ?? [])]) {
        const sid = snapshot.sessionId?.trim();
        if (sid) {
          const existing = snapshotBySessionId.get(sid);
          if (!existing || (!existing.alive && snapshot.alive)) {
            snapshotBySessionId.set(sid, snapshot);
          }
        } else if (snapshot.alive && snapshot.ptyKey) {
          if (!unboundLiveSnapshots.some((item) => item.ptyKey === snapshot.ptyKey)) {
            unboundLiveSnapshots.push(snapshot);
          }
        }
      }

      const hasAlivePty = [...snapshotBySessionId.values(), ...unboundLiveSnapshots].some((s) => s.alive);
      if (task.status === 'archived' && !hasAlivePty) {
        continue;
      }
      if (task.status === 'done' && !includeDone && !hasAlivePty) {
        continue;
      }

      const taskMembers: GroupMemberRecord[] = [];
      const seenSessionIds = new Set<string>();

      for (const session of task.sessions) {
        const sid = session.id.trim();
        if (!sid || seenSessionIds.has(sid)) continue;
        const snapshot = snapshotBySessionId.get(sid);
        if (archivedSessionIds.has(sid.toLowerCase()) && !snapshot?.alive) {
          continue;
        }
        seenSessionIds.add(sid);
        const activity = activityByKey.get(`${task.id}::${sid}`);
        const agentMeta = avatarCache.resolveAgentMeta({ sessionId: sid, taskId: task.id }, avatarLookup);
        const agentId = agentMeta?.id ?? null;
        const avatarPokemonId = agentMeta ? agentMeta.avatarPokemonId : undefined;
        const memberId = buildGroupMemberId({ nodeId, taskId: task.id, sessionId: sid });
        taskMembers.push({
          memberId,
          nodeId,
          nodeName,
          taskId: task.id,
          taskTitle: task.title,
          taskStatus: task.status,
          repos: task.repos,
          sessionId: sid,
          ...(snapshot?.ptyKey ? { ptyKey: snapshot.ptyKey } : {}),
          provider: snapshot?.provider || session.provider,
          sessionLabel: session.label?.trim() || null,
          ...(agentId ? { agentId } : {}),
          mentionId: resolveMemberMentionId({ nodeId, agentId, memberId, taskId: task.id, sessionId: sid }),
          ...(avatarPokemonId !== undefined ? { avatarPokemonId } : {}),
          role,
          mentionHandle,
          alive: snapshot?.alive ?? false,
          busy: snapshot?.busy ?? false,
          state: snapshot?.state ?? 'unknown',
          ...(snapshot ? { userTypingActive: snapshot.userTypingActive } : {}),
          lastMessageAt: activity?.lastMessageAt ?? null,
          messageCount: activity?.messageCount ?? 0,
        });
      }

      for (const [sid, snapshot] of snapshotBySessionId.entries()) {
        if (seenSessionIds.has(sid) || !snapshot.alive) continue;
        if (archivedSessionIds.has(sid.toLowerCase()) && !snapshot.alive) continue;
        seenSessionIds.add(sid);
        const activity = activityByKey.get(`${task.id}::${sid}`);
        const agentMeta = avatarCache.resolveAgentMeta({ sessionId: sid, taskId: task.id }, avatarLookup);
        const agentId = agentMeta?.id ?? null;
        const avatarPokemonId = agentMeta ? agentMeta.avatarPokemonId : undefined;
        const memberId = buildGroupMemberId({ nodeId, taskId: task.id, sessionId: sid });
        taskMembers.push({
          memberId,
          nodeId,
          nodeName,
          taskId: task.id,
          taskTitle: task.title,
          taskStatus: task.status,
          repos: task.repos,
          sessionId: sid,
          ...(snapshot.ptyKey ? { ptyKey: snapshot.ptyKey } : {}),
          provider: snapshot.provider,
          sessionLabel: null,
          ...(agentId ? { agentId } : {}),
          mentionId: resolveMemberMentionId({ nodeId, agentId, memberId, taskId: task.id, sessionId: sid }),
          ...(avatarPokemonId !== undefined ? { avatarPokemonId } : {}),
          role,
          mentionHandle,
          alive: snapshot.alive,
          busy: snapshot.busy,
          state: snapshot.state,
          userTypingActive: snapshot.userTypingActive,
          lastMessageAt: activity?.lastMessageAt ?? null,
          messageCount: activity?.messageCount ?? 0,
        });
      }

      for (const snapshot of unboundLiveSnapshots) {
        const activity = activityByKey.get(`${task.id}::`);
        const agentMeta = avatarCache.resolveAgentMeta({ taskId: task.id }, avatarLookup);
        const agentId = agentMeta?.id ?? null;
        const avatarPokemonId = agentMeta ? agentMeta.avatarPokemonId : undefined;
        const memberId = buildGroupMemberId({ nodeId, taskId: task.id, ptyKey: snapshot.ptyKey });
        taskMembers.push({
          memberId,
          nodeId,
          nodeName,
          taskId: task.id,
          taskTitle: task.title,
          taskStatus: task.status,
          repos: task.repos,
          sessionId: null,
          ptyKey: snapshot.ptyKey,
          provider: snapshot.provider,
          sessionLabel: null,
          ...(agentId ? { agentId } : {}),
          mentionId: resolveMemberMentionId({ nodeId, agentId, memberId, taskId: task.id, sessionId: null }),
          ...(avatarPokemonId !== undefined ? { avatarPokemonId } : {}),
          role,
          mentionHandle,
          alive: snapshot.alive,
          busy: snapshot.busy,
          state: snapshot.state,
          userTypingActive: snapshot.userTypingActive,
          lastMessageAt: activity?.lastMessageAt ?? null,
          messageCount: activity?.messageCount ?? 0,
        });
      }

      if (taskMembers.length === 0) {
        if (!task.parentId) {
          unassignedTasks.push({
            nodeId,
            nodeName,
            taskId: task.id,
            taskTitle: task.title,
            taskStatus: task.status,
            repos: task.repos,
            role,
            mentionHandle,
          });
        }
      } else {
        members.push(...taskMembers);
      }
    }

    for (const [taskId, snapshots] of extraPtysByTask.entries()) {
      if (seenTaskIds.has(taskId)) continue;
      for (const snapshot of snapshots) {
        if (!snapshot.alive) continue;
        const sid = snapshot.sessionId?.trim() || null;
        const activity = activityByKey.get(`${taskId}::${sid ?? ''}`);
        const agentMeta = avatarCache.resolveAgentMeta({ sessionId: sid, taskId }, avatarLookup);
        const agentId = agentMeta?.id ?? null;
        const avatarPokemonId = agentMeta ? agentMeta.avatarPokemonId : undefined;
        const role: GroupMemberRole = taskId === OWNER_TASK_ID ? 'owner' : 'member';
        const memberId = buildGroupMemberId({ nodeId, taskId, sessionId: sid, ptyKey: snapshot.ptyKey });
        members.push({
          memberId,
          nodeId,
          nodeName,
          taskId,
          taskTitle: taskId === OWNER_TASK_ID ? OWNER_DISPLAY_NAME : taskId,
          taskStatus: 'in_progress',
          repos: [],
          sessionId: sid,
          ...(snapshot.ptyKey ? { ptyKey: snapshot.ptyKey } : {}),
          provider: snapshot.provider,
          sessionLabel: null,
          ...(agentId ? { agentId } : {}),
          mentionId: resolveMemberMentionId({ nodeId, agentId, memberId, taskId, sessionId: sid }),
          ...(avatarPokemonId !== undefined ? { avatarPokemonId } : {}),
          role,
          mentionHandle: buildGroupMentionHandle(taskId),
          alive: snapshot.alive,
          busy: snapshot.busy,
          state: snapshot.state,
          userTypingActive: snapshot.userTypingActive,
          lastMessageAt: activity?.lastMessageAt ?? null,
          messageCount: activity?.messageCount ?? 0,
        });
      }
    }

    return {
      nodeId,
      nodeName,
      members: sortMembers(members),
      unassignedTasks,
    };
  };

  const listMembers = async (options: ListGroupMembersOptions = {}): Promise<GroupMembersResult> => {
    const scope = options.scope === 'local' ? 'local' : 'all';
    const includeDone = Boolean(options.includeDone);
    const local = await listLocalMembers({ includeDone });

    const nodes: GroupMemberNodeStatus[] = [
      {
        nodeId: local.nodeId,
        nodeName: local.nodeName,
        reachable: true,
        isLocal: true,
      },
    ];
    const allMembers: GroupMemberRecord[] = [...local.members];
    const allUnassigned: GroupUnassignedTaskRecord[] = [...local.unassignedTasks];

    if (scope === 'all' && remoteMembersQuerier) {
      const [remoteOutcomes] = await Promise.all([
        remoteMembersQuerier({
          includeDone,
          timeoutMs: options.timeoutMs,
        }),
        avatarCache.refreshRemoteAgentAvatars({ timeoutMs: options.timeoutMs }),
      ]);

      for (const outcome of remoteOutcomes) {
        if (outcome.reachable && outcome.members.length > 0) {
          avatarCache.recordRemoteMembersIntoAvatarCache(outcome.nodeId, outcome.members);
        }
      }
      const remoteAvatarLookup = avatarCache.buildAgentAvatarLookup();

      for (const outcome of remoteOutcomes) {
        nodes.push({
          nodeId: outcome.nodeId,
          nodeName: outcome.nodeName,
          reachable: outcome.reachable,
          isLocal: false,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
        });

        if (!outcome.reachable) continue;

        for (const member of outcome.members) {
          const normalizedNodeId = outcome.nodeId;
          const normalizedNodeName = outcome.nodeName || member.nodeName;
          const remoteMeta = avatarCache.resolveAgentMeta(
            {
              nodeId: normalizedNodeId,
              agentId: member.agentId,
              sessionId: member.sessionId,
              taskId: member.taskId,
            },
            remoteAvatarLookup,
          );
          const effectiveAgentId = member.agentId?.trim() || remoteMeta?.id || null;
          const existingAvatar = normalizeValidPokemonId(
            (member as GroupMemberRecord & { avatarPokemonId?: number | null }).avatarPokemonId,
          );
          const effectiveAvatar = normalizeValidPokemonId(remoteMeta?.avatarPokemonId) ?? existingAvatar;
          const memberId = buildGroupMemberId({
            nodeId: normalizedNodeId,
            taskId: member.taskId,
            sessionId: member.sessionId,
            ptyKey: member.ptyKey,
          });
          allMembers.push({
            ...member,
            nodeId: normalizedNodeId,
            nodeName: normalizedNodeName,
            ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
            mentionId: resolveMemberMentionId({
              nodeId: normalizedNodeId,
              agentId: effectiveAgentId,
              memberId,
              taskId: member.taskId,
              sessionId: member.sessionId,
            }),
            ...(effectiveAvatar !== null ? { avatarPokemonId: effectiveAvatar } : {}),
            memberId,
          });
        }

        for (const task of outcome.unassignedTasks) {
          allUnassigned.push({
            ...task,
            nodeId: outcome.nodeId,
            nodeName: outcome.nodeName || task.nodeName,
          });
        }
      }
    } else if (scope === 'all') {
      await avatarCache.refreshRemoteAgentAvatars({ timeoutMs: options.timeoutMs });
    }

    return {
      members: sortMembers(allMembers),
      unassignedTasks: allUnassigned,
      nodes,
      queriedAt: new Date().toISOString(),
    };
  };

  return {
    setRemoteMembersQuerier,
    listLocalMembers,
    listMembers,
  };
}

export type GroupMembersService = ReturnType<typeof createGroupMembersService>;
