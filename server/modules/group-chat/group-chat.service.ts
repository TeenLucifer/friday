import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { WebSocket } from 'ws';

import {
  DEFAULT_GROUP_MESSAGE_DELIVERY_MODE,
  normalizeGroupChannelDefaultResponder,
  parseDefaultResponderAgentTarget,
  parseGroupMessageDeliveryMode,
  type GroupChannelDefaultResponder,
  type GroupMessageDeliveryMode,
  type GroupPendingQueueItem,
} from '@shared/group-chat-wave3-contract.js';
import {
  buildLegacyMessageSortKey,
  CHANNEL_READ_ONLY_OVERSIGHT_CODE,
  OWNER_NODE_OFFLINE_CODE,
  parseCanonicalAgentKey,
  parseCanonicalDmChannelId,
  USER_GLOBAL_ID,
  type SyncDeltaEvent,
  type SyncOpRecord,
} from '@shared/sync-contract.js';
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
  buildDmChannelId,
  buildGroupMemberId,
  buildGroupMentionHandle,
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
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseDmChannelId,
  parseGroupMemberIdTarget,
  parseParticipantKey,
  resolveProjectChannelRef,
  USER_PARTICIPANT_KEY,
  USER_READER_ID,
} from '@/modules/group-chat/channel-addressing.js';
import {
  assertChannelAccess,
  assertTargetAgentNotArchived,
  canReadChannel,
  isAgentToAgentDmChannel,
} from '@/modules/group-chat/channel-acl.js';
import {
  isDmWriteBlockedByOfflinePeer,
  resolveDmCounterpartPeerId,
} from '@/modules/group-chat/dm-routing-policy.js';
import {
  getDefaultGroupAssetsDir,
  resolveGroupMessageAttachments,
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
  deriveNodeDisplayName,
  getLocalMachineName,
  isValidPeerId,
  type StoredRemoteNode,
} from '@/modules/nodes/index.js';
import type { SyncService } from '@/modules/sync/index.js';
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
  WorkbenchTaskStatus,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export {
  buildAgentParticipantKey,
  buildDmChannelId,
  buildGroupMemberId,
  buildGroupMentionHandle,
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
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseDmChannelId,
  parseGroupMemberIdTarget,
  parseParticipantKey,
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
  RemoteMembersQuerier,
  RemoteNodeMembersQueryOutcome,
};

const ACTIVE_PROJECT_TASK_STATUSES = new Set(['todo', 'in_progress', 'in_review']);
const DEFAULT_RECENT_CONTENT_DEDUP_WINDOW_MS = 12_000;
const RECENT_CONTENT_DEDUP_MAX_ENTRIES = 256;

function buildContentDedupFingerprint(params: {
  channelId: string;
  senderActorKey: string;
  content: string;
  mentions: ReadonlyArray<string>;
  attachments: ReadonlyArray<GroupArtifactInput>;
  defaultNodeId: string;
  deliveryMode?: GroupMessageDeliveryMode;
}): string {
  const sortedMentions = [...params.mentions].sort();
  const sortedAttachments = params.attachments
    .map((item) => {
      if (typeof item === 'string') {
        return JSON.stringify({ path: item.trim(), nodeId: params.defaultNodeId, name: '' });
      }
      return JSON.stringify({
        path: item.path.trim(),
        nodeId: item.nodeId?.trim() || params.defaultNodeId,
        name: item.name?.trim() || '',
      });
    })
    .sort();
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        channelId: params.channelId,
        senderActorKey: params.senderActorKey,
        content: params.content,
        mentions: sortedMentions,
        attachments: sortedAttachments,
        ...(params.deliveryMode && params.deliveryMode !== DEFAULT_GROUP_MESSAGE_DELIVERY_MODE
          ? { deliveryMode: params.deliveryMode }
          : {}),
      }),
    )
    .digest('hex');
}

function buildScopedClientMsgUid(channelId: string, senderActorKey: string, clientMsgId: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${channelId}\0${senderActorKey}\0${clientMsgId}`)
    .digest('hex')
    .slice(0, 32);
  return `cmsg:${digest}`;
}

function normalizeValidPokemonId(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1025
    ? value
    : null;
}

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
    // Isolated tests may not initialize users/user_preferences.
  }
  return DEFAULT_USER_DISPLAY_NAME;
}

export type ClientVisibilityState = 'visible' | 'hidden';

export type GroupMessageOriginMeta = {
  origin: 'local' | 'remote';
  sourceNodeId?: string;
  isReplay?: boolean;
  channel?: GroupChannelRecord;
};

export type GroupWebSocketLike = {
  readyState: number;
  send(data: string): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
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
  taskId?: string | null;
  taskTitle?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  provider?: string | null;
  avatarPokemonId?: number | null;
  content: string;
  artifacts?: GroupArtifactInput[];
  attachments?: GroupArtifactInput[];
  mentions?: string[];
  deliveryMode?: GroupMessageDeliveryMode;
  needsUserAttention?: boolean;
  msgUid?: string;
  /** Optional caller-supplied idempotency key (scoped per channel + sender). */
  clientMsgId?: string;
  /** Authoritative caller actor key (`user:global` or `agent:<peerId>:<agentId>`) for v3.1.0 ACL & DM routing. */
  callerActorKey?: string;
};

export type EnsureDmChannelInput = DmTargetInput & {
  /** Authoritative initiator actor key (`user:global` or `agent:<peerId>:<agentId>`). Defaults to `user:global`. */
  callerActorKey?: string;
};

export type EnsureProjectGroupChannelMember = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
  taskId?: string | null;
  sessionId?: string | null;
  name?: string | null;
  isCoordinator?: boolean;
  avatarPokemonId?: number | null;
};

export type EnsureProjectGroupChannelInput = {
  projectId: string;
  projectNodeId?: string;
  projectTitle: string;
  projectStatus?: WorkbenchTaskStatus | null;
  avatar?: string | null;
  members: EnsureProjectGroupChannelMember[];
  systemNotice?: string | null;
  announceOnCreate?: boolean;
};

export type SyncProjectGroupChannelInput = EnsureProjectGroupChannelInput & {
  onlyIfExists?: boolean;
};

export type PostSystemFallbackInput = {
  channelId?: string;
  taskId?: string | null;
  taskTitle?: string | null;
  sessionId?: string | null;
  provider?: string | null;
  conclusion?: string;
  content: string;
  mentions?: string[];
  needsUserAttention?: boolean;
};

export type EmitMemberErrorNotificationInput = {
  channelId?: string;
  taskId?: string | null;
  taskTitle?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  provider?: string | null;
  senderName?: string | null;
  title: string;
  body: string;
};

export type GroupPendingQueueController = {
  listPendingQueue: (channelId: string) => GroupPendingQueueItem[];
  updatePendingQueueItem: (channelId: string, queueId: string, content: string) => GroupPendingQueueItem;
  deletePendingQueueItem: (channelId: string, queueId: string) => { removed: boolean; queueId: string };
  steerPendingQueueItem: (channelId: string, queueId: string) => Promise<{
    steered: boolean;
    queueId: string;
    items: GroupPendingQueueItem[];
  }>;
};

export type ReadGroupMessagesInput = {
  channelId?: string;
  afterCursor?: string;
  beforeCursor?: string;
  aroundMsgUid?: string;
  limit?: number;
  readerId?: string;
  /** Authoritative caller actor key (`user:global` or `agent:<peerId>:<agentId>`) enforcing v3.1.0 read ACL. */
  callerActorKey?: string;
};

export type ReadGroupMessagesResult = {
  channelId: string;
  messages: GroupMessageRecord[];
  hasMore: boolean;
  hasMoreBefore: boolean;
  hasMoreAfter?: boolean;
  anchorMsgUid?: string | null;
  latestSortKey: string;
  oldestSortKey: string;
  cursor: GroupCursorRecord;
  unreadCount: number;
  totalUnreadCount: number;
};

export type SearchGroupMessagesInput = {
  q?: string;
  channelId?: string;
  sender?: string;
  kind?: 'all' | 'image' | 'file';
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
  callerActorKey?: string;
};

export type GroupMessageSearchItem = GroupMessageRecord & {
  channelTitle: string;
  channelKind: 'group' | 'dm';
  projectStatus: WorkbenchTaskStatus | null;
};

export type GroupMessageSearchChannelSummary = {
  channelId: string;
  channelTitle: string;
  channelKind: 'group' | 'dm';
  projectStatus: WorkbenchTaskStatus | null;
  matchCount: number;
  latestPreview: string;
  latestCreatedAt: string;
  latestSortKey: string;
};

export type SearchGroupMessagesResult = {
  ok: true;
  query: string;
  items: GroupMessageSearchItem[];
  total: number;
  hasMore: boolean;
  channelSummary: GroupMessageSearchChannelSummary[];
};

export type GroupChatServiceDependencies = {
  repository?: GroupChatRepository;
  agentsRepository?: Pick<
    WorkbenchAgentsRepository,
    'listAgents' | 'getAgent' | 'getAgentBySession' | 'listProjectMembers' | 'listProjectMembersByNode'
  >;
  tasksService?: Pick<TasksService, 'readTask'> & Partial<Pick<TasksService, 'listTasksPayload' | 'updateTask'>>;
  syncService?: SyncService;
  workbenchRoot?: string;
  homeDir?: string;
  assetsDir?: string;
  getNodeId?: () => string;
  getNodeName?: () => string;
  getUserDisplayName?: () => string;
  getRemoteNodeById?: (peerId: string) => StoredRemoteNode | null | undefined;
  listRemoteNodes?: () => StoredRemoteNode[];
  isPeerOnline?: (peerId: string) => boolean;
  resolveRemoteNodeName?: (peerId: string) => string | null | undefined;
  listTaskPtySnapshots?: typeof listManagedPtySnapshotsForTask;
  listAllPtySnapshots?: typeof listAllManagedPtySnapshots;
  remoteMembersQuerier?: RemoteMembersQuerier | null;
  /** Short-window content fingerprint dedup window in ms (default 12_000; 0 disables). */
  recentContentDedupWindowMs?: number;
  /** Clock provider for deterministic testing (default Date.now). */
  now?: () => number;
};

type AgentDisplayMeta = {
  id: string;
  nodeId: string;
  name: string;
  isCoordinator: boolean;
  sessionId: string | null;
  avatarPokemonId: number | null;
  status?: string;
};

/**
 * FRIDAY v3.0.0 Local-First Group Chat Service:
 * - Permanent `peerId` + `user:global` everywhere (zero `'local'`/`'hub'` perspective rewriting).
 * - All writes flow through `syncService.emitLocalOp` -> `applySyncOps`.
 * - Reads avatars/names/participants 100% locally from `replicated_agents` + `replicated_nodes`.
 * - Offline write guard (`OWNER_NODE_OFFLINE`) on offline-owned DMs & project groups;
 *   main group / local project groups skip offline `@mentions` and return `skippedOfflineMentions`.
 * - `sort_key` pagination (`beforeCursor`/`afterCursor`) and Max-CRDT `replicated_read_cursors`.
 */
export function createGroupChatService(dependencies: GroupChatServiceDependencies = {}) {
  const repository = dependencies.repository ?? groupChatDb;
  const agentsRepository = dependencies.agentsRepository ?? workbenchAgentsDb;
  const tasksService = dependencies.tasksService;
  const syncService = dependencies.syncService;
  const workbenchRoot = path.resolve(
    dependencies.workbenchRoot ?? (process.env.WORKBENCH_ROOT || process.env.WORKSPACES_ROOT || process.cwd()),
  );
  const homeDir = path.resolve(dependencies.homeDir ?? os.homedir());
  const assetsDir = path.resolve(dependencies.assetsDir ?? getDefaultGroupAssetsDir(homeDir));

  const getNodeId = (): string => {
    const fromSync = syncService?.getSelfPeerId?.()?.trim();
    if (fromSync) return fromSync;
    const fromDep = dependencies.getNodeId?.()?.trim();
    if (fromDep) return fromDep;
    return 'node-self';
  };
  const getNodeName = dependencies.getNodeName ?? (() => getLocalMachineName());
  const getUserDisplayName = dependencies.getUserDisplayName ?? readUserDisplayNameFromPreferences;
  const listTaskPtySnapshots = dependencies.listTaskPtySnapshots ?? listManagedPtySnapshotsForTask;
  const listAllPtySnapshots = dependencies.listAllPtySnapshots ?? listAllManagedPtySnapshots;
  const now = dependencies.now ?? Date.now;
  const recentContentDedupWindowMs = Math.max(
    0,
    dependencies.recentContentDedupWindowMs ?? DEFAULT_RECENT_CONTENT_DEDUP_WINDOW_MS,
  );
  const recentSentByFingerprint = new Map<string, { msgUid: string; expiresAt: number }>();
  const inFlightContentSends = new Map<string, Promise<GroupMessageRecord | null>>();

  const pruneExpiredContentDedupEntries = (nowMs: number): void => {
    for (const [key, entry] of recentSentByFingerprint.entries()) {
      if (entry.expiresAt <= nowMs) {
        recentSentByFingerprint.delete(key);
      }
    }
    while (recentSentByFingerprint.size >= RECENT_CONTENT_DEDUP_MAX_ENTRIES) {
      const oldestKey = recentSentByFingerprint.keys().next().value;
      if (oldestKey === undefined) break;
      recentSentByFingerprint.delete(oldestKey);
    }
  };

  const isSelfNodeId = (candidate?: string | null): boolean => {
    const trimmed = candidate?.trim() || '';
    return Boolean(trimmed && trimmed === getNodeId());
  };

  const isPeerOnline = (peerId: string): boolean => {
    const clean = peerId.trim();
    if (!clean || clean === getNodeId()) return true;
    if (dependencies.isPeerOnline) return dependencies.isPeerOnline(clean);
    return true;
  };

  const getAllowedPeerIds = (): Set<string> => {
    const allowed = new Set<string>([getNodeId()]);
    for (const node of dependencies.listRemoteNodes?.() ?? []) {
      const pid = (node.peerId || node.id || '').trim();
      if (pid) allowed.add(pid);
    }
    // B30: Allow active non-purged 2-hop relay peers present in `replicated_nodes`
    // while still filtering dead orphan legacy peerIds (unpaired peers are purged from `replicated_nodes`).
    if (syncService) {
      for (const repNode of syncService.repository.listReplicatedNodes()) {
        const pid = repNode.peerId?.trim();
        if (pid) allowed.add(pid);
      }
    }
    return allowed;
  };

  /**
   * Generic zero-hardcoding guard against unpaired/orphan old peerId channels:
   * checks `projectNodeId`, ALL DM channel key formats (`agent:`, `session:`, `task:`),
   * AND every non-user participant's `nodeId` against the live paired `allowedPeerIds` set.
   */
  const isChannelAllowedForPeerSet = (
    channel: Pick<GroupChannelRecord, 'id' | 'kind' | 'projectNodeId' | 'participants'>,
    allowedPeerIds: ReadonlySet<string>,
  ): boolean => {
    if (channel.id === MAIN_GROUP_CHANNEL_ID) return true;
    if (channel.projectNodeId) {
      return allowedPeerIds.has(channel.projectNodeId.trim());
    }
    if (channel.kind === 'dm') {
      const parsedDm = parseCanonicalDmChannelId(channel.id);
      if (parsedDm) {
        for (const key of parsedDm) {
          if (key === USER_GLOBAL_ID) continue;
          const parsedKey = parseParticipantKey(key);
          if (parsedKey?.nodeId && !allowedPeerIds.has(parsedKey.nodeId)) {
            return false;
          }
        }
      }
      for (const participant of channel.participants ?? []) {
        if (participant.kind === 'user') continue;
        const pNodeId = participant.nodeId?.trim();
        if (pNodeId && !allowedPeerIds.has(pNodeId)) {
          return false;
        }
      }
    }
    return true;
  };

  /**
   * Collapses duplicate DM channels that resolve to the same canonical `(peerId, agentId)` pair
   * (e.g. a canonical `dm:agent:<peer>:<agent>__user:global` alongside a legacy `dm:session:...`
   * or `dm:task:...` channel synced from history), preferring the canonical `dm:agent:` ID,
   * preserving the freshest activity preview, and keeping `winner.unreadCount` (so hidden legacy
   * duplicates never produce unclearable ghost unread badges).
   */
  const deduplicateDmChannelSummaries = (
    channels: GroupChannelSummary[],
    lookup: ReadonlyMap<string, AgentDisplayMeta>,
  ): GroupChannelSummary[] => {
    const result: GroupChannelSummary[] = [];
    const dmIndexByCanonicalKey = new Map<string, number>();

    const resolveDmCanonicalDedupKey = (ch: GroupChannelSummary): string | null => {
      if (ch.kind !== 'dm') return null;
      const parsedDm = parseCanonicalDmChannelId(ch.id);
      const rawKeys = parsedDm ?? ch.participants.map((p) => p.key).filter(Boolean);
      if (rawKeys.length < 2) return null;

      const normalizedKeys: string[] = [];
      for (const rawKey of rawKeys) {
        if (rawKey === USER_GLOBAL_ID) {
          normalizedKeys.push(USER_GLOBAL_ID);
          continue;
        }
        const parsed = parseParticipantKey(rawKey);
        if (!parsed) {
          normalizedKeys.push(rawKey);
          continue;
        }
        const matchingParticipant = ch.participants.find((p) => p.key === rawKey);
        const directAgentId = parsed.agentId?.trim() || matchingParticipant?.agentId?.trim() || null;
        const taskId = parsed.taskId?.trim() || matchingParticipant?.taskId?.trim() || null;
        const sessionId = parsed.sessionId?.trim() || matchingParticipant?.sessionId?.trim() || null;
        const meta = resolveAgentMeta(lookup, parsed.nodeId, directAgentId ?? taskId, sessionId);
        const canonicalAgentId = meta?.id || directAgentId;
        if (canonicalAgentId) {
          normalizedKeys.push(buildAgentParticipantKey(parsed.nodeId, canonicalAgentId));
        } else {
          normalizedKeys.push(rawKey);
        }
      }

      const uniqueSorted = Array.from(new Set(normalizedKeys)).sort();
      return uniqueSorted.length >= 2 ? `dm:${uniqueSorted.join('__')}` : null;
    };

    const scoreChannel = (ch: GroupChannelSummary, canonicalKey: string): number => {
      let score = ch.hidden ? -2_000 : 0;
      if (ch.id === canonicalKey) score += 1_000;
      if (ch.lastMessageSortKey) score += 100;
      return score;
    };

    for (const ch of channels) {
      const canonicalKey = resolveDmCanonicalDedupKey(ch);
      if (!canonicalKey) {
        result.push(ch);
        continue;
      }
      const existingIdx = dmIndexByCanonicalKey.get(canonicalKey);
      if (existingIdx === undefined) {
        dmIndexByCanonicalKey.set(canonicalKey, result.length);
        result.push(ch);
        continue;
      }
      const existing = result[existingIdx];
      const existingScore = scoreChannel(existing, canonicalKey);
      const nextScore = scoreChannel(ch, canonicalKey);
      const nextIsBetter =
        nextScore !== existingScore
          ? nextScore > existingScore
          : (ch.lastMessageSortKey ?? '') > (existing.lastMessageSortKey ?? '');
      const winner = nextIsBetter ? ch : existing;
      const loser = nextIsBetter ? existing : ch;
      const useLoserPreview = (loser.lastMessageSortKey ?? '') > (winner.lastMessageSortKey ?? '');
      result[existingIdx] = {
        ...winner,
        ...(useLoserPreview
          ? {
              lastMessageSortKey: loser.lastMessageSortKey,
              lastMessagePreview: loser.lastMessagePreview,
              lastMessageAt: loser.lastMessageAt,
              lastSenderName: loser.lastSenderName,
            }
          : {}),
      };
    }

    return result;
  };

  const resolveNodeDisplayName = (peerId: string): string => {
    const clean = peerId.trim();
    if (!clean || clean === getNodeId()) return getNodeName();
    const fromFn = dependencies.resolveRemoteNodeName?.(clean)?.trim();
    if (fromFn) return fromFn;
    const repNode = syncService?.repository.getReplicatedNode(clean);
    if (repNode?.displayName) return repNode.displayName;
    const stored = dependencies.getRemoteNodeById?.(clean);
    if (stored) return deriveNodeDisplayName(stored.name, stored.url, stored.remoteHostname);
    return clean;
  };

  // ---- Local-First Agent Meta Index (local `workbench_agents` + `replicated_agents`, zero HTTP) ----

  function buildAgentMetaIndex(): Map<string, AgentDisplayMeta> {
    const byKey = new Map<string, AgentDisplayMeta>();
    const selfId = getNodeId();
    const fallbackRemoteAgents: AgentDisplayMeta[] = [];
    try {
      for (const ag of agentsRepository.listAgents({ includeArchived: true })) {
        const agNodeId = ag.nodeId?.trim() || selfId;
        const entry: AgentDisplayMeta = {
          id: ag.id,
          nodeId: agNodeId,
          name: ag.name,
          isCoordinator: Boolean(ag.isCoordinator),
          sessionId: ag.sessionId,
          avatarPokemonId: normalizeValidPokemonId(ag.avatarPokemonId),
          status: ag.status,
        };
        if (agNodeId === selfId) {
          byKey.set(`${selfId}\0${ag.id}`, entry);
        } else {
          fallbackRemoteAgents.push(entry);
        }
      }
    } catch {
      // Isolated tests may not initialize workbench_agents.
    }
    if (syncService) {
      for (const rep of syncService.repository.listReplicatedAgents({ includeArchived: true })) {
        const key = `${rep.ownerPeerId}\0${rep.agentId}`;
        if (!byKey.has(key)) {
          byKey.set(key, {
            id: rep.agentId,
            nodeId: rep.ownerPeerId,
            name: rep.name,
            isCoordinator: Boolean(rep.isCoordinator),
            sessionId: rep.boundSessionId,
            avatarPokemonId: normalizeValidPokemonId(rep.avatarPokemonId),
            status: rep.status,
          });
        }
      }
    }
    for (const remote of fallbackRemoteAgents) {
      const key = `${remote.nodeId}\0${remote.id}`;
      if (!byKey.has(key)) {
        byKey.set(key, remote);
      }
    }
    return byKey;
  }

  function resolveAgentMeta(
    lookup: ReadonlyMap<string, AgentDisplayMeta>,
    peerId: string,
    agentId?: string | null,
    sessionId?: string | null,
  ): AgentDisplayMeta | null {
    const cleanPeer = peerId.trim();
    const cleanAgent = agentId?.trim();
    if (cleanPeer && cleanAgent) {
      const direct = lookup.get(`${cleanPeer}\0${cleanAgent}`);
      if (direct) return direct;
    }
    const cleanSession = sessionId?.trim().toLowerCase();
    if (cleanPeer && cleanSession) {
      for (const meta of lookup.values()) {
        if (meta.nodeId === cleanPeer && meta.sessionId?.trim().toLowerCase() === cleanSession) {
          return meta;
        }
      }
    }
    if (cleanPeer && cleanAgent === OWNER_TASK_ID) {
      let fallbackCoord: AgentDisplayMeta | null = null;
      for (const meta of lookup.values()) {
        if (meta.nodeId !== cleanPeer || meta.status === 'archived') continue;
        if (isCoordinatorAgentId(meta.id, { isCoordinator: meta.isCoordinator })) {
          if (meta.id === OWNER_TASK_ID || meta.id.endsWith('-high')) {
            return meta;
          }
          if (!fallbackCoord) fallbackCoord = meta;
        }
      }
      if (fallbackCoord) return fallbackCoord;
    }
    return null;
  }

  function localizeMessageAttachmentsAndArtifacts(msg: GroupMessageRecord): {
    attachments: GroupMessageAttachment[];
    artifacts: string[];
  } {
    const rawAttachments = Array.isArray(msg.attachments) ? msg.attachments : [];
    const rawArtifacts = Array.isArray(msg.artifacts) ? msg.artifacts : [];
    if (!syncService || rawAttachments.length === 0) {
      return { attachments: rawAttachments, artifacts: rawArtifacts };
    }

    const selfPeerId = getNodeId();
    const isRemoteMessage = Boolean(msg.nodeId && msg.nodeId !== selfPeerId);
    let attachmentsChanged = false;

    const localizedImageInfo: Array<{
      localPath: string;
      originalPath?: string;
      filename?: string;
    }> = [];

    const nextAttachments: GroupMessageAttachment[] = rawAttachments.map((att) => {
      if (att.kind !== 'image' || !att.sha256) {
        return att;
      }
      const readyBlob = syncService.blobStore.getReadyBlob(att.sha256);
      if (!readyBlob?.localPath) {
        return att;
      }
      localizedImageInfo.push({
        localPath: readyBlob.localPath,
        ...(att.originalPath ? { originalPath: att.originalPath } : {}),
        ...(att.filename ? { filename: att.filename } : {}),
      });
      if (att.localPath === readyBlob.localPath) {
        return att;
      }
      attachmentsChanged = true;
      return {
        ...att,
        localPath: readyBlob.localPath,
      };
    });

    if (localizedImageInfo.length === 0) {
      return {
        attachments: attachmentsChanged ? nextAttachments : rawAttachments,
        artifacts: rawArtifacts,
      };
    }

    const usedLocalPaths = new Set<string>();
    const matchLocalizedPathForArtifact = (artifactPath: string, index: number): string | null => {
      const trimmed = artifactPath.trim();
      for (const info of localizedImageInfo) {
        if (info.originalPath && info.originalPath.trim() === trimmed) {
          return info.localPath;
        }
      }
      const artifactBase = path.basename(trimmed.replace(/\\/g, '/'));
      if (artifactBase) {
        for (const info of localizedImageInfo) {
          if (info.filename && info.filename === artifactBase) {
            return info.localPath;
          }
        }
      }
      if (rawArtifacts.length === localizedImageInfo.length && localizedImageInfo[index]) {
        return localizedImageInfo[index].localPath;
      }
      return null;
    };

    let artifactsChanged = false;
    const nextArtifacts: string[] = rawArtifacts.map((artifactPath, idx) => {
      const matchedLocal = matchLocalizedPathForArtifact(artifactPath, idx);
      if (!matchedLocal) {
        return artifactPath;
      }
      const existsLocally = !isRemoteMessage && fs.existsSync(artifactPath);
      if (isRemoteMessage || !existsLocally) {
        usedLocalPaths.add(matchedLocal);
        if (artifactPath !== matchedLocal) {
          artifactsChanged = true;
        }
        return matchedLocal;
      }
      usedLocalPaths.add(matchedLocal);
      return artifactPath;
    });

    for (const info of localizedImageInfo) {
      if (!usedLocalPaths.has(info.localPath) && !nextArtifacts.includes(info.localPath)) {
        nextArtifacts.push(info.localPath);
        artifactsChanged = true;
      }
    }

    return {
      attachments: attachmentsChanged ? nextAttachments : rawAttachments,
      artifacts: artifactsChanged ? nextArtifacts : rawArtifacts,
    };
  }

  function hydrateMessage(msg: GroupMessageRecord, lookup: ReadonlyMap<string, AgentDisplayMeta>): GroupMessageRecord {
    const meta = resolveAgentMeta(lookup, msg.nodeId, msg.agentId ?? msg.taskId, msg.sessionId);
    const isAgentSender = msg.senderType !== 'user' && msg.senderType !== 'system';
    // B34: Always prefer latest authoritative `avatarPokemonId` from local/replicated agent registry
    // so evolved agents immediately refresh historical message avatars.
    const avatarPokemonId = (isAgentSender ? meta?.avatarPokemonId : null) ?? msg.avatarPokemonId ?? meta?.avatarPokemonId ?? null;
    const nodeName = msg.nodeName || resolveNodeDisplayName(msg.nodeId);
    // B40-B1: Localize synced image attachment paths for remote agents & MCP `read_group_messages`.
    const { attachments, artifacts } = localizeMessageAttachmentsAndArtifacts(msg);
    return {
      ...msg,
      nodeName,
      attachments,
      artifacts,
      ...(avatarPokemonId !== null ? { avatarPokemonId } : {}),
      ...(isAgentSender && meta?.name ? { senderName: meta.name } : {}),
    };
  }

  function hydrateMessages(messages: GroupMessageRecord[]): GroupMessageRecord[] {
    if (messages.length === 0) return [];
    const lookup = buildAgentMetaIndex();
    return messages.map((msg) => hydrateMessage(msg, lookup));
  }

  async function waitForMessageBlobsReady(
    messages: readonly GroupMessageRecord[],
    options?: { maxWaitMs?: number; pollIntervalMs?: number },
  ): Promise<{ allReady: boolean; pendingSha256s: string[] }> {
    if (!syncService || messages.length === 0) {
      return { allReady: true, pendingSha256s: [] };
    }
    const shaSet = new Set<string>();
    for (const msg of messages) {
      for (const att of msg.attachments ?? []) {
        if (att.kind === 'image' && att.sha256?.trim()) {
          shaSet.add(att.sha256.trim());
        }
      }
    }
    if (shaSet.size === 0) {
      return { allReady: true, pendingSha256s: [] };
    }

    const collectPending = (): string[] =>
      [...shaSet].filter((sha) => !syncService.blobStore.getReadyBlob(sha)?.localPath);

    let pending = collectPending();
    if (pending.length === 0) {
      return { allReady: true, pendingSha256s: [] };
    }

    const maxWaitMs = Math.max(0, options?.maxWaitMs ?? 6_000);
    const pollIntervalMs = Math.max(10, Math.min(options?.pollIntervalMs ?? 100, Math.max(10, maxWaitMs || 100)));
    const deadline = Date.now() + maxWaitMs;

    const blobStoreWithEnsure = syncService.blobStore as typeof syncService.blobStore & {
      ensureBlobReady?: (sha256: string) => Promise<unknown>;
    };

    if (typeof blobStoreWithEnsure.ensureBlobReady === 'function') {
      const ensurePromise = Promise.allSettled(
        pending.map((sha) => blobStoreWithEnsure.ensureBlobReady!(sha)),
      );
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(resolve, maxWaitMs);
        timeoutHandle.unref?.();
      });
      await Promise.race([ensurePromise, timeoutPromise]);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      pending = collectPending();
      if (pending.length === 0 || Date.now() >= deadline) {
        return { allReady: pending.length === 0, pendingSha256s: pending };
      }
    } else {
      syncService.triggerMissingBlobPull();
    }

    while (pending.length > 0 && Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(pollIntervalMs, remaining));
        timer.unref?.();
      });
      pending = collectPending();
    }

    return {
      allReady: pending.length === 0,
      pendingSha256s: pending,
    };
  }

  function resolveChannelOwnerPeerId(channel: Pick<GroupChannelRecord, 'id' | 'kind' | 'projectNodeId'>): string | null {
    if (channel.id === MAIN_GROUP_CHANNEL_ID) return null;
    if (isProjectGroupChannelId(channel.id)) {
      return channel.projectNodeId?.trim() || null;
    }
    if (channel.kind === 'dm') {
      const parsed = parseCanonicalDmChannelId(channel.id);
      if (!parsed) return null;
      const selfId = getNodeId();
      const nonSelfRemotePeers: string[] = [];
      for (const key of parsed) {
        if (key === USER_GLOBAL_ID) continue;
        const parsedKey = parseParticipantKey(key);
        if (parsedKey?.nodeId && parsedKey.nodeId !== selfId) {
          nonSelfRemotePeers.push(parsedKey.nodeId);
        }
      }
      return nonSelfRemotePeers[0] ?? null;
    }
    return null;
  }

  function isChannelOwnerOffline(
    channel: Pick<GroupChannelRecord, 'id' | 'kind' | 'projectNodeId' | 'participants'>,
    callerActorKey: string = USER_GLOBAL_ID,
  ): boolean {
    if (channel.id === MAIN_GROUP_CHANNEL_ID) return false;
    if (channel.kind === 'dm') {
      return isDmWriteBlockedByOfflinePeer({
        participants: channel.participants ?? [],
        callerActorKey,
        selfPeerId: getNodeId(),
        isPeerReachable: isPeerOnline,
      });
    }
    const ownerPeerId = resolveChannelOwnerPeerId(channel);
    if (!ownerPeerId || ownerPeerId === getNodeId()) return false;
    return !isPeerOnline(ownerPeerId);
  }

  function hydrateChannelSummary(
    summary: GroupChannelSummary,
    lookup: ReadonlyMap<string, AgentDisplayMeta>,
    readerId = USER_GLOBAL_ID,
  ): GroupChannelSummary {
    const scrubArchivedMembers = isProjectGroupChannelId(summary.id) && summary.projectStatus !== 'archived';
    const participants: GroupChannelParticipant[] = [];
    for (const p of summary.participants) {
      if (p.kind === 'user') {
        participants.push({ ...p, key: USER_GLOBAL_ID, label: getUserDisplayName() });
        continue;
      }
      const keyAgentId = parseCanonicalAgentKey(p.key)?.agentId ?? null;
      const meta = resolveAgentMeta(lookup, p.nodeId, p.agentId ?? keyAgentId ?? p.taskId, p.sessionId);
      if (scrubArchivedMembers && meta?.status === 'archived') {
        continue;
      }
      const avatarPokemonId = meta?.avatarPokemonId ?? p.avatarPokemonId ?? null;
      // B28: Refresh stale historical `participant.sessionId` with authoritative `meta.sessionId`
      // from local/replicated agents so both ends reflect the agent's current live session.
      const authoritativeSessionId = meta?.sessionId?.trim() || null;
      participants.push({
        ...p,
        nodeName: p.nodeName || resolveNodeDisplayName(p.nodeId),
        ...(meta?.id && !p.agentId ? { agentId: meta.id } : {}),
        ...(authoritativeSessionId ? { sessionId: authoritativeSessionId } : {}),
        ...(meta?.name ? { label: meta.name } : {}),
        ...(avatarPokemonId !== null ? { avatarPokemonId } : {}),
      });
    }
    let lastSenderName = summary.lastSenderName;
    if (summary.lastSenderType === 'user') {
      lastSenderName = getUserDisplayName();
    } else if (summary.lastSenderType === 'member' || summary.lastSenderType === 'owner') {
      const lastMeta = resolveAgentMeta(
        lookup,
        summary.lastSenderNodeId ?? '',
        summary.lastSenderAgentId ?? summary.lastSenderTaskId,
        summary.lastSenderSessionId,
      );
      if (lastMeta?.name) {
        lastSenderName = lastMeta.name;
      }
    }
    const ownerOffline = isChannelOwnerOffline(summary, readerId);
    const suppressOversightUnread = readerId === USER_GLOBAL_ID && isAgentToAgentDmChannel(summary);
    return {
      ...summary,
      participants,
      lastSenderName,
      ownerOffline,
      ...(suppressOversightUnread ? { unreadCount: 0 } : {}),
    };
  }

  // ---- WebSocket clients, Desktop SSE notifications & Event Listeners ----

  const wsClients = new Map<GroupWebSocketLike, { visibility: ClientVisibilityState }>();
  const desktopNotificationListeners = new Set<(event: GroupNotificationEvent) => void>();
  const messageDeletedListeners = new Set<
    (event: {
      channelId: string;
      msgUid: string;
      deletedAt: string;
      channel?: GroupChannelSummary;
      channelUnreadCount?: number;
      totalUnreadCount: number;
    }) => void
  >();
  const messageCreatedListeners = new Set<(message: GroupMessageRecord, meta: GroupMessageOriginMeta) => void>();

  const broadcastWsFrame = (payload: Record<string, unknown>): void => {
    const serialized = JSON.stringify(payload);
    for (const [ws] of [...wsClients.entries()]) {
      if (ws.readyState !== WS_OPEN_STATE) {
        wsClients.delete(ws);
        continue;
      }
      try {
        ws.send(serialized);
      } catch {
        wsClients.delete(ws);
      }
    }
  };

  const hasVisibleWebSocketClient = (): boolean => {
    for (const [ws, state] of wsClients.entries()) {
      if (ws.readyState === WS_OPEN_STATE && state.visibility === 'visible') {
        return true;
      }
    }
    return false;
  };

  const getUserUnreadCount = (channelId?: string): number => {
    if (channelId) {
      const ch = repository.getChannelById(channelId);
      if (ch && isAgentToAgentDmChannel(ch)) {
        return 0;
      }
      return repository.countUnread(USER_GLOBAL_ID, {
        channelId,
        excludeSenderTypes: ['user', 'system'],
      });
    }
    const allowedPeerIds = getAllowedPeerIds();
    const lookup = buildAgentMetaIndex();
    const summaries = repository.listChannelsWithSummaries(USER_GLOBAL_ID, {
      allowedPeerIds,
      includeHidden: false,
    });
    const visibleAllowed = summaries.filter(
      (ch) =>
        ch.projectStatus !== 'archived'
        && !ch.hidden
        && !isAgentToAgentDmChannel(ch)
        && isChannelAllowedForPeerSet(ch, allowedPeerIds),
    );
    const deduped = deduplicateDmChannelSummaries(visibleAllowed, lookup);
    let total = 0;
    for (const ch of deduped) {
      total += ch.unreadCount;
    }
    return total;
  };

  const OWNER_DEFAULT_AVATAR_POKEMON_ID = 493;

  const resolveNotificationSenderAvatarPokemonId = (
    message: GroupMessageRecord,
    channel: GroupChannelRecord | null,
  ): number | null => {
    if (message.senderType === 'user' || message.senderType === 'system') {
      return null;
    }
    const lookup = buildAgentMetaIndex();
    const isOwnerSender =
      message.senderType === 'owner'
      || message.taskId === OWNER_TASK_ID
      || isCoordinatorAgentId(message.agentId);
    const directMeta = resolveAgentMeta(
      lookup,
      message.nodeId,
      message.agentId ?? (isOwnerSender ? OWNER_TASK_ID : message.taskId),
      message.sessionId,
    );
    const ownerFallbackMeta =
      !directMeta && isOwnerSender
        ? resolveAgentMeta(lookup, message.nodeId, OWNER_TASK_ID, message.sessionId)
        : null;
    const authoritative = directMeta?.avatarPokemonId ?? ownerFallbackMeta?.avatarPokemonId ?? null;
    if (authoritative !== null) {
      return authoritative;
    }
    const msgAvatar = normalizeValidPokemonId(message.avatarPokemonId);
    if (msgAvatar !== null) {
      return msgAvatar;
    }
    if (channel?.participants?.length) {
      const cleanAgent = message.agentId?.trim() || null;
      const cleanTask = message.taskId?.trim() || null;
      const cleanSession = message.sessionId?.trim().toLowerCase() || null;
      const matchedParticipant = channel.participants.find((p) => {
        if (p.kind === 'user') return false;
        if (p.nodeId && message.nodeId && p.nodeId !== message.nodeId) return false;
        if (cleanAgent && p.agentId?.trim() === cleanAgent) return true;
        if (cleanSession && p.sessionId?.trim().toLowerCase() === cleanSession) return true;
        if (cleanTask && p.taskId?.trim() === cleanTask) return true;
        return false;
      });
      const participantAvatar = normalizeValidPokemonId(matchedParticipant?.avatarPokemonId);
      if (participantAvatar !== null) {
        return participantAvatar;
      }
    }
    return isOwnerSender ? OWNER_DEFAULT_AVATAR_POKEMON_ID : null;
  };

  const dispatchNotificationIfNeeded = (message: GroupMessageRecord): GroupNotificationEvent | null => {
    const reason = evaluateUserNotificationReason(message);
    if (!reason) return null;
    const channel = repository.getChannelById(message.channelId);
    const channelTitle = channel?.title?.trim() || null;
    const senderAvatarPokemonId = resolveNotificationSenderAvatarPokemonId(message, channel);
    const { title, body } = buildNotificationCopy(message, { channelTitle });
    const target: 'browser' | 'desktop' = hasVisibleWebSocketClient() ? 'browser' : 'desktop';
    const event: GroupNotificationEvent = {
      id: `notif-${message.msgUid}`,
      msgUid: message.msgUid,
      sortKey: message.sortKey,
      channelId: message.channelId,
      channelTitle,
      title,
      body,
      reason,
      target,
      taskId: message.taskId,
      taskTitle: message.taskTitle,
      agentId: message.agentId ?? null,
      sessionId: message.sessionId,
      provider: message.provider,
      nodeId: message.nodeId,
      nodeName: message.nodeName,
      senderType: message.senderType,
      senderName: message.senderName,
      senderAvatarPokemonId,
      createdAt: message.createdAt,
    };

    if (target === 'browser') {
      broadcastWsFrame({
        type: 'group_chat.notification',
        notification: event,
        totalUnreadCount: getUserUnreadCount(),
      });
    } else {
      for (const listener of [...desktopNotificationListeners]) {
        try {
          listener(event);
        } catch {
          // Non-fatal SSE listener error.
        }
      }
    }
    return event;
  };

  /**
   * Emits a lightweight ephemeral `member_error` toast/desktop notification without persisting
   * a chat message or creating a new member error state machine (e.g. wakeup early-exit / turn error).
   */
  const emitMemberErrorNotification = (
    input: EmitMemberErrorNotificationInput,
  ): GroupNotificationEvent => {
    const channelId = input.channelId?.trim() || MAIN_GROUP_CHANNEL_ID;
    const channel = repository.getChannelById(channelId);
    const channelTitle = channel?.title?.trim() || null;
    const selfId = getNodeId();
    const selfName = getNodeName();
    const cleanAgentId = input.agentId?.trim() || null;
    const cleanTaskId = input.taskId?.trim() || null;
    const cleanSessionId = input.sessionId?.trim() || null;
    const lookup = buildAgentMetaIndex();
    const senderMeta = resolveAgentMeta(lookup, selfId, cleanAgentId ?? cleanTaskId, cleanSessionId);
    const isOwnerSender = Boolean(
      cleanTaskId === OWNER_TASK_ID
      || isCoordinatorAgentId(cleanAgentId, { isCoordinator: senderMeta?.isCoordinator }),
    );
    const senderType: GroupMessageSenderType = isOwnerSender ? 'owner' : 'member';
    const senderName =
      input.senderName?.trim()
      || senderMeta?.name
      || input.taskTitle?.trim()
      || (isOwnerSender ? OWNER_DISPLAY_NAME : cleanTaskId || cleanAgentId || 'Agent');
    const senderAvatarPokemonId =
      senderMeta?.avatarPokemonId
      ?? (isOwnerSender ? OWNER_DEFAULT_AVATAR_POKEMON_ID : null);
    const target: 'browser' | 'desktop' = hasVisibleWebSocketClient() ? 'browser' : 'desktop';
    const event: GroupNotificationEvent = {
      id: `notif-wakeup-err-${crypto.randomUUID()}`,
      msgUid: '',
      sortKey: '',
      channelId,
      channelTitle,
      title: input.title.trim(),
      body: input.body.trim(),
      reason: 'member_error',
      target,
      taskId: cleanTaskId,
      taskTitle: input.taskTitle?.trim() || null,
      agentId: cleanAgentId ?? senderMeta?.id ?? null,
      sessionId: cleanSessionId,
      provider: input.provider?.trim() || null,
      nodeId: selfId,
      nodeName: selfName,
      senderType,
      senderName,
      senderAvatarPokemonId,
      createdAt: new Date().toISOString(),
    };

    if (target === 'browser') {
      broadcastWsFrame({
        type: 'group_chat.notification',
        channelId,
        notification: event,
        totalUnreadCount: getUserUnreadCount(),
      });
    } else {
      for (const listener of [...desktopNotificationListeners]) {
        try {
          listener(event);
        } catch {
          // Non-fatal SSE listener error.
        }
      }
    }
    return event;
  };

  // Bridge sync_delta -> `/ws/group` AND remote live messages -> `onMessageCreated` + notifications.
  if (syncService) {
    syncService.onSyncDelta((delta: SyncDeltaEvent) => {
      broadcastWsFrame(delta);
    });
    syncService.blobStore.onBlobReady?.((blob) => {
      const changedChannels = syncService.repository.findChannelIdsForBlob?.(blob.sha256) ?? [];
      broadcastWsFrame({
        type: 'group_chat.blob_ready',
        sha256: blob.sha256,
        mimeType: blob.mimeType,
        sizeBytes: blob.sizeBytes,
        changedChannels,
      });
    });
    syncService.onOpsApplied((appliedOps: SyncOpRecord[]) => {
      const selfPeerId = getNodeId();
      let lookupCache: ReadonlyMap<string, AgentDisplayMeta> | null = null;
      const getLookup = () => {
        if (!lookupCache) lookupCache = buildAgentMetaIndex();
        return lookupCache;
      };

      // Wave 3 sync persistence hook: runs synchronously BEFORE `onLiveOpsApplied` and BEFORE
      // `emitLocalOp` returns, keeping `group_channels.default_responder` and `group_messages.delivery_mode`
      // consistent across both local writes and cross-node sync ops without editing `sync.db.ts`.
      for (const op of appliedOps) {
        if (op.domain === 'channel' && op.opType === 'upsert' && 'defaultResponder' in op.payload) {
          const chId =
            (typeof op.payload.id === 'string' && op.payload.id.trim())
            || (typeof op.payload.channelId === 'string' && op.payload.channelId.trim())
            || op.entityKey;
          const parsedResponder = normalizeGroupChannelDefaultResponder(op.payload.defaultResponder);
          if (chId && parsedResponder !== undefined) {
            repository.setChannelDefaultResponder(chId, parsedResponder, { bumpRev: false });
            if (op.originPeerId !== selfPeerId) {
              const rawSummary = repository.getChannelSummary(chId, USER_GLOBAL_ID);
              if (rawSummary) {
                const summary = hydrateChannelSummary(rawSummary, getLookup(), USER_GLOBAL_ID);
                broadcastWsFrame({
                  type: 'group_chat.channel',
                  channel: summary,
                  totalUnreadCount: getUserUnreadCount(),
                });
              }
            }
          }
        } else if (op.domain === 'message' && op.opType === 'append' && 'deliveryMode' in op.payload) {
          const msgUid =
            (typeof op.payload.msgUid === 'string' && op.payload.msgUid.trim())
            || op.entityKey;
          const parsedMode = parseGroupMessageDeliveryMode(op.payload.deliveryMode);
          if (msgUid && parsedMode) {
            repository.setMessageDeliveryMode(msgUid, parsedMode);
          }
        }
      }

      const deleteOps = appliedOps.filter(
        (op) => op.domain === 'message' && op.opType === 'delete' && op.originPeerId !== selfPeerId,
      );
      if (deleteOps.length === 0) return;
      const lookup = getLookup();
      for (const op of deleteOps) {
        const msgUid = typeof op.payload.msgUid === 'string' && op.payload.msgUid.trim()
          ? op.payload.msgUid.trim()
          : op.entityKey;
        const payloadChannelId = typeof op.payload.channelId === 'string' && op.payload.channelId.trim()
          ? op.payload.channelId.trim()
          : '';
        const storedRow = !payloadChannelId
          ? repository.getMessageByUid(msgUid, { includeDeleted: true })
          : null;
        const channelId = payloadChannelId || storedRow?.channelId || MAIN_GROUP_CHANNEL_ID;
        const deletedAt = typeof op.payload.deletedAt === 'string' && op.payload.deletedAt.trim()
          ? op.payload.deletedAt.trim()
          : new Date().toISOString();
        const rawSummary = repository.getChannelSummary(channelId, USER_GLOBAL_ID);
        const summary = rawSummary ? hydrateChannelSummary(rawSummary, lookup, USER_GLOBAL_ID) : undefined;
        const totalUnreadCount = getUserUnreadCount();
        broadcastWsFrame({
          type: 'group_chat.message_deleted',
          channelId,
          msgUid,
          deletedAt,
          ...(summary ? { channel: summary, channelUnreadCount: summary.unreadCount } : {}),
          unreadCount: totalUnreadCount,
          totalUnreadCount,
        });
        for (const listener of [...messageDeletedListeners]) {
          try {
            listener({
              channelId,
              msgUid,
              deletedAt,
              ...(summary ? { channel: summary, channelUnreadCount: summary.unreadCount } : {}),
              totalUnreadCount,
            });
          } catch {
            // Non-fatal SSE listener error.
          }
        }
      }
    });
    syncService.onLiveOpsApplied((liveOps: SyncOpRecord[]) => {
      const selfPeerId = getNodeId();
      const lookup = buildAgentMetaIndex();
      for (const op of liveOps) {
        if (op.domain !== 'message') continue;
        if (op.opType === 'delete') continue; // Soft-deletes broadcast via onOpsApplied and NEVER trigger wakeups/notifications.
        if (op.originPeerId === selfPeerId) continue; // Local sends already emit in sendMessage.
        const msgUid = typeof op.payload.msgUid === 'string' ? op.payload.msgUid : op.entityKey;
        const stored = repository.getMessageByUid(msgUid);
        if (!stored) continue;
        const hydrated = hydrateMessage(stored, lookup);
        const channel = repository.getChannelById(hydrated.channelId) ?? undefined;
        const rawSummary = repository.getChannelSummary(hydrated.channelId, USER_GLOBAL_ID);
        if (rawSummary) {
          const summary = hydrateChannelSummary(rawSummary, lookup);
          const totalUnreadCount = getUserUnreadCount();
          broadcastWsFrame({
            type: 'group_chat.message',
            channelId: hydrated.channelId,
            channel: summary,
            message: hydrated,
            unreadCount: totalUnreadCount,
            channelUnreadCount: summary.unreadCount,
            totalUnreadCount,
          });
        }
        dispatchNotificationIfNeeded(hydrated);
        for (const listener of [...messageCreatedListeners]) {
          try {
            listener(hydrated, {
              origin: 'remote',
              sourceNodeId: op.originPeerId,
              isReplay: false,
              ...(channel ? { channel } : {}),
            });
          } catch (error) {
            console.warn('[WARN] GroupChat remote messageCreated listener failed:', error);
          }
        }
      }
    });
  }

  // ---- Members Service ----

  const membersService = createGroupMembersService({
    repository,
    tasksService,
    agentsRepository,
    syncService,
    getNodeId,
    getNodeName,
    listTaskPtySnapshots,
    listAllPtySnapshots,
    initialRemoteMembersQuerier: dependencies.remoteMembersQuerier ?? null,
  });

  // ---- Channel Operations ----

  const stripSessionIdFromParticipants = (
    participants: GroupChannelParticipant[],
  ): GroupChannelParticipant[] =>
    participants.map((p) => {
      if (!('sessionId' in p)) return p;
      const copy = { ...p };
      delete copy.sessionId;
      return copy;
    });

  const persistAndSyncChannel = (input: {
    id: string;
    kind: 'group' | 'dm';
    title: string;
    avatar?: string | null;
    projectNodeId?: string | null;
    projectId?: string | null;
    projectStatus?: WorkbenchTaskStatus | null;
    participants: GroupChannelParticipant[];
    autoWakePausedAt?: string | null;
    autoWakePauseReason?: string | null;
    autoWakeResumed?: boolean;
    defaultResponder?: GroupChannelDefaultResponder | null;
    createdAt?: string;
    updatedAt?: string;
  }): { channel: GroupChannelRecord & { defaultResponder?: GroupChannelDefaultResponder | null }; created: boolean; syncOp?: SyncOpRecord } => {
    const existing = repository.getChannelById(input.id);
    const cleanParticipants = stripSessionIdFromParticipants(input.participants);
    const hasExplicitPauseUpdate = input.autoWakePausedAt !== undefined || input.autoWakePauseReason !== undefined;
    const nextPausedAt = input.autoWakePausedAt !== undefined
      ? (input.autoWakePausedAt ?? null)
      : (existing?.autoWakePausedAt ?? null);
    const nextPauseReason = input.autoWakePauseReason !== undefined
      ? (input.autoWakePauseReason ?? null)
      : (existing?.autoWakePauseReason ?? null);
    const hasExplicitDefaultResponderUpdate = input.defaultResponder !== undefined;
    const nextDefaultResponder = hasExplicitDefaultResponderUpdate
      ? (input.defaultResponder ?? null)
      : (existing?.defaultResponder ?? null);
    if (syncService) {
      const rev = Math.max(
        syncService.repository.getNextChannelRev(input.id),
        (existing?.rev ?? 0) + 1,
      );
      const nowIso = new Date().toISOString();
      const payload: Record<string, unknown> = {
        id: input.id,
        kind: input.kind,
        title: input.title,
        avatar: input.avatar !== undefined ? input.avatar : (existing?.avatar ?? null),
        projectNodeId: input.projectNodeId ?? existing?.projectNodeId ?? null,
        projectId: input.projectId ?? existing?.projectId ?? null,
        projectStatus: input.projectStatus ?? existing?.projectStatus ?? null,
        participants: cleanParticipants,
        rev,
        createdAt: input.createdAt ?? existing?.createdAt ?? nowIso,
        updatedAt: input.updatedAt ?? nowIso,
      };
      // P0-4: Only include autoWakePausedAt / autoWakePauseReason on explicit pause/resume updates,
      // never on ordinary channel upserts (which would falsely trigger circuit-breaker counter resets).
      if (hasExplicitPauseUpdate) {
        payload.autoWakePausedAt = nextPausedAt;
        payload.autoWakePauseReason = nextPauseReason;
        if (input.autoWakeResumed === true) {
          payload.autoWakeResumed = true;
        }
      }
      if (hasExplicitDefaultResponderUpdate || nextDefaultResponder !== null) {
        payload.defaultResponder = nextDefaultResponder;
      }
      const { op } = syncService.emitLocalOp({
        domain: 'channel',
        entityKey: input.id,
        opType: 'upsert',
        payload,
        suppressLiveWakeup: true,
      });
      const stored = repository.getChannelById(input.id)!;
      return { channel: stored, created: !existing, syncOp: op };
    }
    const upserted = repository.upsertChannel({
      ...input,
      participants: cleanParticipants,
      autoWakePausedAt: nextPausedAt,
      autoWakePauseReason: nextPauseReason,
      defaultResponder: nextDefaultResponder,
    });
    return { channel: upserted.channel, created: upserted.created };
  };

  const assertValidDmPeerId = (rawNodeId: string): string => {
    const trimmed = rawNodeId.trim();
    const lower = trimmed.toLowerCase();
    if (
      !trimmed
      || lower === 'local'
      || lower === 'hub'
      || lower === 'user:local'
      || lower.startsWith('hub:')
      || lower.startsWith('user:')
      || trimmed.includes(':')
      || !isValidPeerId(trimmed)
    ) {
      throw new AppError(
        `Invalid or deprecated DM target nodeId "${rawNodeId}". Use a permanent peerId instead of legacy "local", "user:local", or "hub:*" aliases.`,
        {
          code: 'INVALID_DM_TARGET',
          statusCode: 400,
        },
      );
    }
    return trimmed;
  };

  const isDeprecatedLegacyDmIdentifier = (raw?: string | null): boolean => {
    const trimmed = raw?.trim() || '';
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    return (
      lower === 'local'
      || lower === 'user:local'
      || lower === 'hub'
      || lower.startsWith('hub:')
      || lower.startsWith('agent:local:')
      || lower.startsWith('session:local:')
      || lower.startsWith('task:local:')
      || lower.startsWith('agent:hub:')
      || lower.startsWith('session:hub:')
      || lower.startsWith('task:hub:')
    );
  };

  const buildInitiatorParticipant = (
    initiatorKey: string,
    selfId: string,
    lookup: ReadonlyMap<string, AgentDisplayMeta>,
  ): GroupChannelParticipant => {
    if (initiatorKey === USER_GLOBAL_ID) {
      return {
        key: USER_GLOBAL_ID,
        kind: 'user',
        nodeId: selfId,
        label: getUserDisplayName(),
      };
    }
    const parsed = parseCanonicalAgentKey(initiatorKey);
    const peerId = parsed?.peerId || selfId;
    const agentId = parsed?.agentId || initiatorKey;
    const meta = resolveAgentMeta(lookup, peerId, agentId, null);
    const kind: GroupChannelParticipantKind = isCoordinatorAgentId(agentId, { isCoordinator: meta?.isCoordinator })
      ? 'owner'
      : 'task';
    return {
      key: initiatorKey,
      kind,
      nodeId: peerId,
      nodeName: resolveNodeDisplayName(peerId),
      taskId: kind === 'owner' ? OWNER_TASK_ID : agentId,
      agentId: meta?.id || agentId,
      avatarPokemonId: meta?.avatarPokemonId ?? null,
      label: meta?.name || agentId,
    };
  };

  const ensureDmChannel = async (
    input: EnsureDmChannelInput,
  ): Promise<{ channel: GroupChannelSummary; created: boolean; syncOp?: SyncOpRecord }> => {
    const selfId = getNodeId();
    const lookup = buildAgentMetaIndex();
    const initiatorKey = input.callerActorKey?.trim() || USER_GLOBAL_ID;

    if (input.toNodeId !== undefined && input.toNodeId !== null) {
      assertValidDmPeerId(input.toNodeId);
    }
    if (
      isDeprecatedLegacyDmIdentifier(input.toMemberId)
      || isDeprecatedLegacyDmIdentifier(input.toAgentId)
      || isDeprecatedLegacyDmIdentifier(input.toTaskId)
    ) {
      throw new AppError(
        'Deprecated legacy DM target ("local", "user:local", or "hub:*") is not allowed in v3.0+.',
        {
          code: 'INVALID_DM_TARGET',
          statusCode: 400,
        },
      );
    }

    const rawToMemberId = input.toMemberId?.trim() || '';
    const isTargetingBoss = rawToMemberId === USER_GLOBAL_ID;

    let effectiveKey = '';
    let targetParticipant: GroupChannelParticipant | null = null;

    if (isTargetingBoss) {
      effectiveKey = USER_GLOBAL_ID;
      targetParticipant = {
        key: USER_GLOBAL_ID,
        kind: 'user',
        nodeId: selfId,
        label: getUserDisplayName(),
      };
    } else {
      let targetPeerId = input.toNodeId?.trim() || selfId;
      let targetAgentId = input.toAgentId?.trim() || '';
      let targetTaskId = input.toTaskId?.trim() || '';
      let targetSessionId = input.toSessionId?.trim() || '';

      if (rawToMemberId) {
        const parsedAgent = parseCanonicalAgentKey(rawToMemberId);
        if (parsedAgent) {
          targetPeerId = parsedAgent.peerId;
          targetAgentId = parsedAgent.agentId;
        } else {
          const parsedMember = parseGroupMemberIdTarget(rawToMemberId);
          if (parsedMember) {
            targetPeerId = parsedMember.nodeId;
            targetTaskId = parsedMember.taskId;
            if (parsedMember.sessionId) targetSessionId = parsedMember.sessionId;
          }
        }
      }

      targetPeerId = assertValidDmPeerId(targetPeerId);

      if (!targetAgentId && targetTaskId) {
        for (const meta of lookup.values()) {
          if (meta.nodeId !== targetPeerId) continue;
          if (targetSessionId && meta.sessionId?.toLowerCase() === targetSessionId.toLowerCase()) {
            targetAgentId = meta.id;
            break;
          }
          if (meta.id === targetTaskId || (targetTaskId === OWNER_TASK_ID && isCoordinatorAgentId(meta.id, { isCoordinator: meta.isCoordinator }))) {
            targetAgentId = meta.id;
            break;
          }
        }
      }

      effectiveKey = targetAgentId
        ? buildAgentParticipantKey(targetPeerId, targetAgentId)
        : targetSessionId && targetTaskId
          ? buildSessionParticipantKey(targetPeerId, targetTaskId, targetSessionId)
          : targetTaskId
            ? buildTaskParticipantKey(targetPeerId, targetTaskId)
            : '';

      if (!effectiveKey) {
        throw new AppError('DM target (toAgentId, toMemberId, or toTaskId) is required', {
          code: 'INVALID_DM_TARGET',
          statusCode: 400,
        });
      }

      const meta = resolveAgentMeta(lookup, targetPeerId, targetAgentId || targetTaskId, targetSessionId);
      const targetLabel = meta?.name || targetAgentId || targetTaskId || effectiveKey;
      // v3.1.0 Red Line 6: Hard-block DM creation to archived/retired local or replicated agents.
      assertTargetAgentNotArchived(meta?.status, targetLabel);

      const targetKind: GroupChannelParticipantKind = isCoordinatorAgentId(targetAgentId || targetTaskId, { isCoordinator: meta?.isCoordinator })
        ? 'owner'
        : 'task';
      targetParticipant = {
        key: effectiveKey,
        kind: targetKind,
        nodeId: targetPeerId,
        nodeName: resolveNodeDisplayName(targetPeerId),
        taskId: targetKind === 'owner' ? OWNER_TASK_ID : (targetTaskId || targetAgentId || null),
        agentId: targetAgentId || meta?.id || null,
        avatarPokemonId: meta?.avatarPokemonId ?? null,
        label: targetLabel,
      };
    }

    const extractNormalizedDmEntity = (
      rawKey: string,
      participant?: GroupChannelParticipant,
    ): { peerId: string; entityId: string } | null => {
      const trimmed = rawKey.trim();
      if (!trimmed || trimmed === USER_GLOBAL_ID) return null;
      const parsedAgent = parseCanonicalAgentKey(trimmed);
      if (parsedAgent) {
        return { peerId: parsedAgent.peerId.toLowerCase(), entityId: parsedAgent.agentId.toLowerCase() };
      }
      if (trimmed.startsWith('session:') || trimmed.startsWith('task:')) {
        const parts = trimmed.split(':');
        if (parts.length >= 3 && parts[1] && parts[2]) {
          return { peerId: parts[1].toLowerCase(), entityId: parts[2].toLowerCase() };
        }
      }
      const pNode = participant?.nodeId?.trim();
      const pEntity = participant?.agentId?.trim() || participant?.taskId?.trim();
      if (pNode && pEntity) {
        return { peerId: pNode.toLowerCase(), entityId: pEntity.toLowerCase() };
      }
      return null;
    };

    const initiatorParticipant = buildInitiatorParticipant(initiatorKey, selfId, lookup);
    const normInit = extractNormalizedDmEntity(initiatorKey, initiatorParticipant);
    const normTarget = extractNormalizedDmEntity(effectiveKey, targetParticipant);
    const isSelfDm =
      initiatorKey === effectiveKey
      || (normInit !== null && normTarget !== null && normInit.peerId === normTarget.peerId && normInit.entityId === normTarget.entityId);
    if (isSelfDm) {
      throw new AppError('Cannot create a direct message channel with yourself.', {
        code: 'SELF_DM_NOT_ALLOWED',
        statusCode: 400,
      });
    }

    const channelId = buildDmChannelId(initiatorKey, effectiveKey);
    const participants: GroupChannelParticipant[] = [initiatorParticipant, targetParticipant];

    const res = persistAndSyncChannel({
      id: channelId,
      kind: 'dm',
      title: formatDmChannelTitle(participants),
      participants,
    });
    const rawCallerSummary = repository.getChannelSummary(res.channel.id, initiatorKey)!;
    const summaryForCaller = hydrateChannelSummary(rawCallerSummary, lookup, initiatorKey);
    const summaryForBoss = initiatorKey === USER_GLOBAL_ID
      ? summaryForCaller
      : hydrateChannelSummary(repository.getChannelSummary(res.channel.id, USER_GLOBAL_ID)!, lookup, USER_GLOBAL_ID);
    broadcastWsFrame({
      type: 'group_chat.channel',
      channel: summaryForBoss,
      totalUnreadCount: getUserUnreadCount(),
    });
    return {
      channel: summaryForCaller,
      created: res.created,
      ...(res.syncOp ? { syncOp: res.syncOp } : {}),
    };
  };

  const ensureProjectGroupChannel = (
    input: EnsureProjectGroupChannelInput,
  ): { channel: GroupChannelSummary; created: boolean; syncOp?: SyncOpRecord } => {
    const projectId = input.projectId.trim();
    if (!projectId) {
      throw new AppError('projectId is required', { code: 'INVALID_PROJECT_CHANNEL', statusCode: 400 });
    }
    const projectNodeId = input.projectNodeId?.trim() || getNodeId();
    const lookup = buildAgentMetaIndex();

    // Find active (non-deleted) project channel; if previously deleted (tombstoned), allocate a brand-new UUIDv4!
    const existing = repository.findProjectChannel(projectNodeId, projectId);
    const channelId = existing ? existing.id : createGlobalProjectChannelId();

    const participants: GroupChannelParticipant[] = [
      {
        key: USER_GLOBAL_ID,
        kind: 'user',
        nodeId: getNodeId(),
        label: getUserDisplayName(),
      },
    ];
    for (const member of input.members) {
      const memberNodeId = member.agentNodeId?.trim() || projectNodeId;
      const agentId = member.agentId.trim();
      if (!agentId) continue;
      const meta = resolveAgentMeta(lookup, memberNodeId, agentId, member.sessionId);
      const isCoord = isCoordinatorAgentId(agentId, { isCoordinator: member.isCoordinator ?? meta?.isCoordinator });
      participants.push({
        key: buildAgentParticipantKey(memberNodeId, agentId),
        kind: isCoord ? 'owner' : 'task',
        nodeId: memberNodeId,
        nodeName: resolveNodeDisplayName(memberNodeId),
        taskId: isCoord ? OWNER_TASK_ID : (member.taskId ?? agentId),
        agentId,
        memberRole: member.memberRole ?? 'member',
        avatarPokemonId: normalizeValidPokemonId(member.avatarPokemonId) ?? meta?.avatarPokemonId ?? null,
        label: member.name?.trim() || meta?.name || agentId,
      });
    }

    const rawBaseTitle = input.projectTitle.trim() || projectId;
    const channelTitle = rawBaseTitle.endsWith('项目群') ? rawBaseTitle : `${rawBaseTitle} · 项目群`;
    const res = persistAndSyncChannel({
      id: channelId,
      kind: 'group',
      title: channelTitle,
      avatar: input.avatar,
      projectNodeId,
      projectId,
      projectStatus: input.projectStatus ?? existing?.projectStatus ?? 'in_progress',
      participants,
    });

    const noticeText =
      input.systemNotice?.trim()
      || (res.created && input.announceOnCreate ? `已创建项目群「${channelTitle}」` : '');
    if (noticeText) {
      postSystemFallback({
        channelId,
        taskId: projectId,
        taskTitle: input.projectTitle,
        content: noticeText,
        needsUserAttention: false,
      });
    }

    const rawSummary = repository.getChannelSummary(channelId, USER_GLOBAL_ID)!;
    const summary = hydrateChannelSummary(rawSummary, lookup);
    broadcastWsFrame({
      type: 'group_chat.channel',
      channel: summary,
      totalUnreadCount: getUserUnreadCount(),
    });
    return {
      channel: summary,
      created: res.created,
      ...(res.syncOp ? { syncOp: res.syncOp } : {}),
    };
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
  ): Promise<{ channel: GroupChannelSummary; syncOp?: SyncOpRecord }> => {
    const isMainGroup = channelId === MAIN_GROUP_CHANNEL_ID;
    if (!isMainGroup && !isProjectGroupChannelId(channelId)) {
      throw new AppError('Custom avatar is only supported on group channels (group or project:<uuid>)', {
        code: 'INVALID_CHANNEL_TYPE',
        statusCode: 400,
      });
    }
    const existing = repository.getChannelById(channelId);
    if (!existing) {
      throw new AppError(`Channel "${channelId}" not found`, { code: 'CHANNEL_NOT_FOUND', statusCode: 404 });
    }
    if (isChannelOwnerOffline(existing)) {
      throw new AppError('Owner node is offline (read-only)', {
        code: OWNER_NODE_OFFLINE_CODE,
        statusCode: 403,
      });
    }
    const avatar = normalizeProjectAvatar(rawAvatar) ?? null;
    const res = persistAndSyncChannel({
      id: existing.id,
      kind: existing.kind,
      title: existing.title,
      avatar,
      projectNodeId: existing.projectNodeId,
      projectId: existing.projectId,
      projectStatus: existing.projectStatus,
      participants: existing.participants,
    });
    const projectRef = isMainGroup ? null : resolveProjectChannelRef(existing);
    if (projectRef && isSelfNodeId(projectRef.projectNodeId) && tasksService?.updateTask) {
      try {
        const task = await tasksService.readTask(projectRef.projectId);
        if (task && (task.avatar ?? null) !== avatar) {
          await tasksService.updateTask(projectRef.projectId, { avatar });
        }
      } catch {
        // Non-fatal mirror error.
      }
    }
    const lookup = buildAgentMetaIndex();
    const rawSummary = repository.getChannelSummary(existing.id, USER_GLOBAL_ID)!;
    const summary = hydrateChannelSummary(rawSummary, lookup);
    broadcastWsFrame({
      type: 'group_chat.channel',
      channel: summary,
      totalUnreadCount: getUserUnreadCount(),
    });
    return {
      channel: summary,
      ...(res.syncOp ? { syncOp: res.syncOp } : {}),
    };
  };

  const setChannelHidden = (channelId: string, hidden: boolean): { channel: GroupChannelSummary; totalUnreadCount: number } => {
    const updated = repository.setChannelHidden(channelId, hidden);
    if (!updated) {
      throw new AppError(`Channel "${channelId}" not found`, { code: 'CHANNEL_NOT_FOUND', statusCode: 404 });
    }
    const lookup = buildAgentMetaIndex();
    const rawSummary = repository.getChannelSummary(updated.id, USER_GLOBAL_ID)!;
    const summary = hydrateChannelSummary(rawSummary, lookup);
    const totalUnreadCount = getUserUnreadCount();
    broadcastWsFrame({
      type: 'group_chat.channel',
      channel: summary,
      totalUnreadCount,
    });
    return { channel: summary, totalUnreadCount };
  };

  const listChannels = (options?: { includeHidden?: boolean }): { channels: GroupChannelSummary[]; totalUnreadCount: number } => {
    const lookup = buildAgentMetaIndex();
    const allowedPeerIds = getAllowedPeerIds();
    const rawSummaries = repository.listChannelsWithSummaries(USER_GLOBAL_ID, {
      allowedPeerIds,
      includeHidden: options?.includeHidden === true,
    });
    const hydrated = rawSummaries
      .filter((ch) => isChannelAllowedForPeerSet(ch, allowedPeerIds))
      .map((ch) => hydrateChannelSummary(ch, lookup));
    const channels = deduplicateDmChannelSummaries(hydrated, lookup);
    const totalUnreadCount = channels.reduce(
      (sum, ch) =>
        ch.projectStatus === 'archived' || ch.hidden || isAgentToAgentDmChannel(ch)
          ? sum
          : sum + ch.unreadCount,
      0,
    );
    return { channels, totalUnreadCount };
  };

  /**
   * Lists ONLY channels visible to `actorKey` under FRIDAY v3.1.0 ACL (`canReadChannel`),
   * computing each channel's `unreadCount` strictly against `readerId = actorKey`.
   */
  const listChannelsForActor = (actorKey: string): { channels: GroupChannelSummary[]; totalUnreadCount: number } => {
    const cleanActor = actorKey.trim();
    const lookup = buildAgentMetaIndex();
    const allowedPeerIds = getAllowedPeerIds();
    // P2: Boss's personal sidebar `hidden` state must NOT hide channels from agents.
    const rawSummaries = repository.listChannelsWithSummaries(cleanActor, {
      allowedPeerIds,
      includeHidden: cleanActor !== USER_GLOBAL_ID,
    });
    const hydrated = rawSummaries
      .filter((ch) => isChannelAllowedForPeerSet(ch, allowedPeerIds) && canReadChannel(cleanActor, ch))
      .map((ch) => hydrateChannelSummary(ch, lookup, cleanActor));
    const channels = deduplicateDmChannelSummaries(hydrated, lookup);
    const totalUnreadCount = channels.reduce(
      (sum, ch) =>
        ch.projectStatus === 'archived'
        || (cleanActor === USER_GLOBAL_ID && (ch.hidden || isAgentToAgentDmChannel(ch)))
          ? sum
          : sum + ch.unreadCount,
      0,
    );
    return { channels, totalUnreadCount };
  };

  const setChannelAutoWakePause = (
    channelId: string,
    pausedAt: string | null,
    reason: string | null,
  ): { channel: GroupChannelSummary; syncOp?: SyncOpRecord } => {
    const existing = repository.getChannelById(channelId);
    if (!existing) {
      throw new AppError(`Channel "${channelId}" not found`, { code: 'CHANNEL_NOT_FOUND', statusCode: 404 });
    }
    const cleanPausedAt = pausedAt?.trim() || null;
    const cleanReason = cleanPausedAt ? (reason?.trim() || null) : null;
    const res = persistAndSyncChannel({
      id: existing.id,
      kind: existing.kind,
      title: existing.title,
      avatar: existing.avatar,
      projectNodeId: existing.projectNodeId,
      projectId: existing.projectId,
      projectStatus: existing.projectStatus,
      participants: existing.participants,
      autoWakePausedAt: cleanPausedAt,
      autoWakePauseReason: cleanReason,
      ...(cleanPausedAt === null ? { autoWakeResumed: true } : {}),
    });
    const lookup = buildAgentMetaIndex();
    const rawSummary = repository.getChannelSummary(res.channel.id, USER_GLOBAL_ID)!;
    const summary = hydrateChannelSummary(rawSummary, lookup);
    broadcastWsFrame({
      type: 'group_chat.channel',
      channel: summary,
      totalUnreadCount: getUserUnreadCount(),
    });
    return {
      channel: summary,
      ...(res.syncOp ? { syncOp: res.syncOp } : {}),
    };
  };

  let pendingQueueController: GroupPendingQueueController | null = null;

  const setPendingQueueController = (controller: GroupPendingQueueController | null): void => {
    pendingQueueController = controller;
  };

  const broadcastPendingQueueUpdate = (channelId: string, items: GroupPendingQueueItem[]): void => {
    broadcastWsFrame({
      type: 'group_chat.pending_queue',
      channelId,
      items,
    });
  };

  const resolveAuthorizedChannelForQueue = (
    rawChannelId: string,
    action: 'read' | 'write',
    callerActorKey = USER_GLOBAL_ID,
  ) => {
    const effectiveActor = callerActorKey.trim() || USER_GLOBAL_ID;
    const channelId = rawChannelId.trim();
    if (!channelId) {
      throw new AppError('channelId is required', { code: 'INVALID_CHANNEL_ID', statusCode: 400 });
    }
    if (channelId === MAIN_GROUP_CHANNEL_ID) {
      repository.ensureDefaultGroupChannel();
    }
    const channel = repository.getChannelById(channelId);
    if (!channel || channel.deletedAt) {
      if (effectiveActor !== USER_GLOBAL_ID && channelId !== MAIN_GROUP_CHANNEL_ID) {
        assertChannelAccess({
          actorKey: effectiveActor,
          channel: {
            id: channelId,
            kind: (channelId.startsWith('dm:') ? 'dm' : 'group') as 'dm' | 'group',
            participants: [],
          },
          action,
        });
      }
      throw new AppError(`Channel "${channelId}" not found`, { code: 'CHANNEL_NOT_FOUND', statusCode: 404 });
    }
    assertChannelAccess({
      actorKey: effectiveActor,
      channel,
      action,
    });
    if (action === 'write') {
      if (effectiveActor === USER_GLOBAL_ID && isAgentToAgentDmChannel(channel)) {
        throw new AppError('Agent-to-agent DM channels are read-only oversight for the user', {
          code: CHANNEL_READ_ONLY_OVERSIGHT_CODE,
          statusCode: 403,
        });
      }
      if (isProjectGroupChannelId(channel.id) && channel.projectStatus === 'archived') {
        throw new AppError('Project channel is archived (read-only)', {
          code: 'CHANNEL_ARCHIVED_READONLY',
          statusCode: 403,
        });
      }
      if (isChannelOwnerOffline(channel, effectiveActor)) {
        throw new AppError('Owner node is offline (read-only)', {
          code: OWNER_NODE_OFFLINE_CODE,
          statusCode: 403,
        });
      }
    }
    return channel;
  };

  const updateChannelSettings = (
    rawChannelId: string,
    input: { defaultResponder: unknown },
    options?: { callerActorKey?: string },
  ): {
    ok: true;
    channelId: string;
    defaultResponder: GroupChannelDefaultResponder | null;
    channel: GroupChannelSummary & { defaultResponder?: GroupChannelDefaultResponder | null };
    syncOp?: SyncOpRecord;
  } => {
    const callerActorKey = options?.callerActorKey?.trim() || USER_GLOBAL_ID;
    const channelId = rawChannelId.trim();
    if (!channelId) {
      throw new AppError('channelId is required', { code: 'INVALID_CHANNEL_ID', statusCode: 400 });
    }
    if (channelId === MAIN_GROUP_CHANNEL_ID) {
      repository.ensureDefaultGroupChannel();
    }
    const existing = repository.getChannelById(channelId);
    if (!existing || existing.deletedAt) {
      if (callerActorKey !== USER_GLOBAL_ID && channelId !== MAIN_GROUP_CHANNEL_ID) {
        assertChannelAccess({
          actorKey: callerActorKey,
          channel: {
            id: channelId,
            kind: (channelId.startsWith('dm:') ? 'dm' : 'group') as 'dm' | 'group',
            participants: [],
          },
          action: 'write',
        });
      }
      throw new AppError(`Channel "${channelId}" not found`, { code: 'CHANNEL_NOT_FOUND', statusCode: 404 });
    }
    assertChannelAccess({
      actorKey: callerActorKey,
      channel: existing,
      action: 'write',
    });
    if (existing.kind === 'dm') {
      throw new AppError('Channel settings (defaultResponder) are only supported on group channels', {
        code: 'CHANNEL_SETTINGS_NOT_SUPPORTED',
        statusCode: 400,
      });
    }
    if (isProjectGroupChannelId(existing.id) && existing.projectStatus === 'archived') {
      throw new AppError('Project channel is archived (read-only)', {
        code: 'CHANNEL_ARCHIVED_READONLY',
        statusCode: 403,
      });
    }
    if (isChannelOwnerOffline(existing, callerActorKey)) {
      throw new AppError('Owner node is offline (read-only)', {
        code: OWNER_NODE_OFFLINE_CODE,
        statusCode: 403,
      });
    }

    const normalizedResponder = normalizeGroupChannelDefaultResponder(input.defaultResponder);
    if (normalizedResponder === undefined) {
      throw new AppError(
        'Invalid defaultResponder. Expected "pm", "mentions_only", "all", "agent:<peerId>:<agentId>", or null.',
        { code: 'INVALID_DEFAULT_RESPONDER', statusCode: 400 },
      );
    }

    const lookup = buildAgentMetaIndex();
    if (typeof normalizedResponder === 'string' && normalizedResponder.startsWith('agent:')) {
      const parsedTarget = parseDefaultResponderAgentTarget(normalizedResponder);
      if (!parsedTarget || !isValidPeerId(parsedTarget.peerId)) {
        throw new AppError(
          `Invalid defaultResponder agent target "${normalizedResponder}". Peer ID must be a valid permanent peerId.`,
          { code: 'INVALID_DEFAULT_RESPONDER', statusCode: 400 },
        );
      }
      if (isProjectGroupChannelId(existing.id)) {
        const isMember = existing.participants.some((p) => {
          if (p.kind === 'user') return false;
          const pAgentId = p.agentId?.trim() || parseCanonicalAgentKey(p.key)?.agentId || '';
          return p.nodeId === parsedTarget.peerId && pAgentId === parsedTarget.agentId;
        });
        if (!isMember) {
          throw new AppError(
            `Default responder "${normalizedResponder}" is not a member of project channel "${existing.id}".`,
            { code: 'INVALID_DEFAULT_RESPONDER', statusCode: 400 },
          );
        }
      }
      const targetMeta = resolveAgentMeta(lookup, parsedTarget.peerId, parsedTarget.agentId, null);
      if (targetMeta?.status === 'archived') {
        throw new AppError(
          `Default responder "${normalizedResponder}" refers to an archived agent.`,
          { code: 'INVALID_DEFAULT_RESPONDER', statusCode: 400 },
        );
      }
    }

    const res = persistAndSyncChannel({
      id: existing.id,
      kind: existing.kind,
      title: existing.title,
      avatar: existing.avatar,
      projectNodeId: existing.projectNodeId,
      projectId: existing.projectId,
      projectStatus: existing.projectStatus,
      participants: existing.participants,
      defaultResponder: normalizedResponder,
    });
    const rawSummary = repository.getChannelSummary(res.channel.id, USER_GLOBAL_ID)!;
    const summary = hydrateChannelSummary(rawSummary, lookup, USER_GLOBAL_ID);
    broadcastWsFrame({
      type: 'group_chat.channel',
      channel: summary,
      totalUnreadCount: getUserUnreadCount(),
    });
    return {
      ok: true,
      channelId: res.channel.id,
      defaultResponder: normalizedResponder,
      channel: summary,
      ...(res.syncOp ? { syncOp: res.syncOp } : {}),
    };
  };

  const listPendingQueue = (
    channelId: string,
    options?: { callerActorKey?: string },
  ): { ok: true; channelId: string; items: GroupPendingQueueItem[] } => {
    const channel = resolveAuthorizedChannelForQueue(channelId, 'read', options?.callerActorKey);
    const items = pendingQueueController ? pendingQueueController.listPendingQueue(channel.id) : [];
    return {
      ok: true,
      channelId: channel.id,
      items,
    };
  };

  const updatePendingQueueItem = (
    channelId: string,
    queueId: string,
    rawContent: string,
    options?: { callerActorKey?: string },
  ): { ok: true; item: GroupPendingQueueItem } => {
    const channel = resolveAuthorizedChannelForQueue(channelId, 'write', options?.callerActorKey);
    const cleanQueueId = queueId.trim();
    if (!cleanQueueId) {
      throw new AppError('queueId is required', { code: 'INVALID_QUEUE_ID', statusCode: 400 });
    }
    const content = rawContent.trim();
    if (!content || content.length > 64_000) {
      throw new AppError('content must be a non-empty string within 64000 characters', {
        code: 'INVALID_QUEUE_CONTENT',
        statusCode: 400,
      });
    }
    if (!pendingQueueController) {
      throw new AppError(`Pending queue item "${cleanQueueId}" not found`, {
        code: 'QUEUE_ITEM_NOT_FOUND',
        statusCode: 404,
      });
    }
    const item = pendingQueueController.updatePendingQueueItem(channel.id, cleanQueueId, content);
    return { ok: true, item };
  };

  const deletePendingQueueItem = (
    channelId: string,
    queueId: string,
    options?: { callerActorKey?: string },
  ): { ok: true; removed: boolean; queueId: string } => {
    const channel = resolveAuthorizedChannelForQueue(channelId, 'write', options?.callerActorKey);
    const cleanQueueId = queueId.trim();
    if (!cleanQueueId) {
      throw new AppError('queueId is required', { code: 'INVALID_QUEUE_ID', statusCode: 400 });
    }
    if (!pendingQueueController) {
      return { ok: true, removed: false, queueId: cleanQueueId };
    }
    const res = pendingQueueController.deletePendingQueueItem(channel.id, cleanQueueId);
    return { ok: true, removed: res.removed, queueId: res.queueId };
  };

  const steerPendingQueueItem = async (
    channelId: string,
    queueId: string,
    options?: { callerActorKey?: string },
  ): Promise<{ ok: true; steered: boolean; queueId: string; items: GroupPendingQueueItem[] }> => {
    const channel = resolveAuthorizedChannelForQueue(channelId, 'write', options?.callerActorKey);
    const cleanQueueId = queueId.trim();
    if (!cleanQueueId) {
      throw new AppError('queueId is required', { code: 'INVALID_QUEUE_ID', statusCode: 400 });
    }
    if (!pendingQueueController) {
      throw new AppError(`Pending queue item "${cleanQueueId}" not found`, {
        code: 'QUEUE_ITEM_NOT_FOUND',
        statusCode: 404,
      });
    }
    const res = await pendingQueueController.steerPendingQueueItem(channel.id, cleanQueueId);
    return {
      ok: true,
      steered: res.steered,
      queueId: res.queueId,
      items: res.items,
    };
  };

  /** Lists archived local & replicated agents so `list_group_members` MCP can expose `archived` flags cleanly. */
  const listArchivedAgentsMeta = (): Array<{
    agentId: string;
    nodeId: string;
    nodeName: string;
    name: string;
    isCoordinator: boolean;
    avatarPokemonId: number | null;
  }> => {
    const lookup = buildAgentMetaIndex();
    const allowedPeerIds = getAllowedPeerIds();
    const archived: Array<{
      agentId: string;
      nodeId: string;
      nodeName: string;
      name: string;
      isCoordinator: boolean;
      avatarPokemonId: number | null;
    }> = [];
    for (const meta of lookup.values()) {
      if (meta.status !== 'archived') continue;
      if (!allowedPeerIds.has(meta.nodeId)) continue;
      archived.push({
        agentId: meta.id,
        nodeId: meta.nodeId,
        nodeName: resolveNodeDisplayName(meta.nodeId),
        name: meta.name,
        isCoordinator: meta.isCoordinator,
        avatarPokemonId: meta.avatarPokemonId,
      });
    }
    return archived;
  };

  const listActiveLocalProjectChannels = async (): Promise<GroupChannelSummary[]> => {
    const selfId = getNodeId();
    return listChannels().channels.filter(
      (ch) =>
        isProjectGroupChannelId(ch.id)
        && ch.projectNodeId === selfId
        && (!ch.projectStatus || ACTIVE_PROJECT_TASK_STATUSES.has(ch.projectStatus)),
    );
  };

  // ---- Message Operations ----

  const readMessages = (input: ReadGroupMessagesInput = {}): ReadGroupMessagesResult => {
    const channelId = input.channelId?.trim() || MAIN_GROUP_CHANNEL_ID;
    const callerActorKey = input.callerActorKey?.trim() || '';
    const readerId = callerActorKey || input.readerId?.trim() || USER_GLOBAL_ID;
    const lookup = buildAgentMetaIndex();

    // v3.1.0 ACL: Enforce strict channel read permission whenever callerActorKey is bound (all MCP calls).
    if (callerActorKey && channelId !== MAIN_GROUP_CHANNEL_ID) {
      const channelRecord = repository.getChannelById(channelId);
      const aclTarget = channelRecord ?? {
        id: channelId,
        kind: (channelId.startsWith('dm:') ? 'dm' : 'group') as 'dm' | 'group',
        participants: [],
      };
      assertChannelAccess({
        actorKey: callerActorKey,
        channel: aclTarget,
        action: 'read',
      });
    }

    const aroundMsgUid = input.aroundMsgUid?.trim() || '';
    if (aroundMsgUid) {
      const channelRecord = repository.getChannelById(channelId);
      if (!channelRecord || channelRecord.deletedAt) {
        throw new AppError(`Channel "${channelId}" not found`, {
          code: 'CHANNEL_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (!isChannelAllowedForPeerSet(channelRecord, getAllowedPeerIds())) {
        throw new AppError(`Access denied to channel "${channelId}"`, {
          code: 'CHANNEL_ACCESS_DENIED',
          statusCode: 403,
        });
      }
      const around = repository.listMessagesAroundUid({
        channelId,
        aroundMsgUid,
        limit: input.limit ?? 40,
      });
      if (!around) {
        throw new AppError(`Message "${aroundMsgUid}" not found in channel "${channelId}"`, {
          code: 'MESSAGE_NOT_FOUND',
          statusCode: 404,
        });
      }
      const messages = around.messages.map((m) => hydrateMessage(m, lookup));
      const oldestSortKey = messages.length > 0 ? messages[0].sortKey : '';
      const latestSortKey = repository.getLatestSortKey(channelId);
      const cursor = repository.getCursor(readerId, channelId);
      const unreadCount = repository.countUnread(readerId, {
        channelId,
        excludeSenderTypes: readerId === USER_GLOBAL_ID ? ['user', 'system'] : [],
      });
      const totalUnreadCount = callerActorKey && callerActorKey !== USER_GLOBAL_ID
        ? listChannelsForActor(callerActorKey).totalUnreadCount
        : getUserUnreadCount();

      return {
        channelId,
        messages,
        hasMore: around.hasMoreBefore,
        hasMoreBefore: around.hasMoreBefore,
        hasMoreAfter: around.hasMoreAfter,
        anchorMsgUid: around.anchor.msgUid,
        latestSortKey,
        oldestSortKey,
        cursor,
        unreadCount,
        totalUnreadCount,
      };
    }

    const listed = repository.listMessages({
      channelId,
      afterCursor: input.afterCursor,
      beforeCursor: input.beforeCursor,
      limit: input.limit,
    });
    const messages = listed.messages.map((m) => hydrateMessage(m, lookup));
    const oldestSortKey = messages.length > 0 ? messages[0].sortKey : '';
    const newestInPageSortKey = messages.length > 0 ? messages[messages.length - 1].sortKey : '';
    const latestSortKey = repository.getLatestSortKey(channelId);
    const hasMoreBefore = input.afterCursor
      ? (oldestSortKey
          ? repository.countChannelMessages({ channelId, beforeCursor: oldestSortKey }) > 0
          : false)
      : listed.hasMore;
    const hasMoreAfter = input.afterCursor
      ? listed.hasMore
      : input.beforeCursor
        ? (newestInPageSortKey
            ? repository.countChannelMessages({ channelId, afterCursor: newestInPageSortKey }) > 0
            : false)
        : false;
    const cursor = repository.getCursor(readerId, channelId);
    const unreadCount = repository.countUnread(readerId, {
      channelId,
      excludeSenderTypes: readerId === USER_GLOBAL_ID ? ['user', 'system'] : [],
    });
    const totalUnreadCount = callerActorKey && callerActorKey !== USER_GLOBAL_ID
      ? listChannelsForActor(callerActorKey).totalUnreadCount
      : getUserUnreadCount();

    return {
      channelId,
      messages,
      hasMore: listed.hasMore,
      hasMoreBefore,
      hasMoreAfter,
      latestSortKey,
      oldestSortKey,
      cursor,
      unreadCount,
      totalUnreadCount,
    };
  };

  /**
   * Searches historical group/DM messages across all ACL-authorized non-deleted channels (including
   * offline and archived channels read-only) or within a single specified channel.
   */
  const searchMessages = (input: SearchGroupMessagesInput): SearchGroupMessagesResult => {
    const query = input.q?.trim() || '';
    const kind: 'all' | 'image' | 'file' =
      input.kind === 'image' || input.kind === 'file' ? input.kind : 'all';
    const sender = input.sender?.trim() || undefined;
    const from = input.from?.trim() || undefined;
    const to = input.to?.trim() || undefined;

    if (!query && kind === 'all' && !sender) {
      throw new AppError('Search query "q" (or a media/sender filter) is required', {
        code: 'INVALID_SEARCH_QUERY',
        statusCode: 400,
      });
    }

    const callerActorKey = input.callerActorKey?.trim() || USER_GLOBAL_ID;
    const allowedPeerIds = getAllowedPeerIds();
    const lookup = buildAgentMetaIndex();
    const requestedChannelId = input.channelId?.trim() || '';

    // Gather all non-deleted channels visible to this caller under v3.1.0 ACL (including offline & archived).
    const allNonDeletedChannels = repository.listChannels();
    const visibleChannelMap = new Map<string, GroupChannelRecord>();
    for (const ch of allNonDeletedChannels) {
      if (ch.deletedAt) continue;
      if (!isChannelAllowedForPeerSet(ch, allowedPeerIds)) continue;
      if (!canReadChannel(callerActorKey, ch)) continue;
      visibleChannelMap.set(ch.id, ch);
    }

    let targetChannelIds: string[];
    if (requestedChannelId) {
      if (callerActorKey !== USER_GLOBAL_ID && requestedChannelId !== MAIN_GROUP_CHANNEL_ID) {
        const channelRecord = repository.getChannelById(requestedChannelId);
        const aclTarget = channelRecord ?? {
          id: requestedChannelId,
          kind: (requestedChannelId.startsWith('dm:') ? 'dm' : 'group') as 'dm' | 'group',
          participants: [],
        };
        assertChannelAccess({
          actorKey: callerActorKey,
          channel: aclTarget,
          action: 'read',
        });
      }
      if (!visibleChannelMap.has(requestedChannelId)) {
        return {
          ok: true,
          query,
          items: [],
          total: 0,
          hasMore: false,
          channelSummary: [],
        };
      }
      targetChannelIds = [requestedChannelId];
    } else {
      targetChannelIds = Array.from(visibleChannelMap.keys());
    }

    const rawResult = repository.searchMessages({
      query,
      channelIds: targetChannelIds,
      sender,
      kind,
      from,
      to,
      limit: input.limit,
      offset: input.offset,
    });

    const resolveChannelDisplayTitle = (ch: GroupChannelRecord): string => {
      if (ch.kind === 'dm') {
        const hydratedParticipants = ch.participants.map((p) => {
          const parsed = parseParticipantKey(p.key);
          const meta = parsed ? resolveAgentMeta(lookup, parsed.nodeId, parsed.agentId ?? p.agentId ?? parsed.taskId, parsed.sessionId) : null;
          return meta ? { ...p, label: meta.name } : p;
        });
        return formatDmChannelTitle(hydratedParticipants) || ch.title;
      }
      return ch.title;
    };

    const items: GroupMessageSearchItem[] = rawResult.items.map((msg) => {
      const hydrated = hydrateMessage(msg, lookup);
      const ch = visibleChannelMap.get(msg.channelId);
      return {
        ...hydrated,
        channelTitle: ch ? resolveChannelDisplayTitle(ch) : msg.channelId,
        channelKind: ch?.kind ?? (msg.channelId.startsWith('dm:') ? 'dm' : 'group'),
        projectStatus: ch?.projectStatus ?? null,
      };
    });

    const channelSummary: GroupMessageSearchChannelSummary[] = rawResult.channelCounts.map((cc) => {
      const ch = visibleChannelMap.get(cc.channelId);
      return {
        channelId: cc.channelId,
        channelTitle: ch ? resolveChannelDisplayTitle(ch) : cc.channelId,
        channelKind: ch?.kind ?? (cc.channelId.startsWith('dm:') ? 'dm' : 'group'),
        projectStatus: ch?.projectStatus ?? null,
        matchCount: cc.matchCount,
        latestPreview: cc.latestPreview,
        latestCreatedAt: cc.latestCreatedAt,
        latestSortKey: cc.latestSortKey,
      };
    });

    return {
      ok: true,
      query,
      items,
      total: rawResult.total,
      hasMore: rawResult.hasMore,
      channelSummary,
    };
  };

  const markRead = (input: {
    channelId?: string;
    readerId?: string;
    lastReadSortKey?: string;
  }): {
    channelId: string;
    cursor: GroupCursorRecord;
    unreadCount: number;
    channelUnreadCount: number;
    totalUnreadCount: number;
    syncOp?: SyncOpRecord;
  } => {
    const channelId = input.channelId?.trim() || MAIN_GROUP_CHANNEL_ID;
    const readerId = input.readerId?.trim() || USER_GLOBAL_ID;

    // v3.1.0 Red Line 8: Boss read-only oversight on agent-to-agent DMs never mutates read cursors.
    if (readerId === USER_GLOBAL_ID && channelId !== MAIN_GROUP_CHANNEL_ID) {
      const existingChannel = repository.getChannelById(channelId);
      if (existingChannel && isAgentToAgentDmChannel(existingChannel)) {
        const cursor = repository.getCursor(readerId, channelId);
        const totalUnreadCount = getUserUnreadCount();
        return {
          channelId,
          cursor,
          unreadCount: totalUnreadCount,
          channelUnreadCount: 0,
          totalUnreadCount,
        };
      }
    }

    const targetSortKey = input.lastReadSortKey?.trim() || repository.getLatestSortKey(channelId);

    let syncOp: SyncOpRecord | undefined;
    const existingCursor = repository.getCursor(readerId, channelId);
    if (targetSortKey && targetSortKey > existingCursor.lastReadSortKey) {
      if (syncService) {
        const res = syncService.emitLocalOp({
          domain: 'read_cursor',
          entityKey: `${readerId}@${channelId}`,
          opType: 'merge',
          payload: {
            readerId,
            channelId,
            lastReadSortKey: targetSortKey,
          },
          suppressLiveWakeup: true,
        });
        syncOp = res.op;
      } else {
        repository.setCursor(readerId, targetSortKey, channelId);
      }
    }

    const cursor = repository.getCursor(readerId, channelId);
    const channelUnreadCount = repository.countUnread(readerId, {
      channelId,
      excludeSenderTypes: readerId === USER_GLOBAL_ID ? ['user', 'system'] : [],
    });
    const totalUnreadCount = getUserUnreadCount();

    if (readerId === USER_GLOBAL_ID) {
      broadcastWsFrame({
        type: 'group_chat.read',
        channelId,
        readerId,
        cursor,
        channelUnreadCount,
        totalUnreadCount,
      });
    }

    return {
      channelId,
      cursor,
      unreadCount: totalUnreadCount,
      channelUnreadCount,
      totalUnreadCount,
      ...(syncOp ? { syncOp } : {}),
    };
  };

  const sendMessage = async (input: SendGroupMessageInput): Promise<{
    channelId: string;
    channel: GroupChannelSummary;
    message: GroupMessageRecord;
    deduplicated: boolean;
    unreadCount: number;
    channelUnreadCount: number;
    totalUnreadCount: number;
    notification: GroupNotificationEvent | null;
    skippedOfflineMentions: string[];
    syncOp?: SyncOpRecord;
  }> => {
    const content = (input.content ?? '').trim();
    if (!content) {
      throw new AppError('content is required', { code: 'INVALID_GROUP_MESSAGE', statusCode: 400 });
    }

    const deliveryMode = parseGroupMessageDeliveryMode(input.deliveryMode);
    if (!deliveryMode) {
      throw new AppError('Invalid deliveryMode. Expected "action" or "status".', {
        code: 'INVALID_DELIVERY_MODE',
        statusCode: 400,
      });
    }

    // 1. Validate structured mentions strictly (zero legacy `'local'` / `'user:local'`).
    const { valid: normalizedMentions, invalid: invalidMentions } = validateAndNormalizeMentions(input.mentions);
    if (invalidMentions.length > 0) {
      throw new AppError(
        `Invalid structured mention target(s): ${invalidMentions.join(', ')}. Use structured IDs (agent:<peerId>:<agentId>, user:global, or all).`,
        { code: 'INVALID_MENTION_TARGET', statusCode: 400 },
      );
    }

    const explicitCallerActorKey = input.callerActorKey?.trim() || '';
    const isSystemSender = input.senderType === 'system';
    const resolveFallbackWriteActorKey = (): string => {
      if (explicitCallerActorKey) return explicitCallerActorKey;
      if (input.senderType === 'user') return USER_GLOBAL_ID;
      if (isSystemSender) return '';
      const candidateNodeId = input.nodeId?.trim() || getNodeId();
      const lookupForActor = buildAgentMetaIndex();
      const meta = resolveAgentMeta(lookupForActor, candidateNodeId, input.agentId ?? input.taskId, input.sessionId);
      const resolvedId = input.agentId?.trim() || meta?.id || input.taskId?.trim() || '';
      if (resolvedId) {
        return buildAgentParticipantKey(candidateNodeId, resolvedId);
      }
      // P0-5: Never leave non-system write actor empty (would bypass assertChannelAccess).
      return 'anonymous:unverified';
    };
    const effectiveWriteActorKey = resolveFallbackWriteActorKey();

    // 2. Resolve or create target channel.
    //    Check offline target peer BEFORE persisting/broadcasting a new DM channel!
    let channelId = input.channelId?.trim() || '';
    if (!channelId && (input.toAgentId || input.toMemberId || input.toTaskId)) {
      const initiatorKey = effectiveWriteActorKey || USER_GLOBAL_ID;
      let targetPeerId = input.toNodeId?.trim() || '';
      const rawToMember = input.toMemberId?.trim() || '';
      if (!targetPeerId && rawToMember && rawToMember !== USER_GLOBAL_ID) {
        const parsedAgent = parseCanonicalAgentKey(rawToMember);
        if (parsedAgent) {
          targetPeerId = parsedAgent.peerId;
        } else {
          const parsedMember = parseGroupMemberIdTarget(rawToMember);
          if (parsedMember) {
            targetPeerId = parsedMember.nodeId;
          }
        }
      }
      if (targetPeerId && targetPeerId !== getNodeId() && !isPeerOnline(targetPeerId)) {
        throw new AppError('Owner node is offline (read-only)', {
          code: OWNER_NODE_OFFLINE_CODE,
          statusCode: 403,
        });
      }
      const dm = await ensureDmChannel({
        toAgentId: input.toAgentId,
        toMemberId: input.toMemberId,
        toTaskId: input.toTaskId,
        toNodeId: input.toNodeId,
        toSessionId: input.toSessionId,
        callerActorKey: initiatorKey,
      });
      channelId = dm.channel.id;
    }
    if (!channelId) {
      channelId = MAIN_GROUP_CHANNEL_ID;
    }
    if (channelId === MAIN_GROUP_CHANNEL_ID) {
      repository.ensureDefaultGroupChannel();
    }
    const channel = repository.getChannelById(channelId);
    if (!channel) {
      // If an authenticated agent tries to write to an unknown non-main channel ID, enforce ACL denial cleanly.
      if (explicitCallerActorKey && explicitCallerActorKey !== USER_GLOBAL_ID && channelId !== MAIN_GROUP_CHANNEL_ID) {
        const synthetic = {
          id: channelId,
          kind: (channelId.startsWith('dm:') ? 'dm' : 'group') as 'dm' | 'group',
          participants: [],
        };
        assertChannelAccess({ actorKey: explicitCallerActorKey, channel: synthetic, action: 'write' });
      }
      throw new AppError(`Channel "${channelId}" not found`, { code: 'CHANNEL_NOT_FOUND', statusCode: 404 });
    }

    // 2.5. v3.1.0 Unified ACL enforcement (P0-5: never skip for non-system writes).
    if (!isSystemSender) {
      assertChannelAccess({
        actorKey: effectiveWriteActorKey,
        channel,
        action: 'write',
      });
    }

    // 2.6. v3.1.0 Red Line 6: Hard-block DM sends to archived/retired counterpart agents.
    if (channel.kind === 'dm') {
      const dmLookup = buildAgentMetaIndex();
      const senderActorKey = effectiveWriteActorKey || USER_GLOBAL_ID;
      for (const participant of channel.participants) {
        if (participant.kind === 'user' || participant.key === USER_GLOBAL_ID) continue;
        if (participant.key === senderActorKey) continue;
        const pAgentId = participant.agentId?.trim() || parseCanonicalAgentKey(participant.key)?.agentId || participant.taskId;
        const pMeta = resolveAgentMeta(dmLookup, participant.nodeId, pAgentId, participant.sessionId);
        assertTargetAgentNotArchived(pMeta?.status, pMeta?.name || participant.label || pAgentId);
      }
    }

    // 3. Reject writes to archived project channels (live send only — sync_batch replay never calls sendMessage).
    if (isProjectGroupChannelId(channel.id) && channel.projectStatus === 'archived') {
      throw new AppError('Project channel is archived (read-only)', {
        code: 'CHANNEL_ARCHIVED_READONLY',
        statusCode: 403,
      });
    }

    // 4. Offline write guard (Red Line #7 & #10): reject writes to offline-owned DM or project channels with OWNER_NODE_OFFLINE.
    const offlineCheckActorKey =
      effectiveWriteActorKey
      || (input.agentId?.trim() ? buildAgentParticipantKey(input.nodeId?.trim() || getNodeId(), input.agentId.trim()) : USER_GLOBAL_ID);
    if (isChannelOwnerOffline(channel, offlineCheckActorKey)) {
      const counterpartPeerId = channel.kind === 'dm'
        ? resolveDmCounterpartPeerId(channel.participants, offlineCheckActorKey)
        : resolveChannelOwnerPeerId(channel);
      throw new AppError(
        counterpartPeerId
          ? `Owner node "${counterpartPeerId}" is offline (read-only)`
          : 'Owner node is offline (read-only)',
        {
          code: OWNER_NODE_OFFLINE_CODE,
          statusCode: 403,
        },
      );
    }

    // 5. Partition offline remote mentions on Main Group / local-owned Project Groups (send normally, skip waking offline peers).
    const skippedOfflineMentions: string[] = [];
    const activeMentions: string[] = [];
    for (const mention of normalizedMentions) {
      const parsed = parseStructuredMention(mention);
      if (
        parsed
        && parsed.kind !== 'all'
        && parsed.kind !== 'user'
        && parsed.nodeId !== getNodeId()
        && !isPeerOnline(parsed.nodeId)
      ) {
        skippedOfflineMentions.push(mention);
      } else {
        activeMentions.push(mention);
      }
    }

    // 6. Resolve attachments & register SHA-256 blobs in sync_blobs for zero-contact relay.
    const selfId = getNodeId();
    const senderNodeId = input.nodeId?.trim() || selfId;
    const senderNodeName = input.nodeName?.trim() || resolveNodeDisplayName(senderNodeId);
    const senderType: GroupMessageSenderType =
      input.senderType
      ?? (input.taskId === OWNER_TASK_ID ? 'owner' : input.taskId || input.agentId ? 'member' : 'user');
    const lookup = buildAgentMetaIndex();
    const senderMeta = resolveAgentMeta(lookup, senderNodeId, input.agentId ?? input.taskId, input.sessionId);
    const senderName =
      input.senderName?.trim()
      || (senderType === 'user' ? getUserDisplayName() : senderMeta?.name || input.taskTitle || input.taskId || 'Agent');
    const avatarPokemonId =
      normalizeValidPokemonId(input.avatarPokemonId)
      ?? senderMeta?.avatarPokemonId
      ?? null;

    const rawArtifactInputs: GroupArtifactInput[] = [
      ...(input.artifacts ?? []),
      ...(input.attachments ?? []),
    ];

    const buildDeduplicatedResponse = (existingMsg: GroupMessageRecord) => {
      const hydrated = hydrateMessage(existingMsg, lookup);
      const isAgentCaller = Boolean(explicitCallerActorKey && explicitCallerActorKey !== USER_GLOBAL_ID);
      const readerForCaller = isAgentCaller ? explicitCallerActorKey : USER_GLOBAL_ID;
      const rawSummary = repository.getChannelSummary(channelId, readerForCaller)!;
      const summary = hydrateChannelSummary(rawSummary, lookup, readerForCaller);
      const totalUnreadCount = isAgentCaller
        ? listChannelsForActor(explicitCallerActorKey).totalUnreadCount
        : getUserUnreadCount();
      return {
        channelId,
        channel: summary,
        message: hydrated,
        deduplicated: true,
        unreadCount: totalUnreadCount,
        channelUnreadCount: summary.unreadCount,
        totalUnreadCount,
        notification: null,
        skippedOfflineMentions,
      };
    };

    const senderActorKeyForDedup =
      effectiveWriteActorKey
      || (isSystemSender ? `system:${senderNodeId}:${input.taskId?.trim() || ''}` : USER_GLOBAL_ID);
    const explicitMsgUid = input.msgUid?.trim() || '';
    const explicitClientMsgId = input.clientMsgId?.trim() || '';
    const scopedClientMsgUid = explicitClientMsgId
      ? buildScopedClientMsgUid(channelId, senderActorKeyForDedup, explicitClientMsgId)
      : '';
    const hasExplicitDedupKey = Boolean(explicitMsgUid || scopedClientMsgUid);
    const msgUid = explicitMsgUid || scopedClientMsgUid || crypto.randomUUID();

    if (hasExplicitDedupKey) {
      const existingByUid = repository.getMessageByUid(msgUid);
      if (existingByUid && existingByUid.channelId === channelId) {
        return buildDeduplicatedResponse(existingByUid);
      }
    }

    const contentFingerprint = recentContentDedupWindowMs > 0
      ? buildContentDedupFingerprint({
          channelId,
          senderActorKey: senderActorKeyForDedup,
          content,
          mentions: normalizedMentions,
          attachments: rawArtifactInputs,
          defaultNodeId: senderNodeId,
          deliveryMode,
        })
      : '';

    if (!hasExplicitDedupKey && contentFingerprint) {
      const nowMs = now();
      const recentEntry = recentSentByFingerprint.get(contentFingerprint);
      if (recentEntry) {
        if (recentEntry.expiresAt > nowMs) {
          const existingRecent = repository.getMessageByUid(recentEntry.msgUid);
          if (existingRecent && existingRecent.channelId === channelId) {
            return buildDeduplicatedResponse(existingRecent);
          }
        }
        recentSentByFingerprint.delete(contentFingerprint);
      }
      const inFlight = inFlightContentSends.get(contentFingerprint);
      if (inFlight) {
        const resolvedInFlight = await inFlight;
        if (resolvedInFlight && resolvedInFlight.channelId === channelId) {
          return buildDeduplicatedResponse(resolvedInFlight);
        }
      }
    }

    const inFlightDeferred: { resolve?: (record: GroupMessageRecord | null) => void } = {};
    if (!hasExplicitDedupKey && contentFingerprint && rawArtifactInputs.length > 0) {
      const inFlightPromise = new Promise<GroupMessageRecord | null>((resolve) => {
        inFlightDeferred.resolve = resolve;
      });
      inFlightContentSends.set(contentFingerprint, inFlightPromise);
    }

    let resolvedAttachments: GroupMessageAttachment[] = [];
    let artifactPaths: string[] = [];
    let syncOp: SyncOpRecord | undefined;
    let stored: GroupMessageRecord;
    try {
      if (rawArtifactInputs.length > 0) {
        const resolved = await resolveGroupMessageAttachments({
          items: rawArtifactInputs,
          defaultNodeId: senderNodeId,
          workbenchRoot,
          homeDir,
          assetsDir,
          getRemoteNodeById: dependencies.getRemoteNodeById,
        });
        artifactPaths = resolved.legacyArtifacts;
        resolvedAttachments = resolved.attachments.map((att) => {
          if (att.kind !== 'image') return att;
          const localFile = path.join(assetsDir, att.filename);
          const blob = syncService?.blobStore.registerLocalFile(localFile);
          if (blob) {
            return {
              ...att,
              sha256: blob.sha256,
              mimeType: blob.mimeType,
              blobUrl: `/api/sync/blobs/${blob.sha256}`,
            };
          }
          return att;
        });
      }

      const existingMsg = repository.getMessageByUid(msgUid);
      if (existingMsg && existingMsg.channelId === channelId) {
        inFlightDeferred.resolve?.(existingMsg);
        return buildDeduplicatedResponse(existingMsg);
      }

      const createdAt = new Date().toISOString();

      if (syncService) {
        const emitted = syncService.emitLocalOp({
          domain: 'message',
          entityKey: msgUid,
          opType: 'append',
          payload: {
            msgUid,
            channelId,
            senderType,
            senderName,
            nodeId: senderNodeId,
            nodeName: senderNodeName,
            taskId: input.taskId?.trim() || null,
            taskTitle: input.taskTitle?.trim() || null,
            agentId: input.agentId?.trim() || senderMeta?.id || null,
            sessionId: input.sessionId?.trim() || null,
            provider: input.provider?.trim() || null,
            avatarPokemonId,
            kind: 'chat',
            background: null,
            conclusion: null,
            content,
            artifacts: artifactPaths,
            attachments: resolvedAttachments,
            mentions: normalizedMentions,
            deliveryMode,
            needsUserAttention: Boolean(input.needsUserAttention),
            createdAt,
            channel: {
              id: channel.id,
              kind: channel.kind,
              title: channel.title,
              avatar: channel.avatar ?? null,
              projectNodeId: channel.projectNodeId ?? null,
              projectId: channel.projectId ?? null,
              projectStatus: channel.projectStatus ?? null,
              participants: channel.participants,
            },
          },
        });
        syncOp = emitted.op;
        stored = repository.getMessageByUid(msgUid)!;
      } else {
        const inserted = repository.insertMessage({
          msgUid,
          sortKey: buildLegacyMessageSortKey(createdAt, msgUid),
          channelId,
          senderType,
          senderName,
          nodeId: senderNodeId,
          nodeName: senderNodeName,
          taskId: input.taskId?.trim() || null,
          taskTitle: input.taskTitle?.trim() || null,
          agentId: input.agentId?.trim() || senderMeta?.id || null,
          sessionId: input.sessionId?.trim() || null,
          provider: input.provider?.trim() || null,
          avatarPokemonId,
          kind: 'chat',
          content,
          artifacts: artifactPaths,
          attachments: resolvedAttachments,
          mentions: normalizedMentions,
          deliveryMode,
          needsUserAttention: Boolean(input.needsUserAttention),
          createdAt,
        });
        stored = inserted.message;
      }

      if (contentFingerprint) {
        const recordedAt = now();
        if (recentSentByFingerprint.size >= RECENT_CONTENT_DEDUP_MAX_ENTRIES) {
          pruneExpiredContentDedupEntries(recordedAt);
        }
        recentSentByFingerprint.set(contentFingerprint, {
          msgUid: stored.msgUid,
          expiresAt: recordedAt + recentContentDedupWindowMs,
        });
      }
      inFlightDeferred.resolve?.(stored);
    } catch (error) {
      inFlightDeferred.resolve?.(null);
      throw error;
    } finally {
      if (inFlightDeferred.resolve) {
        inFlightContentSends.delete(contentFingerprint);
      }
    }

    // Advance sender's own read cursor when sending a message (boss or authenticated agent).
    if (senderType === 'user') {
      markRead({ channelId, readerId: USER_GLOBAL_ID, lastReadSortKey: stored.sortKey });
    } else if (effectiveWriteActorKey && effectiveWriteActorKey !== USER_GLOBAL_ID) {
      markRead({ channelId, readerId: effectiveWriteActorKey, lastReadSortKey: stored.sortKey });
    }

    const hydratedMessage = hydrateMessage(stored, lookup);
    const rawBossSummary = repository.getChannelSummary(channelId, USER_GLOBAL_ID)!;
    const bossChannelSummary = hydrateChannelSummary(rawBossSummary, lookup, USER_GLOBAL_ID);
    const bossTotalUnreadCount = getUserUnreadCount();

    broadcastWsFrame({
      type: 'group_chat.message',
      channelId,
      channel: bossChannelSummary,
      message: hydratedMessage,
      unreadCount: bossTotalUnreadCount,
      channelUnreadCount: bossChannelSummary.unreadCount,
      totalUnreadCount: bossTotalUnreadCount,
      ...(skippedOfflineMentions.length > 0 ? { skippedOfflineMentions } : {}),
    });

    const notification = dispatchNotificationIfNeeded(hydratedMessage);

    // Deliver to coordinator listeners with `mentions` filtered to active (online) targets so offline members are NEVER queued/woken.
    const messageForWakeup: GroupMessageRecord = skippedOfflineMentions.length > 0
      ? { ...hydratedMessage, mentions: activeMentions }
      : hydratedMessage;

    for (const listener of [...messageCreatedListeners]) {
      try {
        listener(messageForWakeup, {
          origin: 'local',
          isReplay: false,
          channel,
        });
      } catch (error) {
        console.warn('[WARN] GroupChat messageCreated listener failed:', error);
      }
    }

    // P2: Never leak boss (user:global) unread counts in responses returned to agent callers.
    const isAgentCaller = Boolean(explicitCallerActorKey && explicitCallerActorKey !== USER_GLOBAL_ID);
    const callerChannelSummary = isAgentCaller
      ? hydrateChannelSummary(
          repository.getChannelSummary(channelId, explicitCallerActorKey)!,
          lookup,
          explicitCallerActorKey,
        )
      : bossChannelSummary;
    const callerTotalUnreadCount = isAgentCaller
      ? listChannelsForActor(explicitCallerActorKey).totalUnreadCount
      : bossTotalUnreadCount;

    return {
      channelId,
      channel: callerChannelSummary,
      message: hydratedMessage,
      deduplicated: false,
      unreadCount: callerTotalUnreadCount,
      channelUnreadCount: callerChannelSummary.unreadCount,
      totalUnreadCount: callerTotalUnreadCount,
      notification,
      skippedOfflineMentions,
      ...(syncOp ? { syncOp } : {}),
    };
  };

  const postSystemFallback = (input: PostSystemFallbackInput): GroupMessageRecord => {
    const channelId = input.channelId?.trim() || MAIN_GROUP_CHANNEL_ID;
    const msgUid = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const selfId = getNodeId();
    const selfName = getNodeName();

    let stored: GroupMessageRecord;
    if (syncService) {
      syncService.emitLocalOp({
        domain: 'message',
        entityKey: msgUid,
        opType: 'append',
        payload: {
          msgUid,
          channelId,
          senderType: 'system',
          senderName: '系统',
          nodeId: selfId,
          nodeName: selfName,
          taskId: input.taskId ?? null,
          taskTitle: input.taskTitle ?? null,
          agentId: null,
          sessionId: input.sessionId ?? null,
          provider: input.provider ?? null,
          avatarPokemonId: null,
          kind: 'system_fallback',
          content: input.content,
          artifacts: [],
          attachments: [],
          mentions: input.mentions ?? [],
          needsUserAttention: Boolean(input.needsUserAttention),
          createdAt,
        },
        suppressLiveWakeup: true,
      });
      stored = repository.getMessageByUid(msgUid)!;
    } else {
      const inserted = repository.insertMessage({
        msgUid,
        sortKey: buildLegacyMessageSortKey(createdAt, msgUid),
        channelId,
        senderType: 'system',
        senderName: '系统',
        nodeId: selfId,
        nodeName: selfName,
        taskId: input.taskId ?? null,
        taskTitle: input.taskTitle ?? null,
        kind: 'system_fallback',
        content: input.content,
        mentions: input.mentions ?? [],
        needsUserAttention: Boolean(input.needsUserAttention),
        createdAt,
      });
      stored = inserted.message;
    }

    const lookup = buildAgentMetaIndex();
    const hydratedMessage = hydrateMessage(stored, lookup);
    const rawSummary = repository.getChannelSummary(channelId, USER_GLOBAL_ID);
    const channelSummary = rawSummary ? hydrateChannelSummary(rawSummary, lookup) : null;
    const totalUnreadCount = getUserUnreadCount();

    broadcastWsFrame({
      type: 'group_chat.message',
      channelId,
      ...(channelSummary ? { channel: channelSummary } : {}),
      message: hydratedMessage,
      unreadCount: totalUnreadCount,
      ...(channelSummary ? { channelUnreadCount: channelSummary.unreadCount } : {}),
      totalUnreadCount,
    });
    dispatchNotificationIfNeeded(hydratedMessage);

    for (const listener of [...messageCreatedListeners]) {
      try {
        listener(hydratedMessage, {
          origin: 'local',
          isReplay: false,
        });
      } catch (error) {
        console.warn('[WARN] GroupChat messageCreated listener failed on system_fallback:', error);
      }
    }

    return hydratedMessage;
  };

  const deleteMessage = (input: {
    msgUid: string;
    callerActorKey?: string;
  }): {
    ok: true;
    msgUid: string;
    channelId: string;
    deletedAt: string;
    channel?: GroupChannelSummary;
    channelUnreadCount?: number;
    totalUnreadCount: number;
    syncOp?: SyncOpRecord;
  } => {
    const cleanMsgUid = input.msgUid?.trim() || '';
    if (!cleanMsgUid) {
      throw new AppError('msgUid is required', {
        code: 'INVALID_MSG_UID',
        statusCode: 400,
      });
    }

    const existing = repository.getMessageByUid(cleanMsgUid);
    if (!existing) {
      throw new AppError(`Message "${cleanMsgUid}" not found`, {
        code: 'MESSAGE_NOT_FOUND',
        statusCode: 404,
      });
    }

    const channelId = existing.channelId;
    const channelRecord = repository.getChannelById(channelId);
    if (channelRecord && !isChannelAllowedForPeerSet(channelRecord, getAllowedPeerIds())) {
      throw new AppError(`Access denied to channel "${channelId}"`, {
        code: 'CHANNEL_ACCESS_DENIED',
        statusCode: 403,
      });
    }

    const callerActorKey = input.callerActorKey?.trim() || USER_GLOBAL_ID;
    const aclTarget = channelRecord ?? {
      id: channelId,
      kind: (channelId.startsWith('dm:') ? 'dm' : 'group') as 'dm' | 'group',
      participants: [],
    };
    // Enforce unified v3.1.0 write ACL for ALL callers (including boss oversight read-only on agent-to-agent DMs).
    assertChannelAccess({
      actorKey: callerActorKey,
      channel: aclTarget,
      action: 'write',
    });

    // Reject deletes in archived project channels (mirrors sendMessage read-only guard).
    if (channelRecord && isProjectGroupChannelId(channelRecord.id) && channelRecord.projectStatus === 'archived') {
      throw new AppError('Project channel is archived (read-only)', {
        code: 'CHANNEL_ARCHIVED_READONLY',
        statusCode: 403,
      });
    }

    // Reject deletes in DMs with archived/retired counterpart agents.
    if (channelRecord && channelRecord.kind === 'dm') {
      const dmLookup = buildAgentMetaIndex();
      for (const participant of channelRecord.participants) {
        if (participant.kind === 'user' || participant.key === USER_GLOBAL_ID) continue;
        if (participant.key === callerActorKey) continue;
        const pAgentId =
          participant.agentId?.trim() || parseCanonicalAgentKey(participant.key)?.agentId || participant.taskId;
        const pMeta = resolveAgentMeta(dmLookup, participant.nodeId, pAgentId, participant.sessionId);
        assertTargetAgentNotArchived(pMeta?.status, pMeta?.name || participant.label || pAgentId);
      }
    }

    // Reject deletes when the channel's owner node is offline (mirrors sendMessage Red Line #7/#10).
    if (channelRecord && isChannelOwnerOffline(channelRecord, callerActorKey)) {
      const counterpartPeerId = channelRecord.kind === 'dm'
        ? resolveDmCounterpartPeerId(channelRecord.participants, callerActorKey)
        : resolveChannelOwnerPeerId(channelRecord);
      throw new AppError(
        counterpartPeerId
          ? `Owner node "${counterpartPeerId}" is offline (read-only)`
          : 'Owner node is offline (read-only)',
        {
          code: OWNER_NODE_OFFLINE_CODE,
          statusCode: 403,
        },
      );
    }

    const deletedAt = new Date().toISOString();
    let syncOp: SyncOpRecord | undefined;
    if (syncService) {
      const emitted = syncService.emitLocalOp({
        domain: 'message',
        entityKey: cleanMsgUid,
        opType: 'delete',
        payload: {
          msgUid: cleanMsgUid,
          channelId,
          deletedAt,
        },
        suppressLiveWakeup: true,
      });
      syncOp = emitted.op;
    } else {
      const softDeleted = repository.softDeleteMessage(cleanMsgUid, deletedAt);
      if (!softDeleted) {
        throw new AppError(`Message "${cleanMsgUid}" not found`, {
          code: 'MESSAGE_NOT_FOUND',
          statusCode: 404,
        });
      }
    }

    const lookup = buildAgentMetaIndex();
    const rawSummary = repository.getChannelSummary(channelId, USER_GLOBAL_ID);
    const channelSummary = rawSummary ? hydrateChannelSummary(rawSummary, lookup, USER_GLOBAL_ID) : undefined;
    const totalUnreadCount = getUserUnreadCount();

    broadcastWsFrame({
      type: 'group_chat.message_deleted',
      channelId,
      msgUid: cleanMsgUid,
      deletedAt,
      ...(channelSummary ? { channel: channelSummary, channelUnreadCount: channelSummary.unreadCount } : {}),
      unreadCount: totalUnreadCount,
      totalUnreadCount,
    });

    for (const listener of [...messageDeletedListeners]) {
      try {
        listener({
          channelId,
          msgUid: cleanMsgUid,
          deletedAt,
          ...(channelSummary ? { channel: channelSummary, channelUnreadCount: channelSummary.unreadCount } : {}),
          totalUnreadCount,
        });
      } catch {
        // Non-fatal SSE listener error.
      }
    }

    return {
      ok: true,
      msgUid: cleanMsgUid,
      channelId,
      deletedAt,
      ...(channelSummary ? { channel: channelSummary, channelUnreadCount: channelSummary.unreadCount } : {}),
      totalUnreadCount,
      ...(syncOp ? { syncOp } : {}),
    };
  };

  // ---- WebSocket `/ws/group` Connection Handler ----

  const handleWebSocketConnection = (ws: GroupWebSocketLike | WebSocket): void => {
    const socket = ws as GroupWebSocketLike;
    wsClients.set(socket, { visibility: 'visible' });

    // The browser needs hidden rows for search after reconnect. Unread counts still exclude them.
    const listed = listChannels({ includeHidden: true });
    try {
      socket.send(
        JSON.stringify({
          type: 'group_chat.connected',
          selfPeerId: getNodeId(),
          localChangeSeq: syncService?.getLocalChangeSeq() ?? 0,
          channels: listed.channels,
          unreadCount: listed.totalUnreadCount,
          totalUnreadCount: listed.totalUnreadCount,
        }),
      );
    } catch {
      wsClients.delete(socket);
      return;
    }

    socket.on('message', (raw: unknown) => {
      try {
        const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed.type === 'visibility' && (parsed.state === 'visible' || parsed.state === 'hidden')) {
          wsClients.set(socket, { visibility: parsed.state });
        }
      } catch {
        // Ignore non-JSON control messages.
      }
    });

    const cleanup = () => {
      wsClients.delete(socket);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  };

  const focusConnectedClients = (options: { channelId?: string; msgUid?: string; sortKey?: string } = {}) => {
    broadcastWsFrame({
      type: 'group_chat.focus',
      ...(options.channelId ? { channelId: options.channelId } : {}),
      ...(options.msgUid ? { msgUid: options.msgUid } : {}),
      ...(options.sortKey ? { sortKey: options.sortKey } : {}),
    });
    return {
      focusedExisting: wsClients.size > 0,
      clientCount: wsClients.size,
    };
  };

  const broadcastNodesUpdated = (event?: { nodeId?: string; status?: 'online' | 'offline' }): void => {
    broadcastWsFrame({
      type: 'nodes_updated',
      ...(event?.nodeId ? { nodeId: event.nodeId } : {}),
      ...(event?.status ? { status: event.status } : {}),
    });
  };

  const subscribeDesktopNotifications = (listener: (event: GroupNotificationEvent) => void): (() => void) => {
    desktopNotificationListeners.add(listener);
    return () => {
      desktopNotificationListeners.delete(listener);
    };
  };

  const subscribeMessageDeleted = (
    listener: (event: {
      channelId: string;
      msgUid: string;
      deletedAt: string;
      channel?: GroupChannelSummary;
      channelUnreadCount?: number;
      totalUnreadCount: number;
    }) => void,
  ): (() => void) => {
    messageDeletedListeners.add(listener);
    return () => {
      messageDeletedListeners.delete(listener);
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

  return {
    repository,
    getNodeId,
    getNodeName,
    resolveNodeName: resolveNodeDisplayName,
    getAssetsDir: () => assetsDir,
    isSelfNodeId,
    isPeerOnline,
    listChannels,
    listChannelsForActor,
    listArchivedAgentsMeta,
    listActiveLocalProjectChannels,
    ensureDmChannel,
    ensureProjectGroupChannel,
    syncProjectGroupChannel,
    updateProjectChannelAvatar,
    setChannelHidden,
    setChannelAutoWakePause,
    updateChannelSettings,
    setPendingQueueController,
    broadcastPendingQueueUpdate,
    listPendingQueue,
    updatePendingQueueItem,
    deletePendingQueueItem,
    steerPendingQueueItem,
    readMessages,
    searchMessages,
    hydrateMessages,
    waitForMessageBlobsReady,
    sendMessage,
    deleteMessage,
    markRead,
    postSystemFallback,
    emitMemberErrorNotification,
    getUserUnreadCount,
    collectLocalMembersSnapshot: (opts?: { includeDone?: boolean }) => membersService.listLocalMembers(opts),
    listMembers: (opts?: ListGroupMembersOptions) => membersService.listMembers(opts),
    setRemoteMembersQuerier: (q: RemoteMembersQuerier | null) => membersService.setRemoteMembersQuerier(q),
    handleWebSocketConnection,
    focusConnectedClients,
    broadcastNodesUpdated,
    subscribeDesktopNotifications,
    subscribeMessageDeleted,
    onMessageCreated,
  };
}

export type GroupChatService = ReturnType<typeof createGroupChatService>;
