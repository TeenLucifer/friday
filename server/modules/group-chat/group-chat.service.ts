import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { WebSocket } from 'ws';

import {
  buildLegacyMessageSortKey,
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
  needsUserAttention?: boolean;
  msgUid?: string;
};

export type EnsureDmChannelInput = DmTargetInput;

export type EnsureProjectGroupChannelMember = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
  taskId?: string | null;
  sessionId?: string | null;
  name?: string | null;
  role?: string | null;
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

export type ReadGroupMessagesInput = {
  channelId?: string;
  afterCursor?: string;
  beforeCursor?: string;
  limit?: number;
  readerId?: string;
};

export type ReadGroupMessagesResult = {
  channelId: string;
  messages: GroupMessageRecord[];
  hasMore: boolean;
  hasMoreBefore: boolean;
  latestSortKey: string;
  oldestSortKey: string;
  cursor: GroupCursorRecord;
  unreadCount: number;
  totalUnreadCount: number;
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
};

type AgentDisplayMeta = {
  id: string;
  nodeId: string;
  name: string;
  role: string;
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
      let score = 0;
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
    try {
      for (const ag of agentsRepository.listAgents({ nodeId: selfId, includeArchived: true })) {
        byKey.set(`${selfId}\0${ag.id}`, {
          id: ag.id,
          nodeId: selfId,
          name: ag.name,
          role: ag.role,
          sessionId: ag.sessionId,
          avatarPokemonId: normalizeValidPokemonId(ag.avatarPokemonId),
          status: ag.status,
        });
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
            role: rep.role,
            sessionId: rep.boundSessionId,
            avatarPokemonId: normalizeValidPokemonId(rep.avatarPokemonId),
            status: rep.status,
          });
        }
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
        if (isCoordinatorAgentId(meta.id, { role: meta.role })) {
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

  function isChannelOwnerOffline(channel: Pick<GroupChannelRecord, 'id' | 'kind' | 'projectNodeId'>): boolean {
    const ownerPeerId = resolveChannelOwnerPeerId(channel);
    if (!ownerPeerId || ownerPeerId === getNodeId()) return false;
    return !isPeerOnline(ownerPeerId);
  }

  function hydrateChannelSummary(
    summary: GroupChannelSummary,
    lookup: ReadonlyMap<string, AgentDisplayMeta>,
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
    const ownerOffline = isChannelOwnerOffline(summary);
    return {
      ...summary,
      participants,
      lastSenderName,
      ownerOffline,
    };
  }

  // ---- WebSocket clients, Desktop SSE notifications & Event Listeners ----

  const wsClients = new Map<GroupWebSocketLike, { visibility: ClientVisibilityState }>();
  const desktopNotificationListeners = new Set<(event: GroupNotificationEvent) => void>();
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
      (ch) => ch.projectStatus !== 'archived' && !ch.hidden && isChannelAllowedForPeerSet(ch, allowedPeerIds),
    );
    const deduped = deduplicateDmChannelSummaries(visibleAllowed, lookup);
    let total = 0;
    for (const ch of deduped) {
      total += ch.unreadCount;
    }
    return total;
  };

  const dispatchNotificationIfNeeded = (message: GroupMessageRecord): GroupNotificationEvent | null => {
    const reason = evaluateUserNotificationReason(message);
    if (!reason) return null;
    const { title, body } = buildNotificationCopy(message);
    const target: 'browser' | 'desktop' = hasVisibleWebSocketClient() ? 'browser' : 'desktop';
    const event: GroupNotificationEvent = {
      id: `notif-${message.msgUid}`,
      msgUid: message.msgUid,
      sortKey: message.sortKey,
      channelId: message.channelId,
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

  // Bridge sync_delta -> `/ws/group` AND remote live messages -> `onMessageCreated` + notifications.
  if (syncService) {
    syncService.onSyncDelta((delta: SyncDeltaEvent) => {
      broadcastWsFrame(delta);
    });
    syncService.onLiveOpsApplied((liveOps: SyncOpRecord[]) => {
      const selfPeerId = getNodeId();
      const lookup = buildAgentMetaIndex();
      for (const op of liveOps) {
        if (op.domain !== 'message') continue;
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

  const persistAndSyncChannel = (input: {
    id: string;
    kind: 'group' | 'dm';
    title: string;
    avatar?: string | null;
    projectNodeId?: string | null;
    projectId?: string | null;
    projectStatus?: WorkbenchTaskStatus | null;
    participants: GroupChannelParticipant[];
    createdAt?: string;
    updatedAt?: string;
  }): { channel: GroupChannelRecord; created: boolean; syncOp?: SyncOpRecord } => {
    const existing = repository.getChannelById(input.id);
    if (syncService) {
      const rev = syncService.repository.getNextChannelRev(input.id);
      const nowIso = new Date().toISOString();
      const { op } = syncService.emitLocalOp({
        domain: 'channel',
        entityKey: input.id,
        opType: 'upsert',
        payload: {
          id: input.id,
          kind: input.kind,
          title: input.title,
          avatar: input.avatar !== undefined ? input.avatar : (existing?.avatar ?? null),
          projectNodeId: input.projectNodeId ?? existing?.projectNodeId ?? null,
          projectId: input.projectId ?? existing?.projectId ?? null,
          projectStatus: input.projectStatus ?? existing?.projectStatus ?? null,
          participants: input.participants,
          rev,
          createdAt: input.createdAt ?? existing?.createdAt ?? nowIso,
          updatedAt: input.updatedAt ?? nowIso,
        },
        suppressLiveWakeup: true,
      });
      const stored = repository.getChannelById(input.id)!;
      return { channel: stored, created: !existing, syncOp: op };
    }
    const upserted = repository.upsertChannel(input);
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

  const ensureDmChannel = async (
    input: EnsureDmChannelInput,
  ): Promise<{ channel: GroupChannelSummary; created: boolean; syncOp?: SyncOpRecord }> => {
    const selfId = getNodeId();
    const lookup = buildAgentMetaIndex();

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

    let targetPeerId = input.toNodeId?.trim() || selfId;
    let targetAgentId = input.toAgentId?.trim() || '';
    let targetTaskId = input.toTaskId?.trim() || '';
    let targetSessionId = input.toSessionId?.trim() || '';

    if (input.toMemberId?.trim()) {
      const parsedAgent = parseCanonicalAgentKey(input.toMemberId.trim());
      if (parsedAgent) {
        targetPeerId = parsedAgent.peerId;
        targetAgentId = parsedAgent.agentId;
      } else {
        const parsedMember = parseGroupMemberIdTarget(input.toMemberId.trim());
        if (parsedMember) {
          targetPeerId = parsedMember.nodeId;
          targetTaskId = parsedMember.taskId;
          if (parsedMember.sessionId) targetSessionId = parsedMember.sessionId;
        }
      }
    }

    targetPeerId = assertValidDmPeerId(targetPeerId);

    if (!targetAgentId && targetTaskId) {
      // Resolve local/replicated agent matching taskId or sessionId.
      for (const meta of lookup.values()) {
        if (meta.nodeId !== targetPeerId) continue;
        if (targetSessionId && meta.sessionId?.toLowerCase() === targetSessionId.toLowerCase()) {
          targetAgentId = meta.id;
          break;
        }
        if (meta.id === targetTaskId || (targetTaskId === OWNER_TASK_ID && isCoordinatorAgentId(meta.id, { role: meta.role }))) {
          targetAgentId = meta.id;
          break;
        }
      }
    }

    const effectiveKey = targetAgentId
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
    const targetKind: GroupChannelParticipantKind = isCoordinatorAgentId(targetAgentId || targetTaskId, { role: meta?.role })
      ? 'owner'
      : 'task';
    const targetLabel = meta?.name || targetAgentId || targetTaskId || effectiveKey;
    const channelId = buildDmChannelId(USER_GLOBAL_ID, effectiveKey);

    const participants: GroupChannelParticipant[] = [
      {
        key: USER_GLOBAL_ID,
        kind: 'user',
        nodeId: selfId,
        label: getUserDisplayName(),
      },
      {
        key: effectiveKey,
        kind: targetKind,
        nodeId: targetPeerId,
        nodeName: resolveNodeDisplayName(targetPeerId),
        taskId: targetKind === 'owner' ? OWNER_TASK_ID : (targetTaskId || targetAgentId || null),
        agentId: targetAgentId || meta?.id || null,
        sessionId: meta?.sessionId || targetSessionId || null,
        avatarPokemonId: meta?.avatarPokemonId ?? null,
        label: targetLabel,
      },
    ];

    const res = persistAndSyncChannel({
      id: channelId,
      kind: 'dm',
      title: formatDmChannelTitle(participants),
      participants,
    });
    const rawSummary = repository.getChannelSummary(res.channel.id, USER_GLOBAL_ID)!;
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
      const isCoord = isCoordinatorAgentId(agentId, { role: member.role ?? meta?.role });
      participants.push({
        key: buildAgentParticipantKey(memberNodeId, agentId),
        kind: isCoord ? 'owner' : 'task',
        nodeId: memberNodeId,
        nodeName: resolveNodeDisplayName(memberNodeId),
        taskId: isCoord ? OWNER_TASK_ID : (member.taskId ?? agentId),
        agentId,
        sessionId: member.sessionId ?? meta?.sessionId ?? null,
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

  const listChannels = (): { channels: GroupChannelSummary[]; totalUnreadCount: number } => {
    const lookup = buildAgentMetaIndex();
    const allowedPeerIds = getAllowedPeerIds();
    const rawSummaries = repository.listChannelsWithSummaries(USER_GLOBAL_ID, {
      allowedPeerIds,
      includeHidden: false,
    });
    const hydrated = rawSummaries
      .filter((ch) => isChannelAllowedForPeerSet(ch, allowedPeerIds))
      .map((ch) => hydrateChannelSummary(ch, lookup));
    const channels = deduplicateDmChannelSummaries(hydrated, lookup);
    const totalUnreadCount = channels.reduce(
      (sum, ch) => (ch.projectStatus === 'archived' || ch.hidden ? sum : sum + ch.unreadCount),
      0,
    );
    return { channels, totalUnreadCount };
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
    const readerId = input.readerId?.trim() || USER_GLOBAL_ID;
    const lookup = buildAgentMetaIndex();

    const listed = repository.listMessages({
      channelId,
      afterCursor: input.afterCursor,
      beforeCursor: input.beforeCursor,
      limit: input.limit,
    });
    const messages = listed.messages.map((m) => hydrateMessage(m, lookup));
    const oldestSortKey = messages.length > 0 ? messages[0].sortKey : '';
    const latestSortKey = repository.getLatestSortKey(channelId);
    const hasMoreBefore = input.afterCursor
      ? (oldestSortKey
          ? repository.countChannelMessages({ channelId, beforeCursor: oldestSortKey }) > 0
          : false)
      : listed.hasMore;
    const cursor = repository.getCursor(readerId, channelId);
    const unreadCount = repository.countUnread(readerId, {
      channelId,
      excludeSenderTypes: readerId === USER_GLOBAL_ID ? ['user', 'system'] : [],
    });
    const totalUnreadCount = getUserUnreadCount();

    return {
      channelId,
      messages,
      hasMore: listed.hasMore,
      hasMoreBefore,
      latestSortKey,
      oldestSortKey,
      cursor,
      unreadCount,
      totalUnreadCount,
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

    // 1. Validate structured mentions strictly (zero legacy `'local'` / `'user:local'`).
    const { valid: normalizedMentions, invalid: invalidMentions } = validateAndNormalizeMentions(input.mentions);
    if (invalidMentions.length > 0) {
      throw new AppError(
        `Invalid structured mention target(s): ${invalidMentions.join(', ')}. Use structured IDs (agent:<peerId>:<agentId>, user:global, or all).`,
        { code: 'INVALID_MENTION_TARGET', statusCode: 400 },
      );
    }

    // 2. Resolve or create target channel.
    //    Check offline target peer BEFORE persisting/broadcasting a new DM channel!
    let channelId = input.channelId?.trim() || '';
    if (!channelId && (input.toAgentId || input.toMemberId || input.toTaskId)) {
      let targetPeerId = input.toNodeId?.trim() || '';
      if (!targetPeerId && input.toMemberId?.trim()) {
        const parsedAgent = parseCanonicalAgentKey(input.toMemberId.trim());
        if (parsedAgent) {
          targetPeerId = parsedAgent.peerId;
        } else {
          const parsedMember = parseGroupMemberIdTarget(input.toMemberId.trim());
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
      throw new AppError(`Channel "${channelId}" not found`, { code: 'CHANNEL_NOT_FOUND', statusCode: 404 });
    }

    // 3. Reject writes to archived project channels (live send only — sync_batch replay never calls sendMessage).
    if (isProjectGroupChannelId(channel.id) && channel.projectStatus === 'archived') {
      throw new AppError('Project channel is archived (read-only)', {
        code: 'CHANNEL_ARCHIVED_READONLY',
        statusCode: 403,
      });
    }

    // 4. Offline write guard (Red Line #7): reject writes to offline-owned DM or project channels with OWNER_NODE_OFFLINE.
    if (isChannelOwnerOffline(channel)) {
      throw new AppError('Owner node is offline (read-only)', {
        code: OWNER_NODE_OFFLINE_CODE,
        statusCode: 403,
      });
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
    let resolvedAttachments: GroupMessageAttachment[] = [];
    let artifactPaths: string[] = [];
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

    const msgUid = input.msgUid?.trim() || crypto.randomUUID();
    const existingMsg = repository.getMessageByUid(msgUid);
    if (existingMsg) {
      const hydrated = hydrateMessage(existingMsg, lookup);
      const rawSummary = repository.getChannelSummary(channelId, USER_GLOBAL_ID)!;
      const summary = hydrateChannelSummary(rawSummary, lookup);
      const totalUnreadCount = getUserUnreadCount();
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
    }

    const createdAt = new Date().toISOString();
    let syncOp: SyncOpRecord | undefined;
    let stored: GroupMessageRecord;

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
        needsUserAttention: Boolean(input.needsUserAttention),
        createdAt,
      });
      stored = inserted.message;
    }

    // Advance user:global read cursor when human user sends a message.
    if (senderType === 'user') {
      markRead({ channelId, readerId: USER_GLOBAL_ID, lastReadSortKey: stored.sortKey });
    }

    const hydratedMessage = hydrateMessage(stored, lookup);
    const rawSummary = repository.getChannelSummary(channelId, USER_GLOBAL_ID)!;
    const channelSummary = hydrateChannelSummary(rawSummary, lookup);
    const totalUnreadCount = getUserUnreadCount();

    broadcastWsFrame({
      type: 'group_chat.message',
      channelId,
      channel: channelSummary,
      message: hydratedMessage,
      unreadCount: totalUnreadCount,
      channelUnreadCount: channelSummary.unreadCount,
      totalUnreadCount,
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

    return {
      channelId,
      channel: channelSummary,
      message: hydratedMessage,
      deduplicated: false,
      unreadCount: totalUnreadCount,
      channelUnreadCount: channelSummary.unreadCount,
      totalUnreadCount,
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

  // ---- WebSocket `/ws/group` Connection Handler ----

  const handleWebSocketConnection = (ws: GroupWebSocketLike | WebSocket): void => {
    const socket = ws as GroupWebSocketLike;
    wsClients.set(socket, { visibility: 'visible' });

    const listed = listChannels();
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
    getAssetsDir: () => assetsDir,
    isSelfNodeId,
    isPeerOnline,
    listChannels,
    listActiveLocalProjectChannels,
    ensureDmChannel,
    ensureProjectGroupChannel,
    syncProjectGroupChannel,
    updateProjectChannelAvatar,
    setChannelHidden,
    readMessages,
    hydrateMessages,
    waitForMessageBlobsReady,
    sendMessage,
    markRead,
    postSystemFallback,
    getUserUnreadCount,
    collectLocalMembersSnapshot: (opts?: { includeDone?: boolean }) => membersService.listLocalMembers(opts),
    listMembers: (opts?: ListGroupMembersOptions) => membersService.listMembers(opts),
    setRemoteMembersQuerier: (q: RemoteMembersQuerier | null) => membersService.setRemoteMembersQuerier(q),
    handleWebSocketConnection,
    focusConnectedClients,
    broadcastNodesUpdated,
    subscribeDesktopNotifications,
    onMessageCreated,
  };
}

export type GroupChatService = ReturnType<typeof createGroupChatService>;
