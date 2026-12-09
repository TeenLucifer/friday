import {
  isArchivedAgentTarget,
  lookupAuthoritativeAgentMeta,
  normalizeAvatarNodeId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import { COORDINATOR_TASK_ID, LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import type { GroupMemberRecord, GroupUnassignedTaskRecord } from '@/shared/types';

export type TaskRosterStatus = 'busy' | 'idle' | 'offline';

export type AggregatedTaskMember = {
  key: string;
  taskId: string;
  nodeId: string;
  nodeName: string;
  title: string;
  isOwner: boolean;
  status: TaskRosterStatus;
  sessionCount: number;
  aliveSessionCount: number;
  busySessionCount: number;
};

export type GroupedTaskRoster = {
  busy: AggregatedTaskMember[];
  idle: AggregatedTaskMember[];
  inactive: AggregatedTaskMember[];
  all: AggregatedTaskMember[];
  onlineCount: number;
};

export type SessionMemberItem = {
  key: string;
  memberId?: string;
  agentId?: string | null;
  agentRole?: string | null;
  memberRole?: string | null;
  taskId: string;
  taskTitle: string;
  nodeId: string;
  nodeName: string;
  sessionId: string | null;
  provider: string | null;
  repos: string[];
  displayName: string;
  isOwner: boolean;
  isUnassignedTask: boolean;
  status: TaskRosterStatus;
  alive: boolean;
  busy: boolean;
};

export type TaskSessionGroup = {
  key: string;
  taskId: string;
  taskTitle: string;
  taskStatus: 'in_progress' | 'done' | 'archived';
  nodeId: string;
  nodeName: string;
  isOwner: boolean;
  status: TaskRosterStatus;
  hasActiveSession: boolean;
  activeSessions: SessionMemberItem[];
  dormantSessions: SessionMemberItem[];
  allSessions: SessionMemberItem[];
  isUnassigned: boolean;
};

export type GroupedSessionRoster = {
  activeGroups: TaskSessionGroup[];
  dormantGroups: TaskSessionGroup[];
  allGroups: TaskSessionGroup[];
  dmCandidates: SessionMemberItem[];
  onlineSessionCount: number;
  onlineTaskCount: number;
};

export function taskStatusRank(status: TaskRosterStatus): number {
  if (status === 'busy') return 2;
  if (status === 'idle') return 1;
  return 0;
}

export function getTaskStatusLabel(status: TaskRosterStatus): string {
  if (status === 'busy') return '干活中';
  if (status === 'idle') return '在线待命';
  return '休眠';
}

/**
 * Aggregates raw per-session members and unassigned tasks into one deduplicated row per `(nodeId, taskId)`.
 * Retained for task-level count and summary consumers.
 */
export function aggregateTaskRoster(
  members: GroupMemberRecord[],
  unassignedTasks: GroupUnassignedTaskRecord[],
  agentAvatarIndex?: AgentAvatarIndex | null,
): GroupedTaskRoster {
  const byTask = new Map<string, AggregatedTaskMember>();

  for (const member of members) {
    const taskId = member.taskId?.trim();
    if (!taskId) continue;
    const memberWithMeta = member as GroupMemberRecord & { agentId?: string | null };
    if (
      isArchivedAgentTarget(
        {
          nodeId: member.nodeId,
          agentId: memberWithMeta.agentId,
          taskId,
          sessionId: member.sessionId,
          memberId: member.memberId,
        },
        agentAvatarIndex,
      )
    ) {
      continue;
    }
    const nodeId = normalizeNodeId(member.nodeId);
    const key = `${nodeId}:${taskId}`;
    const isAlive = Boolean(member.alive);
    const isBusy = isAlive && Boolean(member.busy);
    const status: TaskRosterStatus = isBusy ? 'busy' : isAlive ? 'idle' : 'offline';
    const isOwner = member.role === 'owner' || taskId === COORDINATOR_TASK_ID;
    const resolvedTitle = member.taskTitle?.trim() || taskId;
    const resolvedNodeName = member.nodeName?.trim() || (nodeId === LOCAL_NODE_ID ? '本机' : nodeId);

    const existing = byTask.get(key);
    if (!existing) {
      byTask.set(key, {
        key,
        taskId,
        nodeId,
        nodeName: resolvedNodeName,
        title: resolvedTitle,
        isOwner,
        status,
        sessionCount: 1,
        aliveSessionCount: isAlive ? 1 : 0,
        busySessionCount: isBusy ? 1 : 0,
      });
    } else {
      existing.sessionCount += 1;
      if (isAlive) existing.aliveSessionCount += 1;
      if (isBusy) existing.busySessionCount += 1;
      if (isOwner) existing.isOwner = true;
      if (existing.title === existing.taskId && resolvedTitle !== taskId) {
        existing.title = resolvedTitle;
      }
      if (!existing.nodeName && resolvedNodeName) {
        existing.nodeName = resolvedNodeName;
      }
      if (taskStatusRank(status) > taskStatusRank(existing.status)) {
        existing.status = status;
      }
    }
  }

  for (const task of unassignedTasks) {
    const taskId = task.taskId?.trim();
    if (!taskId) continue;
    const nodeId = normalizeNodeId(task.nodeId);
    const key = `${nodeId}:${taskId}`;
    if (byTask.has(key)) continue;

    byTask.set(key, {
      key,
      taskId,
      nodeId,
      nodeName: task.nodeName?.trim() || (nodeId === LOCAL_NODE_ID ? '本机' : nodeId),
      title: task.taskTitle?.trim() || taskId,
      isOwner: task.role === 'owner' || taskId === COORDINATOR_TASK_ID,
      status: 'offline',
      sessionCount: 0,
      aliveSessionCount: 0,
      busySessionCount: 0,
    });
  }

  const sortWithinGroup = (items: AggregatedTaskMember[]) =>
    items.sort((a, b) => {
      if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
      return a.title.localeCompare(b.title);
    });

  const busy: AggregatedTaskMember[] = [];
  const idle: AggregatedTaskMember[] = [];
  const inactive: AggregatedTaskMember[] = [];

  for (const item of byTask.values()) {
    if (item.status === 'busy') busy.push(item);
    else if (item.status === 'idle') idle.push(item);
    else inactive.push(item);
  }

  sortWithinGroup(busy);
  sortWithinGroup(idle);
  sortWithinGroup(inactive);

  const all = [...busy, ...idle, ...inactive].sort((a, b) => {
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    if (taskStatusRank(a.status) !== taskStatusRank(b.status)) {
      return taskStatusRank(b.status) - taskStatusRank(a.status);
    }
    return a.title.localeCompare(b.title);
  });

  return {
    busy,
    idle,
    inactive,
    all,
    onlineCount: busy.length + idle.length,
  };
}

/**
 * Groups live & historical session members under their parent `(nodeId, taskId)` task headers.
 * - Tasks with at least one hot session (`busy` / `idle`) stay expanded at the top (`activeGroups`).
 * - Purely dormant historical/archived/unassigned tasks fold into `dormantGroups` by default.
 * - Builds session-level DM picker candidates sorted by owner -> busy -> idle -> dormant.
 */
export function groupSessionMembersByTask(
  members: GroupMemberRecord[],
  unassignedTasks: GroupUnassignedTaskRecord[],
  agentAvatarIndex?: AgentAvatarIndex | null,
): GroupedSessionRoster {
  const groupMap = new Map<string, TaskSessionGroup>();
  const seenSessionKeys = new Set<string>();
  const nodeNameByNodeId = new Map<string, string>();

  for (const member of members) {
    const taskId = member.taskId?.trim();
    if (!taskId) continue;
    const memberWithMeta = member as GroupMemberRecord & {
      agentId?: string | null;
      agentRole?: string | null;
    };
    if (
      isArchivedAgentTarget(
        {
          nodeId: member.nodeId,
          agentId: memberWithMeta.agentId,
          taskId,
          sessionId: member.sessionId,
          memberId: member.memberId,
        },
        agentAvatarIndex,
      )
    ) {
      continue;
    }
    const nodeId = normalizeNodeId(member.nodeId);
    const groupKey = `${nodeId}:${taskId}`;
    const isOwner = member.role === 'owner' || taskId === COORDINATOR_TASK_ID;
    const authMeta = lookupAuthoritativeAgentMeta(
      {
        nodeId,
        agentId: memberWithMeta.agentId,
        taskId: isOwner ? COORDINATOR_TASK_ID : taskId,
        sessionId: member.sessionId,
      },
      agentAvatarIndex,
    );
    const authoritativeName = authMeta?.name?.trim() || null;
    const taskTitle = isOwner
      ? (authoritativeName || '星期五')
      : (member.taskTitle?.trim() || taskId);
    const nodeName = member.nodeName?.trim() || (nodeId === LOCAL_NODE_ID ? '本机' : nodeId);
    if (member.nodeName?.trim() && !nodeNameByNodeId.has(nodeId)) {
      nodeNameByNodeId.set(nodeId, member.nodeName.trim());
    }
    const isAlive = Boolean(member.alive);
    const isBusy = isAlive && Boolean(member.busy);
    const status: TaskRosterStatus = isBusy ? 'busy' : isAlive ? 'idle' : 'offline';
    const sessionId = member.sessionId?.trim() || null;
    const sessionKey = member.memberId?.trim() || `${groupKey}:${sessionId || 'session'}`;
    if (seenSessionKeys.has(sessionKey)) continue;
    seenSessionKeys.add(sessionKey);

    const displayName = authoritativeName || member.sessionLabel?.trim() || taskTitle;
    const sessionItem: SessionMemberItem = {
      key: sessionKey,
      memberId: member.memberId?.trim() || undefined,
      agentId: memberWithMeta.agentId?.trim() || authMeta?.id?.trim() || null,
      agentRole: memberWithMeta.agentRole?.trim() || null,
      taskId,
      taskTitle,
      nodeId,
      nodeName,
      sessionId,
      provider: member.provider?.trim() || null,
      repos: Array.isArray(member.repos) ? member.repos : [],
      displayName,
      isOwner,
      isUnassignedTask: false,
      status,
      alive: isAlive,
      busy: isBusy,
    };

    let group = groupMap.get(groupKey);
    if (!group) {
      group = {
        key: groupKey,
        taskId,
        taskTitle,
        taskStatus: member.taskStatus ?? 'in_progress',
        nodeId,
        nodeName,
        isOwner,
        status,
        hasActiveSession: isAlive,
        activeSessions: [],
        dormantSessions: [],
        allSessions: [],
        isUnassigned: false,
      };
      groupMap.set(groupKey, group);
    } else {
      if (isOwner) group.isOwner = true;
      if (group.taskTitle === group.taskId && taskTitle !== taskId) {
        group.taskTitle = taskTitle;
      }
      if (taskStatusRank(status) > taskStatusRank(group.status)) {
        group.status = status;
      }
      if (isAlive) group.hasActiveSession = true;
    }

    group.allSessions.push(sessionItem);
    if (isAlive) group.activeSessions.push(sessionItem);
    else group.dormantSessions.push(sessionItem);
  }

  for (const task of unassignedTasks) {
    const taskId = task.taskId?.trim();
    if (!taskId) continue;
    const nodeId = normalizeNodeId(task.nodeId);
    const groupKey = `${nodeId}:${taskId}`;
    if (groupMap.has(groupKey)) continue;
    const isOwner = task.role === 'owner' || taskId === COORDINATOR_TASK_ID;
    const authMeta = lookupAuthoritativeAgentMeta(
      { nodeId, taskId: isOwner ? COORDINATOR_TASK_ID : taskId },
      agentAvatarIndex,
    );
    const authoritativeName = authMeta?.name?.trim() || null;
    const taskTitle = isOwner
      ? (authoritativeName || '星期五')
      : (authoritativeName || task.taskTitle?.trim() || taskId);
    const nodeName = task.nodeName?.trim() || (nodeId === LOCAL_NODE_ID ? '本机' : nodeId);
    if (task.nodeName?.trim() && !nodeNameByNodeId.has(nodeId)) {
      nodeNameByNodeId.set(nodeId, task.nodeName.trim());
    }
    const placeholderItem: SessionMemberItem = {
      key: `unassigned:${groupKey}`,
      agentId: authMeta?.id?.trim() || null,
      taskId,
      taskTitle,
      nodeId,
      nodeName,
      sessionId: null,
      provider: null,
      repos: Array.isArray(task.repos) ? task.repos : [],
      displayName: authoritativeName || taskTitle,
      isOwner,
      isUnassignedTask: true,
      status: 'offline',
      alive: false,
      busy: false,
    };
    groupMap.set(groupKey, {
      key: groupKey,
      taskId,
      taskTitle,
      taskStatus: task.taskStatus ?? 'in_progress',
      nodeId,
      nodeName,
      isOwner,
      status: 'offline',
      hasActiveSession: false,
      activeSessions: [],
      dormantSessions: [placeholderItem],
      allSessions: [placeholderItem],
      isUnassigned: true,
    });
  }

  const sortSessions = (items: SessionMemberItem[]) =>
    items.sort((a, b) => {
      if (taskStatusRank(a.status) !== taskStatusRank(b.status)) {
        return taskStatusRank(b.status) - taskStatusRank(a.status);
      }
      return a.displayName.localeCompare(b.displayName);
    });

  const activeGroups: TaskSessionGroup[] = [];
  const dormantGroups: TaskSessionGroup[] = [];
  let onlineSessionCount = 0;

  for (const group of groupMap.values()) {
    sortSessions(group.activeSessions);
    sortSessions(group.dormantSessions);
    sortSessions(group.allSessions);
    onlineSessionCount += group.activeSessions.length;
    if (group.hasActiveSession && group.taskStatus !== 'archived') {
      activeGroups.push(group);
    } else {
      dormantGroups.push(group);
    }
  }

  const sortGroups = (items: TaskSessionGroup[]) =>
    items.sort((a, b) => {
      if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
      if (taskStatusRank(a.status) !== taskStatusRank(b.status)) {
        return taskStatusRank(b.status) - taskStatusRank(a.status);
      }
      return a.taskTitle.localeCompare(b.taskTitle);
    });

  sortGroups(activeGroups);
  sortGroups(dormantGroups);

  // Build full DM picker candidates: include ALL sessions across active & dormant tasks
  // (never truncate to 1 representative per dormant task or drop dormant members of active tasks),
  // then merge any active team agents from `/api/agents?scope=all` that do not yet have a session row.
  const rawDmCandidates: SessionMemberItem[] = [];
  const seenCandidateKeys = new Set<string>();
  const seenCandidateAgentKeys = new Set<string>();
  const seenCandidateSessionKeys = new Set<string>();
  const realAgentCoveredTaskKeys = new Set<string>();
  const ownerNodesWithCandidate = new Set<string>();

  const pushCandidate = (item: SessionMemberItem) => {
    const normNode = normalizeAvatarNodeId(item.nodeId);
    const agentKey = item.agentId?.trim() ? `${normNode}:${item.agentId.trim()}` : '';
    const sessionKey = item.sessionId?.trim() ? `${normNode}:${item.sessionId.trim().toLowerCase()}` : '';
    if (seenCandidateKeys.has(item.key)) return;
    if (!item.isUnassignedTask) {
      if (agentKey && seenCandidateAgentKeys.has(agentKey)) return;
      if (sessionKey && seenCandidateSessionKeys.has(sessionKey)) return;
      if (agentKey) seenCandidateAgentKeys.add(agentKey);
      if (sessionKey) seenCandidateSessionKeys.add(sessionKey);
      if (item.isOwner) {
        ownerNodesWithCandidate.add(normNode);
      }
    }
    seenCandidateKeys.add(item.key);
    rawDmCandidates.push(item);
  };

  for (const group of activeGroups) {
    for (const item of group.allSessions) {
      pushCandidate(item);
    }
  }
  for (const group of dormantGroups) {
    for (const item of group.allSessions) {
      pushCandidate(item);
    }
  }

  if (agentAvatarIndex?.metaByAgentId && agentAvatarIndex.metaByAgentId.size > 0) {
    for (const meta of agentAvatarIndex.metaByAgentId.values()) {
      const cleanId = meta.id?.trim();
      if (!cleanId) continue;
      if (meta.status === 'archived') continue;
      const normNode = normalizeAvatarNodeId(meta.nodeId);
      const cleanRole = meta.role?.trim() || '';
      const isOwner = cleanRole
        ? cleanRole === '总控'
        : (cleanId === COORDINATOR_TASK_ID || meta.primaryProjectId === COORDINATOR_TASK_ID);

      const cleanSessionId = meta.sessionId?.trim() || null;
      const agentKey = `${normNode}:${cleanId}`;
      const sessionKey = cleanSessionId ? `${normNode}:${cleanSessionId.toLowerCase()}` : '';
      const taskId = isOwner ? COORDINATOR_TASK_ID : (meta.primaryProjectId?.trim() || cleanId);

      // Mark this task/project as covered by a real team agent so unassigned task placeholders
      // do not duplicate concrete people in the picker.
      realAgentCoveredTaskKeys.add(`${normNode}:${taskId}`);
      realAgentCoveredTaskKeys.add(`${normNode}:${cleanId}`);

      if (seenCandidateAgentKeys.has(agentKey)) continue;
      if (sessionKey && seenCandidateSessionKeys.has(sessionKey)) continue;
      if (isOwner && !cleanSessionId && ownerNodesWithCandidate.has(normNode)) continue;

      const displayName = meta.name?.trim() || cleanId;
      const taskTitle = isOwner ? displayName : (meta.primaryProjectTitle?.trim() || displayName);
      const nodeName =
        meta.nodeName?.trim()
        || nodeNameByNodeId.get(normNode)
        || (normNode === LOCAL_NODE_ID ? '本机' : normNode);
      const isAlive = Boolean(meta.alive);
      const isBusy = isAlive && Boolean(meta.busy);
      const status: TaskRosterStatus = isBusy ? 'busy' : isAlive ? 'idle' : 'offline';

      pushCandidate({
        key: cleanSessionId ? `${normNode}:${taskId}:${cleanSessionId}` : `agent:${normNode}:${cleanId}`,
        memberId: cleanSessionId ? `${normNode}:${taskId}:${cleanSessionId}` : `agent:${normNode}:${cleanId}`,
        agentId: cleanId,
        agentRole: meta.role?.trim() || null,
        taskId,
        taskTitle,
        nodeId: normNode,
        nodeName,
        sessionId: cleanSessionId,
        provider: meta.provider?.trim() || null,
        repos: [],
        displayName,
        isOwner,
        isUnassignedTask: false,
        status,
        alive: isAlive,
        busy: isBusy,
      });
    }
  }

  const dmCandidates = rawDmCandidates
    .filter((item) => {
      if (!item.isUnassignedTask) return true;
      const normNode = normalizeAvatarNodeId(item.nodeId);
      return !realAgentCoveredTaskKeys.has(`${normNode}:${item.taskId}`);
    })
    .sort((a, b) => {
      if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
      if (taskStatusRank(a.status) !== taskStatusRank(b.status)) {
        return taskStatusRank(b.status) - taskStatusRank(a.status);
      }
      return a.displayName.localeCompare(b.displayName, 'zh-CN');
    });

  return {
    activeGroups,
    dormantGroups,
    allGroups: [...activeGroups, ...dormantGroups],
    dmCandidates,
    onlineSessionCount,
    onlineTaskCount: activeGroups.length,
  };
}
