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
import type { SyncService } from '@/modules/sync/index.js';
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
  syncService?: SyncService;
  getNodeId: () => string;
  getNodeName: () => string;
  listTaskPtySnapshots: typeof listManagedPtySnapshotsForTask;
  listAllPtySnapshots: typeof listAllManagedPtySnapshots;
  initialRemoteMembersQuerier?: RemoteMembersQuerier | null;
};

function normalizeValidPokemonId(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1025
    ? value
    : null;
}

/**
 * Aggregates local & cross-node group members, task/session projections, live PTY states,
 * and message activity stats for `/api/group/members` and `list_group_members`.
 */
export function createGroupMembersService(dependencies: GroupMembersServiceDependencies) {
  const {
    repository,
    tasksService,
    syncService,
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

    let localAgents: ReturnType<WorkbenchAgentsRepository['listAgents']> = [];
    const archivedSessionIds = new Set<string>();
    const archivedAgentIds = new Set<string>();
    const activeAgents: ReturnType<WorkbenchAgentsRepository['listAgents']> = [];
    try {
      localAgents = agentsRepository.listAgents({ nodeId, includeArchived: true });
      const activeSessionIds = new Set<string>();
      for (const agent of localAgents) {
        const sid = agent.sessionId?.trim().toLowerCase();
        if (agent.status === 'archived') {
          archivedAgentIds.add(agent.id);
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
    const ptyByAgentId = new Map<string, ManagedPtyStatusSnapshot>();
    const ptysByAgentId = new Map<string, ManagedPtyStatusSnapshot[]>();
    const ptyBySessionLower = new Map<string, ManagedPtyStatusSnapshot>();
    const extraPtysByTask = new Map<string, ManagedPtyStatusSnapshot[]>();
    for (const snapshot of allPtySnapshots) {
      if (snapshot.provider === 'plain-shell') continue;
      const snapAgentId = snapshot.agentId?.trim() || null;
      if (snapAgentId) {
        const prev = ptyByAgentId.get(snapAgentId);
        if (!prev || (!prev.alive && snapshot.alive)) {
          ptyByAgentId.set(snapAgentId, snapshot);
        }
        const byAgent = ptysByAgentId.get(snapAgentId) ?? [];
        byAgent.push(snapshot);
        ptysByAgentId.set(snapAgentId, byAgent);
      }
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

    // SSOT primary path: assemble group members strictly from `workbench_agents`
    // + `workbench_project_members` + live PTY snapshots (never reading legacy `workbench_task_sessions`).
    const coveredTaskIds = new Set<string>();
    const coveredSessionIdsLower = new Set<string>();
    const claimedPtyKeys = new Set<string>();
    const emittedAgentIds = new Set<string>();

    for (const agent of localAgents) {
      const isArchived = agent.status === 'archived';
      const isCoord = isCoordinatorAgentId(agent.id, { isCoordinator: agent.isCoordinator, nodeId });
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
      let matchedSnapshot: ManagedPtyStatusSnapshot | undefined = ptyByAgentId.get(agent.id);
      if (!matchedSnapshot && rawSessionId) {
        matchedSnapshot = ptyBySessionLower.get(rawSessionId.toLowerCase());
        if (!matchedSnapshot && taskRecord) {
          const taskSnapshots = listTaskPtySnapshots(taskId, [{ provider: agent.provider as never, id: rawSessionId }]).filter(
            (s) => s.provider !== 'plain-shell',
          );
          matchedSnapshot = taskSnapshots.find((s) => s.sessionId?.trim().toLowerCase() === rawSessionId.toLowerCase());
        }
      } else if (!matchedSnapshot && !isArchived) {
        const candidateSnapshots = [
          ...(extraPtysByTask.get(agent.id) ?? []),
          ...(taskId !== agent.id ? (extraPtysByTask.get(taskId) ?? []) : []),
        ];
        matchedSnapshot = candidateSnapshots.find(
          (s) => s.alive && !s.agentId?.trim() && !s.sessionId?.trim() && s.ptyKey && !claimedPtyKeys.has(s.ptyKey),
        );
      }

      // Claim every live PTY belonging to this agent (even if archived) so residual PTYs
      // can never leak out as ghost members.
      if (matchedSnapshot?.ptyKey) {
        claimedPtyKeys.add(matchedSnapshot.ptyKey);
      }
      for (const ownedSnap of ptysByAgentId.get(agent.id) ?? []) {
        if (ownedSnap.ptyKey) claimedPtyKeys.add(ownedSnap.ptyKey);
        const ownedSid = ownedSnap.sessionId?.trim().toLowerCase();
        if (ownedSid) {
          if (isArchived) archivedSessionIds.add(ownedSid);
          else coveredSessionIdsLower.add(ownedSid);
        }
      }

      // Archived agents are strictly excluded from group members even if a residual PTY is still shutting down.
      if (isArchived) {
        continue;
      }
      emittedAgentIds.add(agent.id);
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
        activeChannelId: matchedSnapshot?.busy ? (matchedSnapshot.activeChannelId ?? null) : null,
        state: matchedSnapshot?.state ?? 'unknown',
        ...(matchedSnapshot ? { userTypingActive: matchedSnapshot.userTypingActive } : {}),
        lastMessageAt: activity?.lastMessageAt ?? null,
        messageCount: activity?.messageCount ?? 0,
      });
    }

    // Only surface residual live PTYs when they unambiguously resolve to a known non-archived agent
    // (or in legacy/isolated environments with no `workbench_agents` records at all).
    // Never fabricate a ghost member from a bare project/task ID without an `agentId`.
    const hasAgentRegistry = localAgents.length > 0;
    for (const [taskId, snapshots] of extraPtysByTask.entries()) {
      for (const snapshot of snapshots) {
        if (!snapshot.alive) continue;
        if (snapshot.ptyKey && claimedPtyKeys.has(snapshot.ptyKey)) continue;
        const explicitAgentId = snapshot.agentId?.trim() || null;
        if (explicitAgentId) {
          // Any PTY tagged with an `agentId` that wasn't already merged onto an active agent above
          // belongs to an archived or deleted agent — never re-materialize it as a ghost member.
          if (archivedAgentIds.has(explicitAgentId) || hasAgentRegistry) {
            continue;
          }
        }
        const sid = snapshot.sessionId?.trim() || null;
        if (sid) {
          const sidLower = sid.toLowerCase();
          if (coveredSessionIdsLower.has(sidLower) || archivedSessionIds.has(sidLower)) continue;
        }
        const agentMeta = localAgents.find((a) =>
          (sid && a.sessionId?.trim().toLowerCase() === sid.toLowerCase()) || a.id === taskId,
        );
        const resolvedAgentId = explicitAgentId || agentMeta?.id || null;
        if (resolvedAgentId && (archivedAgentIds.has(resolvedAgentId) || emittedAgentIds.has(resolvedAgentId))) {
          continue;
        }
        // When the local agent registry is populated, never invent a ghost member for an
        // unbound/project-level PTY that does not map to a real agent.
        if (hasAgentRegistry && !resolvedAgentId) {
          continue;
        }
        if (sid) {
          coveredSessionIdsLower.add(sid.toLowerCase());
        }
        if (snapshot.ptyKey) claimedPtyKeys.add(snapshot.ptyKey);
        coveredTaskIds.add(taskId);
        const taskRecord = taskById.get(taskId);
        const activity = activityByKey.get(`${taskId}::${sid ?? ''}`);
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
          ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
          mentionId: resolveMemberMentionId({ nodeId, agentId: resolvedAgentId, memberId, taskId, sessionId: sid }),
          ...(avatarPokemonId !== undefined ? { avatarPokemonId } : {}),
          role,
          mentionHandle: buildGroupMentionHandle(taskId),
          alive: snapshot.alive,
          busy: snapshot.busy,
          activeChannelId: snapshot.busy ? (snapshot.activeChannelId ?? null) : null,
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

    const appendReplicatedPeerAgents = (peerId: string, peerNodeName: string) => {
      if (!syncService) return;
      const offlineAgents = syncService.repository.listReplicatedAgents({
        ownerPeerIds: [peerId],
        includeArchived: false,
      });
      for (const rep of offlineAgents) {
        const role: GroupMemberRole = isCoordinatorAgentId(rep.agentId, { isCoordinator: rep.isCoordinator }) ? 'owner' : 'member';
        const taskId = role === 'owner' ? OWNER_TASK_ID : rep.agentId;
        const memberId = buildGroupMemberId({
          nodeId: rep.ownerPeerId,
          taskId,
          sessionId: rep.boundSessionId,
        });
        allMembers.push({
          memberId,
          nodeId: rep.ownerPeerId,
          nodeName: peerNodeName,
          taskId,
          taskTitle: rep.name,
          taskStatus: 'in_progress',
          repos: [],
          sessionId: rep.boundSessionId,
          provider: rep.provider,
          sessionLabel: rep.name,
          agentId: rep.agentId,
          mentionId: buildAgentParticipantKey(rep.ownerPeerId, rep.agentId),
          ...(rep.avatarPokemonId !== null ? { avatarPokemonId: rep.avatarPokemonId } : {}),
          role,
          mentionHandle: buildGroupMentionHandle(taskId),
          alive: false,
          busy: false,
          state: 'unknown',
          lastMessageAt: null,
          messageCount: 0,
        });
      }
    };

    const coveredPeerIds = new Set<string>([local.nodeId]);

    if (scope === 'all' && remoteMembersQuerier) {
      const remoteOutcomes = await remoteMembersQuerier({
        includeDone,
        timeoutMs: options.timeoutMs,
      });

      const replicatedByKey = new Map<string, ReturnType<SyncService['repository']['listReplicatedAgents']>[number]>();
      if (syncService) {
        for (const rep of syncService.repository.listReplicatedAgents({ includeArchived: false })) {
          replicatedByKey.set(`${rep.ownerPeerId}\0${rep.agentId}`, rep);
        }
      }

      for (const outcome of remoteOutcomes) {
        coveredPeerIds.add(outcome.nodeId);
        nodes.push({
          nodeId: outcome.nodeId,
          nodeName: outcome.nodeName,
          reachable: outcome.reachable,
          isLocal: false,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
        });

        if (!outcome.reachable) {
          // Offline paired peer: surface its replicated agents with live runtime zeroed (`alive: false, busy: false, state: 'unknown'`).
          appendReplicatedPeerAgents(outcome.nodeId, outcome.nodeName);
          continue;
        }

        for (const member of outcome.members) {
          const normalizedNodeId = outcome.nodeId;
          const normalizedNodeName = outcome.nodeName || member.nodeName;
          const rep = member.agentId
            ? replicatedByKey.get(`${normalizedNodeId}\0${member.agentId.trim()}`)
            : undefined;
          const effectiveAgentId = member.agentId?.trim() || rep?.agentId || null;
          const existingAvatar = normalizeValidPokemonId(
            (member as GroupMemberRecord & { avatarPokemonId?: number | null }).avatarPokemonId,
          );
          const effectiveAvatar = normalizeValidPokemonId(rep?.avatarPokemonId) ?? existingAvatar;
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
            ...(rep?.name?.trim() ? { sessionLabel: rep.name.trim() } : {}),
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
    }

    // B30: Surface active 2-hop relayed peers present in `replicated_nodes` (not directly paired).
    if (scope === 'all' && syncService) {
      for (const repNode of syncService.repository.listReplicatedNodes()) {
        const peerId = repNode.peerId?.trim();
        if (!peerId || coveredPeerIds.has(peerId)) continue;
        coveredPeerIds.add(peerId);
        const peerNodeName = repNode.displayName || peerId;
        nodes.push({
          nodeId: peerId,
          nodeName: peerNodeName,
          reachable: false,
          isLocal: false,
        });
        appendReplicatedPeerAgents(peerId, peerNodeName);
      }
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
