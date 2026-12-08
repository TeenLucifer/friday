import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import type { WebSocket } from 'ws';

import {
  groupChatDb,
  userDb,
  userPreferencesDb,
  workbenchAgentsDb,
  type GroupChatRepository,
  type WorkbenchAgentsRepository,
} from '@/modules/database/index.js';
import {
  getDefaultGroupAssetsDir,
  ingestSyncedAttachmentsToLocalAssets,
  resolveGroupMessageAttachments,
  type GroupAttachmentSyncBlob,
} from '@/modules/group-chat/group-chat.attachments.js';
import { getLocalMachineName, LOCAL_NODE_ID, type StoredRemoteNode } from '@/modules/nodes/index.js';
import { normalizeProjectAvatar, type TasksService, type WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import {
  listAllManagedPtySnapshots,
  listManagedPtySnapshotsForTask,
  WS_OPEN_STATE,
  type ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import type {
  GroupArtifactInput,
  GroupChannelParticipant,
  GroupChannelParticipantKind,
  GroupChannelRecord,
  GroupChannelSummary,
  GroupCursorRecord,
  GroupMemberNodeFailureReason,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMemberRole,
  GroupMembersResult,
  GroupMessageAttachment,
  GroupMessageRecord,
  GroupMessageSenderType,
  GroupNotificationEvent,
  GroupUnassignedTaskRecord,
  WorkbenchTaskStatus,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/** Canonical channel ID for the main workbench group chat. */
export const MAIN_GROUP_CHANNEL_ID = 'group';

/** Default read-cursor key for the pinned coordinator (`_friday`). */
export const OWNER_READER_ID = 'owner:_friday';

/** Default read-cursor key for the local browser operator. */
export const USER_READER_ID = 'user:local';

/** Canonical participant key for the human operator. */
export const USER_PARTICIPANT_KEY = 'user:local';

/** Canonical participant key for the pinned coordinator (`_friday`). */
export const OWNER_PARTICIPANT_KEY = 'task:local:_friday';

/** Task ID of the pinned coordinator acting as group owner. */
export const OWNER_TASK_ID = '_friday';

const ACTIVE_PROJECT_TASK_STATUSES = new Set(['todo', 'in_progress', 'in_review']);
const COORDINATOR_ROLE_NAME = '总控';

/**
 * Precisely identifies whether an agent is the global coordinator.
 * - Remote nodes (`nodeId` neither `local` nor `hub`) never host the coordinator.
 * - Single source of truth: when `role` is provided, returns `true` iff `role.trim() === '总控'`.
 * - Legacy fallback when `role` is absent: matches ONLY exact built-in ID `'_friday'`
 *   (never guesses by `friday-*` prefix or display-name substring).
 */
export function isCoordinatorAgentId(
  agentId: string | null | undefined,
  options?: { role?: string | null; nodeId?: string | null },
): boolean {
  const rawNode = options?.nodeId?.trim();
  if (rawNode && rawNode !== LOCAL_NODE_ID && rawNode !== 'hub') {
    return false;
  }
  const cleanRole = options?.role?.trim();
  if (cleanRole) {
    return cleanRole === COORDINATOR_ROLE_NAME;
  }
  const cleanId = agentId?.trim() || '';
  if (!cleanId) return false;
  return cleanId === OWNER_TASK_ID;
}

/** Default display name for the pinned coordinator. */
export const OWNER_DISPLAY_NAME = '星期五';

/** Default display name for the human operator when no custom `userDisplayName` preference is set. */
export const DEFAULT_USER_DISPLAY_NAME = '我';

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

const USER_MENTION_TOKENS = new Set(['user', '用户', '老板', 'boss', 'owner-user', 'human']);
const OWNER_MENTION_TOKENS = new Set(['星期五', '_friday', 'friday', 'all', '全体', '所有人']);
const INLINE_MENTION_REGEX = /(?:^|[\s(（[【,，。:：;；])@([A-Za-z0-9_\-\u4e00-\u9fa5]+(?::[A-Za-z0-9_\-.]+)*)/g;

export type ClientVisibilityState = 'visible' | 'hidden';

export type GroupMessageOriginMeta = {
  origin: 'local' | 'upstream' | 'downstream';
  sourceNodeId?: string;
  targetNodeId?: string;
  targetSessionId?: string;
  channel?: GroupChannelRecord;
};

export type GroupChannelOriginMeta = {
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

export type RemoteAgentAvatarRecord = {
  id: string;
  name?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
};

export type RemoteNodeAgentsFetcher = (
  node: StoredRemoteNode,
  options?: { timeoutMs?: number },
) => Promise<RemoteAgentAvatarRecord[] | null>;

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
  agentsRepository?: Pick<WorkbenchAgentsRepository, 'listAgents'>;
  tasksService?: Pick<TasksService, 'readTask'> & Partial<Pick<TasksService, 'listTasksPayload' | 'updateTask'>>;
  workbenchRoot?: string;
  homeDir?: string;
  assetsDir?: string;
  getRemoteNodeById?: (nodeId: string) => StoredRemoteNode | null | undefined;
  listRemoteNodes?: () => StoredRemoteNode[];
  fetchRemoteNodeAgents?: RemoteNodeAgentsFetcher;
  remoteAvatarCacheTtlMs?: number;
  getNodeId?: () => string;
  getNodeName?: () => string;
  getUserDisplayName?: () => string | null | undefined;
  resolveRemoteNodeName?: (nodeId: string) => string | null;
  listTaskPtySnapshots?: typeof listManagedPtySnapshotsForTask;
  listAllPtySnapshots?: typeof listAllManagedPtySnapshots;
  queryRemoteMembers?: RemoteMembersQuerier;
};

/** Generates a globally unique, immutable project group channel ID (`project:<uuid>`). */
export function createGlobalProjectChannelId(): string {
  return `project:${crypto.randomUUID()}`;
}

/** Builds a legacy three-segment project group channel ID (`project:<nodeId>:<taskId>`). */
export function buildProjectChannelId(nodeId: string, taskId: string): string {
  const normalizedNode = nodeId.trim() || LOCAL_NODE_ID;
  const normalizedTask = taskId.trim();
  if (!normalizedTask) {
    throw new AppError('Project taskId is required to build a project group channel', {
      code: 'INVALID_PROJECT_CHANNEL',
      statusCode: 400,
    });
  }
  return `project:${normalizedNode}:${normalizedTask}`;
}

/** Returns true when a channel ID belongs to a project-scoped group chat (`project:<uuid>` or legacy `project:<nodeId>:<taskId>`). */
export function isProjectGroupChannelId(channelId: string | null | undefined): boolean {
  return typeof channelId === 'string' && channelId.trim().startsWith('project:');
}

/** Parses a legacy three-segment project group channel ID (`project:<nodeId>:<taskId>`). Returns `null` for global `project:<uuid>` IDs. */
export function parseProjectChannelId(
  channelId: string | null | undefined,
): { nodeId: string; taskId: string } | null {
  if (typeof channelId !== 'string') return null;
  const trimmed = channelId.trim();
  if (!trimmed.startsWith('project:')) return null;
  const rest = trimmed.slice('project:'.length);
  const sepIndex = rest.indexOf(':');
  if (sepIndex <= 0 || sepIndex >= rest.length - 1) return null;
  const nodeId = rest.slice(0, sepIndex).trim();
  const taskId = rest.slice(sepIndex + 1).trim();
  if (!nodeId || !taskId) return null;
  return { nodeId, taskId };
}

/**
 * Resolves a project group channel's owning `(projectNodeId, projectId)` metadata.
 * Prefers explicit `channel.projectNodeId` / `channel.projectId` (for immutable `project:<uuid>` channels)
 * and falls back to parsing legacy three-segment `project:<nodeId>:<taskId>` IDs.
 */
export function resolveProjectChannelRef(
  channel: Pick<GroupChannelRecord, 'id' | 'projectNodeId' | 'projectId'> | null | undefined,
): { projectNodeId: string; projectId: string } | null {
  if (!channel) return null;
  const explicitProjectId = channel.projectId?.trim() || '';
  const explicitNodeId = channel.projectNodeId?.trim() || '';
  if (explicitProjectId) {
    return {
      projectNodeId: explicitNodeId || LOCAL_NODE_ID,
      projectId: explicitProjectId,
    };
  }
  const legacy = parseProjectChannelId(channel.id);
  if (legacy) {
    return {
      projectNodeId: legacy.nodeId,
      projectId: legacy.taskId,
    };
  }
  return null;
}

/** Builds the canonical participant key for a task (`task:<nodeId>:<taskId>`). */
export function buildTaskParticipantKey(nodeId: string, taskId: string): string {
  const normalizedNode = nodeId.trim() || LOCAL_NODE_ID;
  const normalizedTask = taskId.trim();
  return `task:${normalizedNode}:${normalizedTask}`;
}

/** Builds the canonical participant key for a sessionless agent (`agent:<nodeId>:<agentId>`). */
export function buildAgentParticipantKey(nodeId: string, agentId: string): string {
  const normalizedNode = nodeId.trim() || LOCAL_NODE_ID;
  const normalizedAgent = agentId.trim();
  return `agent:${normalizedNode}:${normalizedAgent}`;
}

/** Builds the canonical participant key for a specific session (`session:<nodeId>:<taskId>:<sessionId>`). */
export function buildSessionParticipantKey(nodeId: string, taskId: string, sessionId: string): string {
  const normalizedNode = nodeId.trim() || LOCAL_NODE_ID;
  const normalizedTask = taskId.trim();
  const normalizedSession = sessionId.trim();
  return `session:${normalizedNode}:${normalizedTask}:${normalizedSession}`;
}

/** Parses a canonical participant key (`user:local`, `task:<nodeId>:<taskId>`, `agent:<nodeId>:<agentId>`, or `session:<nodeId>:<taskId>:<sessionId>`). */
export function parseParticipantKey(
  rawKey: string,
  options?: { resolveAgentRole?: (nodeId: string, agentId: string) => string | null | undefined },
): {
  kind: GroupChannelParticipantKind;
  nodeId: string;
  taskId: string | null;
  sessionId: string | null;
  agentId?: string | null;
} | null {
  const key = rawKey.trim();
  if (key === USER_PARTICIPANT_KEY) {
    return { kind: 'user', nodeId: LOCAL_NODE_ID, taskId: null, sessionId: null };
  }
  if (key.startsWith('session:')) {
    const rest = key.slice('session:'.length);
    const firstColon = rest.indexOf(':');
    if (firstColon <= 0) return null;
    const secondColon = rest.indexOf(':', firstColon + 1);
    if (secondColon <= firstColon + 1 || secondColon === rest.length - 1) return null;
    const nodeId = rest.slice(0, firstColon).trim();
    const taskId = rest.slice(firstColon + 1, secondColon).trim();
    const sessionId = rest.slice(secondColon + 1).trim();
    if (!nodeId || !taskId || !sessionId) return null;
    return { kind: 'session', nodeId, taskId, sessionId };
  }
  if (key.startsWith('agent:')) {
    const rest = key.slice('agent:'.length);
    const splitIdx = rest.indexOf(':');
    if (splitIdx <= 0 || splitIdx === rest.length - 1) return null;
    const nodeId = rest.slice(0, splitIdx).trim();
    const agentId = rest.slice(splitIdx + 1).trim();
    if (!nodeId || !agentId) return null;
    const resolvedRole = options?.resolveAgentRole?.(nodeId, agentId);
    const kind: GroupChannelParticipantKind =
      isCoordinatorAgentId(agentId, { role: resolvedRole, nodeId })
        ? 'owner'
        : 'task';
    return { kind, nodeId, taskId: agentId, sessionId: null, agentId };
  }
  if (!key.startsWith('task:')) return null;
  const rest = key.slice('task:'.length);
  const splitIdx = rest.indexOf(':');
  if (splitIdx <= 0 || splitIdx === rest.length - 1) return null;
  const nodeId = rest.slice(0, splitIdx).trim();
  const taskId = rest.slice(splitIdx + 1).trim();
  if (!nodeId || !taskId) return null;
  const kind: GroupChannelParticipantKind =
    taskId === OWNER_TASK_ID && (nodeId === LOCAL_NODE_ID || nodeId === 'hub')
      ? 'owner'
      : 'task';
  return { kind, nodeId, taskId, sessionId: null };
}

function compareCodePoints(x: string, y: string): number {
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Builds a symmetric canonical DM channel ID (`dm:<sortedKeyA>__<sortedKeyB>`) using locale-independent code-point ordering. */
export function buildDmChannelId(keyA: string, keyB: string): string {
  const a = keyA.trim();
  const b = keyB.trim();
  if (!a || !b) {
    throw new AppError('Both DM participant keys are required', {
      code: 'INVALID_DM_PARTICIPANTS',
      statusCode: 400,
    });
  }
  if (a === b) {
    throw new AppError('Cannot start a DM channel with yourself', {
      code: 'SELF_DM_NOT_ALLOWED',
      statusCode: 400,
    });
  }
  const [first, second] = [a, b].sort(compareCodePoints);
  return `dm:${first}__${second}`;
}

/** Builds the reverse-ordered DM channel ID for backward-compatible lookup of legacy locale-sorted DM channels. */
function buildAlternateDmChannelId(keyA: string, keyB: string): string {
  const a = keyA.trim();
  const b = keyB.trim();
  const [first, second] = [a, b].sort(compareCodePoints);
  return `dm:${second}__${first}`;
}

/** Parses participant keys embedded inside a canonical DM channel ID (`dm:<keyA>__<keyB>`). */
export function parseDmChannelId(channelId: string): [string, string] | null {
  if (!channelId.startsWith('dm:')) return null;
  const body = channelId.slice(3);
  const sepIdx = body.indexOf('__');
  if (sepIdx <= 0 || sepIdx + 2 >= body.length) return null;
  const first = body.slice(0, sepIdx).trim();
  const second = body.slice(sepIdx + 2).trim();
  if (!first || !second || first === second) return null;
  return [first, second];
}

/** Extracts `{ nodeId, taskId, sessionId? }` from a `list_group_members` `memberId` (`<nodeId>:<taskId>:<sessionId>`). */
export function parseGroupMemberIdTarget(
  memberId: string,
): { nodeId: string; taskId: string; sessionId?: string } | null {
  const trimmed = memberId.trim();
  if (!trimmed) return null;
  const firstColon = trimmed.indexOf(':');
  if (firstColon <= 0) return null;
  const secondColon = trimmed.indexOf(':', firstColon + 1);
  const nodeId = trimmed.slice(0, firstColon).trim();
  const taskId = (secondColon > firstColon ? trimmed.slice(firstColon + 1, secondColon) : trimmed.slice(firstColon + 1)).trim();
  if (!nodeId || !taskId) return null;
  const tail = secondColon > firstColon ? trimmed.slice(secondColon + 1).trim() : '';
  const sessionId = tail && tail !== 'unassigned' && !tail.startsWith('pty:') ? tail : undefined;
  return { nodeId, taskId, ...(sessionId ? { sessionId } : {}) };
}

/** Builds the canonical member ID for a session (`<nodeId>:<taskId>:<sessionId>`) or live unbound PTY. */
export function buildGroupMemberId(options: {
  nodeId: string;
  taskId: string;
  sessionId?: string | null;
  ptyKey?: string | null;
}): string {
  const nodeId = options.nodeId.trim() || LOCAL_NODE_ID;
  const taskId = options.taskId.trim();
  const sessionId = options.sessionId?.trim();
  if (sessionId) {
    return `${nodeId}:${taskId}:${sessionId}`;
  }
  const ptyKey = options.ptyKey?.trim();
  if (ptyKey) {
    return `${nodeId}:${taskId}:pty:${ptyKey}`;
  }
  return `${nodeId}:${taskId}:unassigned`;
}

/** Builds the canonical @mention handle for a task/owner without colons so inline mention parsing stays clean. */
export function buildGroupMentionHandle(taskId: string): string {
  const normalized = taskId.trim();
  if (normalized === OWNER_TASK_ID) {
    return `@${OWNER_DISPLAY_NAME}`;
  }
  return `@${normalized}`;
}

/**
 * Strips Markdown fenced code blocks (``` / ~~~) and inline code spans (`...`, ``...``)
 * so example `@name` text inside code formatting never triggers real mention extraction or wakeups.
 */
export function stripMarkdownCodeForMentions(text: string | null | undefined): string {
  if (!text) return '';
  if (!text.includes('`') && !text.includes('~')) return text;

  const out: string[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    // 1. Fenced code block starting on a line (` ``` ` or `~~~`, >= 3 repeated fence chars).
    const atLineStart = i === 0 || text[i - 1] === '\n';
    if (atLineStart) {
      let linePrefixEnd = i;
      while (
        linePrefixEnd < len
        && (text[linePrefixEnd] === ' ' || text[linePrefixEnd] === '\t' || text[linePrefixEnd] === '>')
      ) {
        linePrefixEnd += 1;
      }
      const ch = text[linePrefixEnd];
      if (ch === '`' || ch === '~') {
        let fenceEnd = linePrefixEnd;
        while (fenceEnd < len && text[fenceEnd] === ch) {
          fenceEnd += 1;
        }
        const fenceLen = fenceEnd - linePrefixEnd;
        let lineEnd = text.indexOf('\n', fenceEnd);
        if (lineEnd === -1) lineEnd = len;
        const infoString = text.slice(fenceEnd, lineEnd);
        const isFencedBlock = fenceLen >= 3 && (ch === '~' || !infoString.includes('`'));
        if (isFencedBlock) {
          let cursor = lineEnd < len ? lineEnd + 1 : len;
          while (cursor < len) {
            let nextLineEnd = text.indexOf('\n', cursor);
            if (nextLineEnd === -1) nextLineEnd = len;
            let p = cursor;
            while (p < nextLineEnd && (text[p] === ' ' || text[p] === '\t' || text[p] === '>')) {
              p += 1;
            }
            let closeEnd = p;
            while (closeEnd < nextLineEnd && text[closeEnd] === ch) {
              closeEnd += 1;
            }
            const trailing = text.slice(closeEnd, nextLineEnd).trim();
            cursor = nextLineEnd < len ? nextLineEnd + 1 : len;
            if (closeEnd - p >= fenceLen && trailing === '') {
              break;
            }
          }
          out.push('\n');
          i = cursor;
          continue;
        }
      }
    }

    // 2. Inline code span (`...`, ``...``, ```...```, etc.) matching exact closing backtick run length.
    if (text[i] === '`') {
      let tickEnd = i;
      while (tickEnd < len && text[tickEnd] === '`') {
        tickEnd += 1;
      }
      const tickCount = tickEnd - i;
      let search = tickEnd;
      let closedAt = -1;
      while (search < len) {
        const nextTick = text.indexOf('`', search);
        if (nextTick === -1) break;
        let runEnd = nextTick;
        while (runEnd < len && text[runEnd] === '`') {
          runEnd += 1;
        }
        if (runEnd - nextTick === tickCount) {
          closedAt = runEnd;
          break;
        }
        search = runEnd;
      }
      if (closedAt !== -1) {
        out.push(' ');
        i = closedAt;
        continue;
      }
      out.push(text.slice(i, tickEnd));
      i = tickEnd;
      continue;
    }

    out.push(text[i]);
    i += 1;
  }

  return out.join('');
}

/** Extracts normalized `@target` mention tokens from freeform text, ignoring Markdown code blocks and inline code. */
export function extractInlineMentions(text: string | null | undefined): string[] {
  const sanitized = stripMarkdownCodeForMentions(text);
  if (!sanitized) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  INLINE_MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null = INLINE_MENTION_REGEX.exec(sanitized);
  while (match) {
    const token = match[1]?.trim();
    if (token) {
      const key = token.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        results.push(token);
      }
    }
    match = INLINE_MENTION_REGEX.exec(sanitized);
  }
  return results;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MENTION_WORD_BOUNDARY_AFTER = /[A-Za-z0-9_\-\u4e00-\u9fff]/;
const MENTION_PRECEDING_WORD_CHAR = /[A-Za-z0-9._-]/;

/**
 * Matches `@<member name>` occurrences outside Markdown code blocks using longest-member-name-first
 * precedence so multi-word or numbered member names (e.g. `@工程 1 号`, `@Alice Smith`, `@星期五 · high`)
 * always win over shorter prefixes (`@工程`, `@Alice`, `@星期五`) without locale-specific regex hacks.
 *
 * Returns the lowercase set of matched candidate names.
 */
export function matchLongestFullNameMentions(
  rawContent: string | null | undefined,
  candidateNames: ReadonlyArray<string | null | undefined>,
): Set<string> {
  const matched = new Set<string>();
  if (!rawContent) return matched;
  const sanitized = stripMarkdownCodeForMentions(rawContent);
  if (!sanitized || !sanitized.includes('@')) return matched;

  const normalizedCandidates: Array<{ lower: string; length: number }> = [];
  const seen = new Set<string>();
  for (const rawName of candidateNames) {
    const clean = rawName?.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    normalizedCandidates.push({ lower, length: lower.length });
  }
  if (normalizedCandidates.length === 0) return matched;
  normalizedCandidates.sort((a, b) => b.length - a.length);

  const sanitizedLower = sanitized.toLowerCase();
  let cursor = 0;
  while (cursor < sanitizedLower.length) {
    const atIndex = sanitizedLower.indexOf('@', cursor);
    if (atIndex === -1) break;
    if (atIndex > 0 && MENTION_PRECEDING_WORD_CHAR.test(sanitizedLower[atIndex - 1])) {
      cursor = atIndex + 1;
      continue;
    }

    const start = atIndex + 1;
    let matchedLen = 0;
    for (const candidate of normalizedCandidates) {
      if (!sanitizedLower.startsWith(candidate.lower, start)) continue;
      const end = start + candidate.length;
      if (end < sanitizedLower.length && MENTION_WORD_BOUNDARY_AFTER.test(sanitizedLower[end])) {
        continue;
      }
      matched.add(candidate.lower);
      matchedLen = candidate.length;
      break;
    }
    cursor = start + (matchedLen > 0 ? matchedLen : 0);
  }

  return matched;
}

/**
 * Checks whether `rawContent` explicitly `@mentions` `candidateName` outside Markdown code blocks
 * and inline backticks, with both ASCII & CJK word-boundary guards.
 *
 * When `knownMemberNames` is supplied, resolves overlapping names via longest-member-name-first
 * matching (preferred). When omitted (single-name check without a roster), guards against
 * trailing numbered-member suffixes so `@工程` does not falsely match `@工程 1 号`.
 */
export function contentMentionsFullName(
  rawContent: string | null | undefined,
  candidateName?: string | null,
  knownMemberNames?: ReadonlyArray<string | null | undefined>,
): boolean {
  const cleanName = candidateName?.trim();
  if (!cleanName || !rawContent) return false;
  if (knownMemberNames && knownMemberNames.length > 0) {
    const matched = matchLongestFullNameMentions(rawContent, [cleanName, ...knownMemberNames]);
    return matched.has(cleanName.toLowerCase());
  }
  const sanitized = stripMarkdownCodeForMentions(rawContent);
  if (!sanitized || !sanitized.includes('@')) return false;
  const escaped = escapeRegExp(cleanName);
  const trailingGuard = '(?![A-Za-z0-9_\\-\\u4e00-\\u9fff])(?!\\s+\\d+\\s*号)';
  const pattern = new RegExp(`(?:^|(?<![A-Za-z0-9._-]))@${escaped}${trailingGuard}`, 'i');
  return pattern.test(sanitized);
}

function normalizeMentionToken(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

function mergeMentions(explicit: string[] | undefined, ...texts: Array<string | null | undefined>): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  const append = (value: string) => {
    const cleaned = value.trim().replace(/^@+/, '');
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(cleaned);
  };

  if (Array.isArray(explicit)) {
    for (const item of explicit) {
      if (typeof item === 'string') append(item);
    }
  }
  for (const text of texts) {
    for (const found of extractInlineMentions(text)) {
      append(found);
    }
  }
  return merged;
}

/** Returns true when a message explicitly mentions the human operator (`@user`, `@用户`, or custom display name). */
export function messageMentionsUser(
  message: Pick<GroupMessageRecord, 'mentions' | 'content' | 'conclusion'>,
  extraUserAliases?: ReadonlyArray<string | null | undefined>,
): boolean {
  const extraTokens = new Set<string>();
  if (extraUserAliases) {
    for (const alias of extraUserAliases) {
      const normalized = normalizeMentionToken(alias ?? '');
      if (normalized) extraTokens.add(normalized);
    }
  }
  const matchesUserToken = (raw: string): boolean => {
    const normalized = normalizeMentionToken(raw);
    if (!normalized) return false;
    return USER_MENTION_TOKENS.has(normalized) || extraTokens.has(normalized);
  };
  for (const mention of message.mentions) {
    if (matchesUserToken(mention)) {
      return true;
    }
  }
  for (const inline of [
    ...extractInlineMentions(message.content),
    ...extractInlineMentions(message.conclusion),
  ]) {
    if (matchesUserToken(inline)) {
      return true;
    }
  }
  return false;
}

const OWNER_SESSION_TIER_SUFFIXES = new Set(['high', 'medium', 'fast']);

export function isOwnerMentionToken(raw: string): boolean {
  const normalized = normalizeMentionToken(raw);
  if (!normalized) return false;
  if (OWNER_MENTION_TOKENS.has(normalized)) return true;
  if (normalized.startsWith('星期五-') || normalized.startsWith('星期五·') || normalized.startsWith('星期五 · ')) {
    const suffix = normalized.replace(/^星期五\s*[·-]\s*/, '').trim();
    return suffix.length > 0;
  }
  if (normalized.startsWith('friday-') || normalized.startsWith('_friday-')) {
    const suffix = normalized.replace(/^_?friday-/, '').trim();
    return OWNER_SESSION_TIER_SUFFIXES.has(suffix);
  }
  if (normalized.startsWith('agent:')) {
    const parsed = parseParticipantKey(normalized);
    return Boolean(
      parsed
      && parsed.agentId
      && (parsed.nodeId === LOCAL_NODE_ID || parsed.nodeId === 'hub')
      && (parsed.agentId === OWNER_TASK_ID || parsed.taskId === OWNER_TASK_ID),
    );
  }
  if (normalized.startsWith('session:') || normalized.startsWith('task:')) {
    const parsed = parseParticipantKey(normalized);
    return Boolean(
      parsed
      && parsed.taskId === OWNER_TASK_ID
      && (parsed.nodeId === LOCAL_NODE_ID || parsed.nodeId === 'hub'),
    );
  }
  if (normalized.includes(':')) {
    const parsed = parseGroupMemberIdTarget(normalized);
    if (parsed && parsed.taskId === OWNER_TASK_ID && (parsed.nodeId === LOCAL_NODE_ID || parsed.nodeId === 'hub')) {
      return true;
    }
  }
  return false;
}

/** Returns true when a user message explicitly mentions the group owner (`@星期五`, `@_friday`, `@星期五-high`, or `local:_friday:<sid>`). */
export function messageMentionsOwner(message: Pick<GroupMessageRecord, 'mentions' | 'content' | 'conclusion'>): boolean {
  for (const mention of message.mentions) {
    if (isOwnerMentionToken(mention)) {
      return true;
    }
  }
  for (const inline of [
    ...extractInlineMentions(message.content),
    ...extractInlineMentions(message.conclusion),
  ]) {
    if (isOwnerMentionToken(inline)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates strict anti-disturbance notification routing for a newly persisted message.
 *
 * Agent-to-agent DMs and ordinary main-group messages stay silent by default.
 * User notifications fire ONLY when:
 * 1. The owner (`_friday`) mentions `@user` / `@用户` or sets `needsUserAttention: true`;
 * 2. A member explicitly sets `needsUserAttention: true` or mentions `@user` / `@用户`; or
 * 3. A system crash fallback flags `needsUserAttention: true`.
 */
export function evaluateUserNotificationReason(
  message: GroupMessageRecord,
  options?: { userDisplayName?: string | null },
): GroupNotificationEvent['reason'] | null {
  if (message.senderType === 'user') {
    return null;
  }

  const mentionsHuman = messageMentionsUser(
    message,
    options?.userDisplayName ? [options.userDisplayName] : undefined,
  );

  if (message.senderType === 'owner') {
    if (mentionsHuman) return 'owner_mention';
    if (message.needsUserAttention) return 'needs_attention';
    return null;
  }

  if (message.senderType === 'system') {
    if (message.needsUserAttention) return 'member_error';
    return null;
  }

  if (message.needsUserAttention || mentionsHuman) {
    return 'needs_attention';
  }
  return null;
}

/** Formats the display name of a specific `_friday` session (e.g. `星期五 · high`), falling back to `星期五`. */
export function formatOwnerSessionDisplayName(sessionLabel?: string | null): string {
  const clean = sessionLabel?.trim() || '';
  if (!clean || clean === OWNER_DISPLAY_NAME) {
    return OWNER_DISPLAY_NAME;
  }
  if (clean.startsWith(`${OWNER_DISPLAY_NAME} · `)) {
    return clean;
  }
  if (clean.startsWith(`${OWNER_DISPLAY_NAME}-`)) {
    const suffix = clean.slice(OWNER_DISPLAY_NAME.length + 1).trim();
    return suffix ? `${OWNER_DISPLAY_NAME} · ${suffix}` : OWNER_DISPLAY_NAME;
  }
  return `${OWNER_DISPLAY_NAME} · ${clean}`;
}

function buildNotificationCopy(message: GroupMessageRecord): { title: string; body: string } {
  const scopeLabel = message.taskTitle || message.taskId || message.senderName;
  const ownerLabel = message.senderName?.trim() || OWNER_DISPLAY_NAME;
  const isProjectGroup = isProjectGroupChannelId(message.channelId);
  const isDm = message.channelId !== MAIN_GROUP_CHANNEL_ID && !isProjectGroup;
  const title = message.senderType === 'owner'
    ? (isDm ? `${ownerLabel} · 私聊提醒` : isProjectGroup ? `${ownerLabel} · 项目群提醒` : `${ownerLabel} · 工作群提醒`)
    : message.senderType === 'system'
      ? `异常提醒 · ${scopeLabel}`
      : (isDm ? `私聊提醒 · ${scopeLabel}` : isProjectGroup ? `项目群提醒 · ${scopeLabel}` : `需要关注 · ${scopeLabel}`);

  const rawBody = message.content.trim()
    || message.conclusion?.trim()
    || message.background?.trim()
    || '工作群有需要您关注的新进展';
  const compact = rawBody.replace(/\s+/g, ' ');
  const body = compact.length > 160 ? `${compact.slice(0, 157)}...` : compact;
  return { title, body };
}

function formatDmChannelTitle(participants: GroupChannelParticipant[]): string {
  const ordered = [...participants].sort((a, b) => {
    const rank = (participant: GroupChannelParticipant) => {
      if (participant.kind === 'user') return 0;
      if (participant.kind === 'owner' || participant.taskId === OWNER_TASK_ID) return 1;
      return 2;
    };
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return a.key.localeCompare(b.key);
  });
  return ordered.map((p) => p.label).join(' ↔ ');
}

/**
 * Creates the core multi-channel chat domain service used by MCP tools, REST routes,
 * `/ws/group`, `/ws/group-sync`, and the coordinator.
 */
const DEFAULT_REMOTE_AVATAR_CACHE_TTL_MS = 15_000;
const DEFAULT_REMOTE_AGENTS_FETCH_TIMEOUT_MS = 2_000;

function normalizeValidPokemonId(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1025
    ? value
    : null;
}

function fetchRemoteNodeAgentsOverHttp(
  node: StoredRemoteNode,
  options?: { timeoutMs?: number },
): Promise<RemoteAgentAvatarRecord[] | null> {
  const timeoutMs = Math.max(200, options?.timeoutMs ?? DEFAULT_REMOTE_AGENTS_FETCH_TIMEOUT_MS);
  return new Promise((resolve) => {
    let targetUrl: URL;
    try {
      const parsedBase = new URL(node.url);
      const basePath = parsedBase.pathname.replace(/\/+$/, '');
      targetUrl = new URL(`${parsedBase.origin}${basePath}/api/agents?scope=local&includeArchived=true`);
    } catch {
      resolve(null);
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.request(
      targetUrl,
      {
        method: 'GET',
        headers: {
          'X-Node-Token': node.token,
          Accept: 'application/json',
        },
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: !node.insecureTls } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if ((res.statusCode ?? 500) !== 200) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              agents?: Array<{
                id?: unknown;
                name?: unknown;
                sessionId?: unknown;
                avatarPokemonId?: unknown;
              }>;
            };
            const rawList = Array.isArray(parsed.agents) ? parsed.agents : [];
            const records: RemoteAgentAvatarRecord[] = [];
            for (const item of rawList) {
              const id = typeof item?.id === 'string' ? item.id.trim() : '';
              if (!id) continue;
              records.push({
                id,
                name: typeof item.name === 'string' && item.name.trim()
                  ? item.name.trim()
                  : null,
                sessionId: typeof item.sessionId === 'string' && item.sessionId.trim()
                  ? item.sessionId.trim()
                  : null,
                avatarPokemonId: normalizeValidPokemonId(item.avatarPokemonId),
              });
            }
            resolve(records);
          } catch {
            resolve(null);
          }
        });
        res.on('error', () => resolve(null));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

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
  const listRemoteNodes = dependencies.listRemoteNodes;
  const fetchRemoteNodeAgents = dependencies.fetchRemoteNodeAgents ?? fetchRemoteNodeAgentsOverHttp;
  const remoteAvatarCacheTtlMs = dependencies.remoteAvatarCacheTtlMs ?? DEFAULT_REMOTE_AVATAR_CACHE_TTL_MS;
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
  let remoteMembersQuerier: RemoteMembersQuerier | null = dependencies.queryRemoteMembers ?? null;
  // When running as a paired remote Node, Hub shares this Node's assigned ID in `hello`
  // so cross-node DM channels use the exact same canonical participant keys as Hub.
  let assignedNodeIdOnHub: string | null = null;
  // Per-remote-node cached `workbench_agents` avatar records populated via remote `/api/agents` & `listMembers`.
  const remoteAgentAvatarCache = new Map<string, { fetchedAt: number; records: RemoteAgentAvatarRecord[] }>();
  let inFlightRemoteAvatarRefresh: Promise<void> | null = null;

  const getAssetsDir = (): string => assetsDir;

  const wsClients = new Map<GroupWebSocketLike, ClientVisibilityState>();
  const desktopNotificationListeners = new Set<(notification: GroupNotificationEvent) => void>();
  const messageCreatedListeners = new Set<
    (message: GroupMessageRecord, meta: GroupMessageOriginMeta) => void
  >();
  const channelUpsertedListeners = new Set<
    (channel: GroupChannelRecord, meta: GroupChannelOriginMeta) => void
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
    if (!tasksService) {
      const status = channel.projectStatus ?? null;
      return {
        channel,
        isActive: status !== 'done' && status !== 'archived',
      };
    }
    try {
      const task = await tasksService.readTask(ref.projectId);
      if (!task) return { channel, isActive: false };
      return {
        channel: { ...channel, projectStatus: task.status },
        isActive: ACTIVE_PROJECT_TASK_STATUSES.has(task.status),
      };
    } catch {
      return { channel, isActive: false };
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
    assignedNodeIdOnHub = nodeId?.trim() || null;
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

  type AgentMetaEntry = {
    id: string;
    name: string | null;
    role: string | null;
    sessionId: string | null;
    avatarPokemonId: number | null;
  };

  type AgentAvatarLookup = {
    byNodeAgentId: Map<string, AgentMetaEntry>;
    byNodeSessionId: Map<string, AgentMetaEntry>;
    byNodeTaskId: Map<string, AgentMetaEntry>;
  };

  const normalizeAvatarLookupNodeId = (rawNodeId?: string | null): string => {
    const trimmed = rawNodeId?.trim() || '';
    const localNodeId = getNodeId();
    if (!trimmed || trimmed === LOCAL_NODE_ID || trimmed === 'hub' || trimmed === localNodeId) {
      return LOCAL_NODE_ID;
    }
    return trimmed;
  };

  const upsertRemoteAgentAvatarCacheRecord = (
    nodeId: string,
    record: RemoteAgentAvatarRecord,
  ): void => {
    const canonicalNodeId = normalizeAvatarLookupNodeId(nodeId);
    if (canonicalNodeId === LOCAL_NODE_ID) return;
    const cleanId = record.id.trim();
    if (!cleanId) return;
    const cleanName = record.name?.trim() || null;
    const cleanSessionId = record.sessionId?.trim() || null;
    const existing = remoteAgentAvatarCache.get(canonicalNodeId);
    const records = existing ? [...existing.records] : [];
    const idx = records.findIndex(
      (item) =>
        item.id === cleanId
        || (cleanSessionId && item.sessionId?.trim().toLowerCase() === cleanSessionId.toLowerCase()),
    );
    const nextRecord: RemoteAgentAvatarRecord = {
      id: cleanId,
      name: cleanName ?? (idx >= 0 ? records[idx]?.name ?? null : null),
      sessionId: cleanSessionId ?? (idx >= 0 ? records[idx]?.sessionId ?? null : null),
      avatarPokemonId: record.avatarPokemonId ?? null,
    };
    if (idx >= 0) {
      records[idx] = nextRecord;
    } else {
      records.push(nextRecord);
    }
    remoteAgentAvatarCache.set(canonicalNodeId, {
      fetchedAt: existing?.fetchedAt ?? Date.now(),
      records,
    });
  };

  const recordRemoteMembersIntoAvatarCache = (
    nodeId: string,
    remoteMembers: readonly GroupMemberRecord[],
  ): void => {
    const canonicalNodeId = normalizeAvatarLookupNodeId(nodeId);
    if (canonicalNodeId === LOCAL_NODE_ID) return;
    for (const member of remoteMembers) {
      const avatarId = normalizeValidPokemonId(
        (member as GroupMemberRecord & { avatarPokemonId?: number | null }).avatarPokemonId,
      );
      if (avatarId === null) continue;
      const taskId = member.taskId?.trim();
      if (!taskId) continue;
      upsertRemoteAgentAvatarCacheRecord(canonicalNodeId, {
        id: taskId,
        sessionId: member.sessionId?.trim() || null,
        avatarPokemonId: avatarId,
      });
    }
  };

  const refreshRemoteAgentAvatars = async (
    options?: { force?: boolean; timeoutMs?: number },
  ): Promise<void> => {
    if (!listRemoteNodes) return;
    const remoteNodes = listRemoteNodes().filter((node) => node.id && node.id !== LOCAL_NODE_ID);
    if (remoteNodes.length === 0) return;

    const now = Date.now();
    const force = Boolean(options?.force);
    const nodesToRefresh = remoteNodes.filter((node) => {
      if (force) return true;
      const cached = remoteAgentAvatarCache.get(node.id);
      return !cached || now - cached.fetchedAt >= remoteAvatarCacheTtlMs;
    });
    if (nodesToRefresh.length === 0) return;

    if (inFlightRemoteAvatarRefresh && !force) {
      await inFlightRemoteAvatarRefresh;
      return;
    }

    const run = (async () => {
      await Promise.allSettled(
        nodesToRefresh.map(async (node) => {
          const fetched = await fetchRemoteNodeAgents(node, { timeoutMs: options?.timeoutMs });
          const fetchedAt = Date.now();
          if (fetched !== null) {
            remoteAgentAvatarCache.set(node.id, { fetchedAt, records: fetched });
          } else {
            // Preserve previously known avatars on transient offline failure while avoiding tight retry loops.
            const previous = remoteAgentAvatarCache.get(node.id);
            remoteAgentAvatarCache.set(node.id, {
              fetchedAt,
              records: previous?.records ?? [],
            });
          }
        }),
      );
    })();

    inFlightRemoteAvatarRefresh = run;
    try {
      await run;
    } finally {
      if (inFlightRemoteAvatarRefresh === run) {
        inFlightRemoteAvatarRefresh = null;
      }
    }
  };

  const indexAgentRecordsIntoLookup = (
    nodeId: string,
    records: ReadonlyArray<{
      id: string;
      name?: string | null;
      role?: string | null;
      sessionId?: string | null;
      avatarPokemonId?: number | null;
    }>,
    lookup: AgentAvatarLookup,
  ): void => {
    const canonicalNodeId = normalizeAvatarLookupNodeId(nodeId);
    for (const agent of records) {
      const cleanId = agent.id?.trim();
      if (!cleanId) continue;
      const cleanSessionRaw = agent.sessionId?.trim() || null;
      const cleanRole = agent.role?.trim() || null;
      const entry: AgentMetaEntry = {
        id: cleanId,
        name: agent.name?.trim() || null,
        role: cleanRole,
        sessionId: cleanSessionRaw,
        avatarPokemonId: normalizeValidPokemonId(agent.avatarPokemonId),
      };
      lookup.byNodeAgentId.set(`${canonicalNodeId}:${cleanId}`, entry);
      const cleanSessionLower = cleanSessionRaw?.toLowerCase();
      if (cleanSessionLower) {
        lookup.byNodeSessionId.set(`${canonicalNodeId}:${cleanSessionLower}`, entry);
      }
      const taskKey = `${canonicalNodeId}:${cleanId}`;
      if (!lookup.byNodeTaskId.has(taskKey)) {
        lookup.byNodeTaskId.set(taskKey, entry);
      }
      if (
        canonicalNodeId === LOCAL_NODE_ID
        && isCoordinatorAgentId(cleanId, { role: cleanRole, nodeId: canonicalNodeId })
        && !lookup.byNodeTaskId.has(`${LOCAL_NODE_ID}:${OWNER_TASK_ID}`)
      ) {
        lookup.byNodeTaskId.set(`${LOCAL_NODE_ID}:${OWNER_TASK_ID}`, entry);
      }
    }
  };

  const buildAgentAvatarLookup = (): AgentAvatarLookup => {
    const lookup: AgentAvatarLookup = {
      byNodeAgentId: new Map<string, AgentMetaEntry>(),
      byNodeSessionId: new Map<string, AgentMetaEntry>(),
      byNodeTaskId: new Map<string, AgentMetaEntry>(),
    };
    try {
      const agents = agentsRepository.listAgents({ includeArchived: true });
      indexAgentRecordsIntoLookup(LOCAL_NODE_ID, agents, lookup);
    } catch {
      // Isolated group-chat unit tests may not initialize `workbench_agents`.
    }
    for (const [remoteNodeId, entry] of remoteAgentAvatarCache.entries()) {
      indexAgentRecordsIntoLookup(remoteNodeId, entry.records, lookup);
    }
    return lookup;
  };

  const resolveAgentMeta = (
    target: {
      nodeId?: string | null;
      agentId?: string | null;
      sessionId?: string | null;
      taskId?: string | null;
    },
    lookup: AgentAvatarLookup,
  ): AgentMetaEntry | undefined => {
    const canonicalNodeId = normalizeAvatarLookupNodeId(target.nodeId);
    const agentId = target.agentId?.trim();
    if (agentId) {
      const entry = lookup.byNodeAgentId.get(`${canonicalNodeId}:${agentId}`);
      if (entry) return entry;
    }
    const sessionId = target.sessionId?.trim().toLowerCase();
    if (sessionId) {
      const entry = lookup.byNodeSessionId.get(`${canonicalNodeId}:${sessionId}`);
      if (entry) return entry;
    }
    if (!agentId) {
      const taskId = target.taskId?.trim();
      if (taskId) {
        const entry = lookup.byNodeTaskId.get(`${canonicalNodeId}:${taskId}`);
        if (entry) return entry;
      }
    }
    return undefined;
  };

  const resolveAgentAvatarPokemonId = (
    target: {
      nodeId?: string | null;
      agentId?: string | null;
      sessionId?: string | null;
      taskId?: string | null;
    },
    lookup: AgentAvatarLookup,
  ): number | null | undefined => {
    const entry = resolveAgentMeta(target, lookup);
    return entry ? entry.avatarPokemonId : undefined;
  };

  const hydrateChannelParticipantAvatars = (
    channel: GroupChannelSummary,
    lookup: AgentAvatarLookup,
  ): GroupChannelSummary => {
    let changed = false;
    const userDisplayName = resolveUserDisplayName();
    const participants = channel.participants.map((participant) => {
      if (participant.kind === 'user') {
        if (participant.label === userDisplayName) return participant;
        changed = true;
        return {
          ...participant,
          label: userDisplayName,
        };
      }
      const meta = resolveAgentMeta(
        {
          nodeId: participant.nodeId,
          agentId: participant.agentId,
          sessionId: participant.sessionId,
          taskId: participant.taskId,
        },
        lookup,
      );
      if (!meta) return participant;

      const isOwner = participant.kind === 'owner' || participant.taskId === OWNER_TASK_ID;
      const nextAvatar = meta.avatarPokemonId;
      const nextSessionId = !participant.sessionId?.trim() && meta.sessionId
        ? meta.sessionId
        : participant.sessionId;
      const rawAgentId = participant.agentId?.trim() || '';
      const rawTaskId = participant.taskId?.trim() || '';
      const currentLabel = participant.label?.trim() || '';
      const shouldUpdateLabel = !isOwner && Boolean(meta.name) && (
        channel.kind === 'group'
        || !currentLabel
        || (rawAgentId && currentLabel === rawAgentId)
        || (rawTaskId && currentLabel === rawTaskId)
      );
      const nextLabel = shouldUpdateLabel && meta.name ? meta.name : participant.label;
      const nextSessionLabel = !isOwner && meta.name && (
        !participant.sessionLabel?.trim()
        || (rawAgentId && participant.sessionLabel.trim() === rawAgentId)
      )
        ? meta.name
        : participant.sessionLabel;

      if (
        nextAvatar === participant.avatarPokemonId
        && nextSessionId === participant.sessionId
        && nextLabel === participant.label
        && nextSessionLabel === participant.sessionLabel
      ) {
        return participant;
      }
      changed = true;
      return {
        ...participant,
        avatarPokemonId: nextAvatar,
        ...(nextSessionId !== undefined ? { sessionId: nextSessionId } : {}),
        ...(nextLabel !== undefined ? { label: nextLabel } : {}),
        ...(nextSessionLabel !== undefined ? { sessionLabel: nextSessionLabel } : {}),
      };
    });
    const nextLastSenderName =
      channel.lastSenderName === DEFAULT_USER_DISPLAY_NAME && userDisplayName !== DEFAULT_USER_DISPLAY_NAME
        ? userDisplayName
        : channel.lastSenderName;
    if (nextLastSenderName !== channel.lastSenderName) {
      changed = true;
    }
    return changed ? { ...channel, participants, lastSenderName: nextLastSenderName } : channel;
  };

  const hydrateMessageAvatar = (
    message: GroupMessageRecord,
    lookup: AgentAvatarLookup,
  ): GroupMessageRecord => {
    if (message.senderType === 'user') {
      const userDisplayName = resolveUserDisplayName();
      if (userDisplayName && message.senderName !== userDisplayName) {
        return {
          ...message,
          senderName: userDisplayName,
        };
      }
      return message;
    }
    if (message.senderType !== 'member' && message.senderType !== 'owner') {
      return message;
    }
    const meta = resolveAgentMeta(
      {
        nodeId: message.nodeId,
        sessionId: message.sessionId,
        taskId: message.senderType === 'owner' ? OWNER_TASK_ID : message.taskId,
      },
      lookup,
    );
    if (!meta) {
      return message;
    }
    const validId = normalizeValidPokemonId(meta.avatarPokemonId);
    const nextSenderName =
      message.senderType === 'member' && meta.name?.trim()
        ? meta.name.trim()
        : message.senderName;
    if (validId === null && nextSenderName === message.senderName) {
      return message;
    }
    return {
      ...message,
      ...(nextSenderName !== message.senderName ? { senderName: nextSenderName } : {}),
      ...(validId !== null ? { avatarPokemonId: validId } : {}),
    } as GroupMessageRecord;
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
        ? task.sessions.find((item) => item.id.toLowerCase() === cleanSessionId.toLowerCase())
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

    const isSelfNode = !targetNodeId || targetNodeId === LOCAL_NODE_ID || targetNodeId === assignedNodeIdOnHub;
    // When a remote Node initiates a DM toward Hub (`toNodeId: "hub"`), map Hub to canonical `local`
    // if we know our Hub-assigned node ID, so the DM channel ID matches Hub verbatim.
    const canonicalNodeId = targetNodeId === 'hub' && assignedNodeIdOnHub
      ? LOCAL_NODE_ID
      : (isSelfNode ? (assignedNodeIdOnHub && targetNodeId === assignedNodeIdOnHub ? assignedNodeIdOnHub : LOCAL_NODE_ID) : targetNodeId);

    const avatarLookup = buildAgentAvatarLookup();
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
      (targetTaskId === OWNER_TASK_ID && (canonicalNodeId === LOCAL_NODE_ID || canonicalNodeId === 'hub'))
      || isCoordinatorAgentId(targetAgentId, { role: agentMeta?.role, nodeId: canonicalNodeId });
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

    // Session-level DM participant (`session:<nodeId>:<taskId>:<sessionId>`) when toSessionId or an agent's live session is known.
    if (targetSessionId) {
      const taskTitle = isOwner ? OWNER_DISPLAY_NAME : (localMeta.taskTitle || agentMeta?.name || targetTaskId);
      const sessionLabel = (!isOwner && agentMeta?.name)
        ? agentMeta.name
        : (localMeta.sessionLabel || undefined);
      const label = isOwner
        ? formatOwnerSessionDisplayName(localMeta.sessionLabel || undefined)
        : (agentMeta?.name || sessionLabel || taskTitle);
      return {
        key: buildSessionParticipantKey(canonicalNodeId, targetTaskId, targetSessionId),
        kind: 'session',
        nodeId: canonicalNodeId,
        ...(nodeName ? { nodeName } : {}),
        taskId: targetTaskId,
        ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
        taskTitle,
        sessionId: targetSessionId,
        ...(sessionLabel ? { sessionLabel } : {}),
        ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
        label,
      };
    }

    // Sessionless / unbound agent DM participant (`agent:<nodeId>:<agentId>`).
    if (targetAgentId) {
      const label = isOwner
        ? OWNER_DISPLAY_NAME
        : (agentMeta?.name || localMeta.taskTitle || targetAgentId);
      return {
        key: buildAgentParticipantKey(canonicalNodeId, targetAgentId),
        kind: isOwner ? 'owner' : 'task',
        nodeId: canonicalNodeId,
        ...(nodeName ? { nodeName } : {}),
        taskId: targetTaskId,
        agentId: targetAgentId,
        ...(localMeta.taskTitle ? { taskTitle: localMeta.taskTitle } : {}),
        ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
        label,
      };
    }

    const label = isOwner ? OWNER_DISPLAY_NAME : (agentMeta?.name || localMeta.taskTitle || targetTaskId);
    return {
      key: buildTaskParticipantKey(canonicalNodeId, targetTaskId),
      kind: isOwner ? 'owner' : 'task',
      nodeId: canonicalNodeId,
      ...(nodeName ? { nodeName } : {}),
      taskId: targetTaskId,
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      ...(localMeta.taskTitle ? { taskTitle: localMeta.taskTitle } : {}),
      ...(resolvedAvatarPokemonId !== undefined ? { avatarPokemonId: resolvedAvatarPokemonId } : {}),
      label,
    };
  };

  const buildChannelParticipantsFromId = async (channelId: string): Promise<GroupChannelParticipant[]> => {
    const pair = parseDmChannelId(channelId);
    if (!pair) return [];
    const avatarLookup = buildAgentAvatarLookup();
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
          const isOwnerSession = parsed.taskId === OWNER_TASK_ID
            && (parsed.nodeId === LOCAL_NODE_ID || parsed.nodeId === 'hub');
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
          const label = parsed.kind === 'owner'
            ? OWNER_DISPLAY_NAME
            : (agentMeta?.name || localMeta.taskTitle || parsed.agentId || parsed.taskId);
          results.push({
            key,
            kind: parsed.kind,
            nodeId: parsed.nodeId,
            ...(nodeName ? { nodeName } : {}),
            taskId: parsed.taskId,
            ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
            ...(localMeta.taskTitle ? { taskTitle: localMeta.taskTitle } : {}),
            ...(agentMeta?.avatarPokemonId != null ? { avatarPokemonId: agentMeta.avatarPokemonId } : {}),
            label,
          });
        }
      }
    }
    return results;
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

    const participants: GroupChannelParticipant[] = [
      {
        key: USER_PARTICIPANT_KEY,
        kind: 'user',
        nodeId: LOCAL_NODE_ID,
        label: resolveUserDisplayName(),
      },
    ];

    const selfRemoteNodeId = assignedNodeIdOnHub?.trim() || '';
    const normalizeProjectMemberNodeId = (rawNodeId: string, agentId: string): string => {
      const trimmed = rawNodeId.trim();
      if (!trimmed || trimmed === LOCAL_NODE_ID) return LOCAL_NODE_ID;
      if (selfRemoteNodeId && trimmed === selfRemoteNodeId) return LOCAL_NODE_ID;
      if (trimmed !== 'hub' && avatarLookup.byNodeAgentId.has(`${LOCAL_NODE_ID}:${agentId}`)) {
        return LOCAL_NODE_ID;
      }
      return trimmed;
    };

    for (const member of input.members) {
      const agentId = member.agentId?.trim();
      if (!agentId) continue;
      const memberNodeId = normalizeProjectMemberNodeId(
        member.agentNodeId?.trim() || projectNodeId,
        agentId,
      );
      const agentMeta = resolveAgentMeta(
        { nodeId: memberNodeId, agentId, sessionId: member.sessionId, taskId: member.taskId },
        avatarLookup,
      );
      const isLocalOrHubMember = memberNodeId === LOCAL_NODE_ID || memberNodeId === 'hub';
      const isFridayAgent = isLocalOrHubMember && (
        member.taskId?.trim() === OWNER_TASK_ID
        || isCoordinatorAgentId(agentId, { role: member.role ?? agentMeta?.role, nodeId: memberNodeId })
      );
      const resolvedTaskId = member.taskId?.trim() || (isFridayAgent ? OWNER_TASK_ID : projectId);
      const sessionId = member.sessionId?.trim() || agentMeta?.sessionId?.trim() || null;
      const isOwner = resolvedTaskId === OWNER_TASK_ID && (memberNodeId === LOCAL_NODE_ID || memberNodeId === 'hub');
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
          key: isOwner ? OWNER_PARTICIPANT_KEY : buildAgentParticipantKey(memberNodeId, agentId),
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
    if (!isProjectGroupChannelId(channelId)) {
      throw new AppError('Custom avatar is only supported on project group channels (project:<uuid>)', {
        code: 'INVALID_CHANNEL_TYPE',
        statusCode: 400,
      });
    }
    const avatar = normalizeProjectAvatar(rawAvatar) ?? null;
    let existing = repository.getChannelById(channelId);
    if (!existing) {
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
    const projectRef = resolveProjectChannelRef(existing);

    repository.updateChannelAvatar(resolvedChannelId, avatar);

    if (projectRef && projectRef.projectNodeId === getNodeId() && tasksService?.updateTask) {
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
    if (latestUpdated) {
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
  }): GroupChannelSummary[] => {
    const agentId = input.agentId.trim();
    if (!agentId) return [];
    const targetNodeId = input.agentNodeId?.trim() || getNodeId();
    const targetSessionLower = input.sessionId?.trim().toLowerCase() || '';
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

    const allChannels = repository.listChannels();
    for (const channel of allChannels) {
      let modified = false;
      const nextParticipants = channel.participants.map((participant) => {
        if (participant.kind === 'user') return participant;
        if (participant.nodeId !== targetNodeId && !(targetNodeId === LOCAL_NODE_ID && participant.nodeId === 'local')) {
          return participant;
        }
        const matchesByAgentId = participant.agentId === agentId;
        const matchesBySession = Boolean(
          targetSessionLower && participant.sessionId?.trim().toLowerCase() === targetSessionLower,
        );
        const matchesByTaskId = !participant.agentId && !participant.sessionId && (
          participant.taskId === agentId || (isFridayAgent && participant.taskId === OWNER_TASK_ID)
        );
        if (!matchesByAgentId && !matchesBySession && !matchesByTaskId) {
          return participant;
        }
        const nextLabel = input.name?.trim() && channel.kind === 'group'
          ? input.name.trim()
          : participant.label;
        if (participant.avatarPokemonId === input.avatarPokemonId && participant.label === nextLabel) {
          return participant;
        }
        modified = true;
        return {
          ...participant,
          avatarPokemonId: input.avatarPokemonId,
          label: nextLabel,
        };
      });

      if (!modified) continue;
      repository.upsertChannel({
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
        // Preserve participant.key in DM channels so the canonical dm:... channel identity stays stable.
        const nextKey = isProject && resolvedTaskId
          ? buildSessionParticipantKey(participant.nodeId, resolvedTaskId, sessionId)
          : participant.key;
        const nextLabel = input.name?.trim() || participant.label;
        if (
          participant.kind === 'session'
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
          kind: 'session' as const,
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
    const channels = repository
      .listChannelsWithSummaries(USER_READER_ID)
      .map((channel) => hydrateChannelParticipantAvatars(channel, lookup));
    const totalUnreadCount = channels.reduce((sum, ch) => sum + ch.unreadCount, 0);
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

    // Only advance the human operator's read cursor when the user actively sends a message.
    // Never unconditionally bump owner/member agent cursors here: while an agent is busy
    // finishing turn N, peer/user messages may already be queued ahead of the agent's reply,
    // and bumping its cursor to its own reply ID would silently swallow those undelivered messages.
    // Agent cursors are advanced exclusively by the coordinator after actual delivery.
    if (meta.origin !== 'downstream' && message.senderType === 'user') {
      repository.setCursor(USER_READER_ID, message.id, channelId);
    }

    const avatarLookup = buildAgentAvatarLookup();
    const hydratedMessage = hydrateMessageAvatar(message, avatarLookup);
    const rawChannelSummary = repository.getChannelSummary(channelId, USER_READER_ID)
      ?? repository.getChannelSummary(MAIN_GROUP_CHANNEL_ID, USER_READER_ID)!;
    const channelSummary = hydrateChannelParticipantAvatars(rawChannelSummary, avatarLookup);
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

    const notification = meta.origin === 'downstream'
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
    const isHubOwner = nextNodeId === LOCAL_NODE_ID && p.taskId === OWNER_TASK_ID;
    const nextKind: GroupChannelParticipantKind =
      p.kind === 'session' && p.sessionId
        ? 'session'
        : isHubOwner
          ? 'owner'
          : 'task';
    let nextKey = p.key;
    if (nextKind === 'session' && p.taskId && p.sessionId) {
      nextKey = buildSessionParticipantKey(nextNodeId, p.taskId, p.sessionId);
    } else if (nextKind === 'owner') {
      nextKey = OWNER_PARTICIPANT_KEY;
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

  const recordChannelParticipantAvatarsIntoCache = (
    sourceNodeId: string,
    participants: readonly GroupChannelParticipant[],
  ): void => {
    if (!sourceNodeId || sourceNodeId === LOCAL_NODE_ID) return;
    for (const p of participants) {
      if (p.kind === 'user') continue;
      if (p.nodeId !== sourceNodeId) continue;
      const cleanId = p.agentId?.trim() || p.taskId?.trim() || '';
      if (!cleanId) continue;
      const avatarId = normalizeValidPokemonId(p.avatarPokemonId);
      if (avatarId === null && !p.label?.trim() && !p.sessionId?.trim()) continue;
      upsertRemoteAgentAvatarCacheRecord(sourceNodeId, {
        id: cleanId,
        name: p.label?.trim() || null,
        sessionId: p.sessionId?.trim() || null,
        avatarPokemonId: avatarId,
      });
    }
  };

  const ingestRemoteChannel = (
    input: IngestRemoteGroupChannelInput,
  ): { channel: GroupChannelSummary; created: boolean } | null => {
    const incoming = input.channel;
    const isProject = isProjectGroupChannelId(incoming.id);
    if (!isProject && incoming.kind !== 'dm') {
      return null;
    }

    const isUpstream = input.direction === 'upstream';
    const resolvedNodeId = isUpstream
      ? (input.sourceNodeId.trim() || 'remote')
      : LOCAL_NODE_ID;
    const resolvedNodeName = input.sourceNodeName?.trim() || resolvedNodeId;

    const normalizedChannel = isUpstream
      ? (isProject
          ? normalizeUpstreamProjectChannel(incoming, resolvedNodeId, resolvedNodeName)
          : normalizeUpstreamDmChannel(incoming, resolvedNodeId, resolvedNodeName))
      : (isProject
          ? normalizeDownstreamProjectChannel(incoming, assignedNodeIdOnHub?.trim() || '').channel
          : incoming);

    if (isUpstream) {
      recordChannelParticipantAvatarsIntoCache(resolvedNodeId, normalizedChannel.participants);
    }

    const previous = repository.getChannelById(normalizedChannel.id);
    if (input.onlyIfExists && !previous) {
      return null;
    }
    const normalizedRefForHubGuard = isUpstream && isProject
      ? resolveProjectChannelRef(normalizedChannel)
      : null;
    if (previous && normalizedRefForHubGuard?.projectNodeId === LOCAL_NODE_ID) {
      const avatarLookup = buildAgentAvatarLookup();
      const summary = hydrateChannelParticipantAvatars(
        repository.getChannelSummary(previous.id, USER_READER_ID)!,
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
      ? input.sourceNodeId.trim() || incoming.nodeId || 'remote'
      : (incoming.nodeId && incoming.nodeId !== LOCAL_NODE_ID ? incoming.nodeId : 'hub');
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
      if (isUpstream) {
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
    });

    const inserted = repository.insertMessage({
      msgUid: incoming.msgUid,
      channelId,
      senderType: incoming.senderType,
      senderName: incoming.senderName,
      nodeId: resolvedNodeId,
      nodeName: resolvedNodeName,
      taskId: incoming.taskId,
      taskTitle: incoming.taskTitle,
      sessionId: incoming.sessionId,
      provider: incoming.provider,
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
    const defaultName = senderType === 'owner'
      ? formatOwnerSessionDisplayName(ownerSessionLabel)
      : senderType === 'user'
        ? resolveUserDisplayName()
        : senderType === 'system'
          ? '系统播报'
          : (taskTitle || taskId || 'Agent');
    const senderName = input.senderName?.trim() || defaultName;
    const localNodeId = input.nodeId?.trim() || getNodeId();
    const localNodeName = input.nodeName?.trim() || getNodeName();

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
      } else {
        throw new AppError(`Channel "${resolvedChannelId}" not found`, {
          code: 'CHANNEL_NOT_FOUND',
          statusCode: 404,
        });
      }
    } else if (hasExplicitTarget) {
      const targetParticipant = await buildParticipantFromTarget({
        toTaskId: input.toTaskId,
        toNodeId: input.toNodeId,
        toSessionId: input.toSessionId,
        toMemberId: input.toMemberId,
        toAgentId: input.toAgentId,
      });

      // Resolve sender participant key for symmetric DM creation.
      const targetWasHub = input.toNodeId?.trim() === 'hub'
        || (input.toMemberId ? parseGroupMemberIdTarget(input.toMemberId)?.nodeId === 'hub' : false);
      const senderNodeIdForKey =
        senderType === 'owner'
          ? LOCAL_NODE_ID
          : (assignedNodeIdOnHub && (targetParticipant.nodeId !== LOCAL_NODE_ID || targetWasHub)
              ? assignedNodeIdOnHub
              : localNodeId);

      let senderParticipant: GroupChannelParticipant;
      if (senderType === 'user') {
        senderParticipant = {
          key: USER_PARTICIPANT_KEY,
          kind: 'user',
          nodeId: LOCAL_NODE_ID,
          label: senderName,
        };
      } else if (senderType === 'owner') {
        if (senderSessionId) {
          const sessionLabel = ownerSessionLabel || undefined;
          senderParticipant = {
            key: buildSessionParticipantKey(LOCAL_NODE_ID, OWNER_TASK_ID, senderSessionId),
            kind: 'session',
            nodeId: LOCAL_NODE_ID,
            nodeName: localNodeName,
            taskId: OWNER_TASK_ID,
            taskTitle: OWNER_DISPLAY_NAME,
            sessionId: senderSessionId,
            ...(sessionLabel ? { sessionLabel } : {}),
            label: formatOwnerSessionDisplayName(sessionLabel),
          };
        } else {
          senderParticipant = {
            key: OWNER_PARTICIPANT_KEY,
            kind: 'owner',
            nodeId: LOCAL_NODE_ID,
            nodeName: localNodeName,
            taskId: OWNER_TASK_ID,
            taskTitle: OWNER_DISPLAY_NAME,
            label: OWNER_DISPLAY_NAME,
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

    const mentions = mergeMentions(input.mentions, content);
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
      sessionId: input.sessionId?.trim() || null,
      provider: input.provider?.trim() || null,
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
    const mentions = mergeMentions(input.mentions, content, input.conclusion);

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

  const markRead = (options: { channelId?: string; readerId?: string; lastMessageId?: number } = {}) => {
    const channelId = resolveReadableChannelId(options.channelId?.trim() || MAIN_GROUP_CHANNEL_ID);
    const readerId = options.readerId?.trim() || USER_READER_ID;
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
    }

    return {
      channelId,
      readerId,
      lastMessageId: cursor.lastMessageId,
      unreadCount,
      totalUnreadCount,
    };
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

  const setRemoteMembersQuerier = (querier: RemoteMembersQuerier | null): void => {
    remoteMembersQuerier = querier;
  };

  const sortMembers = (items: GroupMemberRecord[]): GroupMemberRecord[] =>
    [...items].sort((a, b) => {
      if (a.role !== b.role) return a.role === 'owner' ? -1 : 1;
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if (a.busy !== b.busy) return a.busy ? -1 : 1;
      const aTime = a.lastMessageAt ? Date.parse(a.lastMessageAt) : 0;
      const bTime = b.lastMessageAt ? Date.parse(b.lastMessageAt) : 0;
      if (aTime !== bTime) return bTime - aTime;
      return a.memberId.localeCompare(b.memberId);
    });

  const listLocalMembers = async (options?: { includeDone?: boolean }): Promise<LocalGroupMembersSnapshot> => {
    const includeDone = Boolean(options?.includeDone);
    const nodeId = getNodeId();
    const nodeName = getNodeName();

    const tasks: WorkbenchTaskRecord[] = tasksService?.listTasksPayload
      ? (await tasksService.listTasksPayload()).tasks
      : [];
    const avatarLookup = buildAgentAvatarLookup();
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
        seenSessionIds.add(sid);
        const snapshot = snapshotBySessionId.get(sid);
        const activity = activityByKey.get(`${task.id}::${sid}`);
        const avatarPokemonId = resolveAgentAvatarPokemonId({ sessionId: sid, taskId: task.id }, avatarLookup);
        taskMembers.push({
          memberId: buildGroupMemberId({ nodeId, taskId: task.id, sessionId: sid }),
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
        seenSessionIds.add(sid);
        const activity = activityByKey.get(`${task.id}::${sid}`);
        const avatarPokemonId = resolveAgentAvatarPokemonId({ sessionId: sid, taskId: task.id }, avatarLookup);
        taskMembers.push({
          memberId: buildGroupMemberId({ nodeId, taskId: task.id, sessionId: sid }),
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
        const avatarPokemonId = resolveAgentAvatarPokemonId({ taskId: task.id }, avatarLookup);
        taskMembers.push({
          memberId: buildGroupMemberId({ nodeId, taskId: task.id, ptyKey: snapshot.ptyKey }),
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
        const avatarPokemonId = resolveAgentAvatarPokemonId({ sessionId: sid, taskId }, avatarLookup);
        const role: GroupMemberRole = taskId === OWNER_TASK_ID ? 'owner' : 'member';
        members.push({
          memberId: buildGroupMemberId({ nodeId, taskId, sessionId: sid, ptyKey: snapshot.ptyKey }),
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
        refreshRemoteAgentAvatars({ timeoutMs: options.timeoutMs }),
      ]);

      for (const outcome of remoteOutcomes) {
        if (outcome.reachable && outcome.members.length > 0) {
          recordRemoteMembersIntoAvatarCache(outcome.nodeId, outcome.members);
        }
      }
      const remoteAvatarLookup = buildAgentAvatarLookup();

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
          const resolvedRemoteAvatar = resolveAgentAvatarPokemonId(
            {
              nodeId: normalizedNodeId,
              sessionId: member.sessionId,
              taskId: member.taskId,
            },
            remoteAvatarLookup,
          );
          const existingAvatar = normalizeValidPokemonId(
            (member as GroupMemberRecord & { avatarPokemonId?: number | null }).avatarPokemonId,
          );
          const effectiveAvatar = normalizeValidPokemonId(resolvedRemoteAvatar) ?? existingAvatar;
          allMembers.push({
            ...member,
            nodeId: normalizedNodeId,
            nodeName: normalizedNodeName,
            ...(effectiveAvatar !== null ? { avatarPokemonId: effectiveAvatar } : {}),
            memberId: buildGroupMemberId({
              nodeId: normalizedNodeId,
              taskId: member.taskId,
              sessionId: member.sessionId,
              ptyKey: member.ptyKey,
            }),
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
      await refreshRemoteAgentAvatars({ timeoutMs: options.timeoutMs });
    }

    return {
      members: sortMembers(allMembers),
      unassignedTasks: allUnassigned,
      nodes,
      queriedAt: new Date().toISOString(),
    };
  };

  return {
    repository,
    getNodeId,
    getNodeName,
    getUserDisplayName: resolveUserDisplayName,
    getAssetsDir,
    setAssignedNodeIdOnHub,
    getAssignedNodeIdOnHub,
    listChannels,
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
    getUserUnreadCount,
    hasVisibleBrowserClient,
    focusConnectedClients,
    attachWebSocketClient,
    handleWebSocketConnection,
    setClientVisibility,
    subscribeDesktopNotifications,
    onMessageCreated,
    onChannelUpserted,
  };
}

export type GroupChatService = ReturnType<typeof createGroupChatService>;
