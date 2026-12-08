import crypto from 'node:crypto';

import { LOCAL_NODE_ID } from '@/modules/nodes/index.js';
import type {
  GroupChannelParticipant,
  GroupChannelParticipantKind,
  GroupChannelRecord,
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

/** Default display name for the pinned coordinator. */
export const OWNER_DISPLAY_NAME = '星期五';

/** Default display name for the human operator when no custom `userDisplayName` preference is set. */
export const DEFAULT_USER_DISPLAY_NAME = '我';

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

/**
 * Compares two participant node IDs symmetrically, accounting for:
 * - `'local'` <-> `'hub'` equivalence on the Hub host;
 * - `'local'` <-> `assignedNodeIdOnHub` equivalence on a paired remote Node.
 */
export function isSameParticipantNode(
  nodeA?: string | null,
  nodeB?: string | null,
  assignedNodeIdOnHub?: string | null,
): boolean {
  const a = (nodeA?.trim() || LOCAL_NODE_ID).toLowerCase();
  const b = (nodeB?.trim() || LOCAL_NODE_ID).toLowerCase();
  if (a === b) return true;
  if ((a === LOCAL_NODE_ID && b === 'hub') || (b === LOCAL_NODE_ID && a === 'hub')) {
    return true;
  }
  const assigned = assignedNodeIdOnHub?.trim().toLowerCase() || '';
  if (assigned && ((a === LOCAL_NODE_ID && b === assigned) || (b === LOCAL_NODE_ID && a === assigned))) {
    return true;
  }
  return false;
}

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
export function buildAlternateDmChannelId(keyA: string, keyB: string): string {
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

/** Formats a readable title for a DM channel (`<participantA> ↔ <participantB>`). */
export function formatDmChannelTitle(participants: GroupChannelParticipant[]): string {
  const ordered = [...participants].sort((a, b) => {
    const rank = (participant: GroupChannelParticipant) => {
      if (participant.kind === 'user') return 0;
      if (participant.kind === 'owner' || participant.taskId === OWNER_TASK_ID) return 1;
      return 2;
    };
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return ordered.map((p) => p.label).join(' ↔ ');
}
