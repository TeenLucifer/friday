import crypto from 'node:crypto';

import { WebSocket, type ClientOptions } from 'ws';

import type { PokemonEvolutionEdge, PokemonEvolutionTrigger } from '@shared/pokemonEvolution.js';
import {
  readAttachmentBlobsForSync,
  type GroupAttachmentSyncBlob,
} from '@/modules/group-chat/group-chat.attachments.js';
import {
  buildDmChannelId,
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  parseDmChannelId,
  parseParticipantKey,
  resolveProjectChannelRef,
  type AgentMetaUpdatedEvent,
  type AgentProgressionUpdatedEvent,
  type GroupChatService,
  type RemoteNodeMembersQueryOutcome,
} from '@/modules/group-chat/group-chat.service.js';
import {
  deriveNodeDisplayName,
  LOCAL_NODE_ID,
  type NodesService,
  type StoredRemoteNode,
} from '@/modules/nodes/index.js';
import { attachWebSocketHeartbeat, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import type {
  GroupChannelKind,
  GroupChannelParticipant,
  GroupChannelParticipantKind,
  GroupChannelRecord,
  GroupMemberNodeFailureReason,
  GroupMemberPtyState,
  GroupMemberRecord,
  GroupMemberRole,
  GroupMessageAttachment,
  GroupMessageKind,
  GroupMessageRecord,
  GroupMessageSenderType,
  GroupUnassignedTaskRecord,
  WorkbenchTaskStatus,
} from '@/shared/types.js';

const DEFAULT_INITIAL_BACKOFF_MS = 2_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8_000;
const DEFAULT_MEMBERS_RPC_TIMEOUT_MS = 1_500;
const MAX_MEMBERS_RPC_TIMEOUT_MS = 2_000;
const REPLAY_BATCH_SIZE = 200;

/** Capability advertised in `/ws/group-sync` `hello` and `hello_ack` frames for real-time member RPC. */
export const GROUP_SYNC_CAPABILITY_MEMBERS_RPC = 'members_rpc';

/** Capability advertised in `/ws/group-sync` `hello` and `hello_ack` frames for active project group channel sync. */
export const GROUP_SYNC_CAPABILITY_CHANNEL_SYNC = 'channel_sync';

const VALID_SENDER_TYPES = new Set<GroupMessageSenderType>(['owner', 'member', 'user', 'system']);
const VALID_KINDS = new Set<GroupMessageKind>(['report', 'chat', 'system_fallback']);
const VALID_CHANNEL_KINDS = new Set<GroupChannelKind>(['group', 'dm']);
const VALID_PARTICIPANT_KINDS = new Set<GroupChannelParticipantKind>(['user', 'owner', 'task', 'session']);
const VALID_PTY_STATES = new Set<GroupMemberPtyState>(['running', 'idle', 'exited', 'external_locked', 'unknown']);
const VALID_MEMBER_ROLES = new Set<GroupMemberRole>(['owner', 'member']);
const VALID_PROJECT_STATUSES = new Set<WorkbenchTaskStatus>(['todo', 'in_progress', 'in_review', 'done', 'archived']);
const VALID_EVOLUTION_TRIGGERS = new Set<PokemonEvolutionTrigger>([
  'level-up',
  'item',
  'happiness',
  'trade',
  'other',
]);

export type GroupSyncStatusSnapshot = {
  nodeId: string;
  displayName: string;
  url: string;
  state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
  lastSyncedRemoteId: number;
  lastError: string | null;
};

export type GroupSyncSocketFactory = (
  url: string,
  options: ClientOptions,
) => WebSocket;

export type GroupChatSyncManagerDependencies = {
  groupChatService: GroupChatService;
  nodesService?: Pick<NodesService, 'listStoredRemoteNodes' | 'onNodesChanged'>
    & Partial<Pick<NodesService, 'getSelfId' | 'markNodeStatus'>>;
  getSelfPeerId?: () => string;
  createWebSocket?: GroupSyncSocketFactory;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  handshakeTimeoutMs?: number;
  membersRpcTimeoutMs?: number;
};

type InboundHubPeer = {
  ws: WebSocket;
  greeted: boolean;
  peerId?: string;
  assignedNodeId?: string;
  hubNodeId?: string;
  hubNodeName?: string;
  lastSeenUid?: string | null;
  capabilities: Set<string>;
  connectedAt: number;
};

type OutboundNodeConnection = {
  node: StoredRemoteNode;
  ws: WebSocket | null;
  stopHeartbeat?: (() => void) | null;
  state: GroupSyncStatusSnapshot['state'];
  handshakeComplete: boolean;
  remotePeerId?: string;
  capabilities: Set<string>;
  attempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  lastSeenUid: string | null;
  lastError: string | null;
  stopped: boolean;
};

type PendingMemberRequest = {
  ws: WebSocket;
  nodeId: string;
  nodeName: string;
  timer: ReturnType<typeof setTimeout>;
  settle: (outcome: RemoteNodeMembersQueryOutcome) => void;
};

/** Returns the persisted `group_cursors` reader key tracking Hub sync progress for a remote Node. */
export function buildNodeSyncCursorId(nodeId: string): string {
  return `sync:${nodeId.trim()}`;
}

/** Builds the remote `/ws/group-sync` WebSocket URL (`ws://` or `wss://`) from a stored node base URL. */
export function buildRemoteGroupSyncWsUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${wsProtocol}//${parsed.host}${basePath}/ws/group-sync`;
}

export type RewriteMentionNodePerspectiveOptions = {
  /** Node ID that `'local'` in the source mention should be rewritten to (e.g. remote sender's nodeId). */
  localAsNodeId?: string | null;
  /** Optional remote peer aliases (e.g. sender's `peerId` when local stored `node.id !== node.peerId`) that should also normalize to `localAsNodeId`. */
  peerAliasesAsRemote?: ReadonlyArray<string | null | undefined>;
  /** Node ID(s) representing the target/receiver machine that should be rewritten back to `'local'`. */
  nodeIdAsLocal?: string | ReadonlyArray<string | null | undefined> | null;
  /** Optional extra aliases (such as `'hub'` on upstream ingest) that should also be rewritten to `'local'`. */
  aliasesAsLocal?: ReadonlyArray<string | null | undefined>;
};

function buildPerspectiveNodeIdMapper(
  options: RewriteMentionNodePerspectiveOptions,
): ((rawNodeId: string) => string) | null {
  const cleanLocalAs = options.localAsNodeId?.trim() || '';
  const effectiveLocalAs = cleanLocalAs && cleanLocalAs.toLowerCase() !== LOCAL_NODE_ID ? cleanLocalAs : '';

  const localAliasesLower = new Set<string>();
  const addLocalAlias = (raw: string | null | undefined): void => {
    if (typeof raw !== 'string') return;
    const candidate = raw.trim().toLowerCase();
    if (!candidate || candidate === LOCAL_NODE_ID) return;
    localAliasesLower.add(candidate);
  };
  if (Array.isArray(options.nodeIdAsLocal)) {
    for (const item of options.nodeIdAsLocal) {
      addLocalAlias(item);
    }
  } else if (typeof options.nodeIdAsLocal === 'string') {
    addLocalAlias(options.nodeIdAsLocal);
  }
  if (options.aliasesAsLocal) {
    for (const alias of options.aliasesAsLocal) {
      addLocalAlias(alias);
    }
  }

  const remoteAliasesLower = new Set<string>();
  if (effectiveLocalAs && options.peerAliasesAsRemote) {
    for (const alias of options.peerAliasesAsRemote) {
      if (typeof alias !== 'string') continue;
      const candidate = alias.trim().toLowerCase();
      if (!candidate || candidate === LOCAL_NODE_ID || localAliasesLower.has(candidate)) continue;
      remoteAliasesLower.add(candidate);
    }
  }

  if (!effectiveLocalAs && localAliasesLower.size === 0) {
    return null;
  }

  return (rawNodeId: string): string => {
    const nodeLower = rawNodeId.trim().toLowerCase();
    if (!nodeLower) return rawNodeId;
    if (nodeLower === LOCAL_NODE_ID) {
      return effectiveLocalAs || rawNodeId;
    }
    if (localAliasesLower.has(nodeLower)) {
      return LOCAL_NODE_ID;
    }
    if (effectiveLocalAs && remoteAliasesLower.has(nodeLower)) {
      return effectiveLocalAs;
    }
    return rawNodeId;
  };
}

/**
 * Rewrites the `<nodeId>` segment of structured mention tokens across machine perspectives:
 * - `agent:<nodeId>:<agentId>`
 * - `session:<nodeId>:<taskId>:<sessionId>`
 * - `task:<nodeId>:<taskId>`
 *
 * Preserves `user:local`, `all`, and any unrecognized tokens verbatim, and performs `'local'` <-> remote
 * node swaps in a single pass so two-way mappings never double-rewrite.
 */
export function rewriteMentionNodePerspective(
  mention: string,
  options: RewriteMentionNodePerspectiveOptions,
): string {
  if (typeof mention !== 'string') return mention;
  const trimmed = mention.trim();
  if (!trimmed) return mention;
  const lower = trimmed.toLowerCase();
  if (lower === 'all' || lower === 'user:local') {
    return mention;
  }

  const mapNodeId = buildPerspectiveNodeIdMapper(options);
  if (!mapNodeId) {
    return mention;
  }

  if (lower.startsWith('agent:')) {
    const rest = trimmed.slice('agent:'.length);
    const splitIdx = rest.indexOf(':');
    if (splitIdx <= 0 || splitIdx === rest.length - 1) return mention;
    const rawNodeId = rest.slice(0, splitIdx);
    const agentId = rest.slice(splitIdx + 1);
    if (!agentId || agentId.includes(':')) return mention;
    const nextNodeId = mapNodeId(rawNodeId);
    return nextNodeId === rawNodeId ? mention : `agent:${nextNodeId}:${agentId}`;
  }

  if (lower.startsWith('session:')) {
    const rest = trimmed.slice('session:'.length);
    const firstColon = rest.indexOf(':');
    if (firstColon <= 0) return mention;
    const secondColon = rest.indexOf(':', firstColon + 1);
    if (secondColon <= firstColon + 1 || secondColon === rest.length - 1) return mention;
    const rawNodeId = rest.slice(0, firstColon);
    const tail = rest.slice(firstColon + 1);
    const nextNodeId = mapNodeId(rawNodeId);
    return nextNodeId === rawNodeId ? mention : `session:${nextNodeId}:${tail}`;
  }

  if (lower.startsWith('task:')) {
    const rest = trimmed.slice('task:'.length);
    const splitIdx = rest.indexOf(':');
    if (splitIdx <= 0 || splitIdx === rest.length - 1) return mention;
    const rawNodeId = rest.slice(0, splitIdx);
    const taskId = rest.slice(splitIdx + 1);
    if (!taskId || taskId.includes(':')) return mention;
    const nextNodeId = mapNodeId(rawNodeId);
    return nextNodeId === rawNodeId ? mention : `task:${nextNodeId}:${taskId}`;
  }

  return mention;
}

/**
 * Rewrites `attachments[].nodeId` across machine perspectives in a single pass
 * (covers both `file` and `image` attachments).
 */
export function rewriteAttachmentsNodePerspective(
  attachments: GroupMessageAttachment[] | undefined,
  options: RewriteMentionNodePerspectiveOptions,
): GroupMessageAttachment[] | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return attachments;
  }
  const mapNodeId = buildPerspectiveNodeIdMapper(options);
  if (!mapNodeId) {
    return attachments;
  }
  let changed = false;
  const nextAttachments = attachments.map((att) => {
    const rawNodeId = att.nodeId?.trim();
    if (!rawNodeId) return att;
    const nextNodeId = mapNodeId(rawNodeId);
    if (nextNodeId === rawNodeId) return att;
    changed = true;
    return {
      ...att,
      nodeId: nextNodeId,
    };
  });
  return changed ? nextAttachments : attachments;
}

/**
 * Rewrites a project channel's `projectNodeId` and non-user `participants[].nodeId` / `key`
 * across machine perspectives in a single pass. Non-project (`dm:` / `group`) channels are returned untouched.
 */
export function rewriteProjectChannelNodePerspective(
  channel: GroupChannelRecord | undefined,
  options: RewriteMentionNodePerspectiveOptions & { localNodeName?: string; remoteNodeName?: string },
): GroupChannelRecord | undefined {
  if (!channel || !isProjectGroupChannelId(channel.id)) {
    return channel;
  }
  const mapNodeId = buildPerspectiveNodeIdMapper(options);
  if (!mapNodeId) {
    return channel;
  }

  let changed = false;
  let nextProjectNodeId = channel.projectNodeId;
  if (typeof channel.projectNodeId === 'string' && channel.projectNodeId.trim()) {
    const mapped = mapNodeId(channel.projectNodeId);
    if (mapped !== channel.projectNodeId) {
      nextProjectNodeId = mapped;
      changed = true;
    }
  }

  const nextParticipants = channel.participants.map((participant) => {
    if (participant.kind === 'user') return participant;
    const nextNodeId = mapNodeId(participant.nodeId);
    const nextKey = rewriteMentionNodePerspective(participant.key, options);
    const nextNodeName =
      nextNodeId === LOCAL_NODE_ID && options.localNodeName
        ? options.localNodeName
        : nextNodeId !== LOCAL_NODE_ID && participant.nodeId === LOCAL_NODE_ID && options.remoteNodeName
          ? (participant.nodeName || options.remoteNodeName)
          : participant.nodeName;
    if (nextNodeId === participant.nodeId && nextKey === participant.key && nextNodeName === participant.nodeName) {
      return participant;
    }
    changed = true;
    return {
      ...participant,
      key: nextKey,
      nodeId: nextNodeId,
      ...(nextNodeName ? { nodeName: nextNodeName } : {}),
    };
  });

  if (!changed) {
    return channel;
  }
  return {
    ...channel,
    ...(nextProjectNodeId !== undefined ? { projectNodeId: nextProjectNodeId } : {}),
    participants: nextParticipants,
  };
}

const INLINE_STRUCTURED_MENTION_TOKEN_REGEX = /@\{([A-Za-z0-9:._-]+)(?:\|([^}\n]+))?\}/g;

/**
 * Rewrites inline `@{<structuredId>}` (and optional `@{<structuredId>|fallbackLabel}`) body placeholders
 * across machine perspectives using `rewriteMentionNodePerspective`, leaving plain text, `@{user:local}`,
 * `@{all}`, and non-structured brace tokens untouched.
 */
export function rewriteContentInlineMentionsForPerspective(
  content: string,
  options: RewriteMentionNodePerspectiveOptions,
): string {
  if (typeof content !== 'string' || !content.includes('@{')) {
    return content;
  }
  return content.replace(
    INLINE_STRUCTURED_MENTION_TOKEN_REGEX,
    (fullMatch, rawId: string, fallbackLabel?: string) => {
      const rewrittenId = rewriteMentionNodePerspective(rawId, options);
      if (rewrittenId === rawId) {
        return fullMatch;
      }
      return fallbackLabel !== undefined
        ? `@{${rewrittenId}|${fallbackLabel}}`
        : `@{${rewrittenId}}`;
    },
  );
}

function resolveEffectiveDmPerspectiveOptions(
  keysOrNodeIds: ReadonlyArray<string>,
  options: RewriteMentionNodePerspectiveOptions,
): RewriteMentionNodePerspectiveOptions {
  const cleanLocalAs = options.localAsNodeId?.trim().toLowerCase() || '';
  if (!cleanLocalAs || cleanLocalAs === LOCAL_NODE_ID) {
    return options;
  }
  const alreadyReferencesLocalAs = keysOrNodeIds.some((item) => item.trim().toLowerCase() === cleanLocalAs);
  if (!alreadyReferencesLocalAs) {
    return options;
  }
  // DM channel already uses Hub/global namespace referencing `localAsNodeId` explicitly;
  // omit `localAsNodeId` so `'local'` is never double-rewritten, while still allowing `nodeIdAsLocal` mapping.
  return {
    nodeIdAsLocal: options.nodeIdAsLocal,
    aliasesAsLocal: options.aliasesAsLocal,
  };
}

/**
 * Rewrites participant node IDs embedded inside a canonical DM channel ID (`dm:<keyA>__<keyB>`)
 * across machine perspectives, supporting `agent:`, `session:`, and `task:` keys while preserving
 * `user:local` and guarding Hub-namespace DMs from double-rewriting.
 * Consumed by `group-chat.sync.ts` and sync unit tests.
 */
export function rewriteDmChannelIdNodePerspective(
  channelId: string,
  options: RewriteMentionNodePerspectiveOptions,
): string {
  const pair = parseDmChannelId(channelId);
  if (!pair) return channelId;
  const parsedA = parseParticipantKey(pair[0]);
  const parsedB = parseParticipantKey(pair[1]);
  const existingNodeIds = [
    ...(parsedA && parsedA.kind !== 'user' ? [parsedA.nodeId] : []),
    ...(parsedB && parsedB.kind !== 'user' ? [parsedB.nodeId] : []),
  ];
  const effectiveOpts = resolveEffectiveDmPerspectiveOptions(existingNodeIds, options);
  const nextA = rewriteMentionNodePerspective(pair[0], effectiveOpts);
  const nextB = rewriteMentionNodePerspective(pair[1], effectiveOpts);
  if (nextA === pair[0] && nextB === pair[1]) {
    return channelId;
  }
  if (nextA === nextB) {
    return channelId;
  }
  return buildDmChannelId(nextA, nextB);
}

/**
 * Rewrites a DM channel's `id` and non-user `participants[].nodeId` / `key` across machine perspectives
 * in a single pass. Non-DM channels are returned untouched.
 * Consumed by `group-chat.sync.ts` and sync unit tests.
 */
export function rewriteDmChannelNodePerspective(
  channel: GroupChannelRecord | undefined,
  options: RewriteMentionNodePerspectiveOptions & { localNodeName?: string; remoteNodeName?: string },
): GroupChannelRecord | undefined {
  if (!channel || channel.kind !== 'dm') {
    return channel;
  }
  const existingNodeIds = channel.participants
    .filter((p) => p.kind !== 'user')
    .map((p) => p.nodeId);
  const effectiveOpts = resolveEffectiveDmPerspectiveOptions(existingNodeIds, options);
  const mapNodeId = buildPerspectiveNodeIdMapper(effectiveOpts);
  if (!mapNodeId) {
    return channel;
  }

  let changed = false;
  const nextId = rewriteDmChannelIdNodePerspective(channel.id, effectiveOpts);
  if (nextId !== channel.id) {
    changed = true;
  }

  const nextParticipants = channel.participants.map((participant) => {
    if (participant.kind === 'user') return participant;
    const nextNodeId = mapNodeId(participant.nodeId);
    const nextKey = rewriteMentionNodePerspective(participant.key, effectiveOpts);
    const nextNodeName =
      nextNodeId === LOCAL_NODE_ID && options.localNodeName
        ? options.localNodeName
        : nextNodeId !== LOCAL_NODE_ID && participant.nodeId === LOCAL_NODE_ID && options.remoteNodeName
          ? (participant.nodeName || options.remoteNodeName)
          : participant.nodeName;
    if (nextNodeId === participant.nodeId && nextKey === participant.key && nextNodeName === participant.nodeName) {
      return participant;
    }
    changed = true;
    return {
      ...participant,
      key: nextKey,
      nodeId: nextNodeId,
      ...(nextNodeName ? { nodeName: nextNodeName } : {}),
    };
  });

  if (!changed) {
    return channel;
  }
  return {
    ...channel,
    id: nextId,
    participants: nextParticipants,
  };
}

function rewriteChannelNodePerspective(
  channel: GroupChannelRecord | undefined,
  options: RewriteMentionNodePerspectiveOptions & {
    localNodeName?: string;
    remoteNodeName?: string;
    includeDm?: boolean;
  },
): GroupChannelRecord | undefined {
  if (!channel) return channel;
  if (isProjectGroupChannelId(channel.id)) {
    return rewriteProjectChannelNodePerspective(channel, options);
  }
  if (options.includeDm !== false && channel.kind === 'dm') {
    return rewriteDmChannelNodePerspective(channel, options);
  }
  return channel;
}

function rewriteMessageForPerspective(
  message: GroupMessageRecord,
  options: RewriteMentionNodePerspectiveOptions & { skipDmChannelIdRewrite?: boolean },
): GroupMessageRecord {
  const mapNodeId = buildPerspectiveNodeIdMapper(options);
  if (!mapNodeId) {
    return message;
  }

  let changed = false;
  const nextNodeId = mapNodeId(message.nodeId);
  if (nextNodeId !== message.nodeId) {
    changed = true;
  }

  const nextChannelId =
    !options.skipDmChannelIdRewrite && message.channelId.startsWith('dm:')
      ? rewriteDmChannelIdNodePerspective(message.channelId, options)
      : message.channelId;
  if (nextChannelId !== message.channelId) {
    changed = true;
  }

  const nextContent = rewriteContentInlineMentionsForPerspective(message.content, options);
  if (nextContent !== message.content) {
    changed = true;
  }

  let nextMentions = message.mentions;
  if (Array.isArray(message.mentions) && message.mentions.length > 0) {
    let mentionsChanged = false;
    const mappedMentions = message.mentions.map((mention) => {
      const rewritten = rewriteMentionNodePerspective(mention, options);
      if (rewritten !== mention) {
        mentionsChanged = true;
      }
      return rewritten;
    });
    if (mentionsChanged) {
      nextMentions = mappedMentions;
      changed = true;
    }
  }

  const nextAttachments = rewriteAttachmentsNodePerspective(message.attachments, options);
  if (nextAttachments !== message.attachments) {
    changed = true;
  }

  if (!changed) {
    return message;
  }
  return {
    ...message,
    channelId: nextChannelId,
    nodeId: nextNodeId,
    content: nextContent,
    mentions: nextMentions,
    ...(nextAttachments !== undefined ? { attachments: nextAttachments } : {}),
  };
}

function parseRawWsJson(raw: unknown): Record<string, unknown> | null {
  try {
    const text = typeof raw === 'string'
      ? raw
      : Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : String(raw);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseSyncAttachments(raw: unknown): GroupMessageAttachment[] {
  if (!Array.isArray(raw)) return [];
  const results: GroupMessageAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.kind === 'image') {
      const filename = typeof obj.filename === 'string' ? obj.filename.trim() : '';
      const url = typeof obj.url === 'string' ? obj.url.trim() : '';
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      if (!filename || !url) continue;
      const nodeId = typeof obj.nodeId === 'string' && obj.nodeId.trim() ? obj.nodeId.trim() : undefined;
      const originalPath = typeof obj.originalPath === 'string' && obj.originalPath.trim() ? obj.originalPath.trim() : undefined;
      results.push({
        kind: 'image',
        filename,
        url,
        name: name || filename,
        ...(nodeId ? { nodeId } : {}),
        ...(originalPath ? { originalPath } : {}),
      });
    } else if (obj.kind === 'file') {
      const nodeId = typeof obj.nodeId === 'string' ? obj.nodeId.trim() : '';
      const filePath = typeof obj.path === 'string' ? obj.path.trim() : '';
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      if (!nodeId || !filePath) continue;
      results.push({
        kind: 'file',
        nodeId,
        path: filePath,
        name: name || filePath,
      });
    }
  }
  return results;
}

function parseSyncAttachmentBlobs(raw: unknown): GroupAttachmentSyncBlob[] {
  if (!Array.isArray(raw)) return [];
  const results: GroupAttachmentSyncBlob[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const filename = typeof obj.filename === 'string' ? obj.filename.trim() : '';
    const dataBase64 = typeof obj.dataBase64 === 'string' ? obj.dataBase64.trim() : '';
    if (!filename || !dataBase64) continue;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : filename;
    results.push({ filename, name, dataBase64 });
  }
  return results;
}

function parseSyncMessagePayload(raw: unknown): GroupMessageRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const msgUid = typeof record.msgUid === 'string' ? record.msgUid.trim() : '';
  const senderType = typeof record.senderType === 'string' ? record.senderType : '';
  const kind = typeof record.kind === 'string' ? record.kind : '';
  if (!msgUid || !VALID_SENDER_TYPES.has(senderType as GroupMessageSenderType) || !VALID_KINDS.has(kind as GroupMessageKind)) {
    return null;
  }

  return {
    id: typeof record.id === 'number' && Number.isFinite(record.id) ? Math.floor(record.id) : 0,
    msgUid,
    channelId: typeof record.channelId === 'string' && record.channelId.trim()
      ? record.channelId.trim()
      : MAIN_GROUP_CHANNEL_ID,
    senderType: senderType as GroupMessageSenderType,
    senderName: typeof record.senderName === 'string' && record.senderName.trim() ? record.senderName.trim() : 'Agent',
    nodeId: typeof record.nodeId === 'string' && record.nodeId.trim() ? record.nodeId.trim() : LOCAL_NODE_ID,
    nodeName: typeof record.nodeName === 'string' ? record.nodeName.trim() : '',
    taskId: typeof record.taskId === 'string' && record.taskId.trim() ? record.taskId.trim() : null,
    taskTitle: typeof record.taskTitle === 'string' && record.taskTitle.trim() ? record.taskTitle.trim() : null,
    agentId: typeof record.agentId === 'string' && record.agentId.trim() ? record.agentId.trim() : null,
    sessionId: typeof record.sessionId === 'string' && record.sessionId.trim() ? record.sessionId.trim() : null,
    provider: typeof record.provider === 'string' && record.provider.trim() ? record.provider.trim() : null,
    ...(typeof record.avatarPokemonId === 'number' && Number.isInteger(record.avatarPokemonId) && record.avatarPokemonId >= 1 && record.avatarPokemonId <= 1025
      ? { avatarPokemonId: record.avatarPokemonId }
      : {}),
    kind: kind as GroupMessageKind,
    background: typeof record.background === 'string' ? record.background : null,
    conclusion: typeof record.conclusion === 'string' ? record.conclusion : null,
    content: typeof record.content === 'string' ? record.content : '',
    artifacts: Array.isArray(record.artifacts)
      ? record.artifacts.filter((item): item is string => typeof item === 'string')
      : [],
    attachments: parseSyncAttachments(record.attachments),
    mentions: Array.isArray(record.mentions)
      ? record.mentions.filter((item): item is string => typeof item === 'string')
      : [],
    needsUserAttention: Boolean(record.needsUserAttention),
    createdAt: typeof record.createdAt === 'string' && record.createdAt.trim()
      ? record.createdAt.trim()
      : new Date().toISOString(),
  };
}

function parseSyncChannelPayload(raw: unknown): GroupChannelRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const kind = typeof record.kind === 'string' ? record.kind.trim() : '';
  if (!id || !VALID_CHANNEL_KINDS.has(kind as GroupChannelKind)) return null;

  const rawParticipants = Array.isArray(record.participants) ? record.participants : [];
  const participants: GroupChannelParticipant[] = [];
  for (const item of rawParticipants) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    const key = typeof p.key === 'string' ? p.key.trim() : '';
    const pKind = typeof p.kind === 'string' ? p.kind.trim() : '';
    const nodeId = typeof p.nodeId === 'string' ? p.nodeId.trim() : '';
    const label = typeof p.label === 'string' ? p.label.trim() : '';
    if (!key || !nodeId || !VALID_PARTICIPANT_KINDS.has(pKind as GroupChannelParticipantKind)) continue;
    participants.push({
      key,
      kind: pKind as GroupChannelParticipantKind,
      nodeId,
      ...(typeof p.nodeName === 'string' && p.nodeName.trim() ? { nodeName: p.nodeName.trim() } : {}),
      ...(typeof p.taskId === 'string' && p.taskId.trim() ? { taskId: p.taskId.trim() } : {}),
      ...(typeof p.taskTitle === 'string' && p.taskTitle.trim() ? { taskTitle: p.taskTitle.trim() } : {}),
      ...(typeof p.sessionId === 'string' && p.sessionId.trim() ? { sessionId: p.sessionId.trim() } : {}),
      ...(typeof p.sessionLabel === 'string' && p.sessionLabel.trim() ? { sessionLabel: p.sessionLabel.trim() } : {}),
      ...(typeof p.agentId === 'string' && p.agentId.trim() ? { agentId: p.agentId.trim() } : {}),
      ...(typeof p.memberRole === 'string' && p.memberRole.trim() ? { memberRole: p.memberRole.trim() } : {}),
      ...(typeof p.avatarPokemonId === 'number' && Number.isInteger(p.avatarPokemonId)
        ? { avatarPokemonId: p.avatarPokemonId }
        : p.avatarPokemonId === null
          ? { avatarPokemonId: null }
          : {}),
      label: label || key,
    });
  }

  const nowIso = new Date().toISOString();
  const avatar = typeof record.avatar === 'string' && record.avatar.trim()
    ? record.avatar.trim()
    : record.avatar === null
      ? null
      : undefined;
  const projectNodeId = typeof record.projectNodeId === 'string' && record.projectNodeId.trim()
    ? record.projectNodeId.trim()
    : record.projectNodeId === null
      ? null
      : undefined;
  const projectId = typeof record.projectId === 'string' && record.projectId.trim()
    ? record.projectId.trim()
    : record.projectId === null
      ? null
      : undefined;
  const projectStatus =
    typeof record.projectStatus === 'string' && VALID_PROJECT_STATUSES.has(record.projectStatus.trim() as WorkbenchTaskStatus)
      ? (record.projectStatus.trim() as WorkbenchTaskStatus)
      : record.projectStatus === null
        ? null
        : undefined;
  return {
    id,
    kind: kind as GroupChannelKind,
    title: typeof record.title === 'string' && record.title.trim() ? record.title.trim() : id,
    ...(avatar !== undefined ? { avatar } : {}),
    ...(projectNodeId !== undefined ? { projectNodeId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(projectStatus !== undefined ? { projectStatus } : {}),
    participants,
    createdAt: typeof record.createdAt === 'string' && record.createdAt.trim() ? record.createdAt.trim() : nowIso,
    updatedAt: typeof record.updatedAt === 'string' && record.updatedAt.trim() ? record.updatedAt.trim() : nowIso,
  };
}

function parseCapabilities(raw: unknown): Set<string> {
  const result = new Set<string>();
  if (!Array.isArray(raw)) return result;
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      result.add(item.trim());
    }
  }
  return result;
}

function parseRemoteMemberRecord(raw: unknown): GroupMemberRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
  const provider = typeof record.provider === 'string' ? record.provider.trim() : '';
  if (!taskId || !provider) return null;

  const taskStatus =
    record.taskStatus === 'todo'
    || record.taskStatus === 'in_progress'
    || record.taskStatus === 'in_review'
    || record.taskStatus === 'done'
    || record.taskStatus === 'archived'
      ? record.taskStatus
      : 'in_progress';
  const role: GroupMemberRole = VALID_MEMBER_ROLES.has(record.role as GroupMemberRole)
    ? (record.role as GroupMemberRole)
    : (taskId === '_friday' ? 'owner' : 'member');
  const state: GroupMemberPtyState = VALID_PTY_STATES.has(record.state as GroupMemberPtyState)
    ? (record.state as GroupMemberPtyState)
    : 'unknown';

  return {
    memberId: typeof record.memberId === 'string' && record.memberId.trim() ? record.memberId.trim() : '',
    nodeId: typeof record.nodeId === 'string' && record.nodeId.trim() ? record.nodeId.trim() : LOCAL_NODE_ID,
    nodeName: typeof record.nodeName === 'string' ? record.nodeName.trim() : '',
    taskId,
    taskTitle: typeof record.taskTitle === 'string' && record.taskTitle.trim() ? record.taskTitle.trim() : taskId,
    taskStatus,
    repos: Array.isArray(record.repos)
      ? record.repos.filter((item): item is string => typeof item === 'string')
      : [],
    sessionId: typeof record.sessionId === 'string' && record.sessionId.trim() ? record.sessionId.trim() : null,
    ...(typeof record.ptyKey === 'string' && record.ptyKey.trim() ? { ptyKey: record.ptyKey.trim() } : {}),
    provider,
    sessionLabel: typeof record.sessionLabel === 'string' && record.sessionLabel.trim() ? record.sessionLabel.trim() : null,
    ...(typeof record.agentId === 'string' && record.agentId.trim() ? { agentId: record.agentId.trim() } : {}),
    ...(typeof record.mentionId === 'string' && record.mentionId.trim() ? { mentionId: record.mentionId.trim() } : {}),
    ...(typeof record.avatarPokemonId === 'number' && Number.isInteger(record.avatarPokemonId)
      ? { avatarPokemonId: record.avatarPokemonId }
      : {}),
    role,
    mentionHandle: typeof record.mentionHandle === 'string' && record.mentionHandle.trim()
      ? record.mentionHandle.trim()
      : `@${taskId}`,
    alive: Boolean(record.alive),
    busy: Boolean(record.busy),
    state,
    ...(typeof record.userTypingActive === 'boolean' ? { userTypingActive: record.userTypingActive } : {}),
    lastMessageAt: typeof record.lastMessageAt === 'string' && record.lastMessageAt.trim()
      ? record.lastMessageAt.trim()
      : null,
    messageCount: typeof record.messageCount === 'number' && Number.isFinite(record.messageCount)
      ? Math.max(0, Math.floor(record.messageCount))
      : 0,
  };
}

function parseRemoteUnassignedTask(raw: unknown): GroupUnassignedTaskRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
  if (!taskId) return null;

  const taskStatus =
    record.taskStatus === 'todo'
    || record.taskStatus === 'in_progress'
    || record.taskStatus === 'in_review'
    || record.taskStatus === 'done'
    || record.taskStatus === 'archived'
      ? record.taskStatus
      : 'in_progress';
  const role: GroupMemberRole = VALID_MEMBER_ROLES.has(record.role as GroupMemberRole)
    ? (record.role as GroupMemberRole)
    : (taskId === '_friday' ? 'owner' : 'member');

  return {
    nodeId: typeof record.nodeId === 'string' && record.nodeId.trim() ? record.nodeId.trim() : LOCAL_NODE_ID,
    nodeName: typeof record.nodeName === 'string' ? record.nodeName.trim() : '',
    taskId,
    taskTitle: typeof record.taskTitle === 'string' && record.taskTitle.trim() ? record.taskTitle.trim() : taskId,
    taskStatus,
    repos: Array.isArray(record.repos)
      ? record.repos.filter((item): item is string => typeof item === 'string')
      : [],
    role,
    mentionHandle: typeof record.mentionHandle === 'string' && record.mentionHandle.trim()
      ? record.mentionHandle.trim()
      : `@${taskId}`,
  };
}

function parseSyncAgentProgressionPayload(raw: unknown): AgentProgressionUpdatedEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const agentId = typeof record.agentId === 'string' ? record.agentId.trim() : '';
  if (!agentId) return null;

  const rawEvolutions = Array.isArray(record.availableEvolutions) ? record.availableEvolutions : [];
  const availableEvolutions: PokemonEvolutionEdge[] = [];
  for (const item of rawEvolutions) {
    if (!item || typeof item !== 'object') continue;
    const edge = item as Record<string, unknown>;
    if (typeof edge.to !== 'number' || !Number.isInteger(edge.to) || edge.to <= 0) continue;
    const minLevel =
      typeof edge.minLevel === 'number' && Number.isFinite(edge.minLevel)
        ? Math.max(1, Math.floor(edge.minLevel))
        : 1;
    const trigger: PokemonEvolutionTrigger =
      typeof edge.trigger === 'string' && VALID_EVOLUTION_TRIGGERS.has(edge.trigger as PokemonEvolutionTrigger)
        ? (edge.trigger as PokemonEvolutionTrigger)
        : 'other';
    availableEvolutions.push({ to: edge.to, minLevel, trigger });
  }

  return {
    type: 'agent.progression_updated',
    nodeId: typeof record.nodeId === 'string' && record.nodeId.trim() ? record.nodeId.trim() : LOCAL_NODE_ID,
    agentId,
    sessionId: typeof record.sessionId === 'string' && record.sessionId.trim() ? record.sessionId.trim() : null,
    avatarPokemonId:
      typeof record.avatarPokemonId === 'number' && Number.isInteger(record.avatarPokemonId) && record.avatarPokemonId > 0
        ? record.avatarPokemonId
        : null,
    expTokens:
      typeof record.expTokens === 'number' && Number.isFinite(record.expTokens)
        ? Math.max(0, Math.floor(record.expTokens))
        : 0,
    exp:
      typeof record.exp === 'number' && Number.isFinite(record.exp)
        ? Math.max(0, Math.floor(record.exp))
        : 0,
    level:
      typeof record.level === 'number' && Number.isFinite(record.level)
        ? Math.max(1, Math.floor(record.level))
        : 1,
    currentLevelExp:
      typeof record.currentLevelExp === 'number' && Number.isFinite(record.currentLevelExp)
        ? Math.max(0, Math.floor(record.currentLevelExp))
        : 0,
    nextLevelExp:
      typeof record.nextLevelExp === 'number' && Number.isFinite(record.nextLevelExp)
        ? Math.max(0, Math.floor(record.nextLevelExp))
        : 0,
    levelProgressPct:
      typeof record.levelProgressPct === 'number' && Number.isFinite(record.levelProgressPct)
        ? record.levelProgressPct
        : 0,
    isMaxLevel: Boolean(record.isMaxLevel),
    everstone: Boolean(record.everstone),
    availableEvolutions,
    leveledUp: Boolean(record.leveledUp),
    evolutionUnlocked: Boolean(record.evolutionUnlocked),
  };
}

function parseSyncAgentMetaPayload(raw: unknown): AgentMetaUpdatedEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const agentId = typeof record.agentId === 'string' ? record.agentId.trim() : '';
  if (!agentId) return null;
  const rawStatus = typeof record.status === 'string' ? record.status.trim().toLowerCase() : undefined;
  const status = rawStatus === 'active' || rawStatus === 'archived' || rawStatus === 'deleted'
    ? rawStatus
    : undefined;
  return {
    type: 'agent.meta_updated',
    nodeId: typeof record.nodeId === 'string' && record.nodeId.trim() ? record.nodeId.trim() : LOCAL_NODE_ID,
    agentId,
    ...(typeof record.name === 'string' ? { name: record.name } : record.name === null ? { name: null } : {}),
    ...(typeof record.role === 'string' ? { role: record.role } : record.role === null ? { role: null } : {}),
    ...(typeof record.sessionId === 'string' ? { sessionId: record.sessionId } : record.sessionId === null ? { sessionId: null } : {}),
    ...(typeof record.avatarPokemonId === 'number' && Number.isInteger(record.avatarPokemonId) && record.avatarPokemonId > 0
      ? { avatarPokemonId: record.avatarPokemonId }
      : record.avatarPokemonId === null
        ? { avatarPokemonId: null }
        : {}),
    ...(status ? { status } : {}),
  };
}

function parseSyncTasksUpdatedPayload(raw: unknown): { nodeId: string; taskId?: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const nodeId = typeof record.nodeId === 'string' && record.nodeId.trim()
    ? record.nodeId.trim()
    : LOCAL_NODE_ID;
  const taskId = typeof record.taskId === 'string' && record.taskId.trim()
    ? record.taskId.trim()
    : undefined;
  return { nodeId, ...(taskId ? { taskId } : {}) };
}

function parseSyncReadCursorPayload(raw: unknown): {
  channelId: string;
  channel: GroupChannelRecord | null;
  lastReadMsgUid: string | null;
  lastReadCreatedAt: string | null;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const channel = record.channel ? parseSyncChannelPayload(record.channel) : null;
  const channelId = typeof record.channelId === 'string' && record.channelId.trim()
    ? record.channelId.trim()
    : channel?.id ?? '';
  if (!channelId) return null;
  const lastReadMsgUid = typeof record.lastReadMsgUid === 'string' && record.lastReadMsgUid.trim()
    ? record.lastReadMsgUid.trim()
    : null;
  const lastReadCreatedAt = typeof record.lastReadCreatedAt === 'string' && record.lastReadCreatedAt.trim()
    ? record.lastReadCreatedAt.trim()
    : null;
  if (!lastReadMsgUid && !lastReadCreatedAt) return null;
  return {
    channelId,
    channel,
    lastReadMsgUid,
    lastReadCreatedAt,
  };
}

function sendJson(ws: WebSocket | null, payload: Record<string, unknown>): boolean {
  if (!ws || ws.readyState !== WS_OPEN_STATE) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function nodeConnectionConfigChanged(prev: StoredRemoteNode, next: StoredRemoteNode): boolean {
  return prev.url !== next.url
    || prev.token !== next.token
    || prev.insecureTls !== next.insecureTls;
}

/**
 * Manages bidirectional multi-node group-chat synchronization over `/ws/group-sync`:
 * - Server side (Node): accepts Hub connections, replays missed local messages from cursor/UID,
 *   streams newly created local messages upstream, and ingests Hub downstream messages without looping.
 * - Client side (Hub): maintains reconnecting WebSocket clients to every configured remote Node,
 *   ingests upstream messages (waking `_friday` and notifying users), persists `sync:<nodeId>` cursors,
 *   and fans out Hub/other-node messages downstream without echoing back to the origin node.
 */
export function createGroupChatSyncManager(dependencies: GroupChatSyncManagerDependencies) {
  const {
    groupChatService,
    nodesService,
    createWebSocket = (url, options) => new WebSocket(url, options),
    initialBackoffMs = DEFAULT_INITIAL_BACKOFF_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    membersRpcTimeoutMs = DEFAULT_MEMBERS_RPC_TIMEOUT_MS,
  } = dependencies;

  const inboundHubPeers = new Map<WebSocket, InboundHubPeer>();
  const outboundNodes = new Map<string, OutboundNodeConnection>();
  const pendingMemberRequests = new Map<string, PendingMemberRequest>();
  let unsubscribeMessages: (() => void) | null = null;
  let unsubscribeChannels: (() => void) | null = null;
  let unsubscribeProgression: (() => void) | null = null;
  let unsubscribeAgentMeta: (() => void) | null = null;
  let unsubscribeTasksUpdated: (() => void) | null = null;
  let unsubscribeReadCursor: (() => void) | null = null;
  let unsubscribeNodes: (() => void) | null = null;
  let started = false;

  const normalizePeerIdToken = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === LOCAL_NODE_ID || trimmed === 'hub') return undefined;
    return trimmed;
  };

  const resolveSelfPeerId = (): string | undefined =>
    normalizePeerIdToken(dependencies.getSelfPeerId?.() ?? nodesService?.getSelfId?.());

  const getOutboundCanonicalPeerId = (entry: OutboundNodeConnection): string =>
    normalizePeerIdToken(entry.remotePeerId)
    ?? normalizePeerIdToken(entry.node.peerId)
    ?? entry.node.id;

  const getInboundCanonicalPeerId = (peer: InboundHubPeer): string =>
    normalizePeerIdToken(peer.peerId)
    ?? normalizePeerIdToken(peer.hubNodeId)
    ?? 'hub';

  const hasGreetedInboundForPeerId = (peerId: string): boolean => {
    if (!peerId || peerId === LOCAL_NODE_ID || peerId === 'hub') return false;
    for (const peer of inboundHubPeers.values()) {
      if (peer.greeted && peer.ws.readyState === WS_OPEN_STATE && peer.peerId === peerId) {
        return true;
      }
    }
    return false;
  };

  const hasReadyOutboundForPeerId = (peerId: string): boolean => {
    if (!peerId || peerId === LOCAL_NODE_ID || peerId === 'hub') return false;
    for (const entry of outboundNodes.values()) {
      if (
        entry.state === 'connected'
        && entry.handshakeComplete
        && entry.ws?.readyState === WS_OPEN_STATE
        && getOutboundCanonicalPeerId(entry) === peerId
      ) {
        return true;
      }
    }
    return false;
  };

  /**
   * Full-mesh P2P tie-breaker: when both A->B and B->A sockets are handshaked for the same peerId pair,
   * the higher-peerId side skips redundant outbound delivery (using its greeted inbound link instead),
   * while the lower-peerId side skips redundant inbound delivery (using its ready outbound link instead).
   * If only one direction is reachable (e.g. one-way firewall), neither side is superseded.
   */
  const isOutboundSupersededByInbound = (entry: OutboundNodeConnection): boolean => {
    const selfPeerId = resolveSelfPeerId();
    const remotePeerId = normalizePeerIdToken(getOutboundCanonicalPeerId(entry));
    if (!selfPeerId || !remotePeerId || selfPeerId === remotePeerId) return false;
    if (!hasGreetedInboundForPeerId(remotePeerId)) return false;
    return selfPeerId > remotePeerId;
  };

  const isInboundSupersededByOutbound = (peer: InboundHubPeer): boolean => {
    const selfPeerId = resolveSelfPeerId();
    const remotePeerId = normalizePeerIdToken(peer.peerId);
    if (!selfPeerId || !remotePeerId || selfPeerId === remotePeerId) return false;
    if (!hasReadyOutboundForPeerId(remotePeerId)) return false;
    return selfPeerId < remotePeerId;
  };

  const getActiveInboundPeersDeduplicated = (): InboundHubPeer[] => {
    const latestByKey = new Map<string, InboundHubPeer>();
    let anonymousIdx = 0;
    for (const peer of inboundHubPeers.values()) {
      if (!peer.greeted || peer.ws.readyState !== WS_OPEN_STATE) continue;
      if (isInboundSupersededByOutbound(peer)) continue;
      const dedupeKey = normalizePeerIdToken(peer.peerId) ?? `__anon_${anonymousIdx++}`;
      const existing = latestByKey.get(dedupeKey);
      if (!existing || peer.connectedAt >= existing.connectedAt) {
        latestByKey.set(dedupeKey, peer);
      }
    }
    return Array.from(latestByKey.values());
  };

  const settlePendingRequestsForSocket = (
    ws: WebSocket | null,
    reason: GroupMemberNodeFailureReason,
    error: string,
  ): void => {
    if (!ws) return;
    for (const [requestId, pending] of [...pendingMemberRequests.entries()]) {
      if (pending.ws !== ws) continue;
      clearTimeout(pending.timer);
      pendingMemberRequests.delete(requestId);
      pending.settle({
        nodeId: pending.nodeId,
        nodeName: pending.nodeName,
        reachable: false,
        reason,
        error,
        members: [],
        unassignedTasks: [],
      });
    }
  };

  const handleMembersRequestFrame = (ws: WebSocket, frame: Record<string, unknown>): void => {
    const requestId = typeof frame.requestId === 'string' ? frame.requestId.trim() : '';
    if (!requestId) return;
    const includeDone = frame.includeDone === true;

    void groupChatService
      .listLocalMembers({ includeDone })
      .then((local) => {
        sendJson(ws, {
          type: 'members_response',
          requestId,
          ok: true,
          nodeId: local.nodeId,
          nodeName: local.nodeName,
          members: local.members,
          unassignedTasks: local.unassignedTasks,
        });
      })
      .catch((error: unknown) => {
        sendJson(ws, {
          type: 'members_response',
          requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };

  const handleMembersResponseFrame = (ws: WebSocket, frame: Record<string, unknown>): void => {
    const requestId = typeof frame.requestId === 'string' ? frame.requestId.trim() : '';
    if (!requestId) return;
    const pending = pendingMemberRequests.get(requestId);
    if (!pending || pending.ws !== ws) return;

    clearTimeout(pending.timer);
    pendingMemberRequests.delete(requestId);

    if (frame.ok !== true) {
      const errorMessage = typeof frame.error === 'string' && frame.error.trim()
        ? frame.error.trim()
        : 'Remote node failed to query local members';
      pending.settle({
        nodeId: pending.nodeId,
        nodeName: pending.nodeName,
        reachable: false,
        reason: 'error',
        error: errorMessage,
        members: [],
        unassignedTasks: [],
      });
      return;
    }

    const remoteNodeName = typeof frame.nodeName === 'string' && frame.nodeName.trim()
      ? frame.nodeName.trim()
      : pending.nodeName;
    const rawMembers = Array.isArray(frame.members) ? frame.members : [];
    const rawUnassigned = Array.isArray(frame.unassignedTasks) ? frame.unassignedTasks : [];
    const members = rawMembers
      .map(parseRemoteMemberRecord)
      .filter((item): item is GroupMemberRecord => item !== null);
    const unassignedTasks = rawUnassigned
      .map(parseRemoteUnassignedTask)
      .filter((item): item is GroupUnassignedTaskRecord => item !== null);

    pending.settle({
      nodeId: pending.nodeId,
      nodeName: pending.nodeName || remoteNodeName,
      reachable: true,
      members,
      unassignedTasks,
    });
  };

  const requestMembersOverSocket = (options: {
    ws: WebSocket;
    nodeId: string;
    nodeName: string;
    includeDone: boolean;
    timeoutMs: number;
  }): Promise<RemoteNodeMembersQueryOutcome> =>
    new Promise((resolve) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        const pending = pendingMemberRequests.get(requestId);
        if (!pending) return;
        pendingMemberRequests.delete(requestId);
        pending.settle({
          nodeId: options.nodeId,
          nodeName: options.nodeName,
          reachable: false,
          reason: 'timeout',
          error: `Timed out waiting for members_response (${options.timeoutMs}ms)`,
          members: [],
          unassignedTasks: [],
        });
      }, options.timeoutMs);
      timer.unref?.();

      pendingMemberRequests.set(requestId, {
        ws: options.ws,
        nodeId: options.nodeId,
        nodeName: options.nodeName,
        timer,
        settle: resolve,
      });

      const sent = sendJson(options.ws, {
        type: 'members_request',
        requestId,
        includeDone: options.includeDone,
        scope: 'local',
      });
      if (!sent) {
        clearTimeout(timer);
        pendingMemberRequests.delete(requestId);
        resolve({
          nodeId: options.nodeId,
          nodeName: options.nodeName,
          reachable: false,
          reason: 'disconnected',
          error: 'WebSocket connection is not open',
          members: [],
          unassignedTasks: [],
        });
      }
    });

  const MAX_SYNC_BUFFERED_BYTES = 1024 * 1024;
  const BACKPRESSURE_POLL_MS = 10;
  const BACKPRESSURE_MAX_WAIT_MS = 2_000;

  const waitForSocketDrain = async (ws: WebSocket | null): Promise<boolean> => {
    if (!ws || ws.readyState !== WS_OPEN_STATE) return false;
    const deadline = Date.now() + BACKPRESSURE_MAX_WAIT_MS;
    while (
      ws.readyState === WS_OPEN_STATE
      && typeof ws.bufferedAmount === 'number'
      && ws.bufferedAmount > MAX_SYNC_BUFFERED_BYTES
      && Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, BACKPRESSURE_POLL_MS));
    }
    return ws.readyState === WS_OPEN_STATE;
  };

  const hasAnyActiveLinkForPeer = (nodeIdOrPeerId: string): boolean => {
    const clean = nodeIdOrPeerId.trim();
    if (!clean || clean === LOCAL_NODE_ID) return false;
    for (const entry of outboundNodes.values()) {
      if (
        entry.state === 'connected'
        && entry.ws?.readyState === WS_OPEN_STATE
        && (entry.node.id === clean || entry.node.peerId === clean || entry.remotePeerId === clean)
      ) {
        return true;
      }
    }
    for (const peer of inboundHubPeers.values()) {
      if (peer.ws.readyState !== WS_OPEN_STATE) continue;
      if (peer.peerId === clean || peer.hubNodeId === clean) return true;
      const stored = resolveStoredNodeIdForInboundPeer(peer);
      if (stored === clean) return true;
    }
    return false;
  };

  const notifyPeerConnected = (nodeIdOrPeerId: string): void => {
    const clean = nodeIdOrPeerId.trim();
    if (!clean || clean === LOCAL_NODE_ID || clean === 'hub') return;
    nodesService?.markNodeStatus?.(clean, 'online');
    groupChatService.invalidateRemoteAvatarNode?.(clean);
    void groupChatService.refreshRemoteAgentAvatars?.({ force: false }).catch(() => undefined);
  };

  const notifyPeerDisconnected = (nodeIdOrPeerId: string): void => {
    const clean = nodeIdOrPeerId.trim();
    if (!clean || clean === LOCAL_NODE_ID || clean === 'hub') return;
    if (hasAnyActiveLinkForPeer(clean)) return;
    nodesService?.markNodeStatus?.(clean, 'offline');
  };

  const cleanupInboundHubPeer = (
    ws: WebSocket,
    reason: string,
    closeSocket = false,
  ): void => {
    const peer = inboundHubPeers.get(ws);
    const peerNodeHint = peer ? resolveStoredNodeIdForInboundPeer(peer) : '';
    settlePendingRequestsForSocket(ws, 'disconnected', reason);
    inboundHubPeers.delete(ws);
    if (closeSocket) {
      try {
        ws.close(1001, reason);
      } catch {
        ws.terminate();
      }
    }
    if (!closeSocket && peerNodeHint) {
      notifyPeerDisconnected(peerNodeHint);
    }
  };

  const cleanupOutboundPeerSocket = (
    entry: OutboundNodeConnection,
    socket: WebSocket | null,
    reason: string,
    options: { closeSocket?: boolean; scheduleReconnectAfter?: boolean } = {},
  ): void => {
    settlePendingRequestsForSocket(socket, 'disconnected', reason);
    if (entry.ws === socket) {
      entry.stopHeartbeat?.();
      entry.stopHeartbeat = null;
      entry.ws = null;
    }
    entry.handshakeComplete = false;
    entry.remotePeerId = undefined;
    entry.capabilities.clear();
    if (options.closeSocket && socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      try {
        socket.close(1000, reason);
      } catch {
        socket.terminate();
      }
    }
    if (options.scheduleReconnectAfter && !entry.stopped && started) {
      scheduleReconnect(entry);
    } else {
      entry.state = 'disconnected';
    }
    if (!options.closeSocket) {
      notifyPeerDisconnected(entry.node.id);
    }
  };

  const resolveChannelForSync = (channelId: string): GroupChannelRecord | undefined => {
    if (!channelId || channelId === MAIN_GROUP_CHANNEL_ID) return undefined;
    const found =
      groupChatService.getChannelWithLiveParticipants?.(channelId)
      ?? groupChatService.repository.getChannelById(channelId);
    return found && (found.kind === 'dm' || isProjectGroupChannelId(found.id)) ? found : undefined;
  };

  const resolveOutboundLocalMentionNodeIdForPeer = (peer?: InboundHubPeer): string | undefined =>
    normalizePeerIdToken(peer?.assignedNodeId)
    ?? resolveSelfPeerId()
    ?? normalizePeerIdToken(groupChatService.getAssignedNodeIdOnHub());

  const replayLocalBacklogToHub = async (
    peer: InboundHubPeer,
    sinceId: number,
    lastSeenUid?: string | null,
  ): Promise<number> => {
    const ws = peer.ws;
    let cursorId = Math.max(0, Math.floor(sinceId));
    if (lastSeenUid?.trim()) {
      const matched = groupChatService.repository.getMessageByUid(lastSeenUid.trim());
      if (matched) {
        cursorId = matched.id;
      }
    }

    const localNodeId = groupChatService.getNodeId();
    const selfIdForPeer = resolveOutboundLocalMentionNodeIdForPeer(peer);
    let replayedCount = 0;

    while (ws.readyState === WS_OPEN_STATE) {
      const batch = groupChatService.repository.listLocalMessagesSince(cursorId, {
        localNodeId,
        limit: REPLAY_BATCH_SIZE,
      });
      if (batch.messages.length === 0) break;

      for (const message of batch.messages) {
        if (!(await waitForSocketDrain(ws))) return replayedCount;
        const channel = resolveChannelForSync(message.channelId);
        const attachmentBlobs = await readAttachmentBlobsForSync(message.attachments, groupChatService.getAssetsDir());
        if (ws.readyState !== WS_OPEN_STATE) return replayedCount;
        const hydratedMessage = groupChatService.hydrateMessageRecord(message);
        const outboundMessage = selfIdForPeer
          ? rewriteMessageForPerspective(hydratedMessage, { localAsNodeId: selfIdForPeer })
          : hydratedMessage;
        const outboundChannel = selfIdForPeer
          ? rewriteChannelNodePerspective(channel, { localAsNodeId: selfIdForPeer })
          : channel;
        const sent = sendJson(ws, {
          type: 'message',
          remoteId: message.id,
          isReplay: true,
          message: outboundMessage,
          ...(outboundChannel ? { channel: outboundChannel } : {}),
          ...(attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
        });
        if (!sent) return replayedCount;
        cursorId = message.id;
        replayedCount += 1;
      }

      if (!batch.hasMore) break;
    }

    return replayedCount;
  };

  const syncActiveProjectChannelsToHub = async (peer: InboundHubPeer): Promise<number> => {
    const ws = peer.ws;
    if (ws.readyState !== WS_OPEN_STATE) return 0;
    let localChannels: Array<{ channel: GroupChannelRecord; isActive: boolean }> = [];
    try {
      localChannels = await groupChatService.listLocalProjectChannelsForSync();
    } catch {
      return 0;
    }
    const selfIdForPeer = resolveOutboundLocalMentionNodeIdForPeer(peer);
    let syncedCount = 0;
    for (const { channel, isActive } of localChannels) {
      if (ws.readyState !== WS_OPEN_STATE) break;
      const outboundChannel = selfIdForPeer
        ? (rewriteProjectChannelNodePerspective(channel, { localAsNodeId: selfIdForPeer }) ?? channel)
        : channel;
      const sent = sendJson(ws, {
        type: 'channel_upsert',
        channel: outboundChannel,
        ...(isActive ? {} : { onlyIfExists: true }),
      });
      if (!sent) break;
      if (isActive) {
        syncedCount += 1;
      }
    }
    return syncedCount;
  };

  const resolveStoredNodeIdForInboundPeer = (peer: InboundHubPeer): string => {
    const canonicalPeerId = normalizePeerIdToken(peer.peerId);
    if (canonicalPeerId) {
      for (const entry of outboundNodes.values()) {
        if (getOutboundCanonicalPeerId(entry) === canonicalPeerId) {
          return entry.node.id;
        }
      }
    }
    return getInboundCanonicalPeerId(peer);
  };

  const getSyncCursorKeyForInboundPeer = (peer: InboundHubPeer): string =>
    buildNodeSyncCursorId(resolveStoredNodeIdForInboundPeer(peer));

  const syncActiveProjectChannelsToOutbound = async (entry: OutboundNodeConnection): Promise<number> => {
    const ws = entry.ws;
    if (!ws || ws.readyState !== WS_OPEN_STATE || entry.stopped) return 0;
    let localChannels: Array<{ channel: GroupChannelRecord; isActive: boolean }> = [];
    try {
      localChannels = await groupChatService.listLocalProjectChannelsForSync();
    } catch {
      return 0;
    }
    const selfPeerId = resolveSelfPeerId();
    let syncedCount = 0;
    for (const { channel, isActive } of localChannels) {
      if (entry.ws !== ws || ws.readyState !== WS_OPEN_STATE || entry.stopped) break;
      const outboundChannel = selfPeerId
        ? (rewriteProjectChannelNodePerspective(channel, { localAsNodeId: selfPeerId }) ?? channel)
        : channel;
      const sent = sendJson(ws, {
        type: 'channel_upsert',
        channel: outboundChannel,
        ...(isActive ? {} : { onlyIfExists: true }),
      });
      if (!sent) break;
      if (isActive) {
        syncedCount += 1;
      }
    }
    return syncedCount;
  };

  const replayLocalBacklogToOutbound = async (
    entry: OutboundNodeConnection,
    sinceId: number,
    lastSeenUid?: string | null,
  ): Promise<number> => {
    const ws = entry.ws;
    if (!ws || ws.readyState !== WS_OPEN_STATE || entry.stopped) return 0;
    let cursorId = Math.max(0, Math.floor(sinceId));
    if (lastSeenUid?.trim()) {
      const matched = groupChatService.repository.getMessageByUid(lastSeenUid.trim());
      if (matched) {
        cursorId = matched.id;
      }
    }

    const localNodeId = groupChatService.getNodeId();
    const selfPeerId = resolveSelfPeerId();
    const canonicalPeerId = getOutboundCanonicalPeerId(entry);
    let replayedCount = 0;

    while (entry.ws === ws && ws.readyState === WS_OPEN_STATE && !entry.stopped) {
      const batch = groupChatService.repository.listLocalMessagesSince(cursorId, {
        localNodeId,
        limit: REPLAY_BATCH_SIZE,
      });
      if (batch.messages.length === 0) break;

      for (const message of batch.messages) {
        if (entry.ws !== ws || !(await waitForSocketDrain(ws)) || entry.stopped) return replayedCount;
        const syncChannel = resolveChannelForSync(message.channelId);
        const attachmentBlobs = await readAttachmentBlobsForSync(message.attachments, groupChatService.getAssetsDir());
        if (entry.ws !== ws || ws.readyState !== WS_OPEN_STATE || entry.stopped) return replayedCount;
        const matchedRemoteParticipants = syncChannel
          ? syncChannel.participants.filter(
              (participant) => participant.nodeId === entry.node.id || participant.nodeId === canonicalPeerId,
            )
          : [];
        const projectRef = syncChannel && isProjectGroupChannelId(syncChannel.id)
          ? resolveProjectChannelRef(syncChannel)
          : null;
        const isTargetNode =
          matchedRemoteParticipants.length > 0
          || projectRef?.projectNodeId === entry.node.id
          || projectRef?.projectNodeId === canonicalPeerId;
        const targetSessionIds = matchedRemoteParticipants
          .map((participant) => participant.sessionId?.trim())
          .filter((sid): sid is string => Boolean(sid));
        const targetSessionId = targetSessionIds.length === 1 ? targetSessionIds[0] : undefined;
        const outboundMessage = selfPeerId
          ? rewriteMessageForPerspective(message, { localAsNodeId: selfPeerId })
          : message;
        const outboundChannel = selfPeerId
          ? rewriteChannelNodePerspective(syncChannel, { localAsNodeId: selfPeerId })
          : syncChannel;
        const sent = sendJson(ws, {
          type: 'downstream_message',
          remoteId: message.id,
          isReplay: true,
          message: outboundMessage,
          ...(outboundChannel ? { channel: outboundChannel } : {}),
          ...(attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
          ...(isTargetNode ? { targetNodeId: entry.node.id } : {}),
          ...(targetSessionId ? { targetSessionId } : {}),
        });
        if (!sent) return replayedCount;
        cursorId = message.id;
        replayedCount += 1;
      }

      if (!batch.hasMore) break;
    }

    return replayedCount;
  };

  /** Immediately cancels reconnect backoff and reconnects an outbound peer when we learn it is online. */
  const nudgeOutboundReconnect = (peerIdOrNodeId: string): void => {
    const clean = peerIdOrNodeId?.trim();
    if (!clean || !started) return;
    for (const entry of outboundNodes.values()) {
      if (entry.stopped) continue;
      if (
        entry.node.id !== clean
        && entry.node.peerId !== clean
        && entry.remotePeerId !== clean
      ) {
        continue;
      }
      if (entry.state === 'reconnecting' || entry.state === 'disconnected') {
        entry.attempt = 0;
        if (entry.reconnectTimer) {
          clearTimeout(entry.reconnectTimer);
          entry.reconnectTimer = null;
        }
        connectOutboundNode(entry);
      }
    }
  };

  /** Handles an inbound `/ws/group-sync` connection from a paired Hub server (Node side). */
  const handleSyncConnection = (ws: WebSocket): void => {
    ensureMessageSubscription();
    ensureChannelSubscription();
    ensureProgressionSubscription();
    const peer: InboundHubPeer = {
      ws,
      greeted: false,
      capabilities: new Set<string>(),
      connectedAt: Date.now(),
    };
    inboundHubPeers.set(ws, peer);

    const handleMessage = (raw: unknown) => {
      const frame = parseRawWsJson(raw);
      if (!frame || typeof frame.type !== 'string') return;

      if (frame.type === 'hello') {
        const sinceId = typeof frame.sinceId === 'number' && Number.isFinite(frame.sinceId)
          ? Math.max(0, Math.floor(frame.sinceId))
          : 0;
        const lastSeenUid = typeof frame.lastSeenUid === 'string' && frame.lastSeenUid.trim()
          ? frame.lastSeenUid.trim()
          : null;
        const remotePeerId = normalizePeerIdToken(frame.peerId);
        if (remotePeerId) {
          peer.peerId = remotePeerId;
        }
        if (typeof frame.hubNodeId === 'string' && frame.hubNodeId.trim()) {
          peer.hubNodeId = frame.hubNodeId.trim();
        }
        if (typeof frame.hubNodeName === 'string' && frame.hubNodeName.trim()) {
          peer.hubNodeName = frame.hubNodeName.trim();
        }
        if (typeof frame.assignedNodeId === 'string' && frame.assignedNodeId.trim()) {
          const cleanAssignedId = frame.assignedNodeId.trim();
          peer.assignedNodeId = cleanAssignedId;
          groupChatService.setAssignedNodeIdOnHub(cleanAssignedId);
        }
        peer.capabilities = parseCapabilities(frame.capabilities);
        const selfPeerId = resolveSelfPeerId();
        const inboundPeerHint = peer.peerId || peer.hubNodeId;
        if (inboundPeerHint) {
          nudgeOutboundReconnect(inboundPeerHint);
          notifyPeerConnected(resolveStoredNodeIdForInboundPeer(peer));
        }

        void (async () => {
          let syncedChannelCount = 0;
          try {
            syncedChannelCount = await syncActiveProjectChannelsToHub(peer);
          } catch {
            syncedChannelCount = 0;
          }
          if (ws.readyState !== WS_OPEN_STATE || !inboundHubPeers.has(ws)) return;
          const replayedCount = await replayLocalBacklogToHub(peer, sinceId, lastSeenUid);
          if (ws.readyState !== WS_OPEN_STATE || !inboundHubPeers.has(ws)) return;
          peer.greeted = true;
          const inboundCursor = groupChatService.repository.getCursor(getSyncCursorKeyForInboundPeer(peer));
          const storedPeerNodeId = resolveStoredNodeIdForInboundPeer(peer);
          const assignedIdForCaller =
            storedPeerNodeId && storedPeerNodeId !== LOCAL_NODE_ID && storedPeerNodeId !== 'hub'
              ? storedPeerNodeId
              : undefined;
          sendJson(ws, {
            type: 'hello_ack',
            ...(selfPeerId ? { peerId: selfPeerId } : {}),
            ...(assignedIdForCaller ? { assignedNodeId: assignedIdForCaller } : {}),
            nodeName: groupChatService.getNodeName(),
            latestId: groupChatService.repository.getLatestMessageId(),
            sinceId: inboundCursor.lastMessageId,
            ...(peer.lastSeenUid ? { lastSeenUid: peer.lastSeenUid } : {}),
            replayedCount,
            syncedChannelCount,
            capabilities: [
              GROUP_SYNC_CAPABILITY_MEMBERS_RPC,
              GROUP_SYNC_CAPABILITY_CHANNEL_SYNC,
            ],
          });
        })();
        return;
      }

      if (frame.type === 'channel_upsert') {
        const channel = parseSyncChannelPayload(frame.channel);
        if (!channel) return;
        const sourceNodeId = resolveStoredNodeIdForInboundPeer(peer);
        const isPeerMeshMode = Boolean(normalizePeerIdToken(peer.peerId));
        const normalizedChannel = rewriteChannelNodePerspective(channel, {
          localAsNodeId: sourceNodeId,
          peerAliasesAsRemote: [peer.peerId, peer.hubNodeId],
          nodeIdAsLocal: [
            resolveSelfPeerId(),
            peer.assignedNodeId,
            groupChatService.getAssignedNodeIdOnHub(),
            ...Array.from(groupChatService.getSelfNodeAliases?.() ?? []),
          ],
          localNodeName: groupChatService.getNodeName(),
          remoteNodeName: peer.hubNodeName || sourceNodeId,
          includeDm: isPeerMeshMode,
        }) ?? channel;
        groupChatService.ingestRemoteChannel({
          channel: normalizedChannel,
          direction: 'downstream',
          sourceNodeId,
          sourceNodeName: peer.hubNodeName || sourceNodeId,
          onlyIfExists: frame.onlyIfExists === true,
          perspectiveNormalizedToLocal: isProjectGroupChannelId(normalizedChannel.id) || (isPeerMeshMode && normalizedChannel.kind === 'dm'),
        });
        return;
      }

      if (frame.type === 'agent_meta_updated') {
        const parsed = parseSyncAgentMetaPayload(frame.event ?? frame);
        if (!parsed) return;
        const selfTokens = new Set(
          [
            resolveSelfPeerId(),
            peer.assignedNodeId,
            groupChatService.getAssignedNodeIdOnHub(),
            ...Array.from(groupChatService.getSelfNodeAliases?.() ?? []),
          ]
            .map((item) => item?.trim().toLowerCase())
            .filter((item): item is string => Boolean(item)),
        );
        const rawNodeLower = parsed.nodeId.trim().toLowerCase();
        if (rawNodeLower && rawNodeLower !== LOCAL_NODE_ID && selfTokens.has(rawNodeLower)) {
          return;
        }
        const sourceNodeId = resolveStoredNodeIdForInboundPeer(peer);
        const peerSelfTokens = new Set(
          [peer.peerId, peer.hubNodeId]
            .map((item) => item?.trim().toLowerCase())
            .filter((item): item is string => Boolean(item)),
        );
        const effectiveNodeId =
          !rawNodeLower || rawNodeLower === LOCAL_NODE_ID || peerSelfTokens.has(rawNodeLower)
            ? sourceNodeId
            : parsed.nodeId;
        groupChatService.publishAgentMetaUpdated(
          {
            ...parsed,
            nodeId: effectiveNodeId,
          },
          {
            origin: 'downstream',
            sourceNodeId,
          },
        );
        return;
      }

      if (frame.type === 'tasks_updated') {
        const parsed = parseSyncTasksUpdatedPayload(frame.event ?? frame);
        if (!parsed) return;
        const sourceNodeId = resolveStoredNodeIdForInboundPeer(peer);
        groupChatService.publishTasksUpdated(
          {
            nodeId: sourceNodeId,
            ...(parsed.taskId ? { taskId: parsed.taskId } : {}),
          },
          {
            origin: 'downstream',
            sourceNodeId,
          },
        );
        return;
      }

      if (frame.type === 'read_cursor_updated') {
        const parsed = parseSyncReadCursorPayload(frame.event ?? frame);
        if (!parsed) return;
        const sourceNodeId = resolveStoredNodeIdForInboundPeer(peer);
        const normalizedChannel = parsed.channel
          ? rewriteChannelNodePerspective(parsed.channel, {
              localAsNodeId: sourceNodeId,
              peerAliasesAsRemote: [peer.peerId, peer.hubNodeId],
              nodeIdAsLocal: [
                resolveSelfPeerId(),
                peer.assignedNodeId,
                groupChatService.getAssignedNodeIdOnHub(),
                ...Array.from(groupChatService.getSelfNodeAliases?.() ?? []),
              ],
              localNodeName: groupChatService.getNodeName(),
              remoteNodeName: peer.hubNodeName || sourceNodeId,
              includeDm: true,
            }) ?? parsed.channel
          : null;
        groupChatService.ingestRemoteReadCursor({
          channelId: normalizedChannel?.id ?? parsed.channelId,
          channel: normalizedChannel,
          lastReadMsgUid: parsed.lastReadMsgUid,
          lastReadCreatedAt: parsed.lastReadCreatedAt,
          sourceNodeId,
        });
        return;
      }

      if (frame.type === 'agent_progression_updated') {
        const parsed = parseSyncAgentProgressionPayload(frame.event ?? frame);
        if (!parsed) return;
        const selfTokens = new Set(
          [
            resolveSelfPeerId(),
            peer.assignedNodeId,
            groupChatService.getAssignedNodeIdOnHub(),
            ...Array.from(groupChatService.getSelfNodeAliases?.() ?? []),
          ]
            .map((item) => item?.trim().toLowerCase())
            .filter((item): item is string => Boolean(item)),
        );
        const rawNodeLower = parsed.nodeId.trim().toLowerCase();
        if (rawNodeLower && rawNodeLower !== LOCAL_NODE_ID && selfTokens.has(rawNodeLower)) {
          return;
        }
        const sourceNodeId = resolveStoredNodeIdForInboundPeer(peer);
        const peerSelfTokens = new Set(
          [peer.peerId, peer.hubNodeId]
            .map((item) => item?.trim().toLowerCase())
            .filter((item): item is string => Boolean(item)),
        );
        const effectiveNodeId =
          !rawNodeLower || rawNodeLower === LOCAL_NODE_ID || peerSelfTokens.has(rawNodeLower)
            ? sourceNodeId
            : parsed.nodeId;
        groupChatService.publishAgentProgressionUpdated(
          {
            ...parsed,
            nodeId: effectiveNodeId,
          },
          {
            origin: 'downstream',
            sourceNodeId,
          },
        );
        return;
      }

      if (frame.type === 'downstream_message') {
        const message = parseSyncMessagePayload(frame.message);
        if (!message) return;
        const remoteId = typeof frame.remoteId === 'number' && Number.isFinite(frame.remoteId)
          ? Math.max(0, Math.floor(frame.remoteId))
          : 0;
        const isReplay = frame.isReplay === true;
        const channel = parseSyncChannelPayload(frame.channel);
        const attachmentBlobs = parseSyncAttachmentBlobs(frame.attachmentBlobs);
        const targetNodeId = typeof frame.targetNodeId === 'string' && frame.targetNodeId.trim()
          ? frame.targetNodeId.trim()
          : undefined;
        const targetSessionId = typeof frame.targetSessionId === 'string' && frame.targetSessionId.trim()
          ? frame.targetSessionId.trim()
          : undefined;
        const inboundSourceNodeId = resolveStoredNodeIdForInboundPeer(peer);
        const isPeerMeshMode = Boolean(normalizePeerIdToken(peer.peerId));
        const perspectiveOpts: RewriteMentionNodePerspectiveOptions = {
          localAsNodeId: inboundSourceNodeId,
          peerAliasesAsRemote: [peer.peerId, peer.hubNodeId],
          nodeIdAsLocal: [
            resolveSelfPeerId(),
            peer.assignedNodeId,
            groupChatService.getAssignedNodeIdOnHub(),
            ...Array.from(groupChatService.getSelfNodeAliases?.() ?? []),
            targetNodeId,
          ],
        };
        const normalizedMessage = rewriteMessageForPerspective(message, {
          ...perspectiveOpts,
          skipDmChannelIdRewrite: !isPeerMeshMode,
        });
        const normalizedChannel = channel
          ? rewriteChannelNodePerspective(channel, {
              ...perspectiveOpts,
              localNodeName: groupChatService.getNodeName(),
              remoteNodeName: peer.hubNodeName || inboundSourceNodeId,
              includeDm: isPeerMeshMode,
            }) ?? channel
          : null;
        const isDmChannel = normalizedChannel?.kind === 'dm' || normalizedMessage.channelId.startsWith('dm:');
        groupChatService.ingestRemoteMessage({
          message: normalizedMessage,
          channel: normalizedChannel,
          direction: 'downstream',
          sourceNodeId: inboundSourceNodeId,
          sourceNodeName: peer.hubNodeName,
          targetNodeId,
          targetSessionId,
          isReplay,
          mentionsNormalizedToLocal: true,
          perspectiveNormalizedToLocal: !isDmChannel || isPeerMeshMode,
          ...(attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
        });
        if (remoteId > 0) {
          groupChatService.repository.setCursor(getSyncCursorKeyForInboundPeer(peer), remoteId);
        }
        peer.lastSeenUid = message.msgUid;
        return;
      }

      if (frame.type === 'members_request') {
        handleMembersRequestFrame(ws, frame);
        return;
      }

      if (frame.type === 'members_response') {
        handleMembersResponseFrame(ws, frame);
      }
    };

    const cleanup = () => {
      cleanupInboundHubPeer(ws, 'Hub sync connection closed');
      ws.off('message', handleMessage);
      ws.off('close', cleanup);
      ws.off('error', cleanup);
    };

    ws.on('message', handleMessage);
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  };

  const closeOutboundConnection = (entry: OutboundNodeConnection): void => {
    entry.stopped = true;
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    cleanupOutboundPeerSocket(entry, entry.ws, 'Node sync stopped', { closeSocket: true });
  };

  const scheduleReconnect = (entry: OutboundNodeConnection): void => {
    if (entry.stopped || !started) return;
    if (entry.reconnectTimer) return;
    const delayMs = Math.min(maxBackoffMs, initialBackoffMs * Math.pow(2, Math.min(entry.attempt, 6)));
    entry.attempt += 1;
    entry.state = 'reconnecting';
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (!entry.stopped && started) {
        connectOutboundNode(entry);
      }
    }, delayMs);
    entry.reconnectTimer.unref?.();
  };

  const connectOutboundNode = (entry: OutboundNodeConnection): void => {
    if (entry.stopped || !started) return;
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }

    let wsUrl: string;
    try {
      wsUrl = buildRemoteGroupSyncWsUrl(entry.node.url);
    } catch (error) {
      entry.lastError = error instanceof Error ? error.message : 'Invalid remote node URL';
      entry.state = 'disconnected';
      return;
    }

    entry.state = 'connecting';
    entry.handshakeComplete = false;
    entry.remotePeerId = undefined;
    entry.capabilities.clear();
    const ws = createWebSocket(wsUrl, {
      headers: {
        'X-Node-Token': entry.node.token,
      },
      rejectUnauthorized: !entry.node.insecureTls,
      handshakeTimeout: handshakeTimeoutMs,
    });
    entry.ws = ws;

    ws.on('open', () => {
      if (entry.ws !== ws || entry.stopped) {
        ws.close();
        return;
      }
      if (typeof ws.ping === 'function') {
        entry.stopHeartbeat?.();
        entry.stopHeartbeat = attachWebSocketHeartbeat(ws, 15_000);
      }
      entry.attempt = 0;
      entry.lastError = null;
      entry.state = 'connected';
      entry.handshakeComplete = false;
      entry.capabilities.clear();
      const cursor = groupChatService.repository.getCursor(buildNodeSyncCursorId(entry.node.id));
      const selfPeerId = resolveSelfPeerId();
      sendJson(ws, {
        type: 'hello',
        ...(selfPeerId ? { peerId: selfPeerId } : {}),
        hubNodeId: groupChatService.getNodeId(),
        hubNodeName: groupChatService.getNodeName(),
        assignedNodeId: entry.node.id,
        sinceId: cursor.lastMessageId,
        capabilities: [
          GROUP_SYNC_CAPABILITY_MEMBERS_RPC,
          GROUP_SYNC_CAPABILITY_CHANNEL_SYNC,
        ],
        ...(entry.lastSeenUid ? { lastSeenUid: entry.lastSeenUid } : {}),
      });
    });

    ws.on('message', (raw) => {
      if (entry.ws !== ws || entry.stopped) return;
      const frame = parseRawWsJson(raw);
      if (!frame || typeof frame.type !== 'string') return;

      if (frame.type === 'message') {
        const message = parseSyncMessagePayload(frame.message);
        if (!message) return;

        const remoteId = typeof frame.remoteId === 'number' && Number.isFinite(frame.remoteId)
          ? Math.max(0, Math.floor(frame.remoteId))
          : message.id;
        const displayName = deriveNodeDisplayName(
          entry.node.name,
          entry.node.url,
          entry.node.remoteHostname,
        );

        const channel = parseSyncChannelPayload(frame.channel);
        const attachmentBlobs = parseSyncAttachmentBlobs(frame.attachmentBlobs);
        const isReplay = frame.isReplay === true;
        const upstreamPerspective: RewriteMentionNodePerspectiveOptions = {
          localAsNodeId: entry.node.id,
          peerAliasesAsRemote: [entry.remotePeerId, entry.node.peerId],
          nodeIdAsLocal: [
            resolveSelfPeerId(),
            ...Array.from(groupChatService.getSelfNodeAliases?.() ?? []),
          ],
          aliasesAsLocal: ['hub'],
        };
        const normalizedMessage = rewriteMessageForPerspective(message, upstreamPerspective);
        const normalizedChannel = channel
          ? rewriteChannelNodePerspective(channel, {
              ...upstreamPerspective,
              localNodeName: groupChatService.getNodeName(),
              remoteNodeName: displayName,
            }) ?? channel
          : null;
        groupChatService.ingestRemoteMessage({
          message: normalizedMessage,
          channel: normalizedChannel,
          ...(attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
          direction: 'upstream',
          sourceNodeId: entry.node.id,
          sourceNodeName: message.nodeName || displayName,
          isReplay,
          mentionsNormalizedToLocal: true,
          perspectiveNormalizedToLocal: true,
        });

        if (remoteId > 0) {
          groupChatService.repository.setCursor(buildNodeSyncCursorId(entry.node.id), remoteId);
        }
        entry.lastSeenUid = message.msgUid;
        sendJson(ws, {
          type: 'ack',
          remoteId,
          msgUid: message.msgUid,
        });
        return;
      }

      if (frame.type === 'channel_upsert') {
        const channel = parseSyncChannelPayload(frame.channel);
        if (!channel) return;
        const displayName = deriveNodeDisplayName(
          entry.node.name,
          entry.node.url,
          entry.node.remoteHostname,
        );
        const normalizedChannel = rewriteChannelNodePerspective(channel, {
          localAsNodeId: entry.node.id,
          peerAliasesAsRemote: [entry.remotePeerId, entry.node.peerId],
          nodeIdAsLocal: [
            resolveSelfPeerId(),
            ...Array.from(groupChatService.getSelfNodeAliases?.() ?? []),
          ],
          aliasesAsLocal: ['hub'],
          localNodeName: groupChatService.getNodeName(),
          remoteNodeName: displayName,
        }) ?? channel;
        groupChatService.ingestRemoteChannel({
          channel: normalizedChannel,
          direction: 'upstream',
          sourceNodeId: entry.node.id,
          sourceNodeName: displayName,
          onlyIfExists: frame.onlyIfExists === true,
          perspectiveNormalizedToLocal: isProjectGroupChannelId(normalizedChannel.id) || normalizedChannel.kind === 'dm',
        });
        return;
      }

      if (frame.type === 'hello_ack') {
        entry.attempt = 0;
        entry.lastError = null;
        entry.handshakeComplete = true;
        entry.remotePeerId = normalizePeerIdToken(frame.peerId) ?? normalizePeerIdToken(entry.node.peerId);
        entry.capabilities = parseCapabilities(frame.capabilities);
        if (typeof frame.assignedNodeId === 'string' && frame.assignedNodeId.trim()) {
          groupChatService.addSelfNodeAlias?.(frame.assignedNodeId.trim());
        }
        notifyPeerConnected(entry.node.id);
        // Bidirectional P2P replay: if peer advertised its cursor in `hello_ack`, sync our active project channels
        // and replay any local messages missed while it was offline (only when this outbound link is active, not superseded).
        const peerHasSinceId = typeof frame.sinceId === 'number' && Number.isFinite(frame.sinceId);
        const peerSinceId = peerHasSinceId ? Math.max(0, Math.floor(frame.sinceId as number)) : 0;
        const peerLastSeenUid = typeof frame.lastSeenUid === 'string' && frame.lastSeenUid.trim()
          ? frame.lastSeenUid.trim()
          : null;
        if ((peerHasSinceId || peerLastSeenUid) && !isOutboundSupersededByInbound(entry)) {
          void (async () => {
            if (entry.capabilities.has(GROUP_SYNC_CAPABILITY_CHANNEL_SYNC)) {
              await syncActiveProjectChannelsToOutbound(entry).catch(() => 0);
            }
            await replayLocalBacklogToOutbound(entry, peerSinceId, peerLastSeenUid).catch(() => 0);
          })();
        }
        return;
      }

      if (frame.type === 'members_request') {
        handleMembersRequestFrame(ws, frame);
        return;
      }

      if (frame.type === 'members_response') {
        handleMembersResponseFrame(ws, frame);
        return;
      }

      if (frame.type === 'agent_meta_updated') {
        const parsed = parseSyncAgentMetaPayload(frame.event ?? frame);
        if (!parsed) return;
        const selfTokens = new Set(
          [
            resolveSelfPeerId(),
            groupChatService.getAssignedNodeIdOnHub(),
            ...Array.from(groupChatService.getSelfNodeAliases?.() ?? []),
          ]
            .map((item) => item?.trim().toLowerCase())
            .filter((item): item is string => Boolean(item)),
        );
        const rawNodeLower = parsed.nodeId.trim().toLowerCase();
        if (rawNodeLower && rawNodeLower !== LOCAL_NODE_ID && selfTokens.has(rawNodeLower)) {
          return;
        }
        const remoteAliases = new Set(
          [entry.remotePeerId, entry.node.peerId, entry.node.id]
            .map((item) => item?.trim().toLowerCase())
            .filter((item): item is string => Boolean(item)),
        );
        const effectiveNodeId =
          !rawNodeLower || rawNodeLower === LOCAL_NODE_ID || remoteAliases.has(rawNodeLower)
            ? entry.node.id
            : parsed.nodeId;
        groupChatService.publishAgentMetaUpdated(
          {
            ...parsed,
            nodeId: effectiveNodeId,
          },
          {
            origin: 'upstream',
            sourceNodeId: entry.node.id,
          },
        );
        return;
      }

      if (frame.type === 'tasks_updated') {
        const parsed = parseSyncTasksUpdatedPayload(frame.event ?? frame);
        if (!parsed) return;
        groupChatService.publishTasksUpdated(
          {
            nodeId: entry.node.id,
            ...(parsed.taskId ? { taskId: parsed.taskId } : {}),
          },
          {
            origin: 'upstream',
            sourceNodeId: entry.node.id,
          },
        );
        return;
      }

      if (frame.type === 'read_cursor_updated') {
        const parsed = parseSyncReadCursorPayload(frame.event ?? frame);
        if (!parsed) return;
        const normalizedChannel = parsed.channel
          ? rewriteChannelNodePerspective(parsed.channel, {
              localAsNodeId: entry.node.id,
              peerAliasesAsRemote: [entry.remotePeerId, entry.node.peerId, entry.node.id],
              nodeIdAsLocal: [
                resolveSelfPeerId(),
                groupChatService.getAssignedNodeIdOnHub(),
                ...Array.from(groupChatService.getSelfNodeAliases?.() ?? []),
              ],
              localNodeName: groupChatService.getNodeName(),
              remoteNodeName: entry.node.name,
              includeDm: true,
            }) ?? parsed.channel
          : null;
        groupChatService.ingestRemoteReadCursor({
          channelId: normalizedChannel?.id ?? parsed.channelId,
          channel: normalizedChannel,
          lastReadMsgUid: parsed.lastReadMsgUid,
          lastReadCreatedAt: parsed.lastReadCreatedAt,
          sourceNodeId: entry.node.id,
        });
        return;
      }

      if (frame.type === 'agent_progression_updated') {
        const parsed = parseSyncAgentProgressionPayload(frame.event ?? frame);
        if (!parsed) return;
        const selfPeerId = resolveSelfPeerId()?.toLowerCase();
        const rawNodeLower = parsed.nodeId.trim().toLowerCase();
        if (selfPeerId && rawNodeLower === selfPeerId) {
          return;
        }
        const remoteAliases = new Set(
          [entry.remotePeerId, entry.node.peerId, entry.node.id]
            .map((item) => item?.trim().toLowerCase())
            .filter((item): item is string => Boolean(item)),
        );
        const effectiveNodeId =
          !rawNodeLower || rawNodeLower === LOCAL_NODE_ID || remoteAliases.has(rawNodeLower)
            ? entry.node.id
            : parsed.nodeId;
        groupChatService.publishAgentProgressionUpdated(
          {
            ...parsed,
            nodeId: effectiveNodeId,
          },
          {
            origin: 'upstream',
            sourceNodeId: entry.node.id,
          },
        );
      }
    });

    ws.on('error', (error) => {
      if (entry.ws !== ws) return;
      const message = error instanceof Error ? error.message : String(error);
      entry.lastError = message;
      settlePendingRequestsForSocket(ws, 'disconnected', message);
    });

    ws.on('close', () => {
      if (entry.ws !== ws) return;
      cleanupOutboundPeerSocket(
        entry,
        ws,
        entry.lastError || 'Node sync connection closed',
        { scheduleReconnectAfter: true },
      );
    });
  };

  /** Reconciles outbound Hub sync connections against the current list of configured remote nodes. */
  const reconcileNodes = (nodes: StoredRemoteNode[]): void => {
    const desiredById = new Map<string, StoredRemoteNode>();
    for (const node of nodes) {
      if (!node.id || !node.url || !node.token) continue;
      desiredById.set(node.id, { ...node });
    }

    for (const [nodeId, entry] of [...outboundNodes.entries()]) {
      const nextNode = desiredById.get(nodeId);
      if (!nextNode) {
        closeOutboundConnection(entry);
        outboundNodes.delete(nodeId);
        continue;
      }
      if (nodeConnectionConfigChanged(entry.node, nextNode)) {
        closeOutboundConnection(entry);
        outboundNodes.delete(nodeId);
      } else {
        entry.node = nextNode;
      }
    }

    if (!started) return;

    for (const [nodeId, node] of desiredById.entries()) {
      if (outboundNodes.has(nodeId)) continue;
      const entry: OutboundNodeConnection = {
        node,
        ws: null,
        state: 'disconnected',
        handshakeComplete: false,
        capabilities: new Set<string>(),
        attempt: 0,
        reconnectTimer: null,
        lastSeenUid: null,
        lastError: null,
        stopped: false,
      };
      outboundNodes.set(nodeId, entry);
      connectOutboundNode(entry);
    }
  };

  const ensureChannelSubscription = (): void => {
    if (unsubscribeChannels) return;
    unsubscribeChannels = groupChatService.onChannelUpserted((channel, meta) => {
      if (meta.origin !== 'local') return;
      if (inboundHubPeers.size === 0 && outboundNodes.size === 0) return;

      // 1. Main group (`group`) avatar changes broadcast symmetrically to all connected peers.
      if (channel.id === MAIN_GROUP_CHANNEL_ID) {
        const sentPeerIds = new Set<string>();
        for (const peer of getActiveInboundPeersDeduplicated()) {
          const peerCanonicalId = normalizePeerIdToken(peer.peerId);
          if (peerCanonicalId) sentPeerIds.add(peerCanonicalId);
          if (!sendJson(peer.ws, { type: 'channel_upsert', channel })) {
            inboundHubPeers.delete(peer.ws);
          }
        }
        for (const entry of outboundNodes.values()) {
          if (
            entry.state !== 'connected'
            || !entry.handshakeComplete
            || entry.ws?.readyState !== WS_OPEN_STATE
            || !entry.capabilities.has(GROUP_SYNC_CAPABILITY_CHANNEL_SYNC)
          ) {
            continue;
          }
          if (isOutboundSupersededByInbound(entry)) continue;
          const remotePeerId = normalizePeerIdToken(getOutboundCanonicalPeerId(entry));
          if (remotePeerId && sentPeerIds.has(remotePeerId)) continue;
          if (remotePeerId) sentPeerIds.add(remotePeerId);
          sendJson(entry.ws, { type: 'channel_upsert', channel });
        }
        return;
      }

      // 2. Local-owned project group channels push updates to connected peers.
      if (!isProjectGroupChannelId(channel.id)) return;
      const projectRef = resolveProjectChannelRef(channel);
      if (!projectRef || projectRef.projectNodeId !== LOCAL_NODE_ID) return;

      void groupChatService
        .resolveLocalProjectChannelState(channel)
        .then(({ channel: resolvedChannel, isActive }) => {
          const sentPeerIds = new Set<string>();
          for (const peer of getActiveInboundPeersDeduplicated()) {
            const peerCanonicalId = normalizePeerIdToken(peer.peerId);
            if (peerCanonicalId) {
              sentPeerIds.add(peerCanonicalId);
            }
            const selfIdForPeer = resolveOutboundLocalMentionNodeIdForPeer(peer);
            const outboundChannel = selfIdForPeer
              ? (rewriteProjectChannelNodePerspective(resolvedChannel, { localAsNodeId: selfIdForPeer }) ?? resolvedChannel)
              : resolvedChannel;
            if (
              !sendJson(peer.ws, {
                type: 'channel_upsert',
                channel: outboundChannel,
                ...(isActive ? {} : { onlyIfExists: true }),
              })
            ) {
              inboundHubPeers.delete(peer.ws);
            }
          }

          const selfPeerId = resolveSelfPeerId();
          const outboundDownstreamChannel = selfPeerId
            ? (rewriteProjectChannelNodePerspective(resolvedChannel, { localAsNodeId: selfPeerId }) ?? resolvedChannel)
            : resolvedChannel;
          for (const entry of outboundNodes.values()) {
            if (
              entry.state !== 'connected'
              || !entry.handshakeComplete
              || entry.ws?.readyState !== WS_OPEN_STATE
              || !entry.capabilities.has(GROUP_SYNC_CAPABILITY_CHANNEL_SYNC)
            ) {
              continue;
            }
            if (isOutboundSupersededByInbound(entry)) continue;
            const remotePeerId = normalizePeerIdToken(getOutboundCanonicalPeerId(entry));
            if (remotePeerId && sentPeerIds.has(remotePeerId)) continue;
            if (remotePeerId) sentPeerIds.add(remotePeerId);
            sendJson(entry.ws, {
              type: 'channel_upsert',
              channel: outboundDownstreamChannel,
              ...(isActive ? {} : { onlyIfExists: true }),
            });
          }
        })
        .catch(() => undefined);
    });
  };

  let messageBroadcastQueue: Promise<void> = Promise.resolve();

  const ensureMessageSubscription = (): void => {
    if (unsubscribeMessages) return;
    unsubscribeMessages = groupChatService.onMessageCreated((message, meta) => {
      const syncChannel = meta.channel && (meta.channel.kind === 'dm' || isProjectGroupChannelId(meta.channel.id))
        ? meta.channel
        : resolveChannelForSync(message.channelId);

      messageBroadcastQueue = messageBroadcastQueue
        .then(async () => {
          const activeInboundPeers = meta.origin === 'local'
            ? getActiveInboundPeersDeduplicated()
            : [];
          const needsUpstream = activeInboundPeers.length > 0;
          const isProjectGroupMsg = isProjectGroupChannelId(syncChannel?.id ?? message.channelId);
          const projectRef = isProjectGroupMsg
            ? resolveProjectChannelRef(syncChannel ?? { id: message.channelId })
            : null;
          const downstreamTargets: Array<{
            nodeId: string;
            entry: OutboundNodeConnection;
            isTargetNode: boolean;
            targetSessionId?: string;
          }> = [];
          const seenOutboundPeerIds = new Set<string>();
          if (meta.origin === 'local' || meta.origin === 'upstream') {
            for (const [nodeId, entry] of outboundNodes.entries()) {
              const canonicalPeerId = getOutboundCanonicalPeerId(entry);
              if (
                meta.origin === 'upstream'
                && (meta.sourceNodeId === nodeId || meta.sourceNodeId === canonicalPeerId)
              ) {
                continue;
              }
              if (entry.state !== 'connected') continue;
              if (isOutboundSupersededByInbound(entry)) continue;
              if (seenOutboundPeerIds.has(canonicalPeerId)) continue;
              seenOutboundPeerIds.add(canonicalPeerId);
              const matchedRemoteParticipants = syncChannel
                ? syncChannel.participants.filter(
                    (participant) => participant.nodeId === nodeId || participant.nodeId === canonicalPeerId,
                  )
                : [];
              const isProjectOwnedByNode =
                projectRef?.projectNodeId === nodeId || projectRef?.projectNodeId === canonicalPeerId;
              const isTargetNode = matchedRemoteParticipants.length > 0 || isProjectOwnedByNode;
              const targetSessionIds = matchedRemoteParticipants
                .map((participant) => participant.sessionId?.trim())
                .filter((sid): sid is string => Boolean(sid));
              const targetSessionId = targetSessionIds.length === 1 ? targetSessionIds[0] : undefined;
              downstreamTargets.push({ nodeId, entry, isTargetNode, targetSessionId });
            }
          }

          if (!needsUpstream && downstreamTargets.length === 0) {
            return;
          }

          const attachmentBlobs = await readAttachmentBlobsForSync(
            message.attachments,
            groupChatService.getAssetsDir(),
          );

          // 1. Node -> Hub real-time upstream: ONLY local-origin messages are ever sent upstream (deduplicated per peerId).
          if (needsUpstream) {
            for (const peer of activeInboundPeers) {
              const ws = peer.ws;
              if (!peer.greeted || !inboundHubPeers.has(ws)) continue;
              if (!(await waitForSocketDrain(ws))) {
                cleanupInboundHubPeer(ws, 'Hub sync socket closed during send');
                continue;
              }
              const selfIdForPeer = resolveOutboundLocalMentionNodeIdForPeer(peer);
              const outboundMessage = selfIdForPeer
                ? rewriteMessageForPerspective(message, { localAsNodeId: selfIdForPeer })
                : message;
              const outboundChannel = selfIdForPeer
                ? rewriteChannelNodePerspective(syncChannel, { localAsNodeId: selfIdForPeer })
                : syncChannel;
              if (
                !sendJson(ws, {
                  type: 'message',
                  remoteId: message.id,
                  message: outboundMessage,
                  ...(outboundChannel ? { channel: outboundChannel } : {}),
                  ...(attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
                })
              ) {
                cleanupInboundHubPeer(ws, 'Failed to send upstream sync frame');
              }
            }
          }

          // 2. Hub -> remote Nodes downstream: forward local and other-node upstream messages,
          // strictly excluding the originating node and never echoing downstream messages.
          const selfPeerId = resolveSelfPeerId();
          const downstreamMessage = selfPeerId
            ? rewriteMessageForPerspective(message, { localAsNodeId: selfPeerId })
            : message;
          const downstreamChannel = selfPeerId
            ? rewriteChannelNodePerspective(syncChannel, { localAsNodeId: selfPeerId })
            : syncChannel;
          for (const { nodeId, entry, isTargetNode, targetSessionId } of downstreamTargets) {
            if (entry.state !== 'connected' || !(await waitForSocketDrain(entry.ws))) {
              continue;
            }
            sendJson(entry.ws, {
              type: 'downstream_message',
              remoteId: message.id,
              message: downstreamMessage,
              ...(downstreamChannel ? { channel: downstreamChannel } : {}),
              ...(attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
              ...(isTargetNode ? { targetNodeId: nodeId } : {}),
              ...(targetSessionId ? { targetSessionId } : {}),
            });
          }
        })
        .catch(() => undefined);
    });
  };

  const ensureProgressionSubscription = (): void => {
    if (unsubscribeProgression) return;
    unsubscribeProgression = groupChatService.onAgentProgressionUpdated((event, meta) => {
      if (meta.origin === 'downstream') return;
      if (inboundHubPeers.size === 0 && outboundNodes.size === 0) return;

      const sentPeerIds = new Set<string>();
      if (meta.origin === 'local') {
        for (const peer of getActiveInboundPeersDeduplicated()) {
          const peerCanonicalId = normalizePeerIdToken(peer.peerId);
          if (peerCanonicalId) {
            sentPeerIds.add(peerCanonicalId);
          }
          if (
            !sendJson(peer.ws, {
              type: 'agent_progression_updated',
              event: {
                ...event,
                nodeId: LOCAL_NODE_ID,
              },
            })
          ) {
            inboundHubPeers.delete(peer.ws);
          }
        }
      }

      for (const [nodeId, entry] of outboundNodes.entries()) {
        const canonicalPeerId = getOutboundCanonicalPeerId(entry);
        if (
          meta.origin === 'upstream'
          && (meta.sourceNodeId === nodeId || meta.sourceNodeId === canonicalPeerId)
        ) {
          continue;
        }
        if (
          entry.state !== 'connected'
          || !entry.handshakeComplete
          || entry.ws?.readyState !== WS_OPEN_STATE
        ) {
          continue;
        }
        if (isOutboundSupersededByInbound(entry)) continue;
        const normalizedRemotePeerId = normalizePeerIdToken(canonicalPeerId);
        if (normalizedRemotePeerId && sentPeerIds.has(normalizedRemotePeerId)) continue;
        if (normalizedRemotePeerId) sentPeerIds.add(normalizedRemotePeerId);
        sendJson(entry.ws, {
          type: 'agent_progression_updated',
          event: meta.origin === 'local'
            ? { ...event, nodeId: LOCAL_NODE_ID }
            : event,
        });
      }
    });
  };

  const ensureAgentMetaSubscription = (): void => {
    if (unsubscribeAgentMeta) return;
    unsubscribeAgentMeta = groupChatService.onAgentMetaUpdated((event, meta) => {
      if (meta.origin === 'downstream') return;
      if (inboundHubPeers.size === 0 && outboundNodes.size === 0) return;

      const sentPeerIds = new Set<string>();
      if (meta.origin === 'local') {
        for (const peer of getActiveInboundPeersDeduplicated()) {
          const peerCanonicalId = normalizePeerIdToken(peer.peerId);
          if (peerCanonicalId) {
            sentPeerIds.add(peerCanonicalId);
          }
          if (
            !sendJson(peer.ws, {
              type: 'agent_meta_updated',
              event: {
                ...event,
                nodeId: LOCAL_NODE_ID,
              },
            })
          ) {
            inboundHubPeers.delete(peer.ws);
          }
        }
      }

      for (const [nodeId, entry] of outboundNodes.entries()) {
        const canonicalPeerId = getOutboundCanonicalPeerId(entry);
        if (
          meta.origin === 'upstream'
          && (meta.sourceNodeId === nodeId || meta.sourceNodeId === canonicalPeerId)
        ) {
          continue;
        }
        if (
          entry.state !== 'connected'
          || !entry.handshakeComplete
          || entry.ws?.readyState !== WS_OPEN_STATE
        ) {
          continue;
        }
        if (isOutboundSupersededByInbound(entry)) continue;
        const normalizedRemotePeerId = normalizePeerIdToken(canonicalPeerId);
        if (normalizedRemotePeerId && sentPeerIds.has(normalizedRemotePeerId)) continue;
        if (normalizedRemotePeerId) sentPeerIds.add(normalizedRemotePeerId);
        sendJson(entry.ws, {
          type: 'agent_meta_updated',
          event: meta.origin === 'local'
            ? { ...event, nodeId: LOCAL_NODE_ID }
            : event,
        });
      }
    });
  };

  const ensureTasksUpdatedSubscription = (): void => {
    if (unsubscribeTasksUpdated) return;
    unsubscribeTasksUpdated = groupChatService.onTasksUpdated((event, meta) => {
      if (meta.origin !== 'local') return;
      if (inboundHubPeers.size === 0 && outboundNodes.size === 0) return;

      const payload = {
        type: 'tasks_updated',
        event: {
          type: 'tasks_updated',
          nodeId: LOCAL_NODE_ID,
          ...(event.taskId ? { taskId: event.taskId } : {}),
        },
      };
      const sentPeerIds = new Set<string>();
      for (const peer of getActiveInboundPeersDeduplicated()) {
        const peerCanonicalId = normalizePeerIdToken(peer.peerId);
        if (peerCanonicalId) {
          sentPeerIds.add(peerCanonicalId);
        }
        if (!sendJson(peer.ws, payload)) {
          inboundHubPeers.delete(peer.ws);
        }
      }

      for (const entry of outboundNodes.values()) {
        if (
          entry.state !== 'connected'
          || !entry.handshakeComplete
          || entry.ws?.readyState !== WS_OPEN_STATE
        ) {
          continue;
        }
        if (isOutboundSupersededByInbound(entry)) continue;
        const normalizedRemotePeerId = normalizePeerIdToken(getOutboundCanonicalPeerId(entry));
        if (normalizedRemotePeerId && sentPeerIds.has(normalizedRemotePeerId)) continue;
        if (normalizedRemotePeerId) sentPeerIds.add(normalizedRemotePeerId);
        sendJson(entry.ws, payload);
      }
    });
  };

  const ensureReadCursorSubscription = (): void => {
    if (unsubscribeReadCursor) return;
    unsubscribeReadCursor = groupChatService.onReadCursorUpdated((event, meta) => {
      if (meta.origin !== 'local') return;
      if (inboundHubPeers.size === 0 && outboundNodes.size === 0) return;

      const payload = {
        type: 'read_cursor_updated',
        event: {
          channelId: event.channelId,
          ...(event.channel ? { channel: event.channel } : {}),
          lastReadMsgUid: event.lastReadMsgUid,
          lastReadCreatedAt: event.lastReadCreatedAt,
        },
      };
      const sentPeerIds = new Set<string>();
      for (const peer of getActiveInboundPeersDeduplicated()) {
        const peerCanonicalId = normalizePeerIdToken(peer.peerId);
        if (peerCanonicalId) {
          sentPeerIds.add(peerCanonicalId);
        }
        if (!sendJson(peer.ws, payload)) {
          inboundHubPeers.delete(peer.ws);
        }
      }

      for (const entry of outboundNodes.values()) {
        if (
          entry.state !== 'connected'
          || !entry.handshakeComplete
          || entry.ws?.readyState !== WS_OPEN_STATE
        ) {
          continue;
        }
        if (isOutboundSupersededByInbound(entry)) continue;
        const normalizedRemotePeerId = normalizePeerIdToken(getOutboundCanonicalPeerId(entry));
        if (normalizedRemotePeerId && sentPeerIds.has(normalizedRemotePeerId)) continue;
        if (normalizedRemotePeerId) sentPeerIds.add(normalizedRemotePeerId);
        sendJson(entry.ws, payload);
      }
    });
  };

  const start = (): void => {
    started = true;
    ensureMessageSubscription();
    ensureChannelSubscription();
    ensureProgressionSubscription();
    ensureAgentMetaSubscription();
    ensureTasksUpdatedSubscription();
    ensureReadCursorSubscription();
    if (nodesService) {
      reconcileNodes(nodesService.listStoredRemoteNodes());
      if (!unsubscribeNodes) {
        unsubscribeNodes = nodesService.onNodesChanged((nextNodes) => {
          reconcileNodes(nextNodes);
        });
      }
    }
  };

  const stop = (): void => {
    started = false;
    unsubscribeNodes?.();
    unsubscribeNodes = null;
    unsubscribeMessages?.();
    unsubscribeMessages = null;
    unsubscribeChannels?.();
    unsubscribeChannels = null;
    unsubscribeProgression?.();
    unsubscribeProgression = null;
    unsubscribeAgentMeta?.();
    unsubscribeAgentMeta = null;
    unsubscribeTasksUpdated?.();
    unsubscribeTasksUpdated = null;
    unsubscribeReadCursor?.();
    unsubscribeReadCursor = null;

    for (const entry of [...outboundNodes.values()]) {
      closeOutboundConnection(entry);
    }
    outboundNodes.clear();

    for (const [ws] of [...inboundHubPeers.entries()]) {
      cleanupInboundHubPeer(ws, 'Server shutting down', true);
    }
    inboundHubPeers.clear();
  };

  /**
   * Queries live local member lists from all connected remote peers over `/ws/group-sync`
   * concurrently with a hard per-call timeout (default 1500ms, capped at 2000ms).
   */
  const queryRemoteMembers = async (options?: {
    includeDone?: boolean;
    timeoutMs?: number;
  }): Promise<RemoteNodeMembersQueryOutcome[]> => {
    const includeDone = Boolean(options?.includeDone);
    const requestedTimeout = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.floor(options.timeoutMs)
      : membersRpcTimeoutMs;
    const effectiveTimeoutMs = Math.min(MAX_MEMBERS_RPC_TIMEOUT_MS, Math.max(50, requestedTimeout));

    const tasks: Array<Promise<RemoteNodeMembersQueryOutcome>> = [];
    const queriedNodeIds = new Set<string>();
    const queriedPeerIds = new Set<string>();

    // Index active greeted inbound peers by canonical peerId so we can deduplicate full-mesh links
    // and fall back cleanly when one direction is blocked by a firewall.
    const latestInboundByPeerId = new Map<string, InboundHubPeer>();
    for (const peer of inboundHubPeers.values()) {
      if (!peer.greeted || peer.ws.readyState !== WS_OPEN_STATE) continue;
      const canonicalInboundId = getInboundCanonicalPeerId(peer);
      const existing = latestInboundByPeerId.get(canonicalInboundId);
      if (!existing || peer.connectedAt >= existing.connectedAt) {
        latestInboundByPeerId.set(canonicalInboundId, peer);
      }
    }

    const storedOutboundByPeerId = new Map<string, OutboundNodeConnection>();
    for (const entry of outboundNodes.values()) {
      const canonicalPeerId = getOutboundCanonicalPeerId(entry);
      if (!storedOutboundByPeerId.has(canonicalPeerId)) {
        storedOutboundByPeerId.set(canonicalPeerId, entry);
      }
    }

    // 1. Hub -> remote Nodes over outbound `/ws/group-sync` connections.
    for (const entry of outboundNodes.values()) {
      const canonicalPeerId = getOutboundCanonicalPeerId(entry);
      if (queriedNodeIds.has(entry.node.id) || queriedPeerIds.has(canonicalPeerId)) {
        continue;
      }

      const displayName = deriveNodeDisplayName(
        entry.node.name,
        entry.node.url,
        entry.node.remoteHostname,
      );
      const outboundReady =
        entry.state === 'connected'
        && Boolean(entry.ws)
        && entry.ws!.readyState === WS_OPEN_STATE
        && entry.handshakeComplete;
      const matchingInbound = latestInboundByPeerId.get(canonicalPeerId);

      // If superseded by active inbound (higher peerId in full mesh) or outbound is down while inbound is active,
      // defer to the greeted inbound socket to avoid duplicate RPCs and false disconnected statuses.
      if (matchingInbound && (isOutboundSupersededByInbound(entry) || !outboundReady)) {
        continue;
      }

      queriedNodeIds.add(entry.node.id);
      queriedPeerIds.add(canonicalPeerId);

      if (!outboundReady || !entry.ws) {
        tasks.push(
          Promise.resolve({
            nodeId: entry.node.id,
            nodeName: displayName,
            reachable: false,
            reason: 'disconnected',
            error: entry.lastError || 'Remote node sync channel is not connected',
            members: [],
            unassignedTasks: [],
          }),
        );
        continue;
      }

      if (!entry.capabilities.has(GROUP_SYNC_CAPABILITY_MEMBERS_RPC)) {
        tasks.push(
          Promise.resolve({
            nodeId: entry.node.id,
            nodeName: displayName,
            reachable: false,
            reason: 'unsupported_version',
            error: 'Remote node does not support real-time members_rpc',
            members: [],
            unassignedTasks: [],
          }),
        );
        continue;
      }

      tasks.push(
        requestMembersOverSocket({
          ws: entry.ws,
          nodeId: entry.node.id,
          nodeName: displayName,
          includeDone,
          timeoutMs: effectiveTimeoutMs,
        }),
      );
    }

    // 2. Node -> Hub over inbound `/ws/group-sync` connections (deduplicated per canonical peerId).
    for (const [peerCanonicalId, peer] of latestInboundByPeerId.entries()) {
      if (queriedPeerIds.has(peerCanonicalId) || queriedNodeIds.has(peerCanonicalId)) continue;
      const matchedStored = storedOutboundByPeerId.get(peerCanonicalId);
      const resolvedNodeId = matchedStored?.node.id ?? peerCanonicalId;
      if (queriedNodeIds.has(resolvedNodeId)) continue;
      queriedNodeIds.add(resolvedNodeId);
      queriedPeerIds.add(peerCanonicalId);

      const peerNodeName = matchedStored
        ? deriveNodeDisplayName(matchedStored.node.name, matchedStored.node.url, matchedStored.node.remoteHostname)
        : (peer.hubNodeName || peerCanonicalId);
      if (!peer.capabilities.has(GROUP_SYNC_CAPABILITY_MEMBERS_RPC)) {
        tasks.push(
          Promise.resolve({
            nodeId: resolvedNodeId,
            nodeName: peerNodeName,
            reachable: false,
            reason: 'unsupported_version',
            error: 'Connected Hub does not support real-time members_rpc',
            members: [],
            unassignedTasks: [],
          }),
        );
        continue;
      }

      tasks.push(
        requestMembersOverSocket({
          ws: peer.ws,
          nodeId: resolvedNodeId,
          nodeName: peerNodeName,
          includeDone,
          timeoutMs: effectiveTimeoutMs,
        }),
      );
    }

    if (tasks.length === 0) return [];
    const settled = await Promise.allSettled(tasks);
    return settled.map((item) => {
      if (item.status === 'fulfilled') {
        return item.value;
      }
      return {
        nodeId: 'unknown',
        nodeName: 'unknown',
        reachable: false,
        reason: 'error' as const,
        error: item.reason instanceof Error ? item.reason.message : String(item.reason),
        members: [],
        unassignedTasks: [],
      };
    });
  };

  const getSyncStatuses = (): GroupSyncStatusSnapshot[] =>
    [...outboundNodes.values()].map((entry) => ({
      nodeId: entry.node.id,
      displayName: deriveNodeDisplayName(entry.node.name, entry.node.url, entry.node.remoteHostname),
      url: entry.node.url,
      state: entry.state,
      lastSyncedRemoteId: groupChatService.repository.getCursor(buildNodeSyncCursorId(entry.node.id)).lastMessageId,
      lastError: entry.lastError,
    }));

  // Ensure inbound Node sync connections also stream live local messages, task updates, and read cursors even if start() wasn't called yet.
  ensureMessageSubscription();
  ensureTasksUpdatedSubscription();
  ensureReadCursorSubscription();

  return {
    start,
    stop,
    reconcileNodes,
    nudgeOutboundReconnect,
    handleSyncConnection,
    queryRemoteMembers,
    getSyncStatuses,
  };
}

export type GroupChatSyncManager = ReturnType<typeof createGroupChatSyncManager>;
