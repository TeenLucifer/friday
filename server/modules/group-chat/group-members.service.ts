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
  isCoordinatorAgentId,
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
  agentsRepository?: Pick<WorkbenchAgentsRepository, 'listAgents'>
    & Partial<Pick<WorkbenchAgentsRepository, 'listAgentProjectsMap'>>;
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
    const taskById = new Map<string, WorkbenchTaskRecord>();
    for (const task of tasks) {
      taskById.set(task.id, task);
    }

    const avatarLookup = avatarCache.buildAgentAvatarLookup();
    let localAgents: ReturnType<WorkbenchAgentsRepository['listAgents']> = [];
    const archivedSessionIds = new Set<string>();
    const activeAgents: ReturnType<WorkbenchAgentsRepository['listAgents']> = [];
    try {
      localAgents = agentsRepository.listAgents({ includeArchived: true });
      const activeSessionIds = new Set<string>();
      for (const agent of localAgents) {
        const sid = agent.sessionId?.trim().toLowerCase();
        if (agent.status === 'archived') {
          if (sid) archivedSessionIds.add(sid);
        } else {
          activeAgents.push(agent);
          if (sid) activeSessionIds.add(sid);
        }
      }
      for (const sid of activeSessionIds) {
        archivedSessionIds.delete(sid);
      }
    } catch {
      // Isolated tests without a workbench_agents table fall back cleanly.
    }

    let agentProjectsMap = new Map<string, ReturnType<WorkbenchAgentsRepository['listAgentProjectsMap']> extends Map<string, infer V> ? V : never>();
    if (typeof agentsRepository.listAgentProjectsMap === 'function') {
      try {
        agentProjectsMap = agentsRepository.listAgentProjectsMap({
          agentNodeId: nodeId,
          includeArchivedProjects: false,
        });
      } catch {
        agentProjectsMap = new Map();
      }
    }

    const activityStats = repository.listMemberActivityStats({ nodeId });
    const activityByKey = new Map<string, { lastMessageAt: string; messageCount: number }>();
    const activityBySessionLower = new Map<string, { lastMessageAt: string; messageCount: number }>();
    for (const stat of activityStats) {
      activityByKey.set(`${stat.taskId}::${stat.sessionId ?? ''}`, {
        lastMessageAt: stat.lastMessageAt,
        messageCount: stat.messageCount,
      });
      const sidLower = stat.sessionId?.trim().toLowerCase();
      if (sidLower) {
        const prev = activityBySessionLower.get(sidLower);
        if (!prev) {
          activityBySessionLower.set(sidLower, {
            lastMessageAt: stat.lastMessageAt,
            messageCount: stat.messageCount,
          });
        } else {
          const prevMs = Date.parse(prev.lastMessageAt) || 0;
          const nextMs = Date.parse(stat.lastMessageAt) || 0;
          activityBySessionLower.set(sidLower, {
            lastMessageAt: nextMs > prevMs ? stat.lastMessageAt : prev.lastMessageAt,
            messageCount: prev.messageCount + stat.messageCount,
          });
        }
      }
    }

    const allPtySnapshots = listAllPtySnapshots();
    const ptyBySessionLower = new Map<string, ManagedPtyStatusSnapshot>();
    const extraPtysByTask = new Map<string, ManagedPtyStatusSnapshot[]>();
    for (const snapshot of allPtySnapshots) {
      if (snapshot.provider === 'plain-shell') continue;
      const sidLower = snapshot.sessionId?.trim().toLowerCase();
      if (sidLower) {
        const prev = ptyBySessionLower.get(sidLower);
        if (!prev || (!prev.alive && snapshot.alive)) {
          ptyBySessionLower.set(sidLower, snapshot);
        }
      }
      if (!snapshot.taskId) continue;
      const list = extraPtysByTask.get(snapshot.taskId) ?? [];
      list.push(snapshot);
      extraPtysByTask.set(snapshot.taskId, list);
    }

    const members: GroupMemberRecord[] = [];
    const unassignedTasks: GroupUnassignedTaskRecord[] = [];

    // SSOT primary path: whenever `workbench_agents` has any registered agents (active or archived),
    // assemble group members directly from `workbench_agents` + `workbench_project_members` + live PTY snapshots
    // without consulting legacy `workbench_task_sessions`.
    if (localAgents.length > 0) {
      const coveredTaskIds = new Set<string>();
      const coveredSessionIdsLower = new Set<string>();
      const claimedPtyKeys = new Set<string>();

      for (const agent of localAgents) {
        const isArchived = agent.status === 'archived';
        const isCoord = isCoordinatorAgentId(agent.id, { role: agent.role, nodeId });
        const boundProjects = agentProjectsMap.get(agent.id) ?? [];
        const visibleProjects = boundProjects.filter(
          (proj) => proj.projectStatus !== 'archived' && (includeDone || proj.projectStatus !== 'done'),
        );
        const primaryProject = visibleProjects[0] ?? (includeDone ? boundProjects.find((p) => p.projectStatus !== 'archived') : undefined);
        const taskId = isCoord
          ? OWNER_TASK_ID
          : (primaryProject?.projectId || (taskById.has(agent.id) ? agent.id : agent.id));
        const taskRecord = taskById.get(taskId);
        const taskTitle = isCoord
          ? OWNER_DISPLAY_NAME
          : (primaryProject?.projectTitle || taskRecord?.title || agent.name || taskId);
        const taskStatus = primaryProject?.projectStatus ?? taskRecord?.status ?? 'in_progress';
        const repos = taskRecord?.repos ?? [];

        const rawSessionId = agent.sessionId?.trim() || null;
        let matchedSnapshot: ManagedPtyStatusSnapshot | undefined;
        if (rawSessionId) {
          matchedSnapshot = ptyBySessionLower.get(rawSessionId.toLowerCase());
          if (!matchedSnapshot && taskRecord) {
            const taskSnapshots = listTaskPtySnapshots(taskId, [{ provider: agent.provider as never, id: rawSessionId }]).filter(
              (s) => s.provider !== 'plain-shell',
            );
            matchedSnapshot = taskSnapshots.find((s) => s.sessionId?.trim().toLowerCase() === rawSessionId.toLowerCase());
          }
        } else if (!isArchived) {
          const candidateSnapshots = [
            ...(extraPtysByTask.get(agent.id) ?? []),
            ...(taskId !== agent.id ? (extraPtysByTask.get(taskId) ?? []) : []),
          ];
          matchedSnapshot = candidateSnapshots.find(
            (s) => s.alive && !s.sessionId?.trim() && s.ptyKey && !claimedPtyKeys.has(s.ptyKey),
          );
        }

        // Archived agents are strictly excluded unless they still own a currently alive PTY.
        if (isArchived && !matchedSnapshot?.alive) {
          continue;
        }

        if (matchedSnapshot?.ptyKey) {
          claimedPtyKeys.add(matchedSnapshot.ptyKey);
        }
        const effectiveSessionId = rawSessionId || matchedSnapshot?.sessionId?.trim() || null;
        if (effectiveSessionId) {
          coveredSessionIdsLower.add(effectiveSessionId.toLowerCase());
        }
        coveredTaskIds.add(taskId);
        coveredTaskIds.add(agent.id);
        for (const proj of boundProjects) {
          coveredTaskIds.add(proj.projectId);
        }

        const activity =
          (effectiveSessionId ? activityByKey.get(`${taskId}::${effectiveSessionId}`) : undefined)
          ?? (effectiveSessionId ? activityBySessionLower.get(effectiveSessionId.toLowerCase()) : undefined)
          ?? activityByKey.get(`${taskId}::`);
        const avatarPokemonId = normalizeValidPokemonId(agent.avatarPokemonId);
        const memberId = effectiveSessionId || matchedSnapshot?.ptyKey
          ? buildGroupMemberId({
              nodeId,
              taskId,
              sessionId: effectiveSessionId,
              ptyKey: matchedSnapshot?.ptyKey,
            })
          : buildAgentParticipantKey(nodeId, agent.id);
        const role: GroupMemberRole = isCoord ? 'owner' : 'member';

        members.push({
          memberId,
          nodeId,
          nodeName,
          taskId,
          taskTitle,
          taskStatus,
          repos,
          sessionId: effectiveSessionId,
          ...(matchedSnapshot?.ptyKey ? { ptyKey: matchedSnapshot.ptyKey } : {}),
          provider: matchedSnapshot?.provider || agent.provider,
          sessionLabel: agent.name?.trim() || null,
          agentId: agent.id,
          mentionId: resolveMemberMentionId({
            nodeId,
            agentId: agent.id,
            memberId,
            taskId,
            sessionId: effectiveSessionId,
          }),
          ...(avatarPokemonId !== null ? { avatarPokemonId } : {}),
          role,
          mentionHandle: buildGroupMentionHandle(taskId),
          alive: matchedSnapshot?.alive ?? false,
          busy: matchedSnapshot?.busy ?? false,
          state: matchedSnapshot?.state ?? 'unknown',
          ...(matchedSnapshot ? { userTypingActive: matchedSnapshot.userTypingActive } : {}),
          lastMessageAt: activity?.lastMessageAt ?? null,
          messageCount: activity?.messageCount ?? 0,
        });
      }

      // Surface any live unregistered PTY not owned by an active/archived agent so active terminals remain observable.
      for (const [taskId, snapshots] of extraPtysByTask.entries()) {
        for (const snapshot of snapshots) {
          if (!snapshot.alive) continue;
          if (snapshot.ptyKey && claimedPtyKeys.has(snapshot.ptyKey)) continue;
          const sid = snapshot.sessionId?.trim() || null;
          if (sid) {
            const sidLower = sid.toLowerCase();
            if (coveredSessionIdsLower.has(sidLower) || archivedSessionIds.has(sidLower)) continue;
            coveredSessionIdsLower.add(sidLower);
          }
          if (snapshot.ptyKey) claimedPtyKeys.add(snapshot.ptyKey);
          coveredTaskIds.add(taskId);
          const taskRecord = taskById.get(taskId);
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
            taskTitle: taskId === OWNER_TASK_ID ? OWNER_DISPLAY_NAME : (taskRecord?.title || taskId),
            taskStatus: taskRecord?.status ?? 'in_progress',
            repos: taskRecord?.repos ?? [],
            sessionId: sid,
            ...(snapshot.ptyKey ? { ptyKey: snapshot.ptyKey } : {}),
            provider: snapshot.provider,
            sessionLabel: agentMeta?.name?.trim() || null,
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

      // Top-level active projects without any bound member or live PTY appear in `unassignedTasks`.
      for (const task of tasks) {
        if (task.parentId) continue;
        if (task.status === 'archived') continue;
        if (task.status === 'done' && !includeDone) continue;
        if (coveredTaskIds.has(task.id)) continue;
        const role: GroupMemberRole = task.id === OWNER_TASK_ID ? 'owner' : 'member';
        unassignedTasks.push({
          nodeId,
          nodeName,
          taskId: task.id,
          taskTitle: task.title,
          taskStatus: task.status,
          repos: task.repos,
          role,
          mentionHandle: buildGroupMentionHandle(task.id),
        });
      }

      return {
        nodeId,
        nodeName,
        members: sortMembers(members),
        unassignedTasks,
      };
    }

    // Minimal fallback for isolated task-only unit tests where `workbench_agents` is empty.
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
            ...(remoteMeta?.name?.trim() ? { sessionLabel: remoteMeta.name.trim() } : {}),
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
