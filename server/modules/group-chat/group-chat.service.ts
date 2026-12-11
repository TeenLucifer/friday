import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import type { WebSocket } from 'ws';

import type { PokemonEvolutionEdge } from '@shared/pokemonEvolution.js';
import {
  groupChatDb,
  userDb,
  userPreferencesDb,
  workbenchAgentsDb,
  type GroupChatRepository,
  type WorkbenchAgentsRepository,
} from '@/modules/database/index.js';
import {
  buildAgentParticipantKey,
  buildAlternateDmChannelId,
  buildDmChannelId,
  buildGroupMemberId,
  buildGroupMentionHandle,
  buildProjectChannelId,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  createGlobalProjectChannelId,
  DEFAULT_USER_DISPLAY_NAME,
  formatDmChannelTitle,
  formatOwnerSessionDisplayName,
  isCoordinatorAgentId,
  isProjectGroupChannelId,
  isSameParticipantNode,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_DISPLAY_NAME,
  OWNER_PARTICIPANT_KEY,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseDmChannelId,
  parseGroupMemberIdTarget,
  parseParticipantKey,
  parseProjectChannelId,
  resolveProjectChannelRef,
  USER_PARTICIPANT_KEY,
  USER_READER_ID,
} from '@/modules/group-chat/channel-addressing.js';
import {
  getDefaultGroupAssetsDir,
  ingestSyncedAttachmentsToLocalAssets,
  resolveGroupMessageAttachments,
  type GroupAttachmentSyncBlob,
} from '@/modules/group-chat/group-chat.attachments.js';
import {
  createGroupMembersService,
  type ListGroupMembersOptions,
  type LocalGroupMembersSnapshot,
  type RemoteMembersQuerier,
  type RemoteNodeMembersQueryOutcome,
} from '@/modules/group-chat/group-members.service.js';
import {
  buildNotificationCopy,
  evaluateUserNotificationReason,
  isAllMentionToken,
  isMainGroupNodeOwnedLocally,
  isValidStructuredMention,
  messageMentionsLocalOwner,
  messageMentionsUser,
  parseStructuredMention,
  validateAndNormalizeMentions,
  type ParsedStructuredMention,
} from '@/modules/group-chat/mention-parser.js';
import {
  createRemoteAvatarCache,
  normalizeValidPokemonId,
  type RemoteAgentAvatarRecord,
  type RemoteNodeAgentsFetcher,
} from '@/modules/group-chat/remote-avatar-cache.js';
import { getLocalMachineName, LOCAL_NODE_ID, type StoredRemoteNode } from '@/modules/nodes/index.js';
import { normalizeProjectAvatar, type TasksService } from '@/modules/tasks/index.js';
import {
  listAllManagedPtySnapshots,
  listManagedPtySnapshotsForTask,
  WS_OPEN_STATE,
} from '@/modules/websocket/index.js';
import type {
  GroupArtifactInput,
  GroupChannelParticipant,
  GroupChannelParticipantKind,
  GroupChannelRecord,
  GroupChannelSummary,
  GroupCursorRecord,
  GroupMessageAttachment,
  GroupMessageRecord,
  GroupMessageSenderType,
  GroupNotificationEvent,
  ProjectMemberRecord,
  WorkbenchTaskStatus,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export {
  buildAgentParticipantKey,
  buildDmChannelId,
  buildGroupMemberId,
  buildGroupMentionHandle,
  buildProjectChannelId,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  createGlobalProjectChannelId,
  DEFAULT_USER_DISPLAY_NAME,
  evaluateUserNotificationReason,
  formatOwnerSessionDisplayName,
  isAllMentionToken,
  isCoordinatorAgentId,
  isMainGroupNodeOwnedLocally,
  isProjectGroupChannelId,
  isSameParticipantNode,
  isValidStructuredMention,
  MAIN_GROUP_CHANNEL_ID,
  messageMentionsLocalOwner,
  messageMentionsUser,
  OWNER_DISPLAY_NAME,
  OWNER_PARTICIPANT_KEY,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseDmChannelId,
  parseGroupMemberIdTarget,
  parseParticipantKey,
  parseProjectChannelId,
  parseStructuredMention,
  resolveProjectChannelRef,
  USER_PARTICIPANT_KEY,
  USER_READER_ID,
  validateAndNormalizeMentions,
};

export type {
  ListGroupMembersOptions,
  LocalGroupMembersSnapshot,
  ParsedStructuredMention,
  RemoteAgentAvatarRecord,
  RemoteMembersQuerier,
  RemoteNodeAgentsFetcher,
  RemoteNodeMembersQueryOutcome,
};

const ACTIVE_PROJECT_TASK_STATUSES = new Set(['todo', 'in_progress', 'in_review']);

function readUserDisplayNameFromPreferences(): string {
  try {
    const firstUser = userDb.getFirstUser();
    if (!firstUser) return DEFAULT_USER_DISPLAY_NAME;
    const prefs = userPreferencesDb.getPreferences(firstUser.id);
    const raw = prefs?.userDisplayName;
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim();
    }
  } catch {
    // Isolated unit tests may not initialize the main SQLite users/user_preferences tables.
  }
  return DEFAULT_USER_DISPLAY_NAME;
}

export type ClientVisibilityState = 'visible' | 'hidden';

export type GroupMessageOriginMeta = {
  origin: 'local' | 'upstream' | 'downstream';
  sourceNodeId?: string;
  targetNodeId?: string;
  targetSessionId?: string;
  channel?: GroupChannelRecord;
  /** True when `message.mentions` has already been rewritten into this receiver's local node perspective. */
  mentionsNormalizedToLocal?: boolean;
  /** True when this message is arriving as part of a reconnect backlog replay (suppresses notification storms). */
  isReplay?: boolean;
};

export type GroupChannelOriginMeta = {
  origin: 'local' | 'upstream' | 'downstream';
  sourceNodeId?: string;
};

export type AgentMetaUpdatedEvent = {
  type: 'agent.meta_updated';
  nodeId: string;
  agentId: string;
  name?: string | null;
  role?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  status?: 'active' | 'archived' | 'deleted';
};

export type AgentMetaOriginMeta = {
  origin: 'local' | 'upstream' | 'downstream';
  sourceNodeId?: string;
};

export type TasksUpdatedEvent = {
  type: 'tasks_updated';
  nodeId: string;
  taskId?: string;
};

export type TasksUpdatedOriginMeta = {
  origin: 'local' | 'upstream' | 'downstream';
  sourceNodeId?: string;
};

export type ReadCursorUpdatedEvent = {
  type: 'read_cursor_updated';
  channelId: string;
  channel?: GroupChannelRecord | null;
  lastMessageId: number;
  lastReadMsgUid: string | null;
  lastReadCreatedAt: string | null;
};

export type ReadCursorOriginMeta = {
  origin: 'local' | 'upstream' | 'downstream';
  sourceNodeId?: string;
};

export type IngestRemoteReadCursorInput = {
  channelId: string;
  channel?: GroupChannelRecord | null;
  lastReadMsgUid?: string | null;
  lastReadCreatedAt?: string | null;
  sourceNodeId?: string;
};

export type AgentProgressionUpdatedEvent = {
  type: 'agent.progression_updated';
  nodeId: string;
  agentId: string;
  sessionId: string | null;
  avatarPokemonId: number | null;
  expTokens: number;
  exp: number;
  level: number;
  currentLevelExp: number;
  nextLevelExp: number;
  levelProgressPct: number;
  isMaxLevel: boolean;
  everstone: boolean;
  availableEvolutions: PokemonEvolutionEdge[];
  leveledUp: boolean;
  evolutionUnlocked: boolean;
};

export type AgentProgressionOriginMeta = {
  origin: 'local' | 'upstream' | 'downstream';
  sourceNodeId?: string;
};

export type IngestRemoteGroupChannelInput = {
  channel: GroupChannelRecord;
  direction: 'upstream' | 'downstream';
  sourceNodeId: string;
  sourceNodeName?: string;
  /** When true, updates an existing channel only (used to sync inactive/archived status without creating unseen old channels). */
  onlyIfExists?: boolean;
  /** True when `channel.projectNodeId` and `channel.participants[].nodeId` are already in receiver-local perspective. */
  perspectiveNormalizedToLocal?: boolean;
};

export type IngestRemoteGroupMessageInput = {
  message: GroupMessageRecord;
  channel?: GroupChannelRecord | null;
  attachmentBlobs?: GroupAttachmentSyncBlob[];
  direction: 'upstream' | 'downstream';
  sourceNodeId: string;
  sourceNodeName?: string;
  targetNodeId?: string;
  targetSessionId?: string;
  /** True when `message.mentions` has already been rewritten into this receiver's local node perspective. */
  mentionsNormalizedToLocal?: boolean;
  /** True when `message.nodeId`, `attachments[].nodeId`, and project `channel` fields are already in receiver-local perspective. */
  perspectiveNormalizedToLocal?: boolean;
  /** True when this message is part of reconnect backlog replay (suppresses duplicate notifications). */
  isReplay?: boolean;
};

export type GroupWebSocketLike = {
  readyState: number;
  send(data: string): void;
  on?(event: string, listener: (...args: any[]) => void): void;
  off?(event: string, listener: (...args: any[]) => void): void;
};

export type DmTargetInput = {
  toTaskId?: string;
  toNodeId?: string;
  toSessionId?: string;
  toMemberId?: string;
  toAgentId?: string;
};

export type SendGroupMessageInput = DmTargetInput & {
  channelId?: string;
  senderType?: GroupMessageSenderType;
  senderName?: string;
  nodeId?: string;
  nodeName?: string;
  taskId?: string;
  taskTitle?: string;
  agentId?: string;
  sessionId?: string;
  provider?: string;
  content: string;
  artifacts?: GroupArtifactInput[];
  attachments?: GroupArtifactInput[];
  mentions?: string[];
  needsUserAttention?: boolean;
  msgUid?: string;
};

export type EnsureDmChannelInput = DmTargetInput & {
  initiator?: GroupChannelParticipant;
};

export type EnsureProjectGroupChannelMember = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
  taskId?: string | null;
  sessionId?: string | null;
  name?: string | null;
  role?: string | null;
  status?: string | null;
  avatarPokemonId?: number | null;
};

export type EnsureProjectGroupChannelInput = {
  projectId: string;
  projectNodeId?: string;
  projectTitle: string;
  avatar?: string | null;
  projectStatus?: WorkbenchTaskStatus | null;
  members: EnsureProjectGroupChannelMember[];
  /** Optional quiet system notice written into the channel without waking agents or notifying the user. */
  systemNotice?: string | null;
  /** When true and the project group is newly created without an explicit `systemNotice`, posts a brief creation notice. */
  announceOnCreate?: boolean;
};

export type SyncProjectGroupChannelInput = EnsureProjectGroupChannelInput & {
  /** When true, skips creating the channel if it does not already exist (used for unbind/close/title sync). */
  onlyIfExists?: boolean;
};

export type PostSystemFallbackInput = {
  channelId?: string;
  taskId?: string | null;
  taskTitle?: string | null;
  sessionId?: string | null;
  provider?: string | null;
  content: string;
  conclusion?: string | null;
  needsUserAttention?: boolean;
  mentions?: string[];
};

export type ReadGroupMessagesInput = {
  channelId?: string;
  sinceId?: number;
  beforeId?: number;
  limit?: number;
  readerId?: string;
};

export type ReadGroupMessagesResult = {
  channelId: string;
  messages: GroupMessageRecord[];
  hasMore: boolean;
  hasMoreBefore: boolean;
  latestId: number;
  cursor: GroupCursorRecord;
  unreadCount: number;
  totalUnreadCount: number;
};

export type GroupChatServiceDependencies = {
  repository?: GroupChatRepository;
  agentsRepository?: Pick<WorkbenchAgentsRepository, 'listAgents'>
    & Partial<Pick<WorkbenchAgentsRepository, 'listAgentProjectsMap' | 'listProjectMembers' | 'listProjectMembersByNode'>>;
  tasksService?: Pick<TasksService, 'readTask'> & Partial<Pick<TasksService, 'listTasksPayload' | 'updateTask'>>;
  workbenchRoot?: string;
  homeDir?: string;
  assetsDir?: string;
  getRemoteNodeById?: (nodeId: string) => StoredRemoteNode | null | undefined;
  listRemoteNodes?: () => StoredRemoteNode[];
  fetchRemoteNodeAgents?: RemoteNodeAgentsFetcher;
  proxyRemoteChannelAvatar?: (
    node: StoredRemoteNode,
    channelId: string,
    avatar: string | null,
  ) => Promise<void>;
  remoteAvatarCacheTtlMs?: number;
  getNodeId?: () => string;
  getSelfPeerId?: () => string | null | undefined;
  getNodeName?: () => string;
  getUserDisplayName?: () => string | null | undefined;
  resolveRemoteNodeName?: (nodeId: string) => string | null;
  listTaskPtySnapshots?: typeof listManagedPtySnapshotsForTask;
  listAllPtySnapshots?: typeof listAllManagedPtySnapshots;
  queryRemoteMembers?: RemoteMembersQuerier;
};

/**
 * Creates the core multi-channel chat domain service used by MCP tools, REST routes,
 * `/ws/group`, `/ws/group-sync`, and the coordinator.
 */
export function createGroupChatService(dependencies: GroupChatServiceDependencies = {}) {
  const repository = dependencies.repository ?? groupChatDb;
  const agentsRepository = dependencies.agentsRepository ?? workbenchAgentsDb;
  const tasksService = dependencies.tasksService;
  const workbenchRoot = path.resolve(
    dependencies.workbenchRoot ?? (process.env.WORKBENCH_ROOT || process.env.WORKSPACES_ROOT || process.cwd()),
  );
  const homeDir = path.resolve(dependencies.homeDir ?? os.homedir());
  const assetsDir = path.resolve(dependencies.assetsDir ?? getDefaultGroupAssetsDir(homeDir));
  const getRemoteNodeById = dependencies.getRemoteNodeById;
  const getNodeId = dependencies.getNodeId ?? (() => LOCAL_NODE_ID);
  const getNodeName = dependencies.getNodeName ?? getLocalMachineName;
  const resolveUserDisplayName = (): string => {
    if (dependencies.getUserDisplayName) {
      const custom = dependencies.getUserDisplayName();
      return typeof custom === 'string' && custom.trim() ? custom.trim() : DEFAULT_USER_DISPLAY_NAME;
    }
    return readUserDisplayNameFromPreferences();
  };
  const resolveRemoteNodeName = dependencies.resolveRemoteNodeName;
  const listTaskPtySnapshots = dependencies.listTaskPtySnapshots ?? listManagedPtySnapshotsForTask;
  const listAllPtySnapshots = dependencies.listAllPtySnapshots ?? listAllManagedPtySnapshots;
  // Multi-peer self-alias registry: in a 3+ node mesh, different peers may assign us different
  // local node IDs (`assignedNodeId`). Storing all known aliases in a `Set` prevents peer C's
  // handshake from clobbering peer B's alias while keeping `assignedNodeIdOnHub` backwards-compatible.
  const selfNodeAliases = new Set<string>();
  let assignedNodeIdOnHub: string | null = null;

  const isSelfNodeId = (rawNodeId?: string | null): boolean => {
    const trimmed = rawNodeId?.trim() || '';
    if (!trimmed || trimmed === LOCAL_NODE_ID || trimmed === getNodeId()) {
      return true;
    }
    const selfPeerId = dependencies.getSelfPeerId?.()?.trim() || '';
    if (selfPeerId && trimmed === selfPeerId) {
      return true;
    }
    if (assignedNodeIdOnHub && trimmed === assignedNodeIdOnHub) {
      return true;
    }
    return selfNodeAliases.has(trimmed);
  };

  const addSelfNodeAlias = (rawNodeId?: string | null): void => {
    const trimmed = rawNodeId?.trim() || '';
    if (!trimmed || trimmed === LOCAL_NODE_ID) return;
    selfNodeAliases.add(trimmed);
  };

  const getSelfNodeAliases = (): ReadonlySet<string> => {
    const combined = new Set<string>(selfNodeAliases);
    if (assignedNodeIdOnHub) combined.add(assignedNodeIdOnHub);
    const selfPeerId = dependencies.getSelfPeerId?.()?.trim() || '';
    if (selfPeerId && selfPeerId !== LOCAL_NODE_ID) combined.add(selfPeerId);
    return combined;
  };

  const findStoredRemoteNode = (rawNodeId: string): StoredRemoteNode | null => {
    const trimmed = rawNodeId.trim();
    if (!trimmed || isSelfNodeId(trimmed)) return null;
    const direct = getRemoteNodeById?.(trimmed);
    if (direct) return direct;
    const list = dependencies.listRemoteNodes?.() ?? [];
    return list.find((n) => n.id === trimmed || (n.peerId?.trim() && n.peerId.trim() === trimmed)) ?? null;
  };

  const resolveCanonicalRemoteNodeId = (rawNodeId: string): string => {
    const trimmed = rawNodeId.trim();
    if (!trimmed || isSelfNodeId(trimmed)) return LOCAL_NODE_ID;
    const matched = findStoredRemoteNode(trimmed);
    return matched?.id?.trim() || trimmed;
  };

  const avatarCache = createRemoteAvatarCache({
    agentsRepository,
    getNodeId,
    getSelfPeerId: dependencies.getSelfPeerId,
    getSelfNodeAliases,
    resolveUserDisplayName,
    listRemoteNodes: dependencies.listRemoteNodes,
    fetchRemoteNodeAgents: dependencies.fetchRemoteNodeAgents,
    remoteAvatarCacheTtlMs: dependencies.remoteAvatarCacheTtlMs,
    loadPersistedRemoteAvatars: () => repository.loadPersistedRemoteAvatarSnapshots(),
    savePersistedRemoteAvatars: (snapshots) => repository.savePersistedRemoteAvatarSnapshots(snapshots),
  });
  const {
    normalizeAvatarLookupNodeId,
    invalidateNode: invalidateRemoteAvatarNode,
    upsertRemoteAgentAvatarCacheRecord,
    recordChannelParticipantAvatarsIntoCache,
    refreshRemoteAgentAvatars,
    buildAgentAvatarLookup,
    resolveAgentMeta,
    resolveAgentAvatarPokemonId,
    hydrateChannelParticipantAvatars,
    hydrateMessageAvatar,
  } = avatarCache;

  const membersService = createGroupMembersService({
    repository,
    tasksService,
    agentsRepository,
    avatarCache,
    getNodeId,
    getNodeName,
    listTaskPtySnapshots,
    listAllPtySnapshots,
    initialRemoteMembersQuerier: dependencies.queryRemoteMembers ?? null,
  });
  const { setRemoteMembersQuerier, listLocalMembers, listMembers } = membersService;

  type ArchivedAgentIndex = {
    agentKeys: Set<string>;
    sessionKeys: Set<string>;
  };

  const loadArchivedAgentIndex = (): ArchivedAgentIndex => {
    const agentKeys = new Set<string>();
    const sessionKeys = new Set<string>();
    try {
      const agents = agentsRepository.listAgents({ includeArchived: true });
      const activeSessionKeys = new Set<string>();
      for (const agent of agents) {
        const canonicalNode = normalizeAvatarLookupNodeId(agent.nodeId);
        const cleanId = agent.id?.trim().toLowerCase();
        const cleanSession = agent.sessionId?.trim().toLowerCase();
        if (agent.status === 'archived') {
          if (cleanId) agentKeys.add(`${canonicalNode}:${cleanId}`);
          if (cleanSession) sessionKeys.add(`${canonicalNode}:${cleanSession}`);
        } else if (cleanSession) {
          activeSessionKeys.add(`${canonicalNode}:${cleanSession}`);
        }
      }
      for (const activeKey of activeSessionKeys) {
        sessionKeys.delete(activeKey);
      }
    } catch {
      // Isolated unit tests without workbench_agents table skip archived-agent filtering cleanly.
    }
    return { agentKeys, sessionKeys };
  };

  const isParticipantArchived = (
    participant: Pick<GroupChannelParticipant, 'kind' | 'nodeId' | 'agentId' | 'sessionId'>,
    archivedIndex: ArchivedAgentIndex,
  ): boolean => {
    if (participant.kind === 'user') return false;
    const canonicalNode = normalizeAvatarLookupNodeId(participant.nodeId);
    const cleanAgentId = participant.agentId?.trim().toLowerCase();
    if (cleanAgentId && archivedIndex.agentKeys.has(`${canonicalNode}:${cleanAgentId}`)) {
      return true;
    }
    const cleanSession = participant.sessionId?.trim().toLowerCase();
    if (cleanSession && archivedIndex.sessionKeys.has(`${canonicalNode}:${cleanSession}`)) {
      return true;
    }
    return false;
  };

  /**
   * Builds authoritative project-group participants directly from live `workbench_project_members`
   * + `workbench_agents` (+ remote avatar cache), eliminating stale static snapshots from `participants_json`.
   */
  const buildParticipantsFromLiveProjectMembers = (options: {
    projectId: string;
    projectTitle: string;
    projectNodeId: string;
    members: ReadonlyArray<ProjectMemberRecord>;
    avatarLookup: ReturnType<typeof buildAgentAvatarLookup>;
    archivedIndex: ArchivedAgentIndex;
  }): GroupChannelParticipant[] => {
    const { projectId, projectTitle, projectNodeId, members, avatarLookup, archivedIndex } = options;
    const cleanProjectTitle = projectTitle.replace(/\s*·\s*项目群$/, '').trim() || projectId;
    const participants: GroupChannelParticipant[] = [
      {
        key: USER_PARTICIPANT_KEY,
        kind: 'user',
        nodeId: LOCAL_NODE_ID,
        label: resolveUserDisplayName(),
      },
    ];
    const seenAgentKeys = new Set<string>();

    for (const member of members) {
      if (member.unboundAt) continue;
      const agentId = member.agentId?.trim();
      if (!agentId) continue;
      if (member.agent?.status === 'archived') continue;

      const rawMemberNodeId = member.agentNodeId?.trim() || projectNodeId || LOCAL_NODE_ID;
      const memberNodeId = isSelfNodeId(rawMemberNodeId) ? LOCAL_NODE_ID : rawMemberNodeId;

      const dedupeKey = `${memberNodeId.toLowerCase()}:${agentId.toLowerCase()}`;
      if (seenAgentKeys.has(dedupeKey)) continue;

      const agentMeta = resolveAgentMeta(
        {
          nodeId: memberNodeId,
          agentId,
          sessionId: member.agent?.sessionId ?? null,
        },
        avatarLookup,
      );
      if (
        isParticipantArchived(
          { kind: 'task', nodeId: memberNodeId, agentId, sessionId: agentMeta?.sessionId ?? member.agent?.sessionId ?? null },
          archivedIndex,
        )
      ) {
        continue;
      }
      seenAgentKeys.add(dedupeKey);

      const effectiveRole = agentMeta?.role ?? member.agent?.role ?? null;
      const isFridayAgent = isCoordinatorAgentId(agentId, { role: effectiveRole, nodeId: memberNodeId });
      const resolvedTaskId = isFridayAgent ? OWNER_TASK_ID : projectId;
      const sessionId = agentMeta?.sessionId?.trim() || member.agent?.sessionId?.trim() || null;
      const nodeName = memberNodeId === LOCAL_NODE_ID
        ? getNodeName()
        : (resolveRemoteNodeName?.(memberNodeId) || memberNodeId);
      const displayName =
        agentMeta?.name?.trim()
        || member.agent?.name?.trim()
        || (isFridayAgent ? OWNER_DISPLAY_NAME : agentId);
      const memberRole = member.memberRole?.trim() || 'member';
      const resolvedAvatarPokemonId =
        agentMeta?.avatarPokemonId !== undefined && agentMeta?.avatarPokemonId !== null
          ? agentMeta.avatarPokemonId
          : (member.agent?.avatarPokemonId !== undefined ? member.agent.avatarPokemonId : undefined);

      if (sessionId) {
        participants.push({
          key: buildSessionParticipantKey(memberNodeId, resolvedTaskId, sessionId),
          kind: 'session',
          nodeId: memberNodeId,
          ...(nodeName ? { nodeName } : {}),
          taskId: resolvedTaskId,
          taskTitle: isFridayAgent ? OWNER_DISPLAY_NAME : cleanProjectTitle,
          sessionId,
          sessionLabel: displayName,
          agentId,
          memberRole,
          ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
          label: displayName,
        });
      } else {
        participants.push({
          key: buildAgentParticipantKey(memberNodeId, agentId),
          kind: isFridayAgent ? 'owner' : 'task',
          nodeId: memberNodeId,
          ...(nodeName ? { nodeName } : {}),
          taskId: resolvedTaskId,
          taskTitle: isFridayAgent ? OWNER_DISPLAY_NAME : cleanProjectTitle,
          agentId,
          memberRole,
          ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
          label: displayName,
        });
      }
    }

    return participants;
  };

  type HistoricalSenderRecord = ReturnType<GroupChatRepository['listChannelHistoricalSenders']>[number];

  /**
   * Builds read-only historical participants for an archived project group whose active
   * bindings have been cleared, merging unbound `workbench_project_members` rows with
   * agents who actually posted messages in that channel.
   */
  const buildArchivedProjectHistoricalParticipants = (options: {
    projectId: string;
    projectTitle: string;
    projectNodeId: string;
    members: ReadonlyArray<ProjectMemberRecord>;
    historicalSenders: ReadonlyArray<HistoricalSenderRecord>;
    existingParticipants: ReadonlyArray<GroupChannelParticipant>;
    avatarLookup: ReturnType<typeof buildAgentAvatarLookup>;
  }): GroupChannelParticipant[] => {
    const {
      projectId,
      projectTitle,
      projectNodeId,
      members,
      historicalSenders,
      existingParticipants,
      avatarLookup,
    } = options;
    const cleanProjectTitle = projectTitle.replace(/\s*·\s*项目群$/, '').trim() || projectId;
    const participants: GroupChannelParticipant[] = [
      {
        key: USER_PARTICIPANT_KEY,
        kind: 'user',
        nodeId: LOCAL_NODE_ID,
        label: resolveUserDisplayName(),
      },
    ];
    const seenAgentKeys = new Set<string>();
    const seenFallbackKeys = new Set<string>();

    const normalizeNode = (rawNodeId: string | null | undefined, _agentId?: string | null): string => {
      const candidate = rawNodeId?.trim() || projectNodeId || LOCAL_NODE_ID;
      return isSelfNodeId(candidate) ? LOCAL_NODE_ID : candidate;
    };

    // 1. Historical project members from `workbench_project_members` (including unbound & archived agents).
    for (const member of members) {
      const agentId = member.agentId?.trim();
      if (!agentId) continue;
      const memberNodeId = normalizeNode(member.agentNodeId, agentId);
      const dedupeKey = `${memberNodeId.toLowerCase()}:${agentId.toLowerCase()}`;
      if (seenAgentKeys.has(dedupeKey)) continue;
      seenAgentKeys.add(dedupeKey);

      const agentMeta = resolveAgentMeta(
        {
          nodeId: memberNodeId,
          agentId,
          sessionId: member.agent?.sessionId ?? null,
        },
        avatarLookup,
      );
      const effectiveRole = agentMeta?.role ?? member.agent?.role ?? null;
      const isFridayAgent = isCoordinatorAgentId(agentId, { role: effectiveRole, nodeId: memberNodeId });
      const resolvedTaskId = isFridayAgent ? OWNER_TASK_ID : projectId;
      const sessionId = agentMeta?.sessionId?.trim() || member.agent?.sessionId?.trim() || null;
      if (sessionId) {
        seenFallbackKeys.add(`${memberNodeId.toLowerCase()}:session:${sessionId.toLowerCase()}`);
      }
      const nodeName = memberNodeId === LOCAL_NODE_ID
        ? getNodeName()
        : (resolveRemoteNodeName?.(memberNodeId) || memberNodeId);
      const displayName =
        agentMeta?.name?.trim()
        || member.agent?.name?.trim()
        || (isFridayAgent ? OWNER_DISPLAY_NAME : agentId);
      const memberRole = member.memberRole?.trim() || 'member';
      const resolvedAvatarPokemonId =
        agentMeta?.avatarPokemonId !== undefined && agentMeta?.avatarPokemonId !== null
          ? agentMeta.avatarPokemonId
          : (member.agent?.avatarPokemonId !== undefined ? member.agent.avatarPokemonId : undefined);

      participants.push({
        key: buildAgentParticipantKey(memberNodeId, agentId),
        kind: isFridayAgent ? 'owner' : 'task',
        nodeId: memberNodeId,
        ...(nodeName ? { nodeName } : {}),
        taskId: resolvedTaskId,
        taskTitle: isFridayAgent ? OWNER_DISPLAY_NAME : cleanProjectTitle,
        agentId,
        ...(sessionId ? { sessionId, sessionLabel: displayName } : {}),
        memberRole,
        ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
        label: displayName,
      });
    }

    // 2. Historical speakers from `group_messages` who posted in this archived channel.
    for (const speaker of historicalSenders) {
      const initialNodeId = normalizeNode(speaker.nodeId, speaker.agentId);
      const agentMeta = resolveAgentMeta(
        {
          nodeId: initialNodeId,
          agentId: speaker.agentId,
          sessionId: speaker.sessionId,
          taskId: speaker.senderType === 'owner' ? OWNER_TASK_ID : speaker.taskId,
        },
        avatarLookup,
      );
      const resolvedAgentId = speaker.agentId?.trim() || agentMeta?.id || '';
      const memberNodeId = normalizeNode(speaker.nodeId, resolvedAgentId || null);
      if (resolvedAgentId) {
        const agentDedupeKey = `${memberNodeId.toLowerCase()}:${resolvedAgentId.toLowerCase()}`;
        if (seenAgentKeys.has(agentDedupeKey)) continue;
        seenAgentKeys.add(agentDedupeKey);
      }
      const sessionId = speaker.sessionId?.trim() || agentMeta?.sessionId?.trim() || null;
      if (sessionId) {
        const sessDedupeKey = `${memberNodeId.toLowerCase()}:session:${sessionId.toLowerCase()}`;
        if (seenFallbackKeys.has(sessDedupeKey)) continue;
        seenFallbackKeys.add(sessDedupeKey);
      } else if (!resolvedAgentId) {
        const fallbackKey = `${memberNodeId.toLowerCase()}:task:${(speaker.taskId || speaker.senderName).toLowerCase()}`;
        if (seenFallbackKeys.has(fallbackKey)) continue;
        seenFallbackKeys.add(fallbackKey);
      }

      const isFridayAgent =
        speaker.senderType === 'owner'
        || speaker.taskId === OWNER_TASK_ID
        || isCoordinatorAgentId(resolvedAgentId, { role: agentMeta?.role, nodeId: memberNodeId });
      const resolvedTaskId = isFridayAgent ? OWNER_TASK_ID : (speaker.taskId || projectId);
      const nodeName = memberNodeId === LOCAL_NODE_ID
        ? getNodeName()
        : (resolveRemoteNodeName?.(memberNodeId) || speaker.nodeName || memberNodeId);
      const displayName =
        agentMeta?.name?.trim()
        || speaker.senderName?.trim()
        || (isFridayAgent ? OWNER_DISPLAY_NAME : resolvedAgentId || resolvedTaskId);
      const resolvedAvatarPokemonId =
        agentMeta?.avatarPokemonId !== undefined && agentMeta?.avatarPokemonId !== null
          ? agentMeta.avatarPokemonId
          : undefined;
      const key = resolvedAgentId
        ? buildAgentParticipantKey(memberNodeId, resolvedAgentId)
        : sessionId
          ? buildSessionParticipantKey(memberNodeId, resolvedTaskId, sessionId)
          : buildTaskParticipantKey(memberNodeId, resolvedTaskId);

      participants.push({
        key,
        kind: isFridayAgent ? 'owner' : (sessionId && !resolvedAgentId ? 'session' : 'task'),
        nodeId: memberNodeId,
        ...(nodeName ? { nodeName } : {}),
        taskId: resolvedTaskId,
        taskTitle: isFridayAgent ? OWNER_DISPLAY_NAME : cleanProjectTitle,
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        ...(sessionId ? { sessionId, sessionLabel: displayName } : {}),
        ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
        label: displayName,
      });
    }

    // 3. Fallback: if no historical DB members or messages exist, retain any stored non-user snapshot entries.
    if (participants.length === 1) {
      for (const existing of existingParticipants) {
        if (existing.kind === 'user') continue;
        participants.push(existing);
      }
    }

    return participants;
  };

  const resolveLiveProjectChannel = <T extends GroupChannelRecord>(
    channel: T,
    options: {
      avatarLookup: ReturnType<typeof buildAgentAvatarLookup>;
      archivedIndex: ArchivedAgentIndex;
      projectMembersByProject?: Map<string, ProjectMemberRecord[]>;
      historicalSendersByChannel?: Map<string, HistoricalSenderRecord[]>;
    },
  ): T => {
    if (!isProjectGroupChannelId(channel.id)) {
      return channel;
    }
    const ref = resolveProjectChannelRef(channel);
    let projectMemberRows: ProjectMemberRecord[] | undefined;
    if (ref && ref.projectNodeId === LOCAL_NODE_ID) {
      if (options.projectMembersByProject) {
        projectMemberRows = options.projectMembersByProject.get(ref.projectId);
      } else if (typeof agentsRepository.listProjectMembers === 'function') {
        try {
          projectMemberRows = agentsRepository.listProjectMembers({
            projectNodeId: LOCAL_NODE_ID,
            projectId: ref.projectId,
            includeUnbound: true,
          });
        } catch {
          projectMemberRows = undefined;
        }
      }
    }

    if (channel.projectStatus === 'archived') {
      const liveBoundParticipants = projectMemberRows && projectMemberRows.length > 0
        ? buildParticipantsFromLiveProjectMembers({
            projectId: ref!.projectId,
            projectTitle: channel.title,
            projectNodeId: ref!.projectNodeId,
            members: projectMemberRows,
            avatarLookup: options.avatarLookup,
            archivedIndex: options.archivedIndex,
          })
        : null;
      const hasCurrentlyBoundAgents = liveBoundParticipants
        ? liveBoundParticipants.some((p) => p.kind !== 'user')
        : (!projectMemberRows && channel.participants.some((p) => p.kind !== 'user'));

      if (!hasCurrentlyBoundAgents) {
        const historicalSenders =
          options.historicalSendersByChannel?.get(channel.id)
          ?? (typeof repository.listChannelHistoricalSenders === 'function'
            ? repository.listChannelHistoricalSenders(channel.id)
            : []);
        const historicalParticipants = buildArchivedProjectHistoricalParticipants({
          projectId: ref?.projectId ?? channel.id,
          projectTitle: channel.title,
          projectNodeId: ref?.projectNodeId ?? LOCAL_NODE_ID,
          members: projectMemberRows ?? [],
          historicalSenders,
          existingParticipants: channel.participants,
          avatarLookup: options.avatarLookup,
        });
        return {
          ...channel,
          participants: historicalParticipants,
        };
      }
      if (liveBoundParticipants) {
        return {
          ...channel,
          participants: liveBoundParticipants,
        };
      }
      return channel;
    }

    if (ref && ref.projectNodeId === LOCAL_NODE_ID && projectMemberRows && projectMemberRows.length > 0) {
      // When the project has live membership rows in `workbench_project_members`, synthesize participants
      // directly from the relational tables rather than stale `participants_json` snapshots.
      const liveParticipants = buildParticipantsFromLiveProjectMembers({
        projectId: ref.projectId,
        projectTitle: channel.title,
        projectNodeId: ref.projectNodeId,
        members: projectMemberRows,
        avatarLookup: options.avatarLookup,
        archivedIndex: options.archivedIndex,
      });
      return {
        ...channel,
        participants: liveParticipants,
      };
    }

    const filteredParticipants = channel.participants.filter(
      (participant) => !isParticipantArchived(participant, options.archivedIndex),
    );
    return filteredParticipants.length === channel.participants.length
      ? channel
      : { ...channel, participants: filteredParticipants };
  };

  const getChannelWithLiveParticipants = (channelId: string): GroupChannelRecord | null => {
    const raw = repository.getChannelById(channelId);
    if (!raw) return null;
    const avatarLookup = buildAgentAvatarLookup();
    if (!isProjectGroupChannelId(raw.id)) {
      return hydrateChannelParticipantAvatars(raw, avatarLookup);
    }
    const archivedIndex = loadArchivedAgentIndex();
    const resolved = resolveLiveProjectChannel(raw, { avatarLookup, archivedIndex });
    return hydrateChannelParticipantAvatars(resolved, avatarLookup);
  };

  const hydrateChannelRecord = <T extends GroupChannelRecord>(channel: T): T =>
    hydrateChannelParticipantAvatars(channel, buildAgentAvatarLookup());

  const hydrateMessageRecord = (message: GroupMessageRecord): GroupMessageRecord =>
    hydrateMessageAvatar(message, buildAgentAvatarLookup());

  const getAssetsDir = (): string => assetsDir;

  const wsClients = new Map<GroupWebSocketLike, ClientVisibilityState>();
  const desktopNotificationListeners = new Set<(notification: GroupNotificationEvent) => void>();
  const messageCreatedListeners = new Set<
    (message: GroupMessageRecord, meta: GroupMessageOriginMeta) => void
  >();
  const channelUpsertedListeners = new Set<
    (channel: GroupChannelRecord, meta: GroupChannelOriginMeta) => void
  >();
  const agentProgressionListeners = new Set<
    (event: AgentProgressionUpdatedEvent, meta: AgentProgressionOriginMeta) => void
  >();
  const agentMetaUpdatedListeners = new Set<
    (event: AgentMetaUpdatedEvent, meta: AgentMetaOriginMeta) => void
  >();
  const tasksUpdatedListeners = new Set<
    (event: TasksUpdatedEvent, meta: TasksUpdatedOriginMeta) => void
  >();
  const readCursorUpdatedListeners = new Set<
    (event: ReadCursorUpdatedEvent, meta: ReadCursorOriginMeta) => void
  >();

  const emitChannelUpserted = (
    channel: GroupChannelRecord,
    meta: GroupChannelOriginMeta = { origin: 'local' },
  ): void => {
    for (const listener of [...channelUpsertedListeners]) {
      try {
        listener(channel, meta);
      } catch (error) {
        console.warn(
          '[WARN] GroupChat channelUpserted listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  };

  const resolveLocalProjectChannelState = async (
    channel: GroupChannelRecord,
  ): Promise<{ channel: GroupChannelRecord; isActive: boolean }> => {
    const ref = resolveProjectChannelRef(channel);
    if (!ref || ref.projectNodeId !== LOCAL_NODE_ID) {
      return { channel, isActive: false };
    }
    const avatarLookup = buildAgentAvatarLookup();
    const archivedIndex = loadArchivedAgentIndex();
    const liveChannel = resolveLiveProjectChannel(channel, { avatarLookup, archivedIndex });
    if (!tasksService) {
      const status = liveChannel.projectStatus ?? null;
      return {
        channel: liveChannel,
        isActive: status !== 'done' && status !== 'archived',
      };
    }
    try {
      const task = await tasksService.readTask(ref.projectId);
      if (!task) return { channel: liveChannel, isActive: false };
      return {
        channel: { ...liveChannel, projectStatus: task.status },
        isActive: ACTIVE_PROJECT_TASK_STATUSES.has(task.status),
      };
    } catch {
      return { channel: liveChannel, isActive: false };
    }
  };

  const isActiveLocalProjectChannel = async (channelId: string): Promise<boolean> => {
    if (!isProjectGroupChannelId(channelId)) return false;
    const channel = repository.getChannelById(channelId);
    const ref = resolveProjectChannelRef(channel ?? { id: channelId });
    if (!ref || ref.projectNodeId !== LOCAL_NODE_ID) return false;
    const state = await resolveLocalProjectChannelState(
      channel ?? {
        id: channelId,
        kind: 'group',
        title: channelId,
        projectNodeId: ref.projectNodeId,
        projectId: ref.projectId,
        participants: [],
        createdAt: '',
        updatedAt: '',
      },
    );
    return state.isActive;
  };

  const listLocalProjectChannelsForSync = async (): Promise<
    Array<{ channel: GroupChannelRecord; isActive: boolean }>
  > => {
    const allChannels = repository.listChannels();
    const results: Array<{ channel: GroupChannelRecord; isActive: boolean }> = [];
    for (const channel of allChannels) {
      if (!isProjectGroupChannelId(channel.id)) continue;
      const ref = resolveProjectChannelRef(channel);
      if (!ref || ref.projectNodeId !== LOCAL_NODE_ID) continue;
      results.push(await resolveLocalProjectChannelState(channel));
    }
    return results;
  };

  const listActiveLocalProjectChannels = async (): Promise<GroupChannelRecord[]> => {
    const allLocal = await listLocalProjectChannelsForSync();
    return allLocal.filter((entry) => entry.isActive).map((entry) => entry.channel);
  };

  const setAssignedNodeIdOnHub = (nodeId: string | null): void => {
    const trimmed = nodeId?.trim() || null;
    assignedNodeIdOnHub = trimmed;
    if (trimmed && trimmed !== LOCAL_NODE_ID) {
      selfNodeAliases.add(trimmed);
    }
  };

  const getAssignedNodeIdOnHub = (): string | null => assignedNodeIdOnHub;

  const resolveTaskTitle = async (taskId: string | null, explicitTitle?: string | null): Promise<string | null> => {
    const trimmedExplicit = explicitTitle?.trim();
    if (trimmedExplicit) return trimmedExplicit;
    if (!taskId) return null;
    if (taskId === OWNER_TASK_ID) return OWNER_DISPLAY_NAME;
    if (!tasksService) return null;
    try {
      const task = await tasksService.readTask(taskId);
      return task?.title?.trim() || null;
    } catch {
      return null;
    }
  };

  const getUserUnreadCount = (channelId?: string): number => {
    if (channelId) {
      return repository.countUnread(USER_READER_ID, {
        channelId,
        excludeSenderTypes: ['user'],
      });
    }
    return repository.countTotalUnread(USER_READER_ID, { excludeSenderTypes: ['user'] });
  };

  const broadcastWsFrame = (payload: Record<string, unknown>): void => {
    const serialized = JSON.stringify(payload);
    for (const client of [...wsClients.keys()]) {
      if (client.readyState === WS_OPEN_STATE) {
        try {
          client.send(serialized);
        } catch {
          wsClients.delete(client);
        }
      } else {
        wsClients.delete(client);
      }
    }
  };

  const hasVisibleBrowserClient = (): boolean => {
    for (const [client, visibility] of wsClients.entries()) {
      if (client.readyState === WS_OPEN_STATE && visibility === 'visible') {
        return true;
      }
    }
    return false;
  };

  /**
   * Focuses any already-open `/ws/group` browser clients on the requested channel/message
   * (used by desktop notification clicks via `POST /api/group/focus-client` to reuse existing tabs).
   */
  const focusConnectedClients = (options?: {
    channelId?: string | null;
    messageId?: number | null;
  }): { focusedExisting: boolean; clientCount: number } => {
    const channelId = options?.channelId?.trim() || undefined;
    const messageId =
      typeof options?.messageId === 'number' && Number.isFinite(options.messageId)
        ? Math.floor(options.messageId)
        : undefined;

    const payload: Record<string, unknown> = {
      type: 'focus_channel',
      ...(channelId ? { channelId } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
    };
    const serialized = JSON.stringify(payload);

    let deliveredCount = 0;
    for (const client of [...wsClients.keys()]) {
      if (client.readyState === WS_OPEN_STATE) {
        try {
          client.send(serialized);
          deliveredCount += 1;
        } catch {
          wsClients.delete(client);
        }
      } else {
        wsClients.delete(client);
      }
    }

    return {
      focusedExisting: deliveredCount > 0,
      clientCount: deliveredCount,
    };
  };

  const dispatchNotificationIfNeeded = (message: GroupMessageRecord): GroupNotificationEvent | null => {
    const reason = evaluateUserNotificationReason(message, {
      userDisplayName: resolveUserDisplayName(),
    });
    if (!reason) return null;

    const browserVisible = hasVisibleBrowserClient();
    const target: GroupNotificationEvent['target'] = browserVisible ? 'browser' : 'desktop';
    const { title, body } = buildNotificationCopy(message);

    const notification: GroupNotificationEvent = {
      id: crypto.randomUUID(),
      messageId: message.id,
      channelId: message.channelId,
      title,
      body,
      reason,
      target,
      taskId: message.taskId,
      taskTitle: message.taskTitle,
      sessionId: message.sessionId,
      provider: message.provider,
      nodeId: message.nodeId,
      nodeName: message.nodeName,
      senderType: message.senderType,
      senderName: message.senderName,
      createdAt: message.createdAt,
    };

    if (target === 'browser') {
      broadcastWsFrame({
        type: 'group_chat.notification',
        channelId: message.channelId,
        notification,
      });
    } else {
      for (const listener of [...desktopNotificationListeners]) {
        try {
          listener(notification);
        } catch (error) {
          console.warn(
            '[WARN] GroupChat desktop notification listener failed:',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }

    return notification;
  };

  const resolveLocalTaskAndSessionInfo = async (
    taskId: string,
    sessionId?: string | null,
  ): Promise<{ taskTitle: string | null; sessionLabel: string | null }> => {
    if (!tasksService) return { taskTitle: null, sessionLabel: null };
    try {
      const task = await tasksService.readTask(taskId);
      if (!task) return { taskTitle: null, sessionLabel: null };
      const cleanSessionId = sessionId?.trim();
      const matchedSession = cleanSessionId
        ? (task.sessions ?? []).find((item) => item.id.toLowerCase() === cleanSessionId.toLowerCase())
        : undefined;
      return {
        taskTitle: task.title || null,
        sessionLabel: matchedSession?.label?.trim() || null,
      };
    } catch {
      return { taskTitle: null, sessionLabel: null };
    }
  };

  const buildParticipantFromTarget = async (
    target: DmTargetInput,
  ): Promise<GroupChannelParticipant> => {
    let targetNodeId = target.toNodeId?.trim() || '';
    let targetTaskId = target.toTaskId?.trim() || '';
    let targetSessionId = target.toSessionId?.trim() || '';
    let targetAgentId = target.toAgentId?.trim() || '';

    const rawMemberId = target.toMemberId?.trim() || '';
    if (rawMemberId) {
      if (rawMemberId.startsWith('agent:')) {
        const parsedAgent = parseParticipantKey(rawMemberId);
        if (!parsedAgent || !parsedAgent.agentId) {
          throw new AppError(`Invalid toMemberId "${target.toMemberId}"`, {
            code: 'INVALID_DM_TARGET',
            statusCode: 400,
          });
        }
        if (!targetNodeId) targetNodeId = parsedAgent.nodeId;
        if (!targetAgentId) targetAgentId = parsedAgent.agentId;
      } else {
        const parsed = parseGroupMemberIdTarget(rawMemberId);
        if (!parsed) {
          throw new AppError(`Invalid toMemberId "${target.toMemberId}"`, {
            code: 'INVALID_DM_TARGET',
            statusCode: 400,
          });
        }
        if (!targetNodeId) targetNodeId = parsed.nodeId;
        if (!targetTaskId) targetTaskId = parsed.taskId;
        if (!targetSessionId && parsed.sessionId) targetSessionId = parsed.sessionId;
      }
    }

    if (!targetTaskId && targetAgentId) {
      targetTaskId = targetAgentId;
    }

    if (!targetTaskId) {
      throw new AppError('DM target requires toTaskId, toAgentId, or toMemberId', {
        code: 'INVALID_DM_TARGET',
        statusCode: 400,
      });
    }

    const isSelfNode = !targetNodeId || isSelfNodeId(targetNodeId);
    // Always store DMs in this machine's local perspective (`local` for self, canonical remote
    // stored node ID for peer). `/ws/group-sync` rewrites perspective symmetrically on the wire
    // so mutual DMs between two peers never split into duplicate channels.
    const canonicalNodeId = isSelfNode
      ? LOCAL_NODE_ID
      : resolveCanonicalRemoteNodeId(targetNodeId);

    const avatarLookup = buildAgentAvatarLookup();
    const archivedIndex = loadArchivedAgentIndex();
    const agentMeta = resolveAgentMeta(
      {
        nodeId: canonicalNodeId,
        agentId: targetAgentId || null,
        sessionId: targetSessionId || null,
        taskId: targetTaskId,
      },
      avatarLookup,
    );
    const isOwner =
      targetTaskId === OWNER_TASK_ID
      || isCoordinatorAgentId(targetAgentId, { role: agentMeta?.role, nodeId: canonicalNodeId });
    if (isOwner && !target.toTaskId?.trim()) {
      targetTaskId = OWNER_TASK_ID;
    }
    if (targetAgentId && !targetSessionId && agentMeta?.sessionId) {
      targetSessionId = agentMeta.sessionId;
    }

    const localMeta = isSelfNode
      ? await resolveLocalTaskAndSessionInfo(targetTaskId, targetSessionId || null)
      : { taskTitle: null, sessionLabel: null };
    const nodeName = isSelfNode
      ? getNodeName()
      : (resolveRemoteNodeName?.(canonicalNodeId) || (canonicalNodeId === 'hub' ? 'Hub' : canonicalNodeId));

    const effectiveAgentId = targetAgentId || agentMeta?.id || '';
    const resolvedAvatarPokemonId = resolveAgentAvatarPokemonId(
      {
        nodeId: canonicalNodeId,
        agentId: effectiveAgentId || null,
        sessionId: targetSessionId || null,
        taskId: targetTaskId,
      },
      avatarLookup,
    );

    // Agent-keyed canonical DM participant (`agent:<nodeId>:<agentId>`): whenever an agentId can be resolved,
    // unify the DM channel identity by employee ID so rotating/resetting sessions never splits DMs.
    if (effectiveAgentId) {
      const effectiveSessionId = targetSessionId || agentMeta?.sessionId?.trim() || '';
      const taskTitle = isOwner ? OWNER_DISPLAY_NAME : (localMeta.taskTitle || agentMeta?.name || targetTaskId);
      const label =
        agentMeta?.name?.trim()
        || (isOwner
          ? formatOwnerSessionDisplayName(localMeta.sessionLabel || undefined)
          : (localMeta.sessionLabel || localMeta.taskTitle || effectiveAgentId));
      return {
        key: buildAgentParticipantKey(canonicalNodeId, effectiveAgentId),
        kind: isOwner ? 'owner' : 'task',
        nodeId: canonicalNodeId,
        ...(nodeName ? { nodeName } : {}),
        taskId: targetTaskId,
        agentId: effectiveAgentId,
        taskTitle,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId, sessionLabel: label } : {}),
        ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
        label,
      };
    }

    // Legacy fallback for unregistered session-only DM targets (`session:<nodeId>:<taskId>:<sessionId>`).
    if (targetSessionId) {
      const taskTitle = isOwner ? OWNER_DISPLAY_NAME : (localMeta.taskTitle || agentMeta?.name || targetTaskId);
      const sessionLabel = localMeta.sessionLabel || undefined;
      const label = isOwner
        ? formatOwnerSessionDisplayName(localMeta.sessionLabel || undefined)
        : (sessionLabel || taskTitle);
      return {
        key: buildSessionParticipantKey(canonicalNodeId, targetTaskId, targetSessionId),
        kind: 'session',
        nodeId: canonicalNodeId,
        ...(nodeName ? { nodeName } : {}),
        taskId: targetTaskId,
        taskTitle,
        sessionId: targetSessionId,
        ...(sessionLabel ? { sessionLabel } : {}),
        ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
        label,
      };
    }

    const label = isOwner ? OWNER_DISPLAY_NAME : (localMeta.taskTitle || targetTaskId);
    return {
      key: buildTaskParticipantKey(canonicalNodeId, targetTaskId),
      kind: isOwner ? 'owner' : 'task',
      nodeId: canonicalNodeId,
      ...(nodeName ? { nodeName } : {}),
      taskId: targetTaskId,
      ...(localMeta.taskTitle ? { taskTitle: localMeta.taskTitle } : {}),
      ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
      label,
    };
  };

  const buildChannelParticipantsFromId = async (channelId: string): Promise<GroupChannelParticipant[]> => {
    const pair = parseDmChannelId(channelId);
    if (!pair) return [];
    const avatarLookup = buildAgentAvatarLookup();
    const archivedIndex = loadArchivedAgentIndex();
    const resolveRoleForKey = (nodeId: string, agentId: string) =>
      resolveAgentMeta({ nodeId, agentId }, avatarLookup)?.role;
    const results: GroupChannelParticipant[] = [];
    for (const key of pair) {
      const parsed = parseParticipantKey(key, { resolveAgentRole: resolveRoleForKey });
      if (!parsed) continue;
      if (parsed.kind === 'user') {
        results.push({
          key: USER_PARTICIPANT_KEY,
          kind: 'user',
          nodeId: LOCAL_NODE_ID,
          label: resolveUserDisplayName(),
        });
      } else if (parsed.taskId) {
        const isLocal = parsed.nodeId === LOCAL_NODE_ID || parsed.nodeId === assignedNodeIdOnHub;
        const localMeta = isLocal
          ? await resolveLocalTaskAndSessionInfo(parsed.taskId, parsed.sessionId)
          : { taskTitle: null, sessionLabel: null };
        const nodeName = isLocal
          ? getNodeName()
          : (resolveRemoteNodeName?.(parsed.nodeId) || undefined);
        const agentMeta = resolveAgentMeta(
          {
            nodeId: parsed.nodeId,
            agentId: parsed.agentId ?? null,
            sessionId: parsed.sessionId,
            taskId: parsed.taskId,
          },
          avatarLookup,
        );

        if (parsed.kind === 'session' && parsed.sessionId) {
          const isOwnerSession = parsed.taskId === OWNER_TASK_ID;
          const taskTitle = isOwnerSession ? OWNER_DISPLAY_NAME : (localMeta.taskTitle || agentMeta?.name || parsed.taskId);
          const sessionLabel = (!isOwnerSession && agentMeta?.name)
            ? agentMeta.name
            : (localMeta.sessionLabel || undefined);
          results.push({
            key,
            kind: 'session',
            nodeId: parsed.nodeId,
            ...(nodeName ? { nodeName } : {}),
            taskId: parsed.taskId,
            ...(agentMeta?.id ? { agentId: agentMeta.id } : {}),
            taskTitle,
            sessionId: parsed.sessionId,
            ...(sessionLabel ? { sessionLabel } : {}),
            ...(agentMeta?.avatarPokemonId != null ? { avatarPokemonId: agentMeta.avatarPokemonId } : {}),
            label: isOwnerSession
              ? formatOwnerSessionDisplayName(localMeta.sessionLabel || undefined)
              : (agentMeta?.name || sessionLabel || taskTitle),
          });
        } else {
          const label =
            agentMeta?.name?.trim()
            || (parsed.kind === 'owner'
              ? OWNER_DISPLAY_NAME
              : (localMeta.taskTitle || parsed.agentId || parsed.taskId));
          const resolvedSessionId = agentMeta?.sessionId?.trim() || undefined;
          results.push({
            key,
            kind: parsed.kind,
            nodeId: parsed.nodeId,
            ...(nodeName ? { nodeName } : {}),
            taskId: parsed.taskId,
            ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
            ...(resolvedSessionId ? { sessionId: resolvedSessionId, sessionLabel: label } : {}),
            ...(localMeta.taskTitle ? { taskTitle: localMeta.taskTitle } : {}),
            ...(agentMeta?.avatarPokemonId != null ? { avatarPokemonId: agentMeta.avatarPokemonId } : {}),
            label,
          });
        }
      }
    }
    return results;
  };

  const resolveCanonicalAgentDmChannelId = (rawChannelId: string): string => {
    const pair = parseDmChannelId(rawChannelId);
    if (!pair) return rawChannelId;
    const avatarLookup = buildAgentAvatarLookup();
    let changed = false;
    const mappedKeys = pair.map((key) => {
      const parsed = parseParticipantKey(key);
      if (!parsed || parsed.kind === 'user' || key.startsWith('agent:')) return key;
      const meta = resolveAgentMeta(
        {
          nodeId: parsed.nodeId,
          agentId: parsed.agentId ?? null,
          sessionId: parsed.sessionId,
          taskId: parsed.taskId,
        },
        avatarLookup,
      );
      if (!meta?.id) return key;
      changed = true;
      return buildAgentParticipantKey(parsed.nodeId, meta.id);
    });
    if (!changed || mappedKeys[0] === mappedKeys[1]) {
      return rawChannelId;
    }
    return buildDmChannelId(mappedKeys[0], mappedKeys[1]);
  };

  const resolveExistingOrCanonicalDmChannelId = (keyA: string, keyB: string): string => {
    const canonical = buildDmChannelId(keyA, keyB);
    if (repository.getChannelById(canonical)) {
      return canonical;
    }
    const alternate = buildAlternateDmChannelId(keyA, keyB);
    if (alternate !== canonical && repository.getChannelById(alternate)) {
      return alternate;
    }
    return canonical;
  };

  const ensureDmChannel = async (
    input: EnsureDmChannelInput,
  ): Promise<{ channel: GroupChannelSummary; created: boolean }> => {
    const targetParticipant = await buildParticipantFromTarget(input);
    const initiator: GroupChannelParticipant = input.initiator ?? {
      key: USER_PARTICIPANT_KEY,
      kind: 'user',
      nodeId: LOCAL_NODE_ID,
      label: resolveUserDisplayName(),
    };

    const channelId = resolveExistingOrCanonicalDmChannelId(initiator.key, targetParticipant.key);
    const participants = [initiator, targetParticipant];
    const upserted = repository.upsertChannel({
      id: channelId,
      kind: 'dm',
      title: formatDmChannelTitle(participants),
      participants,
    });

    const summary = hydrateChannelParticipantAvatars(
      repository.getChannelSummary(upserted.channel.id, USER_READER_ID)!,
      buildAgentAvatarLookup(),
    );
    if (upserted.created) {
      broadcastWsFrame({
        type: 'group_chat.channel',
        channel: summary,
        totalUnreadCount: getUserUnreadCount(),
      });
    }

    return { channel: summary, created: upserted.created };
  };

  const ensureProjectGroupChannel = (
    input: EnsureProjectGroupChannelInput,
  ): { channel: GroupChannelSummary; created: boolean } => {
    const projectNodeId = input.projectNodeId?.trim() || getNodeId();
    const projectId = input.projectId.trim();
    if (!projectId) {
      throw new AppError('Project taskId is required to build a project group channel', {
        code: 'INVALID_PROJECT_CHANNEL',
        statusCode: 400,
      });
    }
    const previous = repository.findProjectChannel(projectNodeId, projectId);
    const channelId = previous?.id ?? createGlobalProjectChannelId();
    const title = `${input.projectTitle.trim() || projectId} · 项目群`;
    const prevKeys = new Set(
      (previous?.participants ?? []).map(
        (p) => `${p.key}:${p.memberRole ?? ''}:${p.avatarPokemonId ?? ''}:${p.label ?? ''}:${p.sessionId ?? ''}`,
      ),
    );
    const avatarLookup = buildAgentAvatarLookup();
    const archivedIndex = loadArchivedAgentIndex();

    const participants: GroupChannelParticipant[] = [
      {
        key: USER_PARTICIPANT_KEY,
        kind: 'user',
        nodeId: LOCAL_NODE_ID,
        label: resolveUserDisplayName(),
      },
    ];

    const normalizeProjectMemberNodeId = (rawNodeId: string, _agentId: string): string => {
      const trimmed = rawNodeId.trim();
      if (!trimmed || isSelfNodeId(trimmed)) return LOCAL_NODE_ID;
      return trimmed;
    };

    for (const member of input.members) {
      const agentId = member.agentId?.trim();
      if (!agentId) continue;
      if (member.status?.trim().toLowerCase() === 'archived') continue;
      const memberNodeId = normalizeProjectMemberNodeId(
        member.agentNodeId?.trim() || projectNodeId,
        agentId,
      );
      if (
        isParticipantArchived(
          { kind: 'task', nodeId: memberNodeId, agentId, sessionId: member.sessionId ?? null },
          archivedIndex,
        )
      ) {
        continue;
      }
      const agentMeta = resolveAgentMeta(
        { nodeId: memberNodeId, agentId, sessionId: member.sessionId, taskId: member.taskId },
        avatarLookup,
      );
      const isFridayAgent =
        member.taskId?.trim() === OWNER_TASK_ID
        || isCoordinatorAgentId(agentId, { role: member.role ?? agentMeta?.role, nodeId: memberNodeId });
      const resolvedTaskId = member.taskId?.trim() || (isFridayAgent ? OWNER_TASK_ID : projectId);
      const sessionId = member.sessionId?.trim() || agentMeta?.sessionId?.trim() || null;
      const isOwner = resolvedTaskId === OWNER_TASK_ID || isFridayAgent;
      const nodeName = memberNodeId === LOCAL_NODE_ID
        ? getNodeName()
        : (resolveRemoteNodeName?.(memberNodeId) || memberNodeId);
      const rawMemberName = member.name?.trim() || '';
      const displayName = isOwner
        ? (rawMemberName || OWNER_DISPLAY_NAME)
        : ((rawMemberName && rawMemberName !== agentId ? rawMemberName : null)
          || agentMeta?.name?.trim()
          || rawMemberName
          || agentId);
      const memberRole = member.memberRole?.trim() || 'member';
      const resolvedAvatarPokemonId =
        member.avatarPokemonId !== undefined && member.avatarPokemonId !== null
          ? member.avatarPokemonId
          : (agentMeta?.avatarPokemonId !== undefined && agentMeta.avatarPokemonId !== null
            ? agentMeta.avatarPokemonId
            : (member.avatarPokemonId !== undefined ? member.avatarPokemonId : agentMeta?.avatarPokemonId));

      if (sessionId) {
        participants.push({
          key: buildSessionParticipantKey(memberNodeId, resolvedTaskId, sessionId),
          kind: 'session',
          nodeId: memberNodeId,
          ...(nodeName ? { nodeName } : {}),
          taskId: resolvedTaskId,
          taskTitle: isOwner ? OWNER_DISPLAY_NAME : (input.projectTitle.trim() || resolvedTaskId),
          sessionId,
          sessionLabel: displayName,
          agentId,
          memberRole,
          ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
          label: displayName,
        });
      } else {
        participants.push({
          key: buildAgentParticipantKey(memberNodeId, agentId),
          kind: isOwner ? 'owner' : 'task',
          nodeId: memberNodeId,
          ...(nodeName ? { nodeName } : {}),
          taskId: resolvedTaskId,
          taskTitle: isOwner ? OWNER_DISPLAY_NAME : (input.projectTitle.trim() || resolvedTaskId),
          agentId,
          memberRole,
          ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
          label: displayName,
        });
      }
    }

    const normalizedAvatar = input.avatar !== undefined ? (normalizeProjectAvatar(input.avatar) ?? null) : undefined;
    const upserted = repository.upsertChannel({
      id: channelId,
      kind: 'group',
      title,
      ...(normalizedAvatar !== undefined ? { avatar: normalizedAvatar } : {}),
      projectNodeId,
      projectId,
      ...(input.projectStatus !== undefined ? { projectStatus: input.projectStatus } : {}),
      participants,
    });
    let summary = hydrateChannelParticipantAvatars(
      repository.getChannelSummary(upserted.channel.id, USER_READER_ID)!,
      avatarLookup,
    );

    const nextKeys = new Set(
      upserted.channel.participants.map(
        (p) => `${p.key}:${p.memberRole ?? ''}:${p.avatarPokemonId ?? ''}:${p.label ?? ''}:${p.sessionId ?? ''}`,
      ),
    );
    const participantsChanged =
      prevKeys.size !== nextKeys.size
      || [...nextKeys].some((key) => !prevKeys.has(key));
    const avatarChanged = (previous?.avatar ?? null) !== (upserted.channel.avatar ?? null);
    const statusChanged =
      upserted.projectStatusChanged
      || (previous?.projectStatus ?? null) !== (upserted.channel.projectStatus ?? null);
    if (upserted.created || participantsChanged || previous?.title !== upserted.channel.title || avatarChanged || statusChanged) {
      broadcastWsFrame({
        type: 'group_chat.channel',
        channel: summary,
        totalUnreadCount: getUserUnreadCount(),
      });
      emitChannelUpserted(upserted.channel, { origin: 'local' });
    }

    const explicitNotice = input.systemNotice?.trim() || '';
    const noticeText = explicitNotice
      || (upserted.created && input.announceOnCreate
        ? `已创建「${input.projectTitle.trim() || projectId}」项目专属群，成员变动将自动同步。`
        : '');
    if (noticeText) {
      const prevLatestId = repository.getLatestMessageId(channelId);
      const prevUserCursor = repository.getCursor(USER_READER_ID, channelId);
      const userWasCaughtUp = prevUserCursor.lastMessageId >= prevLatestId;
      const inserted = repository.insertMessage({
        channelId,
        senderType: 'system',
        senderName: '系统提示',
        nodeId: getNodeId(),
        nodeName: getNodeName(),
        taskId: projectId,
        taskTitle: input.projectTitle.trim() || projectId,
        kind: 'system_fallback',
        content: noticeText,
        mentions: [],
        needsUserAttention: false,
      });
      if (!inserted.deduplicated && userWasCaughtUp) {
        repository.setCursor(USER_READER_ID, inserted.message.id, channelId);
      }
      const finalized = finalizeCreatedMessage(inserted.message, inserted.deduplicated, {
        origin: 'local',
        channel: upserted.channel,
      });
      summary = finalized.channel;
    }

    return { channel: summary, created: upserted.created };
  };

  const syncProjectGroupChannel = (
    input: SyncProjectGroupChannelInput,
  ): { channel: GroupChannelSummary | null; created: boolean } => {
    const projectNodeId = input.projectNodeId?.trim() || getNodeId();
    const projectId = input.projectId.trim();
    if (input.onlyIfExists && !repository.findProjectChannel(projectNodeId, projectId)) {
      return { channel: null, created: false };
    }
    return ensureProjectGroupChannel(input);
  };

  const updateProjectChannelAvatar = async (
    channelId: string,
    rawAvatar: unknown,
  ): Promise<{ channel: GroupChannelSummary }> => {
    const isMainGroup = channelId === MAIN_GROUP_CHANNEL_ID;
    if (!isMainGroup && !isProjectGroupChannelId(channelId)) {
      throw new AppError('Custom avatar is only supported on group channels (group or project:<uuid>)', {
        code: 'INVALID_CHANNEL_TYPE',
        statusCode: 400,
      });
    }
    const avatar = normalizeProjectAvatar(rawAvatar) ?? null;
    if (isMainGroup) {
      repository.ensureDefaultGroupChannel();
    }
    let existing = repository.getChannelById(channelId);
    if (!existing && !isMainGroup) {
      const legacyRef = parseProjectChannelId(channelId);
      if (legacyRef) {
        existing = repository.findProjectChannel(legacyRef.nodeId, legacyRef.taskId);
      }
    }
    if (!existing) {
      throw new AppError(`Channel "${channelId}" not found`, {
        code: 'CHANNEL_NOT_FOUND',
        statusCode: 404,
      });
    }
    const resolvedChannelId = existing.id;
    const projectRef = isMainGroup ? null : resolveProjectChannelRef(existing);

    const isRemoteOwnedProject = Boolean(
      !isMainGroup && projectRef && !isSelfNodeId(projectRef.projectNodeId),
    );
    const remoteOwnerNode = isRemoteOwnedProject && projectRef
      ? findStoredRemoteNode(projectRef.projectNodeId)
      : null;

    if (remoteOwnerNode) {
      const proxyFn = dependencies.proxyRemoteChannelAvatar ?? ((
        node: StoredRemoteNode,
        targetChannelId: string,
        nextAvatar: string | null,
      ): Promise<void> => new Promise((resolve, reject) => {
        let targetUrl: URL;
        try {
          const parsedBase = new URL(node.url);
          const basePath = parsedBase.pathname.replace(/\/+$/, '');
          targetUrl = new URL(
            `${parsedBase.origin}${basePath}/api/group/channels/${encodeURIComponent(targetChannelId)}/avatar`,
          );
        } catch {
          reject(new AppError(`Invalid remote node URL "${node.url}"`, {
            code: 'REMOTE_AVATAR_SYNC_FAILED',
            statusCode: 502,
          }));
          return;
        }
        const payload = JSON.stringify({ avatar: nextAvatar });
        const isHttps = targetUrl.protocol === 'https:';
        const transport = isHttps ? https : http;
        const req = transport.request(
          targetUrl,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
              'X-Node-Token': node.token,
              Accept: 'application/json',
            },
            timeout: 5_000,
            ...(isHttps ? { rejectUnauthorized: !node.insecureTls } : {}),
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              const status = res.statusCode ?? 500;
              if (status >= 200 && status < 300) {
                resolve();
                return;
              }
              reject(new AppError(
                `Remote project owner "${node.name || node.id}" rejected avatar update (HTTP ${status})`,
                {
                  code: 'REMOTE_AVATAR_SYNC_FAILED',
                  statusCode: status >= 400 && status < 500 ? status : 502,
                },
              ));
            });
            res.on('error', (err) => reject(err));
          },
        );
        req.on('timeout', () => {
          req.destroy();
          reject(new AppError(`Remote project owner "${node.name || node.id}" timed out updating avatar`, {
            code: 'REMOTE_AVATAR_SYNC_TIMEOUT',
            statusCode: 504,
          }));
        });
        req.on('error', (err) => {
          reject(new AppError(
            `Failed to reach remote project owner "${node.name || node.id}": ${err.message}`,
            {
              code: 'REMOTE_AVATAR_SYNC_FAILED',
              statusCode: 502,
            },
          ));
        });
        req.write(payload);
        req.end();
      }));

      await proxyFn(remoteOwnerNode, resolvedChannelId, avatar);
    }

    repository.updateChannelAvatar(resolvedChannelId, avatar);

    if (!isMainGroup && projectRef && isSelfNodeId(projectRef.projectNodeId) && tasksService?.updateTask) {
      try {
        const existingTask = await tasksService.readTask(projectRef.projectId);
        if (existingTask && (existingTask.avatar ?? null) !== avatar) {
          await tasksService.updateTask(projectRef.projectId, { avatar });
        }
      } catch (error) {
        console.warn(
          `[WARN] Failed to mirror project channel avatar to task "${projectRef.projectId}":`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    const lookup = buildAgentAvatarLookup();
    const rawSummary = repository.getChannelSummary(resolvedChannelId, USER_READER_ID)!;
    const summary = hydrateChannelParticipantAvatars(rawSummary, lookup);
    broadcastWsFrame({
      type: 'group_chat.channel',
      channel: summary,
      totalUnreadCount: getUserUnreadCount(),
    });
    const latestUpdated = repository.getChannelById(resolvedChannelId);
    if (latestUpdated && !remoteOwnerNode) {
      emitChannelUpserted(latestUpdated, { origin: 'local' });
    }
    return { channel: summary };
  };

  const syncAgentAvatarInChannels = (input: {
    agentId: string;
    agentNodeId?: string;
    sessionId?: string | null;
    avatarPokemonId: number | null;
    name?: string;
    role?: string | null;
    status?: string;
    emitChannelSync?: boolean;
  }): GroupChannelSummary[] => {
    const agentId = input.agentId.trim();
    if (!agentId) return [];
    const targetNodeId = input.agentNodeId?.trim() || getNodeId();
    const targetSessionLower = input.sessionId?.trim().toLowerCase() || '';
    const archivedIndex = loadArchivedAgentIndex();
    const isArchivedAgent =
      input.status?.trim().toLowerCase() === 'archived'
      || isParticipantArchived(
        { kind: 'task', nodeId: targetNodeId, agentId, sessionId: input.sessionId ?? null },
        archivedIndex,
      );
    if (normalizeAvatarLookupNodeId(targetNodeId) !== LOCAL_NODE_ID) {
      upsertRemoteAgentAvatarCacheRecord(targetNodeId, {
        id: agentId,
        name: input.name?.trim() || null,
        sessionId: input.sessionId?.trim() || null,
        avatarPokemonId: input.avatarPokemonId,
      });
    }
    const resolvedRole =
      input.role?.trim()
      || resolveAgentMeta(
        { nodeId: targetNodeId, agentId, sessionId: input.sessionId ?? null },
        buildAgentAvatarLookup(),
      )?.role
      || null;
    const isFridayAgent = isCoordinatorAgentId(agentId, {
      role: resolvedRole,
      nodeId: targetNodeId,
    });
    const updatedSummaries: GroupChannelSummary[] = [];

    const matchesTargetParticipant = (participant: GroupChannelParticipant): boolean => {
      if (participant.kind === 'user') return false;
      if (participant.nodeId !== targetNodeId && !(targetNodeId === LOCAL_NODE_ID && participant.nodeId === 'local')) {
        return false;
      }
      const matchesByAgentId = participant.agentId === agentId;
      const matchesBySession = Boolean(
        targetSessionLower && participant.sessionId?.trim().toLowerCase() === targetSessionLower,
      );
      const matchesByTaskId = !participant.agentId && !participant.sessionId && (
        participant.taskId === agentId || (isFridayAgent && participant.taskId === OWNER_TASK_ID)
      );
      return matchesByAgentId || matchesBySession || matchesByTaskId;
    };

    const allChannels = repository.listChannels();
    for (const channel of allChannels) {
      const isActiveProjectChannel =
        isProjectGroupChannelId(channel.id) && channel.projectStatus !== 'archived';
      let modified = false;
      let nextParticipants: GroupChannelParticipant[];

      if (isArchivedAgent && isActiveProjectChannel) {
        nextParticipants = channel.participants.filter((participant) => {
          if (matchesTargetParticipant(participant)) {
            modified = true;
            return false;
          }
          return true;
        });
      } else {
        nextParticipants = channel.participants.map((participant) => {
          if (!matchesTargetParticipant(participant)) {
            return participant;
          }
          const nextLabel = input.name?.trim()
            ? input.name.trim()
            : participant.label;
          const nextSessionLabel = input.name?.trim() && participant.sessionLabel !== undefined
            ? input.name.trim()
            : participant.sessionLabel;
          const nextAvatar = input.avatarPokemonId !== undefined
            ? input.avatarPokemonId
            : participant.avatarPokemonId;
          if (
            participant.avatarPokemonId === nextAvatar
            && participant.label === nextLabel
            && participant.sessionLabel === nextSessionLabel
          ) {
            return participant;
          }
          modified = true;
          return {
            ...participant,
            avatarPokemonId: nextAvatar,
            label: nextLabel,
            ...(nextSessionLabel !== undefined ? { sessionLabel: nextSessionLabel } : {}),
          };
        });
      }

      if (!modified) continue;
      const upserted = repository.upsertChannel({
        id: channel.id,
        kind: channel.kind,
        title: channel.title,
        avatar: channel.avatar ?? null,
        participants: nextParticipants,
      });
      const summary = repository.getChannelSummary(channel.id, USER_READER_ID);
      if (summary) {
        updatedSummaries.push(summary);
        broadcastWsFrame({
          type: 'group_chat.channel',
          channel: summary,
          totalUnreadCount: getUserUnreadCount(),
        });
      }
      if (isActiveProjectChannel && input.emitChannelSync !== false) {
        emitChannelUpserted(upserted.channel, { origin: 'local' });
      }
    }

    return updatedSummaries;
  };

  /** Binds a newly launched `sessionId` onto matching local `agentId` participant(s) across project group channels and broadcasts updates. */
  const bindAgentSessionInProjectChannels = (input: {
    agentId: string;
    sessionId: string;
    agentNodeId?: string;
    taskId?: string;
    name?: string | null;
  }): GroupChannelSummary[] => {
    const agentId = input.agentId.trim();
    const sessionId = input.sessionId.trim();
    if (!agentId || !sessionId) return [];
    const targetNodeId = input.agentNodeId?.trim() || getNodeId();
    const updatedSummaries: GroupChannelSummary[] = [];
    const lookup = buildAgentAvatarLookup();

    for (const channel of repository.listChannels()) {
      const isProject = isProjectGroupChannelId(channel.id);
      const isDm = channel.kind === 'dm';
      if (!isProject && !isDm) continue;
      let modified = false;
      const nextParticipants = channel.participants.map((participant) => {
        if (participant.kind === 'user') return participant;
        if (participant.agentId?.trim() !== agentId) return participant;
        const sameNode =
          participant.nodeId === targetNodeId
          || (targetNodeId === LOCAL_NODE_ID && participant.nodeId === 'local');
        if (!sameNode) return participant;
        const resolvedTaskId = participant.taskId?.trim() || input.taskId?.trim() || '';
        // Preserve participant.key (and kind for agent-keyed DMs) so canonical dm:agent:* identity stays stable.
        const isAgentKeyedDm = isDm && participant.key.startsWith('agent:');
        const nextKey = isProject && resolvedTaskId
          ? buildSessionParticipantKey(participant.nodeId, resolvedTaskId, sessionId)
          : participant.key;
        const nextKind = isAgentKeyedDm ? participant.kind : ('session' as const);
        const nextLabel = input.name?.trim() || participant.label;
        if (
          participant.kind === nextKind
          && participant.sessionId === sessionId
          && participant.key === nextKey
          && participant.label === nextLabel
        ) {
          return participant;
        }
        modified = true;
        return {
          ...participant,
          key: nextKey,
          kind: nextKind,
          sessionId,
          sessionLabel: nextLabel,
          label: nextLabel,
        };
      });

      if (!modified) continue;
      const upserted = repository.upsertChannel({
        id: channel.id,
        kind: channel.kind,
        title: channel.title,
        avatar: channel.avatar ?? null,
        participants: nextParticipants,
      });
      const rawSummary = repository.getChannelSummary(channel.id, USER_READER_ID);
      if (rawSummary) {
        const summary = hydrateChannelParticipantAvatars(rawSummary, lookup);
        updatedSummaries.push(summary);
        broadcastWsFrame({
          type: 'group_chat.channel',
          channel: summary,
          totalUnreadCount: getUserUnreadCount(),
        });
      }
      if (isProject) {
        emitChannelUpserted(upserted.channel, { origin: 'local' });
      }
    }

    return updatedSummaries;
  };

  const listChannels = (): { channels: GroupChannelSummary[]; totalUnreadCount: number } => {
    const lookup = buildAgentAvatarLookup();
    const archivedIndex = loadArchivedAgentIndex();
    let projectMembersByProject: Map<string, ProjectMemberRecord[]> | undefined;
    if (typeof agentsRepository.listProjectMembersByNode === 'function') {
      try {
        projectMembersByProject = agentsRepository.listProjectMembersByNode({
          projectNodeId: LOCAL_NODE_ID,
          includeUnbound: true,
        });
      } catch {
        projectMembersByProject = undefined;
      }
    }
    const rawSummaries = repository.listChannelsWithSummaries(USER_READER_ID);
    const archivedProjectChannelIds = rawSummaries
      .filter((ch) => isProjectGroupChannelId(ch.id) && ch.projectStatus === 'archived')
      .map((ch) => ch.id);
    const historicalSendersByChannel =
      archivedProjectChannelIds.length > 0 && typeof repository.listHistoricalSendersByChannelIds === 'function'
        ? repository.listHistoricalSendersByChannelIds(archivedProjectChannelIds)
        : undefined;
    const channels = rawSummaries
      .map((channel) => {
        const liveResolved = resolveLiveProjectChannel(channel, {
          avatarLookup: lookup,
          archivedIndex,
          projectMembersByProject,
          historicalSendersByChannel,
        });
        if (
          isProjectGroupChannelId(liveResolved.id)
          && liveResolved.projectStatus !== 'archived'
          && liveResolved.participants.length !== channel.participants.length
          && (!projectMembersByProject?.get(resolveProjectChannelRef(liveResolved)?.projectId ?? '')?.length)
        ) {
          repository.upsertChannel({
            id: liveResolved.id,
            kind: liveResolved.kind,
            title: liveResolved.title,
            avatar: liveResolved.avatar ?? null,
            participants: liveResolved.participants,
          });
        }
        return hydrateChannelParticipantAvatars(liveResolved, lookup);
      });
    const totalUnreadCount = channels.reduce(
      (sum, ch) => (ch.projectStatus === 'archived' ? sum : sum + ch.unreadCount),
      0,
    );
    return { channels, totalUnreadCount };
  };

  const finalizeCreatedMessage = (
    message: GroupMessageRecord,
    deduplicated: boolean,
    meta: GroupMessageOriginMeta = { origin: 'local' },
  ): {
    channelId: string;
    channel: GroupChannelSummary;
    message: GroupMessageRecord;
    deduplicated: boolean;
    unreadCount: number;
    channelUnreadCount: number;
    totalUnreadCount: number;
    notification: GroupNotificationEvent | null;
  } => {
    const channelId = message.channelId || MAIN_GROUP_CHANNEL_ID;
    if (deduplicated) {
      const channelSummary = repository.getChannelSummary(channelId, USER_READER_ID)
        ?? repository.getChannelSummary(MAIN_GROUP_CHANNEL_ID, USER_READER_ID)!;
      const totalUnreadCount = getUserUnreadCount();
      return {
        channelId,
        channel: channelSummary,
        message,
        deduplicated: true,
        unreadCount: totalUnreadCount,
        channelUnreadCount: channelSummary.unreadCount,
        totalUnreadCount,
        notification: null,
      };
    }

    // Advance the human operator's read cursor symmetrically when the user actively sends a
    // real-time message (whether from this machine or synced live from a paired peer), while
    // skipping reconnect replays so historical unread state is preserved.
    if (message.senderType === 'user' && !meta.isReplay) {
      repository.setCursor(USER_READER_ID, message.id, channelId);
    }

    const avatarLookup = buildAgentAvatarLookup();
    const archivedIndex = loadArchivedAgentIndex();
    const hydratedMessage = hydrateMessageAvatar(message, avatarLookup);
    const rawChannelSummary = repository.getChannelSummary(channelId, USER_READER_ID)
      ?? repository.getChannelSummary(MAIN_GROUP_CHANNEL_ID, USER_READER_ID)!;
    const liveChannelSummary = resolveLiveProjectChannel(rawChannelSummary, {
      avatarLookup,
      archivedIndex,
    });
    const channelSummary = hydrateChannelParticipantAvatars(liveChannelSummary, avatarLookup);
    const totalUnreadCount = getUserUnreadCount();
    const channelUnreadCount = channelSummary.unreadCount;

    broadcastWsFrame({
      type: 'group_chat.message',
      channelId,
      channel: channelSummary,
      message: hydratedMessage,
      unreadCount: totalUnreadCount,
      channelUnreadCount,
      totalUnreadCount,
    });

    // Symmetric notifications: both upstream and downstream real-time remote messages notify
    // identically; only reconnect replays (`isReplay: true`) and deduplicated echoes are muted.
    const notification = meta.isReplay
      ? null
      : dispatchNotificationIfNeeded(hydratedMessage);

    const resolvedChannel = meta.channel ?? repository.getChannelById(channelId) ?? undefined;
    const enrichedMeta: GroupMessageOriginMeta = {
      ...meta,
      ...(resolvedChannel ? { channel: resolvedChannel } : {}),
    };

    for (const listener of [...messageCreatedListeners]) {
      try {
        listener(hydratedMessage, enrichedMeta);
      } catch (error) {
        console.warn(
          '[WARN] GroupChat messageCreated listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    return {
      channelId,
      channel: channelSummary,
      message: hydratedMessage,
      deduplicated: false,
      unreadCount: totalUnreadCount,
      channelUnreadCount,
      totalUnreadCount,
      notification,
    };
  };

  const normalizeUpstreamDmChannel = (
    rawChannel: GroupChannelRecord,
    sourceNodeId: string,
    sourceNodeName: string,
  ): GroupChannelRecord => {
    if (rawChannel.kind !== 'dm') {
      return rawChannel;
    }
    // If the remote Node already uses its Hub-assigned nodeId in this DM channel,
    // `local` inside `participants` already denotes Hub itself — keep verbatim!
    if (rawChannel.participants.some((p) => p.nodeId === sourceNodeId)) {
      return rawChannel;
    }
    const rewrittenParticipants = rawChannel.participants.map((p) => {
      if (p.kind === 'user') return p;
      if (p.nodeId === LOCAL_NODE_ID && (p.taskId || p.agentId)) {
        // Remote node's own `local` participant becomes `sourceNodeId` in Hub's canonical namespace,
        // preserving `session:` / `agent:` / `task:` participant keys uniformly.
        return rewriteParticipantForNode(p, sourceNodeId, p.nodeName || sourceNodeName);
      }
      if (p.nodeId === 'hub' && (p.taskId || p.agentId)) {
        // Remote node addressing `hub` refers to Hub's own `local`.
        return rewriteParticipantForNode(p, LOCAL_NODE_ID, getNodeName());
      }
      return p;
    });

    if (rewrittenParticipants.length === 2 && rewrittenParticipants[0].key !== rewrittenParticipants[1].key) {
      const canonicalId = resolveExistingOrCanonicalDmChannelId(
        rewrittenParticipants[0].key,
        rewrittenParticipants[1].key,
      );
      return {
        ...rawChannel,
        id: canonicalId,
        title: formatDmChannelTitle(rewrittenParticipants),
        participants: rewrittenParticipants,
      };
    }
    return rawChannel;
  };

  const rewriteParticipantForNode = (
    p: GroupChannelParticipant,
    nextNodeId: string,
    nextNodeName?: string,
  ): GroupChannelParticipant => {
    if (p.kind === 'user') return p;
    const isOwnerNode =
      p.kind === 'owner'
      || p.taskId === OWNER_TASK_ID
      || isCoordinatorAgentId(p.agentId, { nodeId: nextNodeId });
    const nextKind: GroupChannelParticipantKind =
      p.kind === 'session' && p.sessionId
        ? 'session'
        : isOwnerNode
          ? 'owner'
          : 'task';
    let nextKey = p.key;
    if (p.key.startsWith('agent:') && p.agentId?.trim()) {
      nextKey = buildAgentParticipantKey(nextNodeId, p.agentId.trim());
    } else if (nextKind === 'session' && p.taskId && p.sessionId) {
      nextKey = buildSessionParticipantKey(nextNodeId, p.taskId, p.sessionId);
    } else if (p.agentId?.trim()) {
      nextKey = buildAgentParticipantKey(nextNodeId, p.agentId.trim());
    } else if (p.taskId) {
      nextKey = buildTaskParticipantKey(nextNodeId, p.taskId);
    }
    return {
      ...p,
      key: nextKey,
      kind: nextKind,
      nodeId: nextNodeId,
      ...(nextNodeName ? { nodeName: nextNodeName } : {}),
    };
  };

  const resolveLegacyUpstreamLocalMergeTarget = (
    taskId: string,
    sourceNodeId: string,
    rawChannel?: GroupChannelRecord,
  ): GroupChannelRecord | null => {
    const existingLocal = repository.findProjectChannel(LOCAL_NODE_ID, taskId);
    if (!existingLocal) return null;
    if (repository.findProjectChannel(sourceNodeId, taskId)) return null;

    const hubChannelHasSourceNodeMember = existingLocal.participants.some(
      (p) => p.kind !== 'user' && p.nodeId === sourceNodeId,
    );
    if (hubChannelHasSourceNodeMember) return existingLocal;

    if (rawChannel) {
      const hasHubEchoFingerprint = rawChannel.participants.some(
        (p) => p.kind !== 'user' && (p.nodeId === sourceNodeId || p.nodeId === 'hub'),
      );
      if (hasHubEchoFingerprint) return existingLocal;
    }

    return null;
  };

  const normalizeUpstreamProjectChannel = (
    rawChannel: GroupChannelRecord,
    sourceNodeId: string,
    sourceNodeName: string,
  ): GroupChannelRecord => {
    const legacyParsed = parseProjectChannelId(rawChannel.id);
    const ref = resolveProjectChannelRef(rawChannel);
    if (!legacyParsed && !ref) return rawChannel;

    let canonicalId = rawChannel.id;
    let nextProjectNodeId: string | null | undefined = ref?.projectNodeId ?? rawChannel.projectNodeId;
    const nextProjectId: string | null | undefined = ref?.projectId ?? rawChannel.projectId;

    if (legacyParsed) {
      // Legacy three-segment `project:<nodeId>:<taskId>` compatibility path.
      if (legacyParsed.nodeId === LOCAL_NODE_ID) {
        const mergedLocal = resolveLegacyUpstreamLocalMergeTarget(legacyParsed.taskId, sourceNodeId, rawChannel);
        if (mergedLocal) {
          canonicalId = mergedLocal.id;
          nextProjectNodeId = LOCAL_NODE_ID;
        } else {
          canonicalId = buildProjectChannelId(sourceNodeId, legacyParsed.taskId);
          nextProjectNodeId = sourceNodeId;
        }
      } else if (legacyParsed.nodeId === 'hub') {
        const existingLocal = repository.findProjectChannel(LOCAL_NODE_ID, legacyParsed.taskId);
        canonicalId = existingLocal?.id ?? buildProjectChannelId(LOCAL_NODE_ID, legacyParsed.taskId);
        nextProjectNodeId = LOCAL_NODE_ID;
      }
    } else if (ref) {
      // Global immutable `project:<uuid>`: NEVER rewrite `channel.id`; normalize `projectNodeId` metadata only.
      if (ref.projectNodeId === LOCAL_NODE_ID) {
        nextProjectNodeId = sourceNodeId;
      } else if (ref.projectNodeId === 'hub') {
        nextProjectNodeId = LOCAL_NODE_ID;
      }
    }

    const rewrittenParticipants = rawChannel.participants.map((p) => {
      if (p.kind === 'user') return p;
      if (p.nodeId === LOCAL_NODE_ID) {
        return rewriteParticipantForNode(p, sourceNodeId, p.nodeName || sourceNodeName);
      }
      if (p.nodeId === 'hub') {
        return rewriteParticipantForNode(p, LOCAL_NODE_ID, getNodeName());
      }
      return p;
    });

    return {
      ...rawChannel,
      id: canonicalId,
      ...(nextProjectNodeId !== undefined ? { projectNodeId: nextProjectNodeId } : {}),
      ...(nextProjectId !== undefined ? { projectId: nextProjectId } : {}),
      participants: rewrittenParticipants,
    };
  };

  const normalizeDownstreamProjectChannel = (
    rawChannel: GroupChannelRecord,
    selfAssignedNodeId: string,
  ): {
    channel: GroupChannelRecord;
    matchedLocalOwnedProject: boolean;
    normalizedParticipantsToLocal: boolean;
  } => {
    const legacyParsed = parseProjectChannelId(rawChannel.id);
    const ref = resolveProjectChannelRef(rawChannel);
    if (!legacyParsed && !ref) {
      return {
        channel: rawChannel,
        matchedLocalOwnedProject: false,
        normalizedParticipantsToLocal: false,
      };
    }

    const effectiveNodeId = ref?.projectNodeId ?? legacyParsed?.nodeId ?? '';
    const isSelfOwnedOnHub = Boolean(selfAssignedNodeId && effectiveNodeId === selfAssignedNodeId);
    const isHubOwnedProject = effectiveNodeId === LOCAL_NODE_ID;
    const hasSelfParticipant = Boolean(
      selfAssignedNodeId && rawChannel.participants.some((p) => p.kind !== 'user' && p.nodeId === selfAssignedNodeId),
    );
    if (!isSelfOwnedOnHub && !isHubOwnedProject && !hasSelfParticipant) {
      return {
        channel: rawChannel,
        matchedLocalOwnedProject: false,
        normalizedParticipantsToLocal: false,
      };
    }

    // Global immutable `project:<uuid>`: NEVER rewrite `channel.id`; only legacy three-segment IDs are remapped.
    let nextChannelId = rawChannel.id;
    if (legacyParsed) {
      if (isSelfOwnedOnHub) {
        const existingLocal = repository.findProjectChannel(LOCAL_NODE_ID, legacyParsed.taskId);
        nextChannelId = existingLocal?.id ?? buildProjectChannelId(LOCAL_NODE_ID, legacyParsed.taskId);
      } else if (isHubOwnedProject) {
        nextChannelId = buildProjectChannelId('hub', legacyParsed.taskId);
      }
    }

    const nextProjectNodeId = isSelfOwnedOnHub
      ? LOCAL_NODE_ID
      : isHubOwnedProject
        ? 'hub'
        : (ref?.projectNodeId ?? rawChannel.projectNodeId ?? null);
    const nextProjectId = ref?.projectId ?? rawChannel.projectId ?? null;

    const rewrittenParticipants = rawChannel.participants.map((p) => {
      if (p.kind === 'user') return p;
      if (selfAssignedNodeId && p.nodeId === selfAssignedNodeId) {
        return rewriteParticipantForNode(p, LOCAL_NODE_ID, getNodeName());
      }
      if (p.nodeId === LOCAL_NODE_ID) {
        return rewriteParticipantForNode(p, 'hub', p.nodeName || 'Hub');
      }
      return p;
    });

    return {
      channel: {
        ...rawChannel,
        id: nextChannelId,
        ...(nextProjectNodeId !== null ? { projectNodeId: nextProjectNodeId } : {}),
        ...(nextProjectId !== null ? { projectId: nextProjectId } : {}),
        participants: rewrittenParticipants,
      },
      matchedLocalOwnedProject: isSelfOwnedOnHub,
      normalizedParticipantsToLocal: true,
    };
  };

  const ingestRemoteChannel = (
    input: IngestRemoteGroupChannelInput,
  ): { channel: GroupChannelSummary; created: boolean } | null => {
    const incoming = input.channel;
    if (incoming.id === MAIN_GROUP_CHANNEL_ID) {
      repository.ensureDefaultGroupChannel();
      const previous = repository.getChannelById(MAIN_GROUP_CHANNEL_ID);
      const nextAvatar = incoming.avatar !== undefined ? (normalizeProjectAvatar(incoming.avatar) ?? null) : undefined;
      if (nextAvatar === undefined || (previous?.avatar ?? null) === nextAvatar) {
        const avatarLookup = buildAgentAvatarLookup();
        const summary = hydrateChannelParticipantAvatars(
          repository.getChannelSummary(MAIN_GROUP_CHANNEL_ID, USER_READER_ID)!,
          avatarLookup,
        );
        return { channel: summary, created: false };
      }
      repository.updateChannelAvatar(MAIN_GROUP_CHANNEL_ID, nextAvatar);
      const avatarLookup = buildAgentAvatarLookup();
      const summary = hydrateChannelParticipantAvatars(
        repository.getChannelSummary(MAIN_GROUP_CHANNEL_ID, USER_READER_ID)!,
        avatarLookup,
      );
      broadcastWsFrame({
        type: 'group_chat.channel',
        channel: summary,
        totalUnreadCount: getUserUnreadCount(),
      });
      const updated = repository.getChannelById(MAIN_GROUP_CHANNEL_ID);
      if (updated) {
        emitChannelUpserted(updated, {
          origin: input.direction,
          sourceNodeId: input.sourceNodeId,
        });
      }
      return { channel: summary, created: false };
    }
    const isProject = isProjectGroupChannelId(incoming.id);
    if (!isProject && incoming.kind !== 'dm') {
      return null;
    }

    const isUpstream = input.direction === 'upstream';
    const resolvedNodeId = isUpstream
      ? (input.sourceNodeId.trim() || 'remote')
      : (input.sourceNodeId.trim() || 'hub');
    const resolvedNodeName = input.sourceNodeName?.trim() || resolvedNodeId;

    const normalizedChannel = input.perspectiveNormalizedToLocal
      ? incoming
      : isUpstream
        ? (isProject
            ? normalizeUpstreamProjectChannel(incoming, resolvedNodeId, resolvedNodeName)
            : normalizeUpstreamDmChannel(incoming, resolvedNodeId, resolvedNodeName))
        : (isProject
            ? normalizeDownstreamProjectChannel(incoming, assignedNodeIdOnHub?.trim() || '').channel
            : incoming);

    if (isProject) {
      for (const participant of normalizedChannel.participants) {
        if (participant.kind !== 'user' && participant.nodeId && participant.nodeId !== LOCAL_NODE_ID) {
          recordChannelParticipantAvatarsIntoCache(participant.nodeId, [participant]);
        }
      }
    } else if (isUpstream) {
      recordChannelParticipantAvatarsIntoCache(resolvedNodeId, normalizedChannel.participants);
    }

    const previous = repository.getChannelById(normalizedChannel.id);
    if (input.onlyIfExists && !previous) {
      return null;
    }
    const normalizedRefForLocalGuard = isProject
      ? resolveProjectChannelRef(normalizedChannel)
      : null;
    if (previous && normalizedRefForLocalGuard?.projectNodeId === LOCAL_NODE_ID) {
      const avatarLookup = buildAgentAvatarLookup();
      const archivedIndex = loadArchivedAgentIndex();
      const summary = hydrateChannelParticipantAvatars(
        resolveLiveProjectChannel(repository.getChannelSummary(previous.id, USER_READER_ID)!, {
          avatarLookup,
          archivedIndex,
        }),
        avatarLookup,
      );
      return { channel: summary, created: false };
    }
    const prevKeySig = (previous?.participants ?? [])
      .map((p) => `${p.key}:${p.memberRole ?? ''}:${p.avatarPokemonId ?? ''}:${p.label ?? ''}:${p.sessionId ?? ''}`)
      .join('|');
    const upserted = repository.upsertChannel({
      id: normalizedChannel.id,
      kind: normalizedChannel.kind,
      title: normalizedChannel.title,
      ...(normalizedChannel.avatar !== undefined ? { avatar: normalizedChannel.avatar } : {}),
      ...(normalizedChannel.projectNodeId !== undefined ? { projectNodeId: normalizedChannel.projectNodeId } : {}),
      ...(normalizedChannel.projectId !== undefined ? { projectId: normalizedChannel.projectId } : {}),
      ...(normalizedChannel.projectStatus !== undefined ? { projectStatus: normalizedChannel.projectStatus } : {}),
      participants: normalizedChannel.participants,
      createdAt: normalizedChannel.createdAt,
      updatedAt: normalizedChannel.updatedAt,
    });
    const nextKeySig = upserted.channel.participants
      .map((p) => `${p.key}:${p.memberRole ?? ''}:${p.avatarPokemonId ?? ''}:${p.label ?? ''}:${p.sessionId ?? ''}`)
      .join('|');
    const changed =
      upserted.created
      || previous?.title !== upserted.channel.title
      || (previous?.avatar ?? null) !== (upserted.channel.avatar ?? null)
      || (previous?.projectStatus ?? null) !== (upserted.channel.projectStatus ?? null)
      || prevKeySig !== nextKeySig;

    const avatarLookup = buildAgentAvatarLookup();
    const archivedIndex = loadArchivedAgentIndex();
    const summary = hydrateChannelParticipantAvatars(
      repository.getChannelSummary(upserted.channel.id, USER_READER_ID)!,
      avatarLookup,
    );
    if (changed) {
      broadcastWsFrame({
        type: 'group_chat.channel',
        channel: summary,
        totalUnreadCount: getUserUnreadCount(),
      });
      emitChannelUpserted(upserted.channel, {
        origin: input.direction,
        sourceNodeId: input.sourceNodeId,
      });
    }
    return { channel: summary, created: upserted.created };
  };

  const ingestRemoteMessage = (input: IngestRemoteGroupMessageInput) => {
    const incoming = input.message;
    const isUpstream = input.direction === 'upstream';
    const resolvedNodeId = isUpstream
      ? (input.perspectiveNormalizedToLocal
          ? (incoming.nodeId && incoming.nodeId !== LOCAL_NODE_ID
              ? incoming.nodeId
              : (input.sourceNodeId.trim() || 'remote'))
          : (input.sourceNodeId.trim() || incoming.nodeId || 'remote'))
      : (incoming.nodeId && incoming.nodeId !== LOCAL_NODE_ID
          ? incoming.nodeId
          : (input.sourceNodeId?.trim() || 'hub'));
    const resolvedNodeName = incoming.nodeName?.trim()
      || input.sourceNodeName?.trim()
      || resolvedNodeId;

    let channelId = incoming.channelId?.trim() || MAIN_GROUP_CHANNEL_ID;
    let storedChannel: GroupChannelRecord | undefined;
    let effectiveTargetNodeId = input.targetNodeId;
    const selfAssignedNodeId = !isUpstream
      ? (input.targetNodeId?.trim() || assignedNodeIdOnHub?.trim() || '')
      : '';

    if (input.channel && (input.channel.kind === 'dm' || isProjectGroupChannelId(input.channel.id))) {
      if (input.perspectiveNormalizedToLocal) {
        const normalizedChannel = input.channel;
        for (const participant of normalizedChannel.participants) {
          if (participant.kind !== 'user' && participant.nodeId && participant.nodeId !== LOCAL_NODE_ID) {
            recordChannelParticipantAvatarsIntoCache(participant.nodeId, [participant]);
          }
        }
        channelId = normalizedChannel.id;
        const isProjectChannel = isProjectGroupChannelId(normalizedChannel.id);
        const normalizedRef = isProjectChannel ? resolveProjectChannelRef(normalizedChannel) : null;
        const isLocalOwnedProject = normalizedRef?.projectNodeId === LOCAL_NODE_ID;
        if (
          !isUpstream
          && (isLocalOwnedProject
            || normalizedChannel.participants.some((p) => p.kind !== 'user' && p.nodeId === LOCAL_NODE_ID))
        ) {
          effectiveTargetNodeId = LOCAL_NODE_ID;
        }
        const existingLocal = isLocalOwnedProject ? repository.getChannelById(normalizedChannel.id) : null;
        if (existingLocal) {
          storedChannel = existingLocal;
        } else {
          const upserted = repository.upsertChannel({
            id: normalizedChannel.id,
            kind: normalizedChannel.kind,
            title: normalizedChannel.title,
            ...(normalizedChannel.avatar !== undefined ? { avatar: normalizedChannel.avatar } : {}),
            ...(normalizedChannel.projectNodeId !== undefined ? { projectNodeId: normalizedChannel.projectNodeId } : {}),
            ...(normalizedChannel.projectId !== undefined ? { projectId: normalizedChannel.projectId } : {}),
            ...(normalizedChannel.projectStatus !== undefined ? { projectStatus: normalizedChannel.projectStatus } : {}),
            participants: normalizedChannel.participants,
            createdAt: normalizedChannel.createdAt,
            updatedAt: normalizedChannel.updatedAt,
          });
          storedChannel = upserted.channel;
        }
      } else if (isUpstream) {
        const normalizedChannel = isProjectGroupChannelId(input.channel.id)
          ? normalizeUpstreamProjectChannel(input.channel, resolvedNodeId, resolvedNodeName)
          : normalizeUpstreamDmChannel(input.channel, resolvedNodeId, resolvedNodeName);
        if (isProjectGroupChannelId(normalizedChannel.id)) {
          recordChannelParticipantAvatarsIntoCache(resolvedNodeId, normalizedChannel.participants);
        }
        channelId = normalizedChannel.id;
        const normalizedRef = isProjectGroupChannelId(normalizedChannel.id)
          ? resolveProjectChannelRef(normalizedChannel)
          : null;
        const existingHubLocalProject = normalizedRef?.projectNodeId === LOCAL_NODE_ID
          ? repository.getChannelById(normalizedChannel.id)
          : null;
        if (existingHubLocalProject) {
          storedChannel = existingHubLocalProject;
        } else {
          const upserted = repository.upsertChannel({
            id: normalizedChannel.id,
            kind: normalizedChannel.kind,
            title: normalizedChannel.title,
            ...(normalizedChannel.avatar !== undefined ? { avatar: normalizedChannel.avatar } : {}),
            ...(normalizedChannel.projectNodeId !== undefined ? { projectNodeId: normalizedChannel.projectNodeId } : {}),
            ...(normalizedChannel.projectId !== undefined ? { projectId: normalizedChannel.projectId } : {}),
            ...(normalizedChannel.projectStatus !== undefined ? { projectStatus: normalizedChannel.projectStatus } : {}),
            participants: normalizedChannel.participants,
            createdAt: normalizedChannel.createdAt,
            updatedAt: normalizedChannel.updatedAt,
          });
          storedChannel = upserted.channel;
        }
      } else if (isProjectGroupChannelId(input.channel.id)) {
        const {
          channel: normalizedChannel,
          matchedLocalOwnedProject,
          normalizedParticipantsToLocal,
        } = normalizeDownstreamProjectChannel(input.channel, selfAssignedNodeId);
        channelId = normalizedChannel.id;
        if (normalizedParticipantsToLocal) {
          effectiveTargetNodeId = LOCAL_NODE_ID;
        }
        if (matchedLocalOwnedProject) {
          // Preserve this Node's fresher local participants if the project group already exists locally.
          const existingLocal = repository.getChannelById(normalizedChannel.id);
          if (existingLocal) {
            storedChannel = existingLocal;
          } else {
            const upserted = repository.upsertChannel({
              id: normalizedChannel.id,
              kind: normalizedChannel.kind,
              title: normalizedChannel.title,
              ...(normalizedChannel.avatar !== undefined ? { avatar: normalizedChannel.avatar } : {}),
              ...(normalizedChannel.projectNodeId !== undefined ? { projectNodeId: normalizedChannel.projectNodeId } : {}),
              ...(normalizedChannel.projectId !== undefined ? { projectId: normalizedChannel.projectId } : {}),
              ...(normalizedChannel.projectStatus !== undefined ? { projectStatus: normalizedChannel.projectStatus } : {}),
              participants: normalizedChannel.participants,
              createdAt: normalizedChannel.createdAt,
              updatedAt: normalizedChannel.updatedAt,
            });
            storedChannel = upserted.channel;
          }
        } else {
          const upserted = repository.upsertChannel({
            id: normalizedChannel.id,
            kind: normalizedChannel.kind,
            title: normalizedChannel.title,
            ...(normalizedChannel.avatar !== undefined ? { avatar: normalizedChannel.avatar } : {}),
            ...(normalizedChannel.projectNodeId !== undefined ? { projectNodeId: normalizedChannel.projectNodeId } : {}),
            ...(normalizedChannel.projectId !== undefined ? { projectId: normalizedChannel.projectId } : {}),
            ...(normalizedChannel.projectStatus !== undefined ? { projectStatus: normalizedChannel.projectStatus } : {}),
            participants: normalizedChannel.participants,
            createdAt: normalizedChannel.createdAt,
            updatedAt: normalizedChannel.updatedAt,
          });
          storedChannel = upserted.channel;
        }
      } else {
        channelId = input.channel.id;
        const upserted = repository.upsertChannel({
          id: input.channel.id,
          kind: input.channel.kind,
          title: input.channel.title,
          participants: input.channel.participants,
          createdAt: input.channel.createdAt,
          updatedAt: input.channel.updatedAt,
        });
        storedChannel = upserted.channel;
      }
    } else if (isProjectGroupChannelId(channelId)) {
      const parsedProj = parseProjectChannelId(channelId);
      if (parsedProj) {
        if (isUpstream && parsedProj.nodeId === LOCAL_NODE_ID) {
          const mergedLocal = resolveLegacyUpstreamLocalMergeTarget(parsedProj.taskId, resolvedNodeId);
          channelId = mergedLocal?.id ?? buildProjectChannelId(resolvedNodeId, parsedProj.taskId);
        } else if (isUpstream && parsedProj.nodeId === 'hub') {
          const existingLocal = repository.findProjectChannel(LOCAL_NODE_ID, parsedProj.taskId);
          channelId = existingLocal?.id ?? buildProjectChannelId(LOCAL_NODE_ID, parsedProj.taskId);
        } else if (!isUpstream && selfAssignedNodeId && parsedProj.nodeId === selfAssignedNodeId) {
          const existingLocal = repository.findProjectChannel(LOCAL_NODE_ID, parsedProj.taskId);
          channelId = existingLocal?.id ?? buildProjectChannelId(LOCAL_NODE_ID, parsedProj.taskId);
          effectiveTargetNodeId = LOCAL_NODE_ID;
        } else if (!isUpstream && parsedProj.nodeId === LOCAL_NODE_ID) {
          channelId = buildProjectChannelId('hub', parsedProj.taskId);
          effectiveTargetNodeId = LOCAL_NODE_ID;
        }
        storedChannel = repository.getChannelById(channelId) ?? undefined;
      } else {
        // Global immutable `project:<uuid>`: never rewrite `channelId`.
        storedChannel = repository.getChannelById(channelId) ?? undefined;
        if (
          !isUpstream
          && storedChannel
          && storedChannel.participants.some((p) => p.kind !== 'user' && p.nodeId === LOCAL_NODE_ID)
        ) {
          effectiveTargetNodeId = LOCAL_NODE_ID;
        }
      }
    } else if (channelId !== MAIN_GROUP_CHANNEL_ID && channelId.startsWith('dm:')) {
      const existing = repository.getChannelById(channelId);
      if (existing) {
        storedChannel = existing;
      } else {
        const parsedPair = parseDmChannelId(channelId);
        const avatarLookup = buildAgentAvatarLookup();
    const archivedIndex = loadArchivedAgentIndex();
        const resolveRoleForKey = (nodeId: string, agentId: string) =>
          resolveAgentMeta({ nodeId, agentId }, avatarLookup)?.role;
        const fallbackParticipants: GroupChannelParticipant[] = [];
        for (const key of parsedPair ?? []) {
          const p = parseParticipantKey(key, { resolveAgentRole: resolveRoleForKey });
          if (!p) continue;
          const meta = p.agentId
            ? resolveAgentMeta({ nodeId: p.nodeId, agentId: p.agentId }, avatarLookup)
            : undefined;
          fallbackParticipants.push({
            key,
            kind: p.kind,
            nodeId: p.nodeId,
            ...(p.taskId ? { taskId: p.taskId } : {}),
            ...(p.agentId ? { agentId: p.agentId } : {}),
            ...(p.sessionId ? { sessionId: p.sessionId } : {}),
            label:
              p.kind === 'user'
                ? resolveUserDisplayName()
                : p.kind === 'owner'
                  ? OWNER_DISPLAY_NAME
                  : (meta?.name || p.taskId || p.agentId || key),
          });
        }
        const upserted = repository.upsertChannel({
          id: channelId,
          kind: 'dm',
          title: fallbackParticipants.length > 0 ? formatDmChannelTitle(fallbackParticipants) : channelId,
          participants: fallbackParticipants,
        });
        storedChannel = upserted.channel;
      }
    }

    const {
      attachments: normalizedAttachments,
      artifacts: rewrittenArtifacts,
    } = ingestSyncedAttachmentsToLocalAssets({
      attachments: incoming.attachments,
      artifacts: incoming.artifacts,
      attachmentBlobs: input.attachmentBlobs,
      sourceNodeId: resolvedNodeId,
      assetsDir,
      attachmentsNormalizedToLocal: input.perspectiveNormalizedToLocal,
    });

    let resolvedRemoteAgentId: string | null = incoming.agentId?.trim() || null;
    let resolvedRemoteAvatarPokemonId: number | null = normalizeValidPokemonId(incoming.avatarPokemonId);
    if (incoming.senderType === 'owner' || incoming.senderType === 'member') {
      const remoteLookup = buildAgentAvatarLookup();
      const matchedRemote = resolveAgentMeta(
        {
          nodeId: resolvedNodeId,
          agentId: resolvedRemoteAgentId,
          sessionId: incoming.sessionId,
          taskId: incoming.senderType === 'owner' ? OWNER_TASK_ID : incoming.taskId,
        },
        remoteLookup,
      );
      if (!resolvedRemoteAgentId && incoming.sessionId?.trim() && matchedRemote?.id) {
        resolvedRemoteAgentId = matchedRemote.id;
      }
      if (resolvedRemoteAvatarPokemonId === null && matchedRemote?.avatarPokemonId != null) {
        resolvedRemoteAvatarPokemonId = normalizeValidPokemonId(matchedRemote.avatarPokemonId);
      }
      if (resolvedRemoteAvatarPokemonId !== null && resolvedNodeId !== LOCAL_NODE_ID) {
        const cacheAgentId =
          resolvedRemoteAgentId
          || (incoming.senderType === 'owner' ? OWNER_TASK_ID : incoming.taskId?.trim() || '');
        if (cacheAgentId) {
          upsertRemoteAgentAvatarCacheRecord(resolvedNodeId, {
            id: cacheAgentId,
            name: incoming.senderName?.trim() && incoming.senderName.trim() !== cacheAgentId
              ? incoming.senderName.trim()
              : null,
            role: incoming.senderType === 'owner' || incoming.taskId === OWNER_TASK_ID ? '总控' : undefined,
            sessionId: incoming.sessionId?.trim() || null,
            avatarPokemonId: resolvedRemoteAvatarPokemonId,
          });
        }
      }
    }

    // B12: Reject non-replay, non-system remote writes into an already-archived project channel.
    if (!input.isReplay && incoming.senderType !== 'system' && isProjectGroupChannelId(channelId)) {
      const effectiveChannel = storedChannel ?? repository.getChannelById(channelId);
      if (effectiveChannel?.projectStatus === 'archived') {
        throw new AppError('该已归档项目群为只读状态，禁止发送新消息', {
          code: 'CHANNEL_ARCHIVED_READONLY',
          statusCode: 403,
        });
      }
    }

    const inserted = repository.insertMessage({
      msgUid: incoming.msgUid,
      channelId,
      senderType: incoming.senderType,
      senderName: incoming.senderName,
      nodeId: resolvedNodeId,
      nodeName: resolvedNodeName,
      taskId: incoming.taskId,
      taskTitle: incoming.taskTitle,
      agentId: resolvedRemoteAgentId,
      sessionId: incoming.sessionId,
      provider: incoming.provider,
      avatarPokemonId: resolvedRemoteAvatarPokemonId,
      kind: incoming.kind,
      background: incoming.background,
      conclusion: incoming.conclusion,
      content: incoming.content,
      artifacts: rewrittenArtifacts,
      attachments: normalizedAttachments,
      mentions: incoming.mentions,
      needsUserAttention: incoming.needsUserAttention,
      createdAt: incoming.createdAt,
    });

    return finalizeCreatedMessage(inserted.message, inserted.deduplicated, {
      origin: input.direction,
      sourceNodeId: input.sourceNodeId,
      ...(effectiveTargetNodeId ? { targetNodeId: effectiveTargetNodeId } : {}),
      ...(input.targetSessionId ? { targetSessionId: input.targetSessionId } : {}),
      ...(storedChannel ? { channel: storedChannel } : {}),
      ...(input.mentionsNormalizedToLocal ? { mentionsNormalizedToLocal: true } : {}),
      ...(input.isReplay ? { isReplay: true } : {}),
    });
  };

  const sendMessage = async (input: SendGroupMessageInput) => {
    const content = typeof input.content === 'string' ? input.content.trim() : '';
    if (!content) {
      throw new AppError('content is required', {
        code: 'INVALID_GROUP_MESSAGE',
        statusCode: 400,
      });
    }

    const taskId = input.taskId?.trim() || null;
    const isOwnerTask = taskId === OWNER_TASK_ID;
    const senderType: GroupMessageSenderType = input.senderType
      ?? (isOwnerTask ? 'owner' : 'member');
    const senderSessionId = input.sessionId?.trim() || '';
    const taskTitle = await resolveTaskTitle(taskId, input.taskTitle);
    let ownerSessionLabel: string | null = null;
    if ((senderType === 'owner' || isOwnerTask) && senderSessionId) {
      const ownerMeta = await resolveLocalTaskAndSessionInfo(OWNER_TASK_ID, senderSessionId);
      ownerSessionLabel = ownerMeta.sessionLabel;
    }
    const localNodeId = input.nodeId?.trim() || getNodeId();
    const localNodeName = input.nodeName?.trim() || getNodeName();
    let authoritativeSenderName: string | null = null;
    let resolvedSenderAgentId: string | null = input.agentId?.trim() || null;
    let resolvedSenderAvatarPokemonId: number | null = null;
    if (senderType === 'owner' || senderType === 'member') {
      const senderLookup = buildAgentAvatarLookup();
      const senderMeta = resolveAgentMeta(
        {
          nodeId: localNodeId,
          agentId: resolvedSenderAgentId,
          sessionId: senderSessionId || null,
          taskId: senderType === 'owner' ? OWNER_TASK_ID : taskId,
        },
        senderLookup,
      );
      authoritativeSenderName = senderMeta?.name?.trim() || null;
      resolvedSenderAvatarPokemonId = normalizeValidPokemonId(senderMeta?.avatarPokemonId);
      if (!resolvedSenderAgentId) {
        if (senderSessionId) {
          // Only bind `agent_id` by exact `(nodeId, sessionId)` when a sessionId is present
          // so unregistered parallel sessions under `_friday` or a shared taskId are never misattributed.
          const exactSessionMeta = resolveAgentMeta(
            {
              nodeId: localNodeId,
              sessionId: senderSessionId,
            },
            senderLookup,
          );
          if (exactSessionMeta?.id) {
            resolvedSenderAgentId = exactSessionMeta.id;
          }
        } else if (senderMeta?.id) {
          resolvedSenderAgentId = senderMeta.id;
        }
      }
    }
    const defaultName = senderType === 'owner'
      ? (authoritativeSenderName || formatOwnerSessionDisplayName(ownerSessionLabel))
      : senderType === 'user'
        ? resolveUserDisplayName()
        : senderType === 'system'
          ? '系统播报'
          : (authoritativeSenderName || taskTitle || taskId || 'Agent');
    const senderName = input.senderName?.trim() || defaultName;

    const hasExplicitTarget = Boolean(
      input.toTaskId?.trim() || input.toAgentId?.trim() || input.toMemberId?.trim(),
    );
    const requestedChannelId = input.channelId?.trim() || '';
    const hasExplicitDmChannelId = Boolean(
      requestedChannelId && requestedChannelId !== MAIN_GROUP_CHANNEL_ID,
    );

    let resolvedChannelId = MAIN_GROUP_CHANNEL_ID;
    let resolvedChannel: GroupChannelRecord | undefined;

    if (hasExplicitDmChannelId) {
      resolvedChannelId = requestedChannelId;
      let existing = repository.getChannelById(resolvedChannelId);
      if (!existing && isProjectGroupChannelId(resolvedChannelId)) {
        const legacyRef = parseProjectChannelId(resolvedChannelId);
        if (legacyRef) {
          existing = repository.findProjectChannel(legacyRef.nodeId, legacyRef.taskId);
          if (existing) {
            resolvedChannelId = existing.id;
          }
        }
      }
      if (existing) {
        resolvedChannel = existing;
      } else if (resolvedChannelId.startsWith('dm:')) {
        const canonicalDmId = resolveCanonicalAgentDmChannelId(resolvedChannelId);
        if (canonicalDmId !== resolvedChannelId) {
          resolvedChannelId = canonicalDmId;
          const existingCanonical = repository.getChannelById(canonicalDmId);
          if (existingCanonical) {
            resolvedChannel = existingCanonical;
          }
        }
        if (!resolvedChannel) {
          const derivedParticipants = await buildChannelParticipantsFromId(resolvedChannelId);
          if (derivedParticipants.length !== 2) {
            throw new AppError(`Invalid DM channelId "${resolvedChannelId}"`, {
              code: 'INVALID_CHANNEL_ID',
              statusCode: 400,
            });
          }
          const upserted = repository.upsertChannel({
            id: resolvedChannelId,
            kind: 'dm',
            title: formatDmChannelTitle(derivedParticipants),
            participants: derivedParticipants,
          });
          resolvedChannel = upserted.channel;
        }
      } else {
        throw new AppError(`Channel "${resolvedChannelId}" not found`, {
          code: 'CHANNEL_NOT_FOUND',
          statusCode: 404,
        });
      }

      if (resolvedChannel && isProjectGroupChannelId(resolvedChannel.id)) {
        let isArchivedProject = resolvedChannel.projectStatus === 'archived';
        if (!isArchivedProject && tasksService?.readTask) {
          const projectRef = resolveProjectChannelRef(resolvedChannel);
          if (projectRef && (!projectRef.projectNodeId || isSelfNodeId(projectRef.projectNodeId))) {
            try {
              const liveTask = await tasksService.readTask(projectRef.projectId);
              if (liveTask?.status === 'archived') {
                isArchivedProject = true;
              }
            } catch {
              // Fall back to channel projectStatus when task lookup is unavailable.
            }
          }
        }
        if (isArchivedProject) {
          throw new AppError('该已归档项目群为只读状态，禁止发送新消息', {
            code: 'CHANNEL_ARCHIVED_READONLY',
            statusCode: 403,
          });
        }
      }
    } else if (hasExplicitTarget) {
      const targetParticipant = await buildParticipantFromTarget({
        toTaskId: input.toTaskId,
        toNodeId: input.toNodeId,
        toSessionId: input.toSessionId,
        toMemberId: input.toMemberId,
        toAgentId: input.toAgentId,
      });

      // Always store local sender as `local` in this machine's local DM channel so mutual DMs
      // with a remote peer converge onto one canonical local-perspective channel ID; `/ws/group-sync`
      // rewrites perspective symmetrically on the wire.
      const senderNodeIdForKey = localNodeId;

      let senderParticipant: GroupChannelParticipant;
      if (senderType === 'user') {
        senderParticipant = {
          key: USER_PARTICIPANT_KEY,
          kind: 'user',
          nodeId: LOCAL_NODE_ID,
          label: senderName,
        };
      } else if (resolvedSenderAgentId) {
        const isSenderOwner = senderType === 'owner' || isOwnerTask;
        const effectiveSenderTaskId = isSenderOwner ? OWNER_TASK_ID : (taskId || resolvedSenderAgentId);
        const effectiveSenderLabel = authoritativeSenderName || senderName;
        senderParticipant = {
          key: buildAgentParticipantKey(senderNodeIdForKey, resolvedSenderAgentId),
          kind: isSenderOwner ? 'owner' : 'task',
          nodeId: senderNodeIdForKey,
          nodeName: localNodeName,
          taskId: effectiveSenderTaskId,
          agentId: resolvedSenderAgentId,
          taskTitle: isSenderOwner ? OWNER_DISPLAY_NAME : (taskTitle || effectiveSenderLabel),
          ...(senderSessionId ? { sessionId: senderSessionId, sessionLabel: effectiveSenderLabel } : {}),
          label: effectiveSenderLabel,
        };
      } else if (senderType === 'owner') {
        if (senderSessionId) {
          const sessionLabel = authoritativeSenderName || ownerSessionLabel || undefined;
          senderParticipant = {
            key: buildSessionParticipantKey(senderNodeIdForKey, OWNER_TASK_ID, senderSessionId),
            kind: 'session',
            nodeId: senderNodeIdForKey,
            nodeName: localNodeName,
            taskId: OWNER_TASK_ID,
            taskTitle: OWNER_DISPLAY_NAME,
            sessionId: senderSessionId,
            ...(sessionLabel ? { sessionLabel } : {}),
            label: authoritativeSenderName || formatOwnerSessionDisplayName(ownerSessionLabel),
          };
        } else {
          senderParticipant = {
            key: buildTaskParticipantKey(senderNodeIdForKey, OWNER_TASK_ID),
            kind: 'owner',
            nodeId: senderNodeIdForKey,
            nodeName: localNodeName,
            taskId: OWNER_TASK_ID,
            taskTitle: OWNER_DISPLAY_NAME,
            label: authoritativeSenderName || OWNER_DISPLAY_NAME,
          };
        }
      } else if (taskId) {
        // When targeting a specific session and sender carries its own sessionId, use a
        // session-scoped sender key so parallel sessions under the same task can DM cleanly.
        if (targetParticipant.kind === 'session' && senderSessionId) {
          const senderMeta = await resolveLocalTaskAndSessionInfo(taskId, senderSessionId);
          const resolvedTaskTitle = taskTitle || senderMeta.taskTitle || taskId;
          const sessionLabel = senderMeta.sessionLabel || undefined;
          senderParticipant = {
            key: buildSessionParticipantKey(senderNodeIdForKey, taskId, senderSessionId),
            kind: 'session',
            nodeId: senderNodeIdForKey,
            nodeName: localNodeName,
            taskId,
            taskTitle: resolvedTaskTitle,
            sessionId: senderSessionId,
            ...(sessionLabel ? { sessionLabel } : {}),
            label: sessionLabel || resolvedTaskTitle,
          };
        } else {
          senderParticipant = {
            key: buildTaskParticipantKey(senderNodeIdForKey, taskId),
            kind: 'task',
            nodeId: senderNodeIdForKey,
            nodeName: localNodeName,
            taskId,
            ...(taskTitle ? { taskTitle } : {}),
            label: taskTitle || taskId,
          };
        }
      } else {
        throw new AppError('DM from an agent requires taskId so both participants can be identified', {
          code: 'INVALID_DM_SENDER',
          statusCode: 400,
        });
      }

      resolvedChannelId = resolveExistingOrCanonicalDmChannelId(senderParticipant.key, targetParticipant.key);
      const participants = [senderParticipant, targetParticipant];
      const upserted = repository.upsertChannel({
        id: resolvedChannelId,
        kind: 'dm',
        title: formatDmChannelTitle(participants),
        participants,
      });
      resolvedChannel = upserted.channel;
    } else {
      repository.ensureDefaultGroupChannel();
      resolvedChannel = repository.getChannelById(MAIN_GROUP_CHANNEL_ID) ?? undefined;
    }

    const { valid: mentions, invalid: invalidMentions } = validateAndNormalizeMentions(input.mentions);
    if (invalidMentions.length > 0) {
      const candidateHints: string[] = [];
      if (resolvedChannel && Array.isArray(resolvedChannel.participants)) {
        for (const p of resolvedChannel.participants) {
          if (p.kind === 'user') {
            candidateHints.push(`${p.label || '用户'} -> ${USER_PARTICIPANT_KEY}`);
            continue;
          }
          const structuredId = p.agentId?.trim()
            ? buildAgentParticipantKey(p.nodeId || LOCAL_NODE_ID, p.agentId.trim())
            : p.key;
          candidateHints.push(`${p.label || p.taskId || structuredId} -> ${structuredId}`);
        }
      }
      const candidatesSuffix = candidateHints.length > 0
        ? ` 当前频道可用成员：${candidateHints.join('、')}。`
        : '';
      throw new AppError(
        `Invalid mention target(s): ${invalidMentions.map((m) => `"${m}"`).join(', ')}. `
        + 'mentions 仅支持结构化 ID（agent:<nodeId>:<agentId>、session:<nodeId>:<taskId>:<sessionId>、<nodeId>:<taskId>:<sessionId>、task:<nodeId>:<taskId>、user:local 或项目群全员 all），不支持裸显示名。'
        + '可从 list_group_members 的 mentionId 或 channel.participants 获取。'
        + candidatesSuffix,
        {
          code: 'INVALID_MENTION_TARGET',
          statusCode: 400,
        },
      );
    }
    const rawAttachmentInputs: GroupArtifactInput[] = [
      ...(Array.isArray(input.artifacts) ? input.artifacts : []),
      ...(Array.isArray(input.attachments) ? input.attachments : []),
    ];
    let taskRepos: string[] | undefined;
    if (rawAttachmentInputs.length > 0 && taskId && tasksService) {
      try {
        const senderTask = await tasksService.readTask(taskId);
        if (senderTask?.repos?.length) {
          taskRepos = senderTask.repos;
        }
      } catch {
        // Non-fatal: fall back to workbenchRoot when task metadata lookup fails.
      }
    }
    const { attachments, legacyArtifacts } = rawAttachmentInputs.length > 0
      ? await resolveGroupMessageAttachments({
          items: rawAttachmentInputs,
          defaultNodeId: localNodeId,
          workbenchRoot,
          homeDir,
          assetsDir,
          taskRepos,
          getRemoteNodeById,
        })
      : { attachments: [], legacyArtifacts: [] };

    const inserted = repository.insertMessage({
      msgUid: input.msgUid,
      channelId: resolvedChannelId,
      senderType,
      senderName,
      nodeId: localNodeId,
      nodeName: localNodeName,
      taskId,
      taskTitle,
      agentId: resolvedSenderAgentId,
      sessionId: input.sessionId?.trim() || null,
      provider: input.provider?.trim() || null,
      avatarPokemonId: resolvedSenderAvatarPokemonId,
      kind: 'chat',
      background: null,
      conclusion: null,
      content,
      artifacts: legacyArtifacts,
      attachments,
      mentions,
      needsUserAttention: Boolean(input.needsUserAttention),
    });

    return finalizeCreatedMessage(inserted.message, inserted.deduplicated, {
      origin: 'local',
      ...(resolvedChannel ? { channel: resolvedChannel } : {}),
    });
  };

  const postSystemFallback = async (input: PostSystemFallbackInput) => {
    const taskId = input.taskId?.trim() || null;
    const taskTitle = await resolveTaskTitle(taskId, input.taskTitle);
    const content = input.content.trim();
    if (!content) {
      throw new Error('System fallback content is required');
    }
    const channelId = input.channelId?.trim() || MAIN_GROUP_CHANNEL_ID;
    const { valid: mentions } = validateAndNormalizeMentions(input.mentions);

    const inserted = repository.insertMessage({
      channelId,
      senderType: 'system',
      senderName: '系统兜底播报',
      nodeId: getNodeId(),
      nodeName: getNodeName(),
      taskId,
      taskTitle,
      sessionId: input.sessionId?.trim() || null,
      provider: input.provider?.trim() || null,
      kind: 'system_fallback',
      conclusion: input.conclusion?.trim() || null,
      content,
      mentions,
      needsUserAttention: Boolean(input.needsUserAttention),
    });

    return finalizeCreatedMessage(inserted.message, inserted.deduplicated, {
      origin: 'local',
    });
  };

  const resolveReadableChannelId = (rawChannelId: string): string => {
    const trimmed = rawChannelId.trim() || MAIN_GROUP_CHANNEL_ID;
    if (trimmed === MAIN_GROUP_CHANNEL_ID) {
      return trimmed;
    }
    if (repository.getChannelById(trimmed)) {
      return trimmed;
    }
    if (isProjectGroupChannelId(trimmed)) {
      const legacyRef = parseProjectChannelId(trimmed);
      if (legacyRef) {
        const matched = repository.findProjectChannel(legacyRef.nodeId, legacyRef.taskId);
        if (matched) return matched.id;
      }
      return trimmed;
    }
    const dmPair = parseDmChannelId(trimmed);
    if (dmPair) {
      const swapped = `dm:${dmPair[1]}__${dmPair[0]}`;
      if (swapped !== trimmed && repository.getChannelById(swapped)) {
        return swapped;
      }
      const canonicalAgentDm = resolveCanonicalAgentDmChannelId(trimmed);
      if (canonicalAgentDm !== trimmed && repository.getChannelById(canonicalAgentDm)) {
        return canonicalAgentDm;
      }
    }
    return trimmed;
  };

  const readMessages = (input: ReadGroupMessagesInput = {}): ReadGroupMessagesResult => {
    const channelId = resolveReadableChannelId(input.channelId?.trim() || MAIN_GROUP_CHANNEL_ID);
    const readerId = input.readerId?.trim() || USER_READER_ID;
    const cursor = repository.getCursor(readerId, channelId);
    const { messages: rawMessages, hasMore } = repository.listMessages({
      channelId,
      sinceId: input.sinceId,
      beforeId: input.beforeId,
      limit: input.limit,
    });
    const avatarLookup = buildAgentAvatarLookup();
    const archivedIndex = loadArchivedAgentIndex();
    const messages = rawMessages.map((msg) => hydrateMessageAvatar(msg, avatarLookup));
    const hasMoreBefore =
      typeof input.sinceId === 'number' && Number.isFinite(input.sinceId)
        ? (messages.length > 0 && repository.countChannelMessages({ channelId, beforeId: messages[0].id }) > 0)
        : hasMore;
    const latestId = repository.getLatestMessageId(channelId);
    const excludeSenderTypes: GroupMessageSenderType[] = readerId === USER_READER_ID
      ? ['user']
      : readerId === OWNER_READER_ID
        ? ['owner']
        : [];
    const unreadCount = repository.countUnread(readerId, { channelId, excludeSenderTypes });
    const totalUnreadCount = readerId === USER_READER_ID
      ? getUserUnreadCount()
      : repository.countTotalUnread(readerId, { excludeSenderTypes });

    return {
      channelId,
      messages,
      hasMore,
      hasMoreBefore,
      latestId,
      cursor,
      unreadCount,
      totalUnreadCount,
    };
  };

  const markRead = (options: {
    channelId?: string;
    readerId?: string;
    lastMessageId?: number;
    origin?: 'local' | 'remote';
  } = {}) => {
    const channelId = resolveReadableChannelId(options.channelId?.trim() || MAIN_GROUP_CHANNEL_ID);
    const readerId = options.readerId?.trim() || USER_READER_ID;
    const origin = options.origin ?? 'local';
    const latestId = repository.getLatestMessageId(channelId);
    const targetId = typeof options.lastMessageId === 'number' && Number.isFinite(options.lastMessageId)
      ? Math.max(0, Math.floor(options.lastMessageId))
      : latestId;

    const cursor = repository.setCursor(readerId, targetId, channelId);
    const excludeSenderTypes: GroupMessageSenderType[] = readerId === USER_READER_ID
      ? ['user']
      : readerId === OWNER_READER_ID
        ? ['owner']
        : [];
    const unreadCount = repository.countUnread(readerId, { channelId, excludeSenderTypes });
    const totalUnreadCount = readerId === USER_READER_ID
      ? getUserUnreadCount()
      : repository.countTotalUnread(readerId, { excludeSenderTypes });

    if (readerId === USER_READER_ID) {
      broadcastWsFrame({
        type: 'group_chat.unread',
        channelId,
        readerId,
        lastMessageId: cursor.lastMessageId,
        unreadCount: totalUnreadCount,
        channelUnreadCount: unreadCount,
        totalUnreadCount,
      });
      broadcastWsFrame({
        type: 'read_cursor_updated',
        channelId,
        lastMessageId: cursor.lastMessageId,
        unreadCount,
        totalUnreadCount,
      });

      if (origin === 'local' && cursor.lastMessageId > 0) {
        const anchorMsg = repository.getMessageById(cursor.lastMessageId);
        const channelRecord = repository.getChannelById(channelId);
        const event: ReadCursorUpdatedEvent = {
          type: 'read_cursor_updated',
          channelId,
          channel: channelRecord,
          lastMessageId: cursor.lastMessageId,
          lastReadMsgUid: anchorMsg?.msgUid ?? null,
          lastReadCreatedAt: anchorMsg?.createdAt ?? null,
        };
        for (const listener of [...readCursorUpdatedListeners]) {
          try {
            listener(event, { origin: 'local' });
          } catch (error) {
            console.warn(
              '[WARN] GroupChat readCursorUpdated listener failed:',
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      }
    }

    return {
      channelId,
      readerId,
      lastMessageId: cursor.lastMessageId,
      unreadCount,
      totalUnreadCount,
    };
  };

  /**
   * Ingests a remote peer's `user:local` read-cursor advancement (matched by `msgUid` with
   * `createdAt` fallback), monotonically advancing this node's local user cursor without
   * re-emitting cross-node sync events.
   */
  const ingestRemoteReadCursor = (input: IngestRemoteReadCursorInput) => {
    const rawChannelId = (input.channel?.id ?? input.channelId)?.trim();
    if (!rawChannelId) return null;

    let targetChannelId = rawChannelId;
    if (targetChannelId !== MAIN_GROUP_CHANNEL_ID) {
      let existingChannel = repository.getChannelById(targetChannelId);
      if (!existingChannel && input.channel && isProjectGroupChannelId(input.channel.id) && input.channel.projectId) {
        const projNodeId = input.channel.projectNodeId?.trim() || LOCAL_NODE_ID;
        existingChannel = repository.findProjectChannel(projNodeId, input.channel.projectId);
      }
      if (!existingChannel) {
        const resolved = resolveReadableChannelId(targetChannelId);
        existingChannel = repository.getChannelById(resolved);
      }
      if (!existingChannel) {
        return null;
      }
      targetChannelId = existingChannel.id;
    }

    let localTargetMessageId = 0;
    const cleanUid = input.lastReadMsgUid?.trim() || '';
    if (cleanUid) {
      const matched = repository.getMessageByUid(cleanUid);
      if (matched && matched.channelId === targetChannelId) {
        localTargetMessageId = matched.id;
      }
    }
    if (localTargetMessageId <= 0 && input.lastReadCreatedAt?.trim()) {
      localTargetMessageId = repository.getLatestMessageIdAtOrBefore(
        targetChannelId,
        input.lastReadCreatedAt.trim(),
      );
    }
    if (localTargetMessageId <= 0) {
      return null;
    }

    const previousCursor = repository.getCursor(USER_READER_ID, targetChannelId);
    if (localTargetMessageId <= previousCursor.lastMessageId) {
      return null;
    }

    return markRead({
      channelId: targetChannelId,
      readerId: USER_READER_ID,
      lastMessageId: localTargetMessageId,
      origin: 'remote',
    });
  };

  const attachWebSocketClient = (
    ws: GroupWebSocketLike,
    initialVisibility: ClientVisibilityState = 'visible',
  ): (() => void) => {
    wsClients.set(ws, initialVisibility);

    if (ws.readyState === WS_OPEN_STATE) {
      try {
        const totalUnreadCount = getUserUnreadCount();
        ws.send(JSON.stringify({
          type: 'group_chat.connected',
          latestId: repository.getLatestMessageId(),
          unreadCount: totalUnreadCount,
          totalUnreadCount,
        }));
      } catch {
        wsClients.delete(ws);
        return () => undefined;
      }
    }

    const handleMessage = (raw: unknown) => {
      try {
        const text = typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : String(raw);
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return;

        if (parsed.type === 'visibility') {
          const next = parsed.visibility === 'hidden' ? 'hidden' : 'visible';
          if (wsClients.has(ws)) {
            wsClients.set(ws, next);
          }
          return;
        }

        if (parsed.type === 'read') {
          const channelId = typeof parsed.channelId === 'string' && parsed.channelId.trim()
            ? parsed.channelId.trim()
            : MAIN_GROUP_CHANNEL_ID;
          const lastMessageId = typeof parsed.lastMessageId === 'number'
            ? parsed.lastMessageId
            : undefined;
          markRead({ channelId, readerId: USER_READER_ID, lastMessageId });
        }
      } catch {
        // Ignore malformed control frames on /ws/group.
      }
    };

    const detach = () => {
      wsClients.delete(ws);
      ws.off?.('message', handleMessage);
      ws.off?.('close', detach);
      ws.off?.('error', detach);
    };

    ws.on?.('message', handleMessage);
    ws.on?.('close', detach);
    ws.on?.('error', detach);

    return detach;
  };

  const handleWebSocketConnection = (ws: WebSocket): void => {
    attachWebSocketClient(ws);
  };

  const setClientVisibility = (ws: GroupWebSocketLike, visibility: ClientVisibilityState): void => {
    if (wsClients.has(ws)) {
      wsClients.set(ws, visibility);
    }
  };

  const subscribeDesktopNotifications = (
    listener: (notification: GroupNotificationEvent) => void,
  ): (() => void) => {
    desktopNotificationListeners.add(listener);
    return () => {
      desktopNotificationListeners.delete(listener);
    };
  };

  const onMessageCreated = (
    listener: (message: GroupMessageRecord, meta: GroupMessageOriginMeta) => void,
  ): (() => void) => {
    messageCreatedListeners.add(listener);
    return () => {
      messageCreatedListeners.delete(listener);
    };
  };

  const onChannelUpserted = (
    listener: (channel: GroupChannelRecord, meta: GroupChannelOriginMeta) => void,
  ): (() => void) => {
    channelUpsertedListeners.add(listener);
    return () => {
      channelUpsertedListeners.delete(listener);
    };
  };

  /**
   * Broadcasts an `agent.progression_updated` frame to all connected `/ws/group` browser clients
   * and notifies `/ws/group-sync` listeners for cross-node forwarding.
   */
  const publishAgentProgressionUpdated = (
    input: Omit<AgentProgressionUpdatedEvent, 'type'> & { type?: 'agent.progression_updated' },
    meta: AgentProgressionOriginMeta = { origin: 'local' },
  ): AgentProgressionUpdatedEvent => {
    const frame: AgentProgressionUpdatedEvent = {
      type: 'agent.progression_updated',
      nodeId: input.nodeId?.trim() || LOCAL_NODE_ID,
      agentId: input.agentId.trim(),
      sessionId: input.sessionId?.trim() || null,
      avatarPokemonId:
        typeof input.avatarPokemonId === 'number' && Number.isInteger(input.avatarPokemonId)
          ? input.avatarPokemonId
          : null,
      expTokens: Math.max(0, Math.floor(Number.isFinite(input.expTokens) ? input.expTokens : 0)),
      exp: Math.max(0, Math.floor(Number.isFinite(input.exp) ? input.exp : 0)),
      level: Math.max(1, Math.floor(Number.isFinite(input.level) ? input.level : 1)),
      currentLevelExp: Math.max(0, Math.floor(Number.isFinite(input.currentLevelExp) ? input.currentLevelExp : 0)),
      nextLevelExp: Math.max(0, Math.floor(Number.isFinite(input.nextLevelExp) ? input.nextLevelExp : 0)),
      levelProgressPct: Number.isFinite(input.levelProgressPct) ? input.levelProgressPct : 0,
      isMaxLevel: Boolean(input.isMaxLevel),
      everstone: Boolean(input.everstone),
      availableEvolutions: Array.isArray(input.availableEvolutions) ? input.availableEvolutions : [],
      leveledUp: Boolean(input.leveledUp),
      evolutionUnlocked: Boolean(input.evolutionUnlocked),
    };
    broadcastWsFrame(frame);
    for (const listener of [...agentProgressionListeners]) {
      try {
        listener(frame, meta);
      } catch (error) {
        console.warn(
          '[WARN] GroupChat agentProgression listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return frame;
  };

  const onAgentProgressionUpdated = (
    listener: (event: AgentProgressionUpdatedEvent, meta: AgentProgressionOriginMeta) => void,
  ): (() => void) => {
    agentProgressionListeners.add(listener);
    return () => {
      agentProgressionListeners.delete(listener);
    };
  };

  /** Broadcasts a lightweight `nodes_updated` push frame over `/ws/group` to all connected browsers. */
  const broadcastNodesUpdated = (event?: { nodeId?: string; status?: 'online' | 'offline' }): void => {
    broadcastWsFrame({
      type: 'nodes_updated',
      ...(event?.nodeId ? { nodeId: event.nodeId } : {}),
      ...(event?.status ? { status: event.status } : {}),
    });
  };

  /** Broadcasts a lightweight `agents_updated` push frame over `/ws/group` to all connected browsers. */
  const broadcastAgentsUpdated = (event?: { agentId?: string; nodeId?: string }): void => {
    broadcastWsFrame({
      type: 'agents_updated',
      ...(event?.agentId ? { agentId: event.agentId } : {}),
      ...(event?.nodeId ? { nodeId: event.nodeId } : {}),
    });
  };

  /** Broadcasts a lightweight `tasks_updated` push frame over `/ws/group` to all connected browsers. */
  const broadcastTasksUpdated = (event?: { nodeId?: string; taskId?: string }): void => {
    broadcastWsFrame({
      type: 'tasks_updated',
      ...(event?.nodeId ? { nodeId: event.nodeId } : {}),
      ...(event?.taskId ? { taskId: event.taskId } : {}),
    });
  };

  /**
   * Publishes or ingests a task/project mutation notification:
   * - Broadcasts `{ type: 'tasks_updated', nodeId, taskId? }` over local `/ws/group`.
   * - Notifies `/ws/group-sync` listeners so local mutations hot-push to paired peers.
   */
  const publishTasksUpdated = (
    input: { nodeId?: string; taskId?: string } = {},
    meta: TasksUpdatedOriginMeta = { origin: 'local' },
  ): TasksUpdatedEvent => {
    const rawNodeId = input.nodeId?.trim() || LOCAL_NODE_ID;
    const canonicalNodeId = isSelfNodeId(rawNodeId)
      ? LOCAL_NODE_ID
      : resolveCanonicalRemoteNodeId(rawNodeId);
    const cleanTaskId = input.taskId?.trim() || undefined;
    const frame: TasksUpdatedEvent = {
      type: 'tasks_updated',
      nodeId: canonicalNodeId,
      ...(cleanTaskId ? { taskId: cleanTaskId } : {}),
    };
    broadcastTasksUpdated({ nodeId: canonicalNodeId, taskId: cleanTaskId });
    for (const listener of [...tasksUpdatedListeners]) {
      try {
        listener(frame, meta);
      } catch (error) {
        console.warn(
          '[WARN] GroupChat tasksUpdated listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return frame;
  };

  const onTasksUpdated = (
    listener: (event: TasksUpdatedEvent, meta: TasksUpdatedOriginMeta) => void,
  ): (() => void) => {
    tasksUpdatedListeners.add(listener);
    return () => {
      tasksUpdatedListeners.delete(listener);
    };
  };

  const onReadCursorUpdated = (
    listener: (event: ReadCursorUpdatedEvent, meta: ReadCursorOriginMeta) => void,
  ): (() => void) => {
    readCursorUpdatedListeners.add(listener);
    return () => {
      readCursorUpdatedListeners.delete(listener);
    };
  };

  /**
   * Publishes or ingests a cross-node agent metadata change (rename / evolve / archive / delete).
   * - For remote origins, updates `remoteAgentAvatarCache`, refreshes channel participant avatars/labels,
   *   and pushes `{ type: 'agents_updated' }` over `/ws/group`.
   * - Notifies listeners so `/ws/group-sync` relays local changes to peers and `server/index.ts`
   *   cleans up borrowed project memberships when a remote agent is archived/deleted.
   */
  const publishAgentMetaUpdated = (
    input: Omit<AgentMetaUpdatedEvent, 'type'> & { type?: 'agent.meta_updated' },
    meta: AgentMetaOriginMeta = { origin: 'local' },
  ): AgentMetaUpdatedEvent => {
    const rawNodeId = input.nodeId?.trim() || LOCAL_NODE_ID;
    const canonicalNodeId = isSelfNodeId(rawNodeId)
      ? LOCAL_NODE_ID
      : resolveCanonicalRemoteNodeId(rawNodeId);
    const cleanAgentId = input.agentId.trim();
    const frame: AgentMetaUpdatedEvent = {
      type: 'agent.meta_updated',
      nodeId: canonicalNodeId,
      agentId: cleanAgentId,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.avatarPokemonId !== undefined ? { avatarPokemonId: input.avatarPokemonId } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    };

    if (cleanAgentId && canonicalNodeId !== LOCAL_NODE_ID) {
      if (frame.status === 'archived' || frame.status === 'deleted') {
        invalidateRemoteAvatarNode(canonicalNodeId);
      } else {
        upsertRemoteAgentAvatarCacheRecord(canonicalNodeId, {
          id: cleanAgentId,
          name: frame.name ?? null,
          role: frame.role ?? null,
          sessionId: frame.sessionId ?? null,
          avatarPokemonId: frame.avatarPokemonId ?? null,
        });
      }
      if (
        frame.avatarPokemonId !== undefined
        || frame.name !== undefined
        || frame.status === 'archived'
        || frame.status === 'deleted'
      ) {
        syncAgentAvatarInChannels({
          agentId: cleanAgentId,
          agentNodeId: canonicalNodeId,
          sessionId: frame.sessionId ?? null,
          avatarPokemonId: frame.avatarPokemonId ?? null,
          ...(frame.name ? { name: frame.name } : {}),
          ...(frame.role !== undefined ? { role: frame.role } : {}),
          ...(frame.status === 'archived' || frame.status === 'deleted' ? { status: 'archived' } : {}),
          emitChannelSync: false,
        });
      }
    }
    if (cleanAgentId) {
      broadcastAgentsUpdated({ agentId: cleanAgentId, nodeId: canonicalNodeId });
    }

    for (const listener of [...agentMetaUpdatedListeners]) {
      try {
        listener(frame, meta);
      } catch (error) {
        console.warn(
          '[WARN] GroupChat agentMetaUpdated listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return frame;
  };

  const onAgentMetaUpdated = (
    listener: (event: AgentMetaUpdatedEvent, meta: AgentMetaOriginMeta) => void,
  ): (() => void) => {
    agentMetaUpdatedListeners.add(listener);
    return () => {
      agentMetaUpdatedListeners.delete(listener);
    };
  };

  return {
    repository,
    getNodeId,
    getNodeName,
    getUserDisplayName: resolveUserDisplayName,
    getAssetsDir,
    isSelfNodeId,
    addSelfNodeAlias,
    getSelfNodeAliases,
    setAssignedNodeIdOnHub,
    getAssignedNodeIdOnHub,
    invalidateRemoteAvatarNode,
    broadcastNodesUpdated,
    broadcastAgentsUpdated,
    broadcastTasksUpdated,
    listChannels,
    getChannelWithLiveParticipants,
    hydrateChannelRecord,
    hydrateMessageRecord,
    listActiveLocalProjectChannels,
    listLocalProjectChannelsForSync,
    resolveLocalProjectChannelState,
    isActiveLocalProjectChannel,
    ensureDmChannel,
    ensureProjectGroupChannel,
    syncProjectGroupChannel,
    updateProjectChannelAvatar,
    syncAgentAvatarInChannels,
    bindAgentSessionInProjectChannels,
    refreshRemoteAgentAvatars,
    sendMessage,
    postSystemFallback,
    ingestRemoteChannel,
    ingestRemoteMessage,
    readMessages,
    listLocalMembers,
    listMembers,
    setRemoteMembersQuerier,
    markRead,
    ingestRemoteReadCursor,
    getUserUnreadCount,
    hasVisibleBrowserClient,
    focusConnectedClients,
    attachWebSocketClient,
    handleWebSocketConnection,
    setClientVisibility,
    subscribeDesktopNotifications,
    onMessageCreated,
    onChannelUpserted,
    publishAgentProgressionUpdated,
    onAgentProgressionUpdated,
    publishAgentMetaUpdated,
    onAgentMetaUpdated,
    publishTasksUpdated,
    onTasksUpdated,
    onReadCursorUpdated,
  };
}

export type GroupChatService = ReturnType<typeof createGroupChatService>;
