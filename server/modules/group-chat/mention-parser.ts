import { USER_GLOBAL_ID } from '@shared/sync-contract.js';
import {
  buildAgentParticipantKey,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_DISPLAY_NAME,
  OWNER_TASK_ID,
} from '@/modules/group-chat/channel-addressing.js';
import { isValidPeerId } from '@/modules/nodes/index.js';
import type { GroupMessageRecord, GroupNotificationEvent } from '@/shared/types.js';

export type ParsedStructuredMention =
  | { kind: 'all'; canonical: 'all' }
  | { kind: 'user'; canonical: typeof USER_GLOBAL_ID }
  | { kind: 'agent'; nodeId: string; agentId: string; canonical: string }
  | { kind: 'session'; nodeId: string; taskId: string; sessionId: string; canonical: string }
  | { kind: 'task'; nodeId: string; taskId: string; canonical: string };

function normalizeStructuredPeerId(rawNodeId: string): string | null {
  const trimmed = rawNodeId.trim();
  if (!isValidPeerId(trimmed)) {
    return null;
  }
  return trimmed;
}

/** Strips leading `@` symbols and normalizes a mention token to lowercase. */
export function normalizeMentionToken(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

/**
 * Strictly parses a single structured mention token (v3.0.0 — zero `'local'`/`'hub'`/`'user:local'` aliases).
 * Accepted canonical formats ONLY:
 * - `all` (project-group broadcast)
 * - `user:global` (human operator)
 * - `agent:<peerId>:<agentId>`
 * - `session:<peerId>:<taskId>:<sessionId>`
 * - `<peerId>:<taskId>:<sessionId>` (`memberId` from `list_group_members`, plus `:unassigned` / `:pty:...` -> task)
 * - `task:<peerId>:<taskId>` or `<peerId>:<taskId>`
 */
export function parseStructuredMention(raw: string): ParsedStructuredMention | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^@+/, '').trim();
  if (!cleaned || /\s/.test(cleaned)) return null;

  const lower = cleaned.toLowerCase();
  if (lower === 'all') {
    return { kind: 'all', canonical: 'all' };
  }
  if (lower === USER_GLOBAL_ID) {
    return { kind: 'user', canonical: USER_GLOBAL_ID };
  }
  if (lower.startsWith('user:')) {
    return null;
  }

  if (lower.startsWith('agent:')) {
    const rest = cleaned.slice('agent:'.length);
    const splitIdx = rest.indexOf(':');
    if (splitIdx <= 0 || splitIdx === rest.length - 1) return null;
    const nodeId = normalizeStructuredPeerId(rest.slice(0, splitIdx));
    const agentId = rest.slice(splitIdx + 1).trim();
    if (!nodeId || !agentId || agentId.includes(':')) return null;
    return {
      kind: 'agent',
      nodeId,
      agentId,
      canonical: buildAgentParticipantKey(nodeId, agentId),
    };
  }

  if (lower.startsWith('session:')) {
    const rest = cleaned.slice('session:'.length);
    const firstColon = rest.indexOf(':');
    if (firstColon <= 0) return null;
    const secondColon = rest.indexOf(':', firstColon + 1);
    if (secondColon <= firstColon + 1 || secondColon === rest.length - 1) return null;
    const nodeId = normalizeStructuredPeerId(rest.slice(0, firstColon));
    const taskId = rest.slice(firstColon + 1, secondColon).trim();
    const sessionId = rest.slice(secondColon + 1).trim();
    if (!nodeId || !taskId || !sessionId) return null;
    return {
      kind: 'session',
      nodeId,
      taskId,
      sessionId,
      canonical: buildSessionParticipantKey(nodeId, taskId, sessionId),
    };
  }

  if (lower.startsWith('task:')) {
    const rest = cleaned.slice('task:'.length);
    const splitIdx = rest.indexOf(':');
    if (splitIdx <= 0 || splitIdx === rest.length - 1) return null;
    const nodeId = normalizeStructuredPeerId(rest.slice(0, splitIdx));
    const taskId = rest.slice(splitIdx + 1).trim();
    if (!nodeId || !taskId || taskId.includes(':')) return null;
    return {
      kind: 'task',
      nodeId,
      taskId,
      canonical: buildTaskParticipantKey(nodeId, taskId),
    };
  }

  const firstColon = cleaned.indexOf(':');
  if (firstColon <= 0 || firstColon === cleaned.length - 1) return null;
  const nodeId = normalizeStructuredPeerId(cleaned.slice(0, firstColon));
  if (!nodeId) return null;

  const rest = cleaned.slice(firstColon + 1);
  const secondColon = rest.indexOf(':');
  if (secondColon === -1) {
    const taskId = rest.trim();
    if (!taskId) return null;
    return {
      kind: 'task',
      nodeId,
      taskId,
      canonical: buildTaskParticipantKey(nodeId, taskId),
    };
  }

  const taskId = rest.slice(0, secondColon).trim();
  const tail = rest.slice(secondColon + 1).trim();
  if (!taskId || !tail) return null;
  if (tail === 'unassigned' || tail.startsWith('pty:')) {
    return {
      kind: 'task',
      nodeId,
      taskId,
      canonical: buildTaskParticipantKey(nodeId, taskId),
    };
  }
  return {
    kind: 'session',
    nodeId,
    taskId,
    sessionId: tail,
    canonical: buildSessionParticipantKey(nodeId, taskId, tail),
  };
}

/** Returns true iff `raw` is a valid structured mention ID. */
export function isValidStructuredMention(raw: string): boolean {
  return parseStructuredMention(raw) !== null;
}

/** Validates and deduplicates an explicit `mentions` array into canonical structured IDs. */
export function validateAndNormalizeMentions(
  rawMentions?: ReadonlyArray<string> | null,
): { valid: string[]; invalid: string[] } {
  const valid: string[] = [];
  const invalid: string[] = [];
  if (!Array.isArray(rawMentions)) {
    return { valid, invalid };
  }
  const seen = new Set<string>();
  for (const item of rawMentions) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const parsed = parseStructuredMention(trimmed);
    if (!parsed) {
      invalid.push(trimmed);
      continue;
    }
    // Parsing normalizes the syntax. Peer and agent IDs remain case-sensitive.
    if (!seen.has(parsed.canonical)) {
      seen.add(parsed.canonical);
      valid.push(parsed.canonical);
    }
  }
  return { valid, invalid };
}

/** Returns true when a structured mention token is the project-group broadcast token (`all`). */
export function isAllMentionToken(raw: string): boolean {
  return parseStructuredMention(raw)?.kind === 'all';
}

/** Evaluates whether a mention's `peerId` belongs to THIS machine (`selfPeerId`). */
export function isMainGroupNodeOwnedLocally(
  mentionPeerId: string,
  selfPeerId: string,
): boolean {
  const target = mentionPeerId.trim();
  const self = selfPeerId.trim();
  return Boolean(target && self && target === self);
}

/** Returns true ONLY when `message.mentions` contains `user:global`. */
export function messageMentionsUser(
  message: Pick<GroupMessageRecord, 'mentions'>,
): boolean {
  if (!Array.isArray(message.mentions)) return false;
  for (const mention of message.mentions) {
    if (parseStructuredMention(mention)?.kind === 'user') {
      return true;
    }
  }
  return false;
}

/** Returns true ONLY when `message.mentions` targets THIS machine's coordinator (`selfPeerId`). */
export function messageMentionsLocalOwner(
  message: Pick<GroupMessageRecord, 'mentions'>,
  options: {
    selfPeerId: string;
    localCoordinatorAgentIds?: ReadonlySet<string> | ReadonlyArray<string>;
  },
): boolean {
  if (!Array.isArray(message.mentions) || message.mentions.length === 0) return false;
  const selfPeerId = options.selfPeerId.trim();
  if (!selfPeerId) return false;

  const coordIds = new Set<string>([OWNER_TASK_ID]);
  if (options.localCoordinatorAgentIds) {
    for (const id of options.localCoordinatorAgentIds) {
      const clean = id?.trim();
      if (clean) coordIds.add(clean);
    }
  }

  for (const mention of message.mentions) {
    const parsed = parseStructuredMention(mention);
    if (!parsed || parsed.kind === 'all' || parsed.kind === 'user') continue;
    if (!isMainGroupNodeOwnedLocally(parsed.nodeId, selfPeerId)) continue;
    if (parsed.kind === 'task' && parsed.taskId === OWNER_TASK_ID) {
      return true;
    }
    if (parsed.kind === 'session' && parsed.taskId === OWNER_TASK_ID) {
      return true;
    }
    if (parsed.kind === 'agent' && coordIds.has(parsed.agentId)) {
      return true;
    }
  }
  return false;
}

/** Evaluates strict anti-disturbance notification routing for a newly persisted message. */
export function evaluateUserNotificationReason(
  message: GroupMessageRecord,
): GroupNotificationEvent['reason'] | null {
  if (message.senderType === 'user') {
    return null;
  }
  const mentionsHuman = messageMentionsUser(message);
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

function stripProjectGroupTitleSuffix(rawTitle?: string | null): string | null {
  if (typeof rawTitle !== 'string') return null;
  const cleaned = rawTitle.trim().replace(/\s*[·•]\s*项目群$/, '').trim();
  return cleaned || null;
}

/**
 * Formats minimalist Plan-C notification title & body copy for a group/DM/project message.
 * Strictly zero message-body leakage and zero redundant channel/app prefixes.
 */
export function buildNotificationCopy(
  message: GroupMessageRecord,
  options?: { channelTitle?: string | null },
): { title: string; body: string } {
  const cleanChannelTitle = stripProjectGroupTitleSuffix(options?.channelTitle);
  const senderLabel =
    message.senderName?.trim()
    || (message.senderType === 'owner'
      ? OWNER_DISPLAY_NAME
      : message.taskTitle?.trim() || message.taskId?.trim() || '成员');
  const isProjectGroup = isProjectGroupChannelId(message.channelId);
  const isMainGroup = message.channelId === MAIN_GROUP_CHANNEL_ID;
  const isDm = !isMainGroup && !isProjectGroup;

  if (message.senderType === 'system') {
    const scopeLabel =
      message.taskTitle?.trim()
      || (!isMainGroup ? cleanChannelTitle : null)
      || message.taskId?.trim()
      || cleanChannelTitle
      || senderLabel;
    return {
      title: scopeLabel,
      body: '发生异常，需要你处理',
    };
  }

  if (isDm) {
    return {
      title: senderLabel,
      body: message.needsUserAttention ? '发来私聊 · 等待你确认' : '发来一条私聊',
    };
  }

  const mentionsHuman = messageMentionsUser(message);
  const groupBody = mentionsHuman ? `${senderLabel} @了你` : `${senderLabel} 需要你确认`;

  if (isProjectGroup) {
    const projectTitle =
      cleanChannelTitle
      || message.taskTitle?.trim()
      || message.taskId?.trim()
      || '项目群';
    return {
      title: projectTitle,
      body: groupBody,
    };
  }

  return {
    title: '总工作群',
    body: groupBody,
  };
}
