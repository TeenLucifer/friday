import {
  buildAgentParticipantKey,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_DISPLAY_NAME,
  OWNER_TASK_ID,
  USER_PARTICIPANT_KEY,
} from '@/modules/group-chat/channel-addressing.js';
import { LOCAL_NODE_ID } from '@/modules/nodes/index.js';
import type { GroupMessageRecord, GroupNotificationEvent } from '@/shared/types.js';

const VALID_STRUCTURED_NODE_ID_REGEX = /^(?:local|hub|node-[A-Za-z0-9._-]+)$/i;

export type ParsedStructuredMention =
  | { kind: 'all'; canonical: 'all' }
  | { kind: 'user'; nodeId: 'local'; canonical: 'user:local' }
  | { kind: 'agent'; nodeId: string; agentId: string; canonical: string }
  | { kind: 'session'; nodeId: string; taskId: string; sessionId: string; canonical: string }
  | { kind: 'task'; nodeId: string; taskId: string; canonical: string };

function normalizeStructuredNodeId(rawNodeId: string): string | null {
  const trimmed = rawNodeId.trim();
  if (!trimmed || !VALID_STRUCTURED_NODE_ID_REGEX.test(trimmed)) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower === LOCAL_NODE_ID) return LOCAL_NODE_ID;
  if (lower === 'hub') return 'hub';
  return trimmed;
}

/** Strips leading `@` symbols and normalizes a mention token to lowercase. */
export function normalizeMentionToken(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

/**
 * Strictly parses a single structured mention token.
 * Accepted canonical formats ONLY:
 * - `all` (project-group broadcast)
 * - `user:local` (human operator)
 * - `agent:<nodeId>:<agentId>`
 * - `session:<nodeId>:<taskId>:<sessionId>`
 * - `<nodeId>:<taskId>:<sessionId>` (`memberId` from `list_group_members`, plus `:unassigned` / `:pty:...` -> task)
 * - `task:<nodeId>:<taskId>` or `<nodeId>:<taskId>`
 *
 * Bare display names (e.g. `"星期五"`, `"工程 1 号"`, `"用户"`, `"user"`, `"friday-high"`) are strictly rejected (`null`).
 */
export function parseStructuredMention(raw: string): ParsedStructuredMention | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^@+/, '').trim();
  if (!cleaned || /\s/.test(cleaned)) return null;

  const lower = cleaned.toLowerCase();
  if (lower === 'all') {
    return { kind: 'all', canonical: 'all' };
  }
  if (lower === USER_PARTICIPANT_KEY) {
    return { kind: 'user', nodeId: LOCAL_NODE_ID, canonical: USER_PARTICIPANT_KEY };
  }

  if (lower.startsWith('agent:')) {
    const rest = cleaned.slice('agent:'.length);
    const splitIdx = rest.indexOf(':');
    if (splitIdx <= 0 || splitIdx === rest.length - 1) return null;
    const nodeId = normalizeStructuredNodeId(rest.slice(0, splitIdx));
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
    const nodeId = normalizeStructuredNodeId(rest.slice(0, firstColon));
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
    const nodeId = normalizeStructuredNodeId(rest.slice(0, splitIdx));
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
  const nodeId = normalizeStructuredNodeId(cleaned.slice(0, firstColon));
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

/** Returns true iff `raw` is a valid structured mention ID (`agent:...`, `session:...`, `task:...`, `<nodeId>:<taskId>:<sessionId>`, `user:local`, or `all`). */
export function isValidStructuredMention(raw: string): boolean {
  return parseStructuredMention(raw) !== null;
}

/**
 * Validates and deduplicates an explicit `mentions` array into canonical structured IDs,
 * returning any non-empty invalid entries separately so `sendMessage` can reject bare names with `400 INVALID_MENTION_TARGET`.
 */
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
    const dedupeKey = parsed.canonical.toLowerCase();
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      valid.push(parsed.canonical);
    }
  }
  return { valid, invalid };
}

/** Returns true when a structured mention token is the project-group broadcast token (`all`). */
export function isAllMentionToken(raw: string): boolean {
  return parseStructuredMention(raw)?.kind === 'all';
}

/**
 * Evaluates strict Main Group node-ownership for a structured mention's `nodeId`, preventing
 * cross-node `'local'` namespace collisions when messages replicate upstream/downstream:
 * - `downstream` (Hub -> Node): ONLY `assignedNodeIdOnHub` belongs to this Node (Hub's `'local'` / `'hub'` NEVER wake this Node).
 * - `upstream` (Node -> Hub): ONLY `'hub'` belongs to Hub (Node's `'local'` NEVER wakes Hub).
 * - `local`: on a paired Node (`assignedNodeIdOnHub` set), owns `'local'` or `assignedNodeIdOnHub` (NOT `'hub'`);
 *   on Hub/standalone (`assignedNodeIdOnHub` unset), owns `'local'` or `'hub'`.
 */
export function isMainGroupNodeOwnedLocally(
  mentionNodeId: string,
  origin: 'local' | 'upstream' | 'downstream',
  assignedNodeIdOnHub?: string | null,
  options?: { mentionsNormalizedToLocal?: boolean },
): boolean {
  const target = mentionNodeId.trim().toLowerCase();
  if (!target) return false;
  const assigned = assignedNodeIdOnHub?.trim().toLowerCase() || '';
  if (options?.mentionsNormalizedToLocal) {
    if (target === LOCAL_NODE_ID) return true;
    if (assigned) return target === assigned;
    return origin === 'upstream' && target === 'hub';
  }
  if (origin === 'downstream') {
    return Boolean(assigned && target === assigned);
  }
  if (origin === 'upstream') {
    return target === 'hub';
  }
  if (assigned) {
    return target === LOCAL_NODE_ID || target === assigned;
  }
  return target === LOCAL_NODE_ID || target === 'hub';
}

/** Returns true ONLY when `message.mentions` contains the structured human-operator token (`user:local`). */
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

/**
 * Returns true ONLY when `message.mentions` contains a structured mention targeting THIS machine's coordinator
 * (`agent:<ownedNode>:<coordId>`, `session:<ownedNode>:_friday:<sid>`, or `task:<ownedNode>:_friday`),
 * strictly honoring Main Group cross-node ownership (`isMainGroupNodeOwnedLocally`).
 */
export function messageMentionsLocalOwner(
  message: Pick<GroupMessageRecord, 'mentions'>,
  options?: {
    origin?: 'local' | 'upstream' | 'downstream';
    assignedNodeIdOnHub?: string | null;
    localCoordinatorAgentIds?: ReadonlySet<string> | ReadonlyArray<string>;
    mentionsNormalizedToLocal?: boolean;
  },
): boolean {
  if (!Array.isArray(message.mentions) || message.mentions.length === 0) return false;
  const origin = options?.origin ?? 'local';
  const assignedNodeIdOnHub = options?.assignedNodeIdOnHub ?? null;
  const mentionsNormalizedToLocal = options?.mentionsNormalizedToLocal;
  const coordIdsLower = new Set<string>([OWNER_TASK_ID]);
  if (options?.localCoordinatorAgentIds) {
    for (const id of options.localCoordinatorAgentIds) {
      const clean = id?.trim().toLowerCase();
      if (clean) coordIdsLower.add(clean);
    }
  }

  for (const mention of message.mentions) {
    const parsed = parseStructuredMention(mention);
    if (!parsed || parsed.kind === 'all' || parsed.kind === 'user') continue;
    if (!isMainGroupNodeOwnedLocally(parsed.nodeId, origin, assignedNodeIdOnHub, { mentionsNormalizedToLocal })) continue;
    if (parsed.kind === 'task' && parsed.taskId === OWNER_TASK_ID) {
      return true;
    }
    if (parsed.kind === 'session' && parsed.taskId === OWNER_TASK_ID) {
      return true;
    }
    if (parsed.kind === 'agent' && coordIdsLower.has(parsed.agentId.toLowerCase())) {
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
 * 1. The owner (`_friday`) includes `user:local` in `mentions` or sets `needsUserAttention: true`;
 * 2. A member explicitly sets `needsUserAttention: true` or includes `user:local` in `mentions`; or
 * 3. A system crash fallback flags `needsUserAttention: true`.
 */
export function evaluateUserNotificationReason(
  message: GroupMessageRecord,
  _options?: { userDisplayName?: string | null },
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

/** Formats user-facing notification title & preview copy for a group/DM/project message. */
export function buildNotificationCopy(message: GroupMessageRecord): { title: string; body: string } {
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
